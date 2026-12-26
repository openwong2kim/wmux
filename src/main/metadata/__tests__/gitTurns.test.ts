import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Which git the app starts at once: reads nobody pressed for take turns, a
 * folder the person opened is read at once. git itself is stood in for, so a
 * run lasts until the test ends it.
 */
const runs = vi.hoisted(() => ({ open: [] as Array<{ args: string[]; end: () => void }>, hold: true, peak: 0 }));
vi.mock('node:child_process', async (importOriginal) => {
  const { promisify } = await import('node:util');
  const execFile = Object.assign(() => { throw new Error('not used here'); }, {
    [promisify.custom]: (_cmd: string, args: string[], { cwd }: { cwd: string }) => new Promise((resolve) => {
      // The only answer that is read here: where the repository is.
      const stdout = args.includes('--absolute-git-dir') ? `${cwd}/.git\n${cwd}/.git\n` : '';
      const run = { args, end: () => { runs.open.splice(runs.open.indexOf(run), 1); resolve({ stdout, stderr: '' }); } };
      runs.open.push(run);
      runs.peak = Math.max(runs.peak, runs.open.length);
      if (!runs.hold) setTimeout(run.end, 1);
    }),
  });
  return { ...(await importOriginal<typeof import('node:child_process')>()), execFile };
});

import { GIT_SLOTS } from '../../git/gitSlots';
import { git } from '../../git/git';
import { runWorkerGitRead } from '../../worktask/workerGit';
import { GitSyncStatusCache } from '../GitSyncStatusCache';
import { execInPaneFolder, readFilesInPaneFolder } from '../paneFolderExec';

const SOON = { timeout: 5_000 };
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-turns-')));
const folders = Array.from({ length: 12 }, (_, i) => path.join(root, `f${i}`));
for (const f of folders) fs.mkdirSync(f);
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const release = async (all: Promise<unknown>): Promise<void> => {
  runs.hold = false;
  for (const run of [...runs.open]) run.end();
  await all;
};
afterEach(() => { runs.hold = true; runs.peak = 0; });

describe('git the app starts by itself', () => {
  it('is not started for every folder at once', async () => {
    const cache = new GitSyncStatusCache();
    const all = Promise.all(folders.map((f) => cache.get(f)));
    await vi.waitFor(() => expect(runs.open).toHaveLength(GIT_SLOTS), SOON);
    await release(all);
    expect(runs.peak).toBe(GIT_SLOTS);
    expect((await all).every((sync) => sync?.dirty === 0)).toBe(true);
  });

  it('takes turns with a work gate\'s reads', async () => {
    const all = Promise.all([...folders.map((f) => runWorkerGitRead(['status'], f)), ...folders.map((f) => execInPaneFolder('git', ['status'], { cwd: f }))]);
    await vi.waitFor(() => expect(runs.open).toHaveLength(GIT_SLOTS), SOON);
    await release(all);
    expect(runs.peak).toBe(GIT_SLOTS);
  });

  it('does not hold up a folder the person opened, or a command they gave', async () => {
    const cache = new GitSyncStatusCache();
    const looks = Promise.all(folders.map((f) => cache.get(f)));
    await vi.waitFor(() => expect(runs.open).toHaveLength(GIT_SLOTS), SOON);
    const opened = Promise.all([
      readFilesInPaneFolder('git', ['diff'], { cwd: root, requested: true }),
      git(['commit', '-m', 'x'], folders[1]),
    ]);
    await vi.waitFor(() => expect(runs.open.some((r) => r.args.includes('commit'))).toBe(true), SOON);
    await vi.waitFor(() => expect(runs.open).toHaveLength(GIT_SLOTS + 2), SOON);
    await release(Promise.all([looks, opened]));
  });
});
