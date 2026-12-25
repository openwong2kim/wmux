import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deliberateSleep } from '../../../test-utils/waitFor';
import { ProjectConfigStore } from '../ProjectConfigStore';

// The window asks for the project file whenever a workspace goes to another
// folder, and for every workspace when the app starts.
const drive = vi.hoisted(() => ({ asked: [] as string[], looks: [] as string[], answers: Promise.resolve(true) }));
vi.mock('../../pty/networkRepo', () => ({
  DRIVE_PATIENCE_MS: 30_000,
  folderAnswers: (dir: string) => { drive.asked.push(dir); return drive.answers; },
}));
// A direct look, on the thread that everything else needs.
vi.mock('fs', async (original) => {
  const real = await original<typeof import('fs')>();
  return { ...real, statSync: ((at: fs.PathLike, options?: fs.StatSyncOptions) => { drive.looks.push(String(at)); return real.statSync(at, options); }) as typeof real.statSync };
});

describe('the project file of a folder on a network drive', () => {
  let folder: string;
  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-project-drive-'));
    fs.writeFileSync(path.join(folder, 'wmux.json'), JSON.stringify({ version: 1, commands: [{ id: 'dev', title: 'Dev', command: 'npm run dev' }] }));
    Object.assign(drive, { asked: [], looks: [] });
  });
  afterEach(() => { fs.rmSync(folder, { recursive: true, force: true }); });
  const read = () => new ProjectConfigStore(path.join(folder, 'trust.json')).getState(folder);

  it('is not looked for where the drive does not answer', async () => {
    drive.answers = Promise.resolve(false);
    // Not "there is none": who asks may take a missing one as nothing to run, or to approve.
    await expect(read()).rejects.toThrow('The drive of this folder does not answer.');
    expect(drive).toMatchObject({ asked: [folder], looks: [] });
  });

  it('is looked for once the drive has answered, and not before', async () => {
    let answer: (is: boolean) => void = () => undefined;
    drive.answers = new Promise((r) => { answer = r; });
    const reading = read();
    await deliberateSleep(20, 'nothing is looked at while the drive has not answered');
    expect(drive.looks).toEqual([]);
    answer(true);
    expect(await reading).toMatchObject({ found: true, trust: 'untrusted' });
    expect(drive.looks[0]).toBe(folder);
  });
});
