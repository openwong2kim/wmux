import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Which git the app starts at once: reads nobody pressed for take turns, a
 * folder the person opened is read at once. git itself is stood in for, so a
 * run lasts until the test ends it.
 */
const runs = vi.hoisted(() => ({ open: [] as Array<{ args: string[]; cwd: string; end: () => void }>, hold: true, peak: 0 }));
vi.mock('node:child_process', async (importOriginal) => {
  const { promisify } = await import('node:util');
  const execFile = Object.assign(() => { throw new Error('not used here'); }, {
    [promisify.custom]: (_cmd: string, args: string[], { cwd }: { cwd: string }) => new Promise((resolve) => {
      // The only answer that is read here: where the repository is.
      const stdout = args.includes('--absolute-git-dir') ? `${cwd}/.git\n${cwd}/.git\n` : '';
      const run = { args, cwd, end: () => { runs.open.splice(runs.open.indexOf(run), 1); resolve({ stdout, stderr: '' }); } };
      runs.open.push(run);
      runs.peak = Math.max(runs.peak, runs.open.length);
      if (!runs.hold) setTimeout(run.end, 1);
    }),
  });
  return { ...(await importOriginal<typeof import('node:child_process')>()), execFile };
});

/** Why a folder's repository is not read; null asks as always. */
const refusal = vi.hoisted(() => ({ of: null as 'network' | null }));
vi.mock('../../pty/networkRepo', async (original) => {
  const real = await original<typeof import('../../pty/networkRepo')>();
  return { ...real, networkRepoRefusal: async (dir: string) => refusal.of ?? real.networkRepoRefusal(dir) };
});

import { ShipActions } from '../../git/shipActions';
import { GIT_SLOTS } from '../../git/gitSlots';
import { git } from '../../git/git';
import { runWorkerGitRead } from '../../worktask/workerGit';
import { GitSyncStatusCache } from '../GitSyncStatusCache';
import { NETWORK_REPO, execInPaneFolder, readFilesInPaneFolder } from '../paneFolderExec';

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
afterEach(() => { runs.hold = true; runs.peak = 0; refusal.of = null; });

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

  it('does not hold up the look before a commit, a push or a pull request; the page looking again by itself waits', async () => {
    const looks = Promise.all(folders.slice(1).map((f) => execInPaneFolder('git', ['status'], { cwd: f })));
    await vi.waitFor(() => expect(runs.open).toHaveLength(GIT_SLOTS), SOON);
    const ship = new ShipActions(undefined, async () => null);
    // Asked for first, by the same steps: when the pressed one runs, this one would too.
    const byItself = ship.status(folders[0], false, false);
    const pressed = ship.status(root);
    await vi.waitFor(() => expect(runs.open.some((r) => r.cwd === root)).toBe(true), SOON);
    expect(runs.open.some((r) => r.cwd === folders[0])).toBe(false);
    expect(runs.open).toHaveLength(GIT_SLOTS + 1);
    await release(Promise.all([looks, byItself, pressed]));
    expect([(await byItself).ok, (await pressed).ok]).toEqual([true, true]);
  });

  it('is not started at a network address that is not read, also when someone waits for it', async () => {
    refusal.of = 'network';
    for (const read of [execInPaneFolder, readFilesInPaneFolder]) await expect(read('git', ['status'], { cwd: root, asked: true })).rejects.toMatchObject({ code: NETWORK_REPO });
    expect(await new ShipActions(undefined, async () => null).status(root)).toMatchObject({ ok: false });
    expect(runs.peak).toBe(0);
  });
});
