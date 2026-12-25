import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SILENT_DRIVE_MS } from '../../../shared/driveLanes';
import { deliberateSleep } from '../../../test-utils/waitFor';
import { folderAnswers } from '../networkRepo';

// A drive that does not answer: what is asked below `silent` waits until `back`.
// With `fails`, looks at it fail at once.
const drive = vi.hoisted(() => ({ silent: '', fails: '', slowMs: 0, waiting: [] as Array<() => void>, asked: [] as string[], links: [] as string[] }));
vi.mock('../gitContextWatch', async (original) => {
  const real = await original<typeof import('../gitContextWatch')>();
  return {
    ...real,
    answerAsync: async (probe: Parameters<typeof real.answerAsync>[0]) => {
      drive.links.push(probe.path);
      if (drive.silent && probe.path.startsWith(drive.silent)) await new Promise<void>((r) => drive.waiting.push(r));
      if (drive.slowMs) await deliberateSleep(drive.slowMs, 'the drive is slow, by the test\'s clock');
      return real.answerAsync(probe);
    },
  };
});
const stat = fs.promises.stat;

describe('folderAnswers', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
  let root: string;
  const back = (): void => { drive.silent = ''; drive.fails = ''; drive.slowMs = 0; for (const go of drive.waiting.splice(0)) go(); };
  /** The looks themselves are real, so real time passes too. */
  const pass = async (ms: number): Promise<void> => {
    for (let passed = 0; passed <= ms; passed += 50) {
      await vi.advanceTimersByTimeAsync(50);
      await new Promise((r) => setImmediate(r));
    }
  };
  /** The answer once `ms` have passed, or 'waits'. */
  const after = async (question: Promise<boolean>, ms: number): Promise<boolean | 'waits'> => {
    let answer: boolean | 'waits' = 'waits';
    void question.then((a) => { answer = a; });
    await pass(ms);
    return answer;
  };

  beforeAll(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-answers-')));
    fs.mkdirSync(path.join(root, 'drive', 'folder'), { recursive: true });
    fs.symlinkSync(path.join(root, 'drive', 'folder'), path.join(root, 'link'), 'junction');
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
      return stat(at);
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

  it('waits for as long as someone wants to know', async () => {
    drive.silent = path.join(root, 'drive');
    let wanted = true;
    const kept = folderAnswers(path.join(root, 'drive', 'folder'), () => wanted);
    const closed = folderAnswers(path.join(root, 'drive', 'folder'), () => false);
    expect(await after(closed, SILENT_DRIVE_MS + 500)).toBe(false);
    expect(await after(kept, 120_000)).toBe('waits');
    expect(drive.waiting).toHaveLength(1);
    // One that cannot be reached is asked now and then only: it may take hours.
    for (const go of drive.waiting.splice(0)) go();
    Object.assign(drive, { silent: '', fails: 'UNKNOWN', asked: [] });
    expect(await after(kept, 60_000)).toBe('waits');
    expect(drive.asked.length).toBeGreaterThan(5);
    expect(drive.asked.length).toBeLessThan(20);
    back();
    expect(await after(kept, 6000)).toBe(true);
    drive.silent = path.join(root, 'drive');
    const again = folderAnswers(path.join(root, 'drive', 'folder'), () => wanted);
    expect(await after(again, 10_000)).toBe('waits');
    wanted = false;
    expect(await after(again, 6000)).toBe(false);
  });

  it('gives a drive up that stays silent for all of that time', async () => {
    drive.silent = path.join(root, 'drive');
    const question = folderAnswers(path.join(root, 'drive', 'folder'), 20_000);
    expect(await after(question, 19_000)).toBe('waits');
    expect(await after(question, 5000)).toBe(false);
  });
});
