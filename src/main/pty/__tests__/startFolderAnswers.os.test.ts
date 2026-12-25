import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { deliberateSleep } from '../../../test-utils/waitFor';
import { resolvePtyCreateCwdForShell } from '../resolvePtyCwd';

const drive = vi.hoisted(() => ({ asked: [] as string[], patience: [] as number[], silent: '' }));
vi.mock('../networkRepo', () => ({
  DRIVE_PATIENCE_MS: 30_000,
  folderAnswers: async (dir: string, patienceMs: number) => {
    drive.asked.push(dir);
    drive.patience.push(patienceMs);
    if (!drive.silent || !dir.startsWith(drive.silent)) return true;
    await deliberateSleep(20, 'a drive that is waited for takes time');
    return false;
  },
}));

describe('the folder a new pane starts in, on a drive that does not answer', () => {
  let root: string;
  let near: string;
  let far: string;
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-start-folder-'));
    near = path.join(root, 'near');
    far = path.join(root, 'far', 'project');
    for (const dir of [near, far]) fs.mkdirSync(dir, { recursive: true });
  });
  afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });
  beforeEach(() => { Object.assign(drive, { asked: [], patience: [], silent: path.join(root, 'far') }); });
  /** The answer, and what was looked at directly for it. */
  const resolve = async (...args: Parameters<typeof resolvePtyCreateCwdForShell>) => {
    const stat = vi.spyOn(fs, 'statSync');
    try {
      const found = await resolvePtyCreateCwdForShell(...args);
      return { found, looks: stat.mock.calls.map(([at]) => String(at)) };
    } finally { stat.mockRestore(); }
  };

  it('is not looked at, and named as the one the pane does not get', async () => {
    const { found, looks } = await resolve(far, undefined);
    expect(found).toEqual({ incomingCwd: far, safeCwd: undefined, source: 'requested', missingCwd: far });
    expect(looks).toEqual([]);
  });

  it('gives way to the other folder of a pane that comes back', async () => {
    const { found, looks } = await resolve(undefined, { cwd: far, spawnCwd: near });
    expect(found).toEqual({ incomingCwd: near, safeCwd: near, source: 'recovery-spawnCwd' });
    expect(new Set(looks)).toEqual(new Set([near]));
  });

  it('is waited for once: both folders of a pane share the time', async () => {
    const other = path.join(root, 'far', 'other');
    const { found } = await resolve(undefined, { cwd: far, spawnCwd: other });
    expect(found).toMatchObject({ source: 'recovery-home', missingCwd: far });
    expect(drive.asked).toEqual([far, other]);
    expect(drive.patience[1]).toBeLessThan(drive.patience[0]);
  });

  it('is asked about only where it is needed', async () => {
    drive.silent = '';
    expect((await resolve(undefined, { cwd: near, spawnCwd: far })).found.safeCwd).toBe(near);
    expect(drive.asked).toEqual([near]);
    drive.asked = [];
    if (process.platform !== 'win32') return;
    // Neither opened nor asked about: a network address, and a folder inside a WSL distro.
    await resolve('\\\\server\\share', undefined);
    await resolve('/home/user', undefined, 'wsl.exe');
    expect(drive.asked).toEqual([]);
  });
});
