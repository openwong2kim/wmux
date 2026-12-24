// Throwaway: a repository on a really mapped drive (Y: = \\localhost\check), with worktrees on C: and on Y:.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GitContextWatcher, resolveRepoState } from '../gitContextWatch';
import { networkRepoRefusal } from '../networkRepo';
import { InProcessProbeReader } from '../shareReader';
import { GitSyncStatusCache } from '../../metadata/GitSyncStatusCache';
import { MetadataCollector } from '../../metadata/MetadataCollector';
import { runGit } from '../../git/siblingCollision';
import { readWorktreeGitFacts } from '../../agents/botWorkerFence';
import { leftoverGitEntry } from '../../worktask/TaskWorktreeManager';
import { forgetServers } from '../../../shared/networkServers';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const LOCAL = process.env.CHECK_LOCAL as string; // a folder on C:
const say = (text: string) => { fs.appendFileSync(path.join(LOCAL, 'report.txt'), `${text}\n`); };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=check', '-c', 'user.email=check@localhost', ...args], { encoding: 'utf8' });
const net = (...args: string[]) => {
  const t = performance.now();
  const out = execFileSync('net.exe', args, { encoding: 'utf8' });
  return { out, ms: Math.round(performance.now() - t) };
};
const onC = path.join(LOCAL, 'on-c');
const onY = 'Y:\\on-y';

describe('a repository on a mapped drive, for real', () => {
  beforeAll(() => {
    fs.mkdirSync('Y:\\repo', { recursive: true });
    git('Y:\\repo', 'init', '-q', '-b', 'main');
    fs.writeFileSync('Y:\\repo\\a.txt', 'one\n');
    git('Y:\\repo', 'add', '.');
    git('Y:\\repo', 'commit', '-q', '-m', 'first');
    git('Y:\\repo', 'worktree', 'add', '-q', '-b', 'on-c', onC);
    git('Y:\\repo', 'worktree', 'add', '-q', '-b', 'on-y', onY);
    for (const dir of [onC, onY]) fs.appendFileSync(path.join(dir, 'a.txt'), 'two\n');
    for (const n of [1, 2, 3]) { const r = net('use'); say(`net use, run ${n}: ${r.ms} ms${n === 1 ? `\n${r.out}` : ''}`); }
    for (const dir of [onC, onY]) say(`${dir}\\.git: ${fs.readFileSync(path.join(dir, '.git'), 'utf8').trim()}`);
  });
  afterAll(() => { say('done'); });

  for (const [dir, name] of [[onC, 'on-c'], [onY, 'on-y']]) {
    it(`a worktree at ${dir} is read as before`, async () => {
      forgetServers();
      const w = new GitContextWatcher(undefined, { offLoop: true, readers: () => new InProcessProbeReader(async ({ op, path: p }) => {
        try {
          if (op === 'read') return fs.readFileSync(p, 'utf8');
          if (op === 'realpath') return fs.realpathSync.native(p);
          if (op === 'open') { fs.opendirSync(p).closeSync(); return 'opened'; }
          return fs.statSync(p).isDirectory() ? 'dir' : 'file';
        } catch { return op === 'stat' ? 'missing' : null; }
      }) });
      const events: Array<{ branch: string | null }> = [];
      w.on('git', (e) => events.push(e));
      const t = performance.now();
      w.update('p', dir);
      await vi.waitFor(() => { if (!events.length) throw new Error('nothing yet'); }, { timeout: 10_000 });
      say(`${dir}: the watcher said ${JSON.stringify(events)} after ${Math.round(performance.now() - t)} ms`);
      w.dispose();
      expect(events[0]).toMatchObject({ branch: name, isWorktree: true });
      expect(resolveRepoState(dir).repo).toMatchObject({ isWorktree: true });
      for (const n of [1, 2, 3]) {
        const t1 = performance.now();
        expect(await networkRepoRefusal(dir)).toBeNull();
        say(`${dir}: look ${n} took ${(performance.now() - t1).toFixed(1)} ms`);
      }
      expect(await new MetadataCollector().getGitBranch(dir)).toBe(name);
      expect(await new GitSyncStatusCache().get(dir)).toMatchObject({ dirty: 1 });
      expect(await runGit(['rev-parse', 'HEAD'], dir)).toMatchObject({ code: 0, failed: false });
      expect(await leftoverGitEntry(dir)).toMatch(/live checkout/);
      // A bot's launch, first thing after the start of the app.
      forgetServers();
      const t2 = performance.now();
      expect(readWorktreeGitFacts(dir)).toMatchObject({ ownBranch: name, isLinkedWorktree: true });
      say(`${dir}: a bot's launch read it in ${Math.round(performance.now() - t2)} ms`);
    });
  }

  it('how long a look takes', async () => {
    const quantiles = (times: number[]) => {
      const t = [...times].sort((a, b) => a - b);
      return `median ${t[Math.floor(t.length / 2)].toFixed(2)} ms, slowest ${t[t.length - 1].toFixed(2)} ms`;
    };
    // Five levels deep, the repository at the second: look, repo, a, b, c.
    for (const drive of ['C:\\', 'Y:\\']) {
      const repo = path.join(drive, 'look', 'repo');
      const folders = Array.from({ length: 40 }, (_, i) => path.join(repo, 'a', 'b', i ? `c${i}` : 'c'));
      for (const dir of folders) fs.mkdirSync(dir, { recursive: true });
      git(repo, 'init', '-q', '-b', 'main');
      const one = async (dir: string) => {
        const t = performance.now();
        expect(await networkRepoRefusal(dir)).toBeNull();
        return performance.now() - t;
      };
      const first = await one(folders[0]);
      const alone: number[] = [];
      for (let n = 0; n < 200; n++) alone.push(await one(folders[0]));
      say(`${folders[0]}: the first look ${first.toFixed(2)} ms, then 200 one after another: ${quantiles(alone)}`);
      for (const round of [1, 2, 3]) {
        const t = performance.now();
        const each = await Promise.all(folders.map(one));
        say(`${drive} forty at once, round ${round}: all after ${(performance.now() - t).toFixed(1)} ms, each ${quantiles(each)}`);
      }
      const started: number[] = [];
      for (let n = 0; n < 20; n++) { const t = performance.now(); git(folders[0], 'rev-parse', '--git-dir'); started.push(performance.now() - t); }
      say(`${drive} for comparison, a git that only finds the repository: ${quantiles(started)}`);
    }
  });

  it('without the drive the worktree on C: shows nothing, and one behind a link to the share still does', async () => {
    const link = path.join(LOCAL, 'link');
    fs.symlinkSync('\\\\localhost\\check', link, 'dir');
    say(net('use', 'Y:', '/delete', '/y').out.trim());
    forgetServers();
    expect(await networkRepoRefusal(path.join(link, 'on-y'))).toBeNull();
    expect(resolveRepoState(path.join(link, 'on-y')).repo).toMatchObject({ isWorktree: true });
    expect(await networkRepoRefusal(onC)).toBe('network');
    expect(resolveRepoState(onC)).toMatchObject({ repo: null, refused: true });
    expect(await new MetadataCollector().getGitBranch(onC)).toBeUndefined();
    expect(await new GitSyncStatusCache().get(onC)).toBeNull();
    expect(() => readWorktreeGitFacts(onC)).toThrow(/no drive is known for/);
  });
});
