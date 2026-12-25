import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SILENT_DRIVE_MS } from '../../../shared/driveLanes';
import { aDriveIsSilent } from '../silentDrive';

// Off Windows; its drives and links are in main/pty/__tests__/networkRepository.win32.test.ts.
const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;

describe('aDriveIsSilent', () => {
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

  const answerFor = async (...folders: string[]): Promise<boolean> => {
    const answer = aDriveIsSilent(folders);
    await vi.advanceTimersByTimeAsync(SILENT_DRIVE_MS);
    return answer;
  };

  it('is so while a mount owes an answer, which is asked nothing more meanwhile', async () => {
    silent = '/Volumes/nas';
    const folders = ['/Users/me/a', '/Volumes/nas/a', '/Volumes/nas/b', '/Volumes/nas/a/sub'];
    expect(await answerFor(...folders)).toBe(true);
    expect(await answerFor(...folders)).toBe(true);
    expect(asked.filter((dir) => dir.startsWith('/Volumes/nas'))).toEqual(['/Volumes/nas/a']);
    // No pane is on it any more.
    expect(await answerFor('/Users/me/a')).toBe(false);

    silent = null;
    for (const answer of owed.splice(0)) answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(await answerFor(...folders)).toBe(false);
  });

  it('finds a mount inside the home folder, wherever it is in the list', async () => {
    for (const folders of [['/home/me/mnt/nas/repo', '/home/me/app'], ['/home/me/app', '/home/me/mnt/nas/repo']]) {
      silent = '/home/me/mnt/nas';
      expect(await answerFor(...folders)).toBe(true);
      silent = null;
      for (const answer of owed.splice(0)) answer();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('is not so when each answers, whatever it says, or when there is no folder', async () => {
    expect(await answerFor('/Users/me/gone', '/tmp/x')).toBe(false);
    expect(await answerFor()).toBe(false);
  });

  it('leaves out what is no absolute path, or starts with two slashes', async () => {
    silent = '';
    expect(await answerFor('//nas/team', '~/app', 'path', '')).toBe(false);
    expect(asked).toEqual([]);
  });
});
