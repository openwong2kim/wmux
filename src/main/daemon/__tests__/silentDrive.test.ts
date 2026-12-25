import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SILENT_DRIVE_MS } from '../../../shared/driveLanes';
import { silentDriveOf } from '../silentDrive';

// Off Windows; its drives and links are tested beside networkRepo.ts, which reads the links.
const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;

describe('silentDriveOf', () => {
  /** What was asked, and the answers still owed. */
  let asked: string[];
  let owed: Array<() => void>;
  /** The mount that does not answer. */
  let silent: string | null;

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    asked = [];
    owed = [];
    silent = null;
    vi.spyOn(fs.promises, 'stat').mockImplementation(((dir: string) => {
      asked.push(dir);
      if (silent !== null && dir.startsWith(silent)) return new Promise((resolve) => owed.push(() => resolve({})));
      return dir.includes('gone') ? Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })) : Promise.resolve({});
    }) as unknown as typeof fs.promises.stat);
  });

  afterEach(async () => {
    for (const answer of owed) answer();
    await vi.advanceTimersByTimeAsync(0);
    vi.restoreAllMocks();
    vi.useRealTimers();
    Object.defineProperty(process, 'platform', platform);
  });

  const answerFor = async (...folders: string[]): Promise<string | null> => {
    const answer = silentDriveOf(folders);
    await vi.advanceTimersByTimeAsync(SILENT_DRIVE_MS);
    return answer;
  };

  it('names a mount while it owes an answer, and asks it nothing more meanwhile', async () => {
    silent = '/Volumes/nas';
    const folders = ['/Users/me/a', '/Volumes/nas/a', '/Volumes/nas/b', '/Volumes/nas/a/sub'];
    expect(await answerFor(...folders)).toBe('/Volumes/nas');
    expect(await answerFor(...folders)).toBe('/Volumes/nas');
    expect(asked.filter((dir) => dir.startsWith('/Volumes/nas'))).toEqual(['/Volumes/nas/a']);
    // No pane is on it any more.
    expect(await answerFor('/Users/me/a')).toBeNull();

    silent = null;
    for (const answer of owed.splice(0)) answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(await answerFor(...folders)).toBeNull();
  });

  it('finds a mount inside the home folder, wherever it is in the list, and names the folder on it', async () => {
    for (const folders of [['/home/me/mnt/nas/repo', '/home/me/app'], ['/home/me/app', '/home/me/mnt/nas/repo']]) {
      silent = '/home/me/mnt/nas';
      expect(await answerFor(...folders)).toBe('/home/me/mnt/nas/repo');
      silent = null;
      for (const answer of owed.splice(0)) answer();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('names none on a drive that answers one question after the other, slowly, and takes no longer than a look may', async () => {
    vi.mocked(fs.promises.stat).mockImplementation((() => new Promise((resolve) => setTimeout(resolve, SILENT_DRIVE_MS / 2, {}))) as unknown as typeof fs.promises.stat);
    const answered: unknown[] = [];
    void silentDriveOf(Array.from({ length: 20 }, (_, i) => `/Volumes/slow/${i}`)).then((is) => { answered.push(is); });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(answered).toEqual([null]);
    await vi.advanceTimersByTimeAsync(20 * SILENT_DRIVE_MS);
  });

  it('names one that is silent beside a slow one', async () => {
    vi.mocked(fs.promises.stat).mockImplementation(((dir: string) => (dir.startsWith('/Volumes/nas')
      ? new Promise((resolve) => owed.push(() => resolve({}))) : new Promise((resolve) => setTimeout(resolve, SILENT_DRIVE_MS / 2, {})))) as unknown as typeof fs.promises.stat);
    const answered: unknown[] = [];
    void silentDriveOf([...Array.from({ length: 20 }, (_, i) => `/Volumes/slow/${i}`), '/Volumes/nas/a']).then((is) => { answered.push(is); });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(answered).toEqual(['/Volumes/nas']);
    await vi.advanceTimersByTimeAsync(20 * SILENT_DRIVE_MS);
  });

  it('names the first of several', async () => {
    silent = '/';
    expect(await answerFor('/mnt/b/x', '/Volumes/a/y')).toBe('/mnt/b');
  });

  it('names none when each answers, whatever it says, or when there is no folder', async () => {
    expect(await answerFor('/Users/me/gone', '/tmp/x')).toBeNull();
    expect(await answerFor()).toBeNull();
  });

  it('leaves out what is no absolute path, or starts with two slashes', async () => {
    silent = '';
    expect(await answerFor('//nas/team', '~/app', 'path', '')).toBeNull();
    expect(asked).toEqual([]);
  });
});
