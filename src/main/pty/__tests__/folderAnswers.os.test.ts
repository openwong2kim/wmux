import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { driveOf, SILENT_DRIVE_MS } from '../../../shared/driveLanes';
import { deliberateSleep } from '../../../test-utils/waitFor';
import { driveTrouble, folderAnswers, troubleOnTheWay } from '../networkRepo';

// A drive that does not answer: what is asked below `silent` waits until `back`.
// With `fails`, looks at it fail at once.
const drive = vi.hoisted(() => ({ silent: '', fails: '', slowMs: 0, busy: 0, waiting: [] as Array<() => void>, asked: [] as string[], links: [] as string[] }));
vi.mock('../gitContextWatch', async (original) => {
  const real = await original<typeof import('../gitContextWatch')>();
  return {
    ...real,
    answerAsync: async (probe: Parameters<typeof real.answerAsync>[0]) => {
      drive.links.push(probe.path);
      if (drive.silent && probe.path.startsWith(drive.silent)) await new Promise<void>((r) => drive.waiting.push(r));
      if (drive.slowMs) await deliberateSleep(drive.slowMs, 'the drive is slow, by the test\'s clock');
      drive.busy += 1;
      return real.answerAsync(probe).finally(() => { drive.busy -= 1; });
    },
  };
});
const stat = fs.promises.stat;

describe('folderAnswers', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
  let root: string;
  const back = (): void => { drive.silent = ''; drive.fails = ''; drive.slowMs = 0; for (const go of drive.waiting.splice(0)) go(); };
  /** The looks themselves are real, however long they take: the clock stands still until they are over. */
  const pass = async (ms: number): Promise<void> => {
    for (let passed = 0; passed <= ms; passed += 50) {
      await vi.advanceTimersByTimeAsync(50);
      do await new Promise((r) => setImmediate(r)); while (drive.busy > 0);
    }
  };
  /** The answer once `ms` have passed, or 'waits'. */
  const after = async <T>(question: Promise<T>, ms: number): Promise<T | 'waits'> => {
    let answer: T | 'waits' = 'waits';
    void question.then((a) => { answer = a; });
    await pass(ms);
    return answer;
  };

  beforeAll(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-answers-')));
    fs.mkdirSync(path.join(root, 'drive', 'folder'), { recursive: true });
    fs.symlinkSync(path.join(root, 'drive', 'folder'), path.join(root, 'link'), 'junction');
    fs.symlinkSync(path.join(root, 'round'), path.join(root, 'and round'), 'junction');
    fs.symlinkSync(path.join(root, 'and round'), path.join(root, 'round'), 'junction');
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    drive.asked = [];
    drive.links = [];
    vi.spyOn(fs.promises, 'stat').mockImplementation((async (at: string) => {
      drive.asked.push(at);
      if (drive.silent && at.startsWith(drive.silent)) await new Promise<void>((r) => drive.waiting.push(r));
      if (drive.slowMs) await deliberateSleep(drive.slowMs, 'the drive is slow, by the test\'s clock');
      if (drive.fails) throw Object.assign(new Error(drive.fails), { code: drive.fails });
      drive.busy += 1;
      return stat(at).finally(() => { drive.busy -= 1; });
    }) as typeof fs.promises.stat);
  });
  afterEach(async () => {
    back();
    await pass(6000);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  afterAll(() => {
    Object.defineProperty(process, 'platform', platform);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('is true for a folder, and for one that is not there', async () => {
    expect(await after(folderAnswers(path.join(root, 'drive', 'folder')), 500)).toBe(true);
    expect(await after(folderAnswers(path.join(root, 'drive', 'gone', 'deeper')), 500)).toBe(true);
  });

  it.each([['the folder itself', 'drive/folder'], ['a link to it', 'link']])('is false after a while where the drive of %s is silent', async (_name, at) => {
    drive.silent = path.join(root, 'drive');
    const question = folderAnswers(path.join(root, at));
    expect(await after(question, SILENT_DRIVE_MS - 500)).toBe('waits');
    expect(await after(question, 1000)).toBe(false);
  });

  it('tells a folder that may not be read from a drive that cannot be reached', async () => {
    drive.fails = 'EACCES';
    expect(await after(folderAnswers(path.join(root, 'drive', 'folder')), 500)).toBe(true);
    for (const code of ['UNKNOWN', 'ETIMEDOUT', 'ENETUNREACH', 'EIO']) {
      drive.fails = code;
      expect(await after(folderAnswers(path.join(root, 'drive', 'folder')), 500)).toBe(false);
    }
  });

  it('asks no more than the drive about a name that no folder has', async () => {
    expect(await after(folderAnswers(`${path.join(root, 'drive')}\nfolder`), 500)).toBe(true);
    expect([drive.asked, drive.links]).toEqual([[path.parse(root).root], []]);
  });

  it('is not asked at a network address, which stays as it was', async () => {
    drive.fails = 'UNKNOWN';
    for (const at of ['\\\\server\\share\\repo', '//server/share', '\\\\?\\C:\\repo']) expect(await after(folderAnswers(at), 100)).toBe(true);
    expect(drive.asked).toEqual([]);
  });

  it('is true for each of many folders on a slow drive, which is asked once about what is above them all', async () => {
    drive.slowMs = 100;
    const above = path.join(root, 'drive', 'folder');
    const all = Promise.all(Array.from({ length: 40 }, (_, i) => folderAnswers(path.join(above, `w${i}`)))).then((a) => a.every(Boolean));
    expect(await after(all, 30_000)).toBe(true);
    expect(drive.links.filter((at) => at === above)).toHaveLength(1);
  });

  it('waits longer for a drive that has to start up first, when told to', async () => {
    drive.silent = path.join(root, 'drive');
    const question = folderAnswers(path.join(root, 'drive', 'folder'), 20_000);
    expect(await after(question, 10_000)).toBe('waits');
    back();
    expect(await after(question, 1000)).toBe(true);
  });

  it('waits for one that cannot be reached as well', async () => {
    drive.fails = 'UNKNOWN';
    const question = folderAnswers(path.join(root, 'drive', 'folder'), 20_000);
    expect(await after(question, 10_000)).toBe('waits');
    back();
    expect(await after(question, 1000)).toBe(true);
  });

  it('gives a drive up that stays silent for all of that time', async () => {
    drive.silent = path.join(root, 'drive');
    const question = folderAnswers(path.join(root, 'drive', 'folder'), 20_000);
    expect(await after(question, 19_000)).toBe('waits');
    expect(await after(question, 5000)).toBe(false);
  });

  it('knows a drive that is not there from a folder that is gone', async () => {
    const at = (dir: string) => after(driveTrouble(dir), 500);
    expect(await at(path.join(root, 'drive', 'folder'))).toBeNull();
    expect(await at(path.join(root, 'drive', 'gone', 'deeper'))).toBeNull();
    // Nothing answers to the letter any more: neither the folder nor the root it is on.
    const { root: letter } = path.parse(root);
    vi.spyOn(fs.promises, 'stat').mockImplementation((async (place: string) => {
      drive.asked.push(place);
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    }) as typeof fs.promises.stat);
    drive.asked = [];
    expect(await at(path.join(root, 'drive', 'folder'))).toBe('missing');
    expect(drive.asked).toEqual([path.join(root, 'drive', 'folder'), letter]);
    // For what does not wait for it, that is a folder that is gone, at once.
    expect(await after(folderAnswers(path.join(root, 'drive', 'folder'), 20_000), 500)).toBe(true);
    expect(await at('\\\\server\\share\\repo')).toBeNull();
  });

  it('says nothing against the drive of a folder that cannot be entered for another reason', async () => {
    expect(await after(driveTrouble(path.join(root, 'round', 'repo')), 500)).toBeNull();
    for (const code of ['EACCES', 'EPERM', 'ENOTDIR']) {
      drive.fails = code;
      expect(await after(driveTrouble(path.join(root, 'drive')), 500)).toBeNull();
    }
  });

  it('is silent where it does not answer, or cannot be reached', async () => {
    drive.fails = 'UNKNOWN';
    expect(await after(driveTrouble(path.join(root, 'drive')), 500)).toBe('silent');
    drive.fails = '';
    drive.silent = path.join(root, 'drive');
    expect(await after(driveTrouble(path.join(root, 'link')), SILENT_DRIVE_MS + 500)).toBe('silent');
  });

  it('names the drive it is about: the one that a link leads to', async () => {
    const name = driveOf(root);
    drive.fails = 'UNKNOWN';
    expect(await after(troubleOnTheWay(path.join(root, 'link')), 500)).toEqual({ trouble: 'silent', drive: name });
    drive.fails = '';
    drive.silent = path.join(root, 'drive');
    expect(await after(troubleOnTheWay(path.join(root, 'link')), SILENT_DRIVE_MS + 500)).toEqual({ trouble: 'silent', drive: name });
    back();
    await pass(100);
    expect(await after(troubleOnTheWay(path.join(root, 'link')), 500)).toBeNull();
  });

  describe('on a Mac', () => {
    beforeAll(() => { Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' }); });
    afterAll(() => { Object.defineProperty(process, 'platform', { ...platform, value: 'win32' }); });
    /** The folders that are there. */
    const disk = (...there: string[]) => vi.spyOn(fs.promises, 'stat').mockImplementation((async (place: string) => {
      drive.asked.push(place);
      if (!there.includes(place)) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return {};
    }) as unknown as typeof fs.promises.stat);

    it('knows a disk that is not plugged in, and leaves every other folder alone', async () => {
      disk('/Volumes/work', '/Volumes/work/repo');
      const of = (dir: string) => after(driveTrouble(dir), 500);
      expect(await of('/Volumes/work/repo')).toBeNull();
      expect(await of('/Volumes/work/gone')).toBeNull();
      expect(await of('/Volumes/other/repo')).toBe('missing');
      expect(drive.asked).toEqual(['/Volumes/work/repo', '/Volumes/work/gone', '/Volumes/work', '/Volumes/other/repo', '/Volumes/other']);
      drive.asked = [];
      for (const dir of ['/Users/me/gone', '/Volumes', '/tmp', '~/x', '']) expect(await of(dir)).toBeNull();
      expect(drive.asked).toEqual([]);
    });
  });
});
