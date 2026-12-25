import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SILENT_DRIVE_MS } from '../../../shared/driveLanes';
import { aDriveIsSilent } from '../silentDrive';

const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
const onWindows = (yes: boolean) => Object.defineProperty(process, 'platform', { ...platform, value: yes ? 'win32' : 'darwin' });

describe('aDriveIsSilent', () => {
  /** What was asked, and the answers still owed. */
  let asked: string[];
  let owed: Array<() => void>;
  let silent: (dir: string) => boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    asked = [];
    owed = [];
    silent = () => false;
    vi.spyOn(fs.promises, 'stat').mockImplementation(((dir: string) => {
      asked.push(dir);
      if (!silent(dir)) return dir.includes('gone') ? Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })) : Promise.resolve({});
      return new Promise((resolve) => owed.push(() => resolve({})));
    }) as unknown as typeof fs.promises.stat);
  });

  afterEach(async () => {
    for (const answer of owed) answer();
    await vi.advanceTimersByTimeAsync(0);
    vi.restoreAllMocks();
    vi.useRealTimers();
    Object.defineProperty(process, 'platform', platform);
  });

  it('is so while one of the drives owes an answer, and asks that one nothing more meanwhile', async () => {
    onWindows(true);
    silent = (dir) => dir.startsWith('Z:');
    const folders = ['C:\\repo', 'Z:\\a', 'z:\\b', 'Z:\\a\\sub'];
    const first = aDriveIsSilent(folders);
    await vi.advanceTimersByTimeAsync(SILENT_DRIVE_MS);
    expect(await first).toBe(true);
    expect(asked.filter((dir) => /^z:/i.test(dir))).toHaveLength(1);
    expect(await aDriveIsSilent(folders)).toBe(true);
    expect(asked.filter((dir) => /^z:/i.test(dir))).toHaveLength(1);

    silent = () => false;
    for (const answer of owed.splice(0)) answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(await aDriveIsSilent(folders)).toBe(false);
  });

  it('is not so when every drive answers, whatever it says, or when there is no folder', async () => {
    onWindows(true);
    expect(await aDriveIsSilent(['C:\\gone', 'D:\\repo'])).toBe(false);
    expect(await aDriveIsSilent([])).toBe(false);
  });

  it('on Windows asks only drives by their letter', async () => {
    onWindows(true);
    silent = () => true;
    expect(await aDriveIsSilent(['\\\\nas\\team\\repo', '//nas/team', '\\\\wsl.localhost\\Ubuntu\\home', '\\\\?\\C:\\repo', '/home/u/app', '~\\app', 'path'])).toBe(false);
    expect(asked).toEqual([]);
  });

  it('elsewhere tells mounts apart, and leaves out what is no absolute path', async () => {
    onWindows(false);
    silent = (dir) => dir.startsWith('/Volumes/nas');
    const answer = aDriveIsSilent(['/Users/me/a', '/Users/me/b', '/Volumes/nas/repo', '//nas/team', '~/app']);
    await vi.advanceTimersByTimeAsync(SILENT_DRIVE_MS);
    expect(await answer).toBe(true);
    expect(asked.sort()).toEqual([expect.stringMatching(/^\/Users\/me\/[ab]$/), '/Volumes/nas/repo']);
  });
});
