import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GitContextWatcher,
  parseHead,
  resolveRepo,
  resolveRepoState,
  readGitContext,
  REMOTE_POLL_MS,
  REMOTE_RESOLVE_TIMEOUT_MS,
  REMOTE_POLL_DEADLINE_MS,
  REMOTE_POLL_MAX_MS,
  UNC_READER,
  offLoopReadersFor,
  leavesLocalDiskAt,
  type LinkFs,
  type Probe,
  type ProbeAnswer,
  type ProbeIo,
  type GitWatchFactory,
  type GitWatchListener,
} from '../gitContextWatch';
import { ChildProbeReader, InProcessProbeReader, SHARE_READER_SOURCE, type ProbeReader } from '../shareReader';
import { watchTarget } from '../../../shared/watchTarget';
import { shortPathOf } from '../../../test-utils/shortPath';

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-gitwatch-'));
}

function initFakeRepo(root: string, branch = 'main'): void {
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);
}

const tmpDirs: string[] = [];
const watchers: GitContextWatcher[] = [];

function tmp(): string {
  const dir = mkTmpDir();
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const w of watchers.splice(0)) w.dispose();
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* win32 lock */ }
  }
});

/** One armed watch recorded by the fake factory. */
interface ArmedWatch {
  target: string;
  listener: GitWatchListener;
  closed: boolean;
}

/**
 * Fake `fs.watch` so the watcher's own logic (filename filter, debounce,
 * re-resolve, teardown) is asserted without waiting on real FSEvents/inotify
 * delivery — which is what made these tests flaky on loaded CI runners.
 */
function fakeWatchFactory(): { arms: ArmedWatch[]; factory: GitWatchFactory; last(): ArmedWatch } {
  const arms: ArmedWatch[] = [];
  const factory: GitWatchFactory = (target, listener) => {
    const rec: ArmedWatch = { target, listener, closed: false };
    arms.push(rec);
    return {
      close() { rec.closed = true; },
      on() { return this; },
    };
  };
  return { arms, factory, last: () => arms[arms.length - 1] };
}

describe('parseHead', () => {
  it('parses a branch ref', () => {
    expect(parseHead('ref: refs/heads/main\n')).toBe('main');
  });

  it('parses a branch ref with slashes', () => {
    expect(parseHead('ref: refs/heads/feat/x1-sidebar\n')).toBe('feat/x1-sidebar');
  });

  it('returns the short SHA for a detached HEAD', () => {
    expect(parseHead('0123456789abcdef0123456789abcdef01234567\n')).toBe('01234567');
  });

  it('returns null for garbage', () => {
    expect(parseHead('')).toBeNull();
    expect(parseHead('not a head')).toBeNull();
  });
});

describe('resolveRepo', () => {
  it('resolves a .git directory at the cwd', () => {
    const root = tmp();
    initFakeRepo(root);
    const repo = resolveRepo(root);
    expect(repo).not.toBeNull();
    expect(repo!.isWorktree).toBe(false);
    expect(repo!.gitDir).toBe(path.join(root, '.git'));
  });

  it('walks up from a nested cwd', () => {
    const root = tmp();
    initFakeRepo(root, 'dev');
    const nested = path.join(root, 'a', 'b', 'c');
    fs.mkdirSync(nested, { recursive: true });
    const repo = resolveRepo(nested);
    expect(repo?.gitDir).toBe(path.join(root, '.git'));
    expect(readGitContext(repo!)).toEqual({ branch: 'dev', isWorktree: false });
  });

  it('resolves a linked-worktree .git file with gitdir indirection', () => {
    const main = tmp();
    initFakeRepo(main);
    const wtGitDir = path.join(main, '.git', 'worktrees', 'wt1');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/feature-x\n');

    const wt = tmp();
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGitDir}\n`);

    const repo = resolveRepo(wt);
    expect(repo).not.toBeNull();
    expect(repo!.isWorktree).toBe(true);
    expect(readGitContext(repo!)).toEqual({ branch: 'feature-x', isWorktree: true });
  });

  it('maps a POSIX gitdir (a worktree made by git inside WSL) through the mapper (#2407)', () => {
    const main = tmp();
    initFakeRepo(main);
    const wtGitDir = path.join(main, '.git', 'worktrees', 'wt1');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/feature-x\n');
    const wt = tmp();
    fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /home/me/repo/.git/worktrees/wt1\n');
    const seen: string[] = [];
    const map = (gitdir: string) => {
      seen.push(gitdir);
      return gitdir.replace('/home/me/repo', main);
    };

    const { repo } = resolveRepoState(wt, map);
    expect(seen).toEqual(['/home/me/repo/.git/worktrees/wt1']);
    expect(repo).toEqual({ gitDir: path.resolve(wtGitDir), isWorktree: true });
    expect(readGitContext(repo!)).toEqual({ branch: 'feature-x', isWorktree: true });
  });

  it('never hands a relative gitdir to the mapper', () => {
    const main = tmp();
    initFakeRepo(main);
    const wtGitDir = path.join(main, '.git', 'worktrees', 'wt1');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/rel\n');
    const wt = tmp();
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.relative(wt, wtGitDir)}\n`);
    const map = vi.fn((gitdir: string) => gitdir);
    expect(resolveRepoState(wt, map).repo?.gitDir).toBe(path.resolve(wtGitDir));
    expect(map).not.toHaveBeenCalled();
  });

  // #2407: a worktree added by Linux git on a Windows drive records its gitdir
  // as the WSL path of the host folder.
  it.runIf(process.platform === 'win32')('resolves a gitdir written as a WSL drive-mount path', () => {
    const main = tmp();
    initFakeRepo(main);
    const wtGitDir = path.join(main, '.git', 'worktrees', 'wt2');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/feature-wsl\n');
    // `C:\Users\me\x` → `/mnt/c/Users/me/x`
    const asWsl = '/mnt/' + wtGitDir[0].toLowerCase() + wtGitDir.slice(2).replace(/\\/g, '/');

    const wt = tmp();
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${asWsl}\n`);

    const repo = resolveRepo(wt);
    expect(repo?.gitDir.toLowerCase()).toBe(wtGitDir.toLowerCase());
    expect(readGitContext(repo!)).toEqual({ branch: 'feature-wsl', isWorktree: true });
  });

  it('returns null outside any repository', () => {
    // os.tmpdir() itself could theoretically sit in a repo on a dev box; a
    // fresh nested dir without .git anywhere within MAX_WALK_UP of the drive
    // root is still the realistic non-repo case.
    const root = tmp();
    const repo = resolveRepo(path.join(root));
    // The tmp dir's ancestors shouldn't contain .git; tolerate either null
    // or a repo ABOVE tmp (CI sandbox edge) by asserting it's not inside root.
    if (repo) {
      expect(repo.gitDir.startsWith(root)).toBe(false);
    } else {
      expect(repo).toBeNull();
    }
  });
});

describe('GitContextWatcher', () => {
  /** The watcher's internal REREAD_DEBOUNCE_MS. */
  const DEBOUNCE_MS = 50;

  let fake: ReturnType<typeof fakeWatchFactory>;
  let events: Array<{ sessionId: string; branch: string | null; isWorktree: boolean; absent?: true }>;

  /** Build a watcher wired to the fake factory, with events collected. */
  function makeWatcher(): GitContextWatcher {
    const w = new GitContextWatcher(fake.factory);
    watchers.push(w);
    w.on('git', (e) => events.push(e));
    return w;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    fake = fakeWatchFactory();
    events = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('emits the initial branch on update()', () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    const watcher = makeWatcher();
    watcher.update('s1', root);
    expect(events).toEqual([{ sessionId: 's1', branch: 'main', isWorktree: false }]);
  });

  it('arms the watch on the git dir before the first read', () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    makeWatcher().update('s1', root);
    expect(fake.arms).toHaveLength(1);
    expect(fake.last().target).toBe(watchTarget(path.join(root, '.git')));
  });

  it.runIf(process.platform === 'win32')('arms on the long spelling when the cwd is an 8.3 short path (#984)', (ctx) => {
    // libuv 1.52 garbles (or asserts on) the event filename for a directory
    // watched through a short alias, and the HEAD filter would drop it.
    const root = tmp();
    initFakeRepo(root, 'main');
    const short = shortPathOf(root);
    if (!short) return ctx.skip(); // 8.3 names are off for this volume
    makeWatcher().update('s1', short);
    expect(events).toEqual([{ sessionId: 's1', branch: 'main', isWorktree: false }]);
    expect(fake.last().target).not.toContain('~');
    expect(fake.last().target.toLowerCase()).toBe(
      fs.realpathSync.native(path.join(root, '.git')).toLowerCase(),
    );
  });

  it('emits again when HEAD changes (branch switch)', () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    const watcher = makeWatcher();
    watcher.update('s1', root);
    expect(events).toHaveLength(1);

    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/feature-y\n');
    fake.last().listener('change', 'HEAD');
    // Nothing before the debounce elapses…
    vi.advanceTimersByTime(DEBOUNCE_MS - 1);
    expect(events).toHaveLength(1);
    // …and exactly one re-emit after it.
    vi.advanceTimersByTime(1);
    expect(events).toHaveLength(2);
    expect(events[1].branch).toBe('feature-y');
  });

  it('coalesces a burst of HEAD events into a single re-emit', () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    const watcher = makeWatcher();
    watcher.update('s1', root);

    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/feature-y\n');
    for (let i = 0; i < 5; i++) {
      fake.last().listener('change', 'HEAD');
      vi.advanceTimersByTime(10); // each event restarts the debounce
    }
    expect(events).toHaveLength(1);
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(events).toHaveLength(2);
    expect(events[1].branch).toBe('feature-y');
  });

  it('reacts to HEAD.lock (the rename git uses) and ignores unrelated files', () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    const watcher = makeWatcher();
    watcher.update('s1', root);

    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/locked\n');
    for (const name of ['config', 'index', 'refs', 'ORIG_HEAD', 'HEADER']) {
      fake.last().listener('change', name);
    }
    vi.advanceTimersByTime(DEBOUNCE_MS * 2);
    expect(events).toHaveLength(1); // filtered out — no re-read scheduled

    fake.last().listener('rename', 'HEAD.lock');
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(events).toHaveLength(2);
    expect(events[1].branch).toBe('locked');
  });

  it('does not re-emit an unchanged value when HEAD is rewritten identically', () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    const watcher = makeWatcher();
    watcher.update('s1', root);

    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fake.last().listener('change', 'HEAD');
    vi.advanceTimersByTime(DEBOUNCE_MS * 2);
    expect(events).toHaveLength(1);
  });

  it('does not re-emit an unchanged value on a repeated update()', () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    const watcher = makeWatcher();
    watcher.update('s1', root);
    watcher.update('s1', root);
    watcher.update('s1', path.join(root)); // identical cwd
    vi.advanceTimersByTime(DEBOUNCE_MS * 4);
    expect(events).toHaveLength(1);
  });

  it('emits branch null when leaving a repo for a non-repo cwd', () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    const plain = tmp();
    const watcher = makeWatcher();
    watcher.update('s1', root);
    watcher.update('s1', plain);
    expect(events).toHaveLength(2);
    expect(events[1].branch).toBeNull();
    expect(events[1].isWorktree).toBe(false);
    expect(events[1].absent).toBe(true);
  });

  it('repo → non-repo → repo: known absent only while outside a repo', () => {
    const a = tmp();
    initFakeRepo(a, 'main');
    const plain = tmp();
    const b = tmp();
    initFakeRepo(b, 'feat');
    const watcher = makeWatcher();
    watcher.update('s1', a);
    watcher.update('s1', plain);
    watcher.update('s1', b);
    expect(events).toEqual([
      { sessionId: 's1', branch: 'main', isWorktree: false },
      { sessionId: 's1', branch: null, isWorktree: false, absent: true },
      { sessionId: 's1', branch: 'feat', isWorktree: false },
    ]);
  });

  it('an unreadable HEAD inside a repo is unknown, not absent', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, '.git')); // no HEAD file
    makeWatcher().update('s1', root);
    expect(events).toEqual([{ sessionId: 's1', branch: null, isWorktree: false }]);
  });

  it('outside a repo with no live watch, "no branch" is unknown', () => {
    const w = new GitContextWatcher(() => { throw new Error('EPERM'); });
    watchers.push(w);
    w.on('git', (e) => events.push(e));
    w.update('s1', tmp());
    expect(events).toEqual([{ sessionId: 's1', branch: null, isWorktree: false }]);
  });

  it('a non-repo watch that errors turns known absent back into unknown', () => {
    let onError: (() => void) | undefined;
    const w = new GitContextWatcher(() => ({
      close() { /* nothing armed */ },
      on(_event: 'error', listener: () => void) { onError = listener; return this; },
    }));
    watchers.push(w);
    w.on('git', (e) => events.push(e));
    w.update('s1', tmp());
    expect(events.at(-1)?.absent).toBe(true);
    onError?.();
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({ sessionId: 's1', branch: null, isWorktree: false });
  });

  it('resync() re-emits every session\'s current answer, unchanged or not', () => {
    const repo = tmp();
    initFakeRepo(repo, 'main');
    const plain = tmp();
    const watcher = makeWatcher();
    watcher.update('s1', repo);
    watcher.update('s2', plain);
    expect(events).toHaveLength(2);
    watcher.resync();
    expect(events.slice(2)).toEqual([
      { sessionId: 's1', branch: 'main', isWorktree: false },
      { sessionId: 's2', branch: null, isWorktree: false, absent: true },
    ]);
  });

  it('a walk that gives up before the root is unknown, not absent', () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    // 30 levels below the repo: past the 24-level walk limit.
    const deep = path.join(root, ...Array.from({ length: 30 }, (_, i) => `d${i}`));
    fs.mkdirSync(deep, { recursive: true });
    expect(resolveRepoState(deep)).toEqual({ repo: null, conclusive: false });
    makeWatcher().update('s1', deep);
    expect(events).toEqual([{ sessionId: 's1', branch: null, isWorktree: false }]);
  });

  it('a cwd reached through a symlink into a repo is not absent', () => {
    const repo = tmp();
    initFakeRepo(repo, 'main');
    const src = path.join(repo, 'src');
    fs.mkdirSync(src);
    const alias = path.join(tmp(), 'alias');
    try {
      fs.symlinkSync(src, alias, 'junction');
    } catch {
      return; // no symlink permission (Windows without developer mode)
    }
    const state = resolveRepoState(alias);
    expect(state.repo?.gitDir).toBe(path.join(fs.realpathSync.native(repo), '.git'));
    makeWatcher().update('s1', alias);
    expect(events).toEqual([{ sessionId: 's1', branch: 'main', isWorktree: false }]);
  });

  it('a bare repository (no .git, HEAD at the top) is unknown, not absent', () => {
    const bare = tmp();
    fs.writeFileSync(path.join(bare, 'HEAD'), 'ref: refs/heads/main\n');
    fs.mkdirSync(path.join(bare, 'objects'));
    fs.mkdirSync(path.join(bare, 'refs'));
    const sub = path.join(bare, 'objects');
    expect(resolveRepoState(bare).conclusive).toBe(false);
    expect(resolveRepoState(sub).conclusive).toBe(false);
    makeWatcher().update('s1', bare);
    expect(events).toEqual([{ sessionId: 's1', branch: null, isWorktree: false }]);
  });

  it('a bare clone into a watched non-repo cwd drops the known absent', () => {
    const root = tmp();
    const watcher = makeWatcher();
    watcher.update('s1', root);
    expect(events.at(-1)?.absent).toBe(true);
    fs.writeFileSync(path.join(root, 'HEAD'), 'ref: refs/heads/main\n');
    fake.last().listener('rename', 'HEAD');
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: null, isWorktree: false });
  });

  it('a .git created while the cwd watch is being armed is not missed as absent', () => {
    const root = tmp();
    const w = new GitContextWatcher((target, listener) => {
      initFakeRepo(root, 'raced'); // appears before the watch is live
      return fake.factory(target, listener);
    });
    watchers.push(w);
    w.on('git', (e) => events.push(e));
    w.update('s1', root);
    expect(events).toEqual([{ sessionId: 's1', branch: null, isWorktree: false }]);
  });

  it('a non-repo cwd that cannot be resolved to a real path is unknown', () => {
    const gone = path.join(tmp(), 'gone');
    expect(resolveRepoState(gone)).toEqual({ repo: null, conclusive: false });
  });

  it('a .git file without a gitdir line is unknown, not absent', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, '.git'), 'garbage\n');
    makeWatcher().update('s1', root);
    expect(events).toEqual([{ sessionId: 's1', branch: null, isWorktree: false }]);
  });

  it('resync() resolves a non-repo session again (an ancestor git init)', () => {
    const parent = tmp();
    const sub = path.join(parent, 'sub');
    fs.mkdirSync(sub);
    const watcher = makeWatcher();
    watcher.update('s1', sub);
    expect(events.at(-1)?.absent).toBe(true);
    initFakeRepo(parent, 'late');
    watcher.resync();
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: 'late', isWorktree: false });
    expect(events).toHaveLength(2);
  });

  it('picks up a git init in a previously non-repo cwd without polling', () => {
    const root = tmp();
    const watcher = makeWatcher();
    watcher.update('s1', root);
    // Outside a repo the watch arms on the cwd itself.
    expect(fake.last().target).toBe(watchTarget(root));
    const nonRepoWatch = fake.last();

    // Unrelated files in the cwd must not trigger a re-resolve.
    nonRepoWatch.listener('rename', 'scratch.txt');
    vi.advanceTimersByTime(DEBOUNCE_MS * 2);
    expect(fake.arms).toHaveLength(1);

    initFakeRepo(root, 'fresh');
    nonRepoWatch.listener('rename', '.git');
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(events.at(-1)?.branch).toBe('fresh');
    // Re-armed on the freshly resolved git dir; the old watch was closed.
    expect(nonRepoWatch.closed).toBe(true);
    expect(fake.last().target).toBe(watchTarget(path.join(root, '.git')));
  });

  it('a re-resolve after git worktree add keeps the session\'s gitdir mapper (#2407)', () => {
    const main = tmp();
    initFakeRepo(main);
    const wtGitDir = path.join(main, '.git', 'worktrees', 'wt1');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/linked\n');
    const wt = tmp();
    const watcher = makeWatcher();
    watcher.update('s1', wt, (gitdir) => gitdir.replace('/home/me/repo', main));
    expect(events.at(-1)?.absent).toBe(true);

    fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /home/me/repo/.git/worktrees/wt1\n');
    fake.last().listener('rename', '.git');
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: 'linked', isWorktree: true });
  });

  it('remove() closes the watch and clears a pending debounce', () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    const watcher = makeWatcher();
    watcher.update('s1', root);
    expect(watcher.size).toBe(1);

    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/never-seen\n');
    fake.last().listener('change', 'HEAD');
    watcher.remove('s1');

    vi.advanceTimersByTime(DEBOUNCE_MS * 4);
    expect(watcher.size).toBe(0);
    expect(fake.last().closed).toBe(true);
    expect(events).toHaveLength(1); // the pending re-read never fired
  });

  it('dispose() closes every session watch and clears pending debounces', () => {
    const a = tmp();
    const b = tmp();
    initFakeRepo(a, 'main');
    initFakeRepo(b, 'dev');
    const watcher = makeWatcher();
    watcher.update('s1', a);
    watcher.update('s2', b);
    expect(events).toHaveLength(2);

    for (const arm of fake.arms) arm.listener('change', 'HEAD');
    watcher.dispose();
    vi.advanceTimersByTime(DEBOUNCE_MS * 4);
    expect(watcher.size).toBe(0);
    expect(fake.arms.every((a2) => a2.closed)).toBe(true);
    expect(events).toHaveLength(2);
  });
});

describe('GitContextWatcher on a WSL share (#2407)', () => {
  /** Answers probes from the local fs, as the real ProbeIo would over 9P. */
  const localIo: ProbeIo = async ({ op, path: p }) => {
    try {
      if (op === 'read') return fs.readFileSync(p, 'utf8');
      if (op === 'realpath') return fs.realpathSync.native(p);
      const st = fs.statSync(p);
      return st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
    } catch (err) {
      if (op !== 'stat') return null;
      const code = (err as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'error';
    }
  };

  /** A ProbeIo that can be held, like a distro that is booting or wedged. */
  function holdableIo() {
    const waiting: Array<() => void> = [];
    let held = false;
    let probes = 0;
    const io: ProbeIo = (probe) => {
      probes++;
      if (!held) return localIo(probe);
      return new Promise((resolve) => waiting.push(() => resolve(localIo(probe))));
    };
    return {
      io,
      get probes() { return probes; },
      hold() { held = true; },
      release() { held = false; for (const run of waiting.splice(0)) run(); },
    };
  }

  /** Let every queued probe (a few dozen awaits per walk) settle. */
  async function settle(): Promise<void> {
    for (let i = 0; i < 500; i++) await Promise.resolve();
  }

  let fake: ReturnType<typeof fakeWatchFactory>;
  let events: Array<{ sessionId: string; branch: string | null; isWorktree: boolean; absent?: true }>;

  function makeRemoteWatcher(io: ProbeIo = localIo): GitContextWatcher {
    // Every cwd takes the WSL-share path; tmp dirs stand in for `\\wsl$\…`.
    const w = new GitContextWatcher(fake.factory, { isRemote: () => true, io });
    watchers.push(w);
    w.on('git', (e) => events.push(e));
    return w;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    fake = fakeWatchFactory();
    events = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves off the event loop and never arms fs.watch', async () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    makeRemoteWatcher().update('s1', root);
    expect(events).toEqual([]);
    await settle();
    expect(events).toEqual([{ sessionId: 's1', branch: 'main', isWorktree: false }]);
    expect(fake.arms).toHaveLength(0);
  });

  it('takes the WSL-share path only for a WSL share by default', () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    const w = new GitContextWatcher(fake.factory);
    watchers.push(w);
    w.on('git', (e) => events.push(e));
    w.update('s1', root);
    expect(events).toEqual([{ sessionId: 's1', branch: 'main', isWorktree: false }]);
    expect(fake.arms).toHaveLength(1);
  });

  it('polls HEAD and emits a branch switch without a cd', async () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    makeRemoteWatcher().update('s1', root);
    await settle();
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    await settle();
    expect(events).toHaveLength(1); // unchanged HEAD, no re-emit

    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/other\n');
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS - 1);
    await settle();
    expect(events).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: 'other', isWorktree: false });
  });

  it('polls a non-repo cwd for a .git appearing, and is known absent meanwhile', async () => {
    const root = tmp();
    makeRemoteWatcher().update('s1', root);
    await settle();
    expect(events).toEqual([{ sessionId: 's1', branch: null, isWorktree: false, absent: true }]);

    initFakeRepo(root, 'fresh');
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    await settle();
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: 'fresh', isWorktree: false });

    // Now polling the new repo's HEAD.
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/next\n');
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    await settle();
    expect(events.at(-1)?.branch).toBe('next');
  });

  it('stops polling once the session is removed', async () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    const io = holdableIo();
    const watcher = makeRemoteWatcher(io.io);
    watcher.update('s1', root);
    await settle();
    watcher.remove('s1');
    const before = io.probes;
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS * 4);
    await settle();
    expect(io.probes).toBe(before);
  });

  it('drops a resolve that lands after the session moved to another cwd', async () => {
    const a = tmp();
    const b = tmp();
    initFakeRepo(a, 'stale');
    initFakeRepo(b, 'fresh');
    const io = holdableIo();
    const watcher = makeRemoteWatcher(io.io);
    io.hold();
    watcher.update('s1', a);
    watcher.update('s1', b);
    io.release();
    await settle();
    expect(events).toEqual([{ sessionId: 's1', branch: 'fresh', isWorktree: false }]);
  });

  it('drops a resolve that lands after the session was removed', async () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    const io = holdableIo();
    const watcher = makeRemoteWatcher(io.io);
    io.hold();
    watcher.update('s1', root);
    watcher.remove('s1');
    io.release();
    await settle();
    expect(events).toEqual([]);
    expect(watcher.size).toBe(0);
  });

  it('a local cwd supersedes a WSL-share resolve still in flight', async () => {
    const remoteDir = tmp();
    const localDir = tmp();
    initFakeRepo(remoteDir, 'remote');
    initFakeRepo(localDir, 'local');
    const io = holdableIo();
    const w = new GitContextWatcher(fake.factory, { isRemote: (cwd) => cwd === remoteDir, io: io.io });
    watchers.push(w);
    w.on('git', (e) => events.push(e));
    io.hold();
    w.update('s1', remoteDir);
    w.update('s1', localDir);
    io.release();
    await settle();
    expect(events).toEqual([{ sessionId: 's1', branch: 'local', isWorktree: false }]);
  });

  it('reads as unknown when the share does not answer in time, then recovers on the next round', async () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    const io = holdableIo();
    const watcher = makeRemoteWatcher(io.io);
    io.hold();
    watcher.update('s1', root);
    await vi.advanceTimersByTimeAsync(REMOTE_RESOLVE_TIMEOUT_MS - 1);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual([{ sessionId: 's1', branch: null, isWorktree: false }]);

    // The stuck read failed at its deadline; its late answer is dropped, and
    // the poll walks the inconclusive cwd again.
    io.release();
    await settle();
    expect(events).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    await settle();
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: 'main', isWorktree: false });
  });

  it('a slow re-resolve of the same cwd keeps its live answer', async () => {
    const root = tmp();
    const io = holdableIo();
    const watcher = makeRemoteWatcher(io.io);
    watcher.update('s1', root);
    await settle();
    expect(events).toEqual([{ sessionId: 's1', branch: null, isWorktree: false, absent: true }]);
    io.hold();
    watcher.resync(); // re-resolves a non-repo session
    await vi.advanceTimersByTimeAsync(REMOTE_RESOLVE_TIMEOUT_MS);
    expect(events.every((e) => e.absent)).toBe(true);
    io.release();
    await settle();
    expect(events.at(-1)?.absent).toBe(true);
  });

  it('polls a host-drive worktree whose repository is on the share', async () => {
    // `/mnt/d/wt` made by git in the distro for a repo under `/home/…`: the
    // cwd is local, the HEAD it points at is not.
    const share = tmp();
    initFakeRepo(share);
    const wtGitDir = path.join(share, '.git', 'worktrees', 'wt');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/linked\n');
    const wt = tmp();
    fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /home/me/repo/.git/worktrees/wt\n');
    const w = new GitContextWatcher(fake.factory, { isRemote: (p) => p.startsWith(share), io: localIo });
    watchers.push(w);
    w.on('git', (e) => events.push(e));

    w.update('s1', wt, (gitdir) => gitdir.replace('/home/me/repo', share));
    expect(events).toEqual([]); // HEAD is not read on the event loop
    await settle();
    expect(events).toEqual([{ sessionId: 's1', branch: 'linked', isWorktree: true }]);
    expect(fake.arms).toHaveLength(0);

    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/moved\n');
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    await settle();
    expect(events.at(-1)?.branch).toBe('moved');
  });

  it('a host-drive worktree whose share HEAD does not answer reads as unknown in time', async () => {
    const share = tmp();
    initFakeRepo(share);
    const wtGitDir = path.join(share, '.git', 'worktrees', 'wt');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/linked\n');
    const before = tmp();
    initFakeRepo(before, 'previous');
    const wt = tmp();
    fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /home/me/repo/.git/worktrees/wt\n');
    const io = holdableIo();
    const w = new GitContextWatcher(fake.factory, { isRemote: (p) => p.startsWith(share), io: io.io });
    watchers.push(w);
    w.on('git', (e) => events.push(e));
    w.update('s1', before);
    expect(events.at(-1)?.branch).toBe('previous');

    io.hold();
    w.update('s1', wt, (gitdir) => gitdir.replace('/home/me/repo', share));
    await vi.advanceTimersByTimeAsync(REMOTE_RESOLVE_TIMEOUT_MS);
    expect(events.at(-1)?.branch).toBeNull(); // not 'previous'
    io.release();
    await settle();
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    await settle();
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: 'linked', isWorktree: true });
  });

  it('a move to the share cancelled by a cd back re-arms the local watch', async () => {
    const local = tmp();
    const share = tmp();
    initFakeRepo(local, 'main');
    const io = holdableIo();
    const w = new GitContextWatcher(fake.factory, { isRemote: (p) => p.startsWith(share), io: io.io });
    watchers.push(w);
    w.on('git', (e) => events.push(e));
    w.update('s1', local);
    expect(fake.arms).toHaveLength(1);

    io.hold();
    w.update('s1', share); // `cd ~` …
    w.update('s1', local); // … and straight back before it resolved
    io.release();
    await settle();
    expect(fake.arms).toHaveLength(2);
    expect(fake.last().closed).toBe(false);

    fs.writeFileSync(path.join(local, '.git', 'HEAD'), 'ref: refs/heads/after\n');
    fake.last().listener('change', 'HEAD');
    await vi.advanceTimersByTimeAsync(50);
    expect(events.at(-1)?.branch).toBe('after');
  });

  it('resync() while moving to another cwd keeps the move', async () => {
    const a = tmp();
    const b = tmp();
    initFakeRepo(b, 'dest');
    const io = holdableIo();
    const watcher = makeRemoteWatcher(io.io);
    watcher.update('s1', a);
    await settle();
    expect(events.at(-1)?.absent).toBe(true);

    io.hold();
    watcher.update('s1', b);
    watcher.resync(); // an app subscribing mid-move
    io.release();
    await settle();
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: 'dest', isWorktree: false });

    fs.writeFileSync(path.join(b, '.git', 'HEAD'), 'ref: refs/heads/dest2\n');
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    await settle();
    expect(events.at(-1)?.branch).toBe('dest2');
  });

  it('finds a .git created before the first round after an inconclusive walk', async () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, 'HEAD'), 'not a repo\n'); // makes the walk inconclusive
    makeRemoteWatcher().update('s1', root);
    await settle();
    expect(events).toEqual([{ sessionId: 's1', branch: null, isWorktree: false }]);

    initFakeRepo(root, 'early');
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    await settle();
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: 'early', isWorktree: false });
  });

  it('picks up a .git file whose gitdir line is written in place', async () => {
    const main = tmp();
    initFakeRepo(main);
    const wtGitDir = path.join(main, '.git', 'worktrees', 'wt');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/fixed\n');
    const wt = tmp();
    fs.writeFileSync(path.join(wt, '.git'), 'garbage\n');
    makeRemoteWatcher().update('s1', wt);
    await settle();
    expect(events).toEqual([{ sessionId: 's1', branch: null, isWorktree: false }]);
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS); // the first round takes its baseline
    await settle();

    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGitDir}\n`);
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    await settle();
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: 'fixed', isWorktree: true });
  });

  it('walks again after a passing error made the walk inconclusive', async () => {
    const root = tmp();
    initFakeRepo(root, 'recovered');
    const cwd = path.join(root, 'a', 'b');
    fs.mkdirSync(cwd, { recursive: true });
    let failed = false;
    const flaky: ProbeIo = (probe) => {
      // The distro answers the ancestor's `.git` with an error once.
      if (!failed && probe.op === 'stat' && probe.path === path.join(root, '.git')) { failed = true; return Promise.resolve('error'); }
      return localIo(probe);
    };
    makeRemoteWatcher(flaky).update('s1', cwd);
    await settle();
    expect(events).toEqual([{ sessionId: 's1', branch: null, isWorktree: false }]);
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    await settle();
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: 'recovered', isWorktree: false });
  });

  it('a .git found by the poll whose walk then fails is walked again, not left absent', async () => {
    const root = tmp();
    let armed = false;
    let gitStats = 0;
    const io: ProbeIo = (probe) => {
      // The poll's round sees the new `.git`; the walk it starts then misses
      // its deadline on that same `.git`.
      if (armed && probe.op === 'stat' && probe.path === path.join(root, '.git') && ++gitStats === 2) {
        armed = false;
        return Promise.reject(new Error('no answer within 5000 ms'));
      }
      return localIo(probe);
    };
    makeRemoteWatcher(io).update('s1', root);
    await settle();
    expect(events).toEqual([{ sessionId: 's1', branch: null, isWorktree: false, absent: true }]);

    initFakeRepo(root, 'fresh');
    armed = true;
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    await settle();
    expect(armed).toBe(false); // the walk ran and failed
    // No longer known absent: the app may ask git meanwhile.
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: null, isWorktree: false });
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    await settle();
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: 'fresh', isWorktree: false });
  });

  it('a worktree retargeted in place whose new HEAD does not answer still moves to the new repository', async () => {
    const a = tmp();
    const b = tmp();
    initFakeRepo(a, 'old');
    initFakeRepo(b, 'new');
    const wt = tmp();
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(a, '.git')}\n`);
    let failNewHead = true;
    const io: ProbeIo = (probe) => {
      if (failNewHead && probe.op === 'read' && probe.path === path.join(b, '.git', 'HEAD')) {
        failNewHead = false;
        return Promise.reject(new Error('no answer within 5000 ms'));
      }
      return localIo(probe);
    };
    const watcher = makeRemoteWatcher(io);
    watcher.update('s1', wt);
    await settle();
    expect(events.at(-1)?.branch).toBe('old');

    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(b, '.git')}\n`);
    watcher.update('s1', wt);
    await settle();
    expect(failNewHead).toBe(false); // the new HEAD read failed
    expect(events.at(-1)?.branch).toBeNull(); // unknown, not 'old'
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    await settle();
    expect(events.at(-1)?.branch).toBe('new');
  });

  it('backs off walking a cwd that stays inconclusive', async () => {
    const parent = tmp();
    const cwd = path.join(parent, 'bare');
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(cwd, 'HEAD'), 'not a repo\n'); // inconclusive for good
    let walks = 0;
    const counting: ProbeIo = (probe) => {
      if (probe.path === path.join(parent, '.git')) walks++; // only a walk looks above the cwd
      return localIo(probe);
    };
    makeRemoteWatcher(counting).update('s1', cwd);
    await settle();
    expect(walks).toBe(1);
    for (let round = 0; round < 15; round++) {
      await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
      await settle();
    }
    expect(walks).toBe(1 + 4); // rounds 1, 3, 7 and 15
  });

  it('a poll round the distro does not answer reads as unknown at its deadline, and queues nothing more', async () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    const io = holdableIo();
    const watcher = makeRemoteWatcher(io.io);
    watcher.update('s1', root);
    await settle();
    expect(events).toEqual([{ sessionId: 's1', branch: 'main', isWorktree: false }]);

    io.hold();
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS); // the round starts and sticks
    const stuck = io.probes;
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_DEADLINE_MS - 1);
    expect(events).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: null, isWorktree: false });

    // Backed off, and never more than one read out at a time.
    for (let step = 0; step < 8; step++) {
      await vi.advanceTimersByTimeAsync(REMOTE_POLL_MAX_MS / 4);
      expect(watcher.probesOutstanding).toBeLessThanOrEqual(1);
    }
    expect(io.probes - stuck).toBeLessThanOrEqual(5); // 10, 20, 40, 60, 60 s apart

    // Once the share answers, a round reads afresh and recovers.
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/after\n');
    io.release();
    await settle();
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MAX_MS);
    await settle();
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: 'after', isWorktree: false });
  });

  it('backs off a stuck poll, then returns to the normal interval once it answers', async () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    const io = holdableIo();
    makeRemoteWatcher(io.io).update('s1', root);
    await settle();
    io.hold();
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS + REMOTE_POLL_DEADLINE_MS);
    io.release();
    await settle();
    const before = io.probes;
    // The next round comes at twice the interval, not at the normal one.
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS * 2 - 1);
    await settle();
    expect(io.probes).toBe(before);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(io.probes).toBe(before + 1);
    // Answered: the interval is back to normal.
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    await settle();
    expect(io.probes).toBe(before + 2);
  });

  it.runIf(process.platform === 'win32')('a wedged distro does not hold up another distro\'s panes', async () => {
    // Two distros' shares, answered from memory: A never answers, B does.
    let headB = 'ref: refs/heads/b-main\n';
    const answer: ProbeIo = ({ op, path: p }) => {
      if (/^\\\\wsl\$\\A\\/i.test(p)) return new Promise(() => undefined);
      if (op === 'stat') return Promise.resolve(p === '\\\\wsl$\\B\\repo\\.git' ? 'dir' : 'missing');
      if (op === 'read') return Promise.resolve(p === '\\\\wsl$\\B\\repo\\.git\\HEAD' ? headB : null);
      return Promise.resolve(p);
    };
    const w = new GitContextWatcher(fake.factory, { io: answer });
    watchers.push(w);
    w.on('git', (e) => events.push(e));
    w.update('a', '\\\\wsl$\\A\\repo');
    w.update('b', '\\\\wsl$\\B\\repo');
    await settle();
    expect(events).toEqual([{ sessionId: 'b', branch: 'b-main', isWorktree: false }]);
    headB = 'ref: refs/heads/b-next\n';
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    await settle();
    expect(events.at(-1)).toEqual({ sessionId: 'b', branch: 'b-next', isWorktree: false });
    await vi.advanceTimersByTimeAsync(REMOTE_RESOLVE_TIMEOUT_MS);
    expect(events.filter((e) => e.sessionId === 'a')).toEqual([{ sessionId: 'a', branch: null, isWorktree: false }]);
  });

  it('1,000 cds behind a stuck probe, then remove(): one probe in flight, none after', async () => {
    const io = holdableIo();
    const watcher = makeRemoteWatcher(io.io);
    const root = tmp();
    io.hold();
    watcher.update('s1', path.join(root, 'first'));
    await settle();
    expect(io.probes).toBe(1); // the first walk's first probe, now stuck
    for (let i = 0; i < 1_000; i++) watcher.update('s1', path.join(root, `d${i}`));
    await settle();
    // The stuck read was let go; the walk took the last cwd only, and its one
    // read waits in the distro's queue behind the stuck one.
    expect(io.probes).toBe(1);
    expect(watcher.probesOutstanding).toBe(1);
    watcher.remove('s1');
    expect(watcher.probesOutstanding).toBe(0); // taken out of the queue
    io.release();
    await settle();
    expect(io.probes).toBe(1); // and never run
    expect(watcher.walksRunning).toBe(0);
    expect(events).toEqual([]);
  });

  it('removing a pane whose poll round is stuck settles that read at once', async () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    const io = holdableIo();
    const watcher = makeRemoteWatcher(io.io);
    watcher.update('s1', root);
    await settle();
    io.hold();
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    expect(watcher.probesOutstanding).toBe(1);
    watcher.remove('s1');
    expect(watcher.probesOutstanding).toBe(0);
    expect(watcher.readerShares).toEqual([]);
    io.release();
  });

  it('a hung read, then 1,000 panes created and removed: only the hung read is left', async () => {
    const io = holdableIo();
    const watcher = makeRemoteWatcher(io.io);
    const root = tmp();
    io.hold();
    watcher.update('hung', path.join(root, 'hung'));
    await settle();
    for (let i = 0; i < 1_000; i++) {
      watcher.update(`p${i}`, path.join(root, `p${i}`));
      await settle();
      watcher.remove(`p${i}`);
    }
    await settle();
    expect(watcher.probesOutstanding).toBe(1);
    expect(watcher.walksRunning).toBe(1); // the hung pane's own walk
    expect(watcher.size).toBe(0);
    watcher.remove('hung');
    await settle();
    expect(watcher.probesOutstanding).toBe(0);
    expect(watcher.walksRunning).toBe(0);
    io.release();
    await settle();
    expect(io.probes).toBe(1); // none of the removed panes' queued reads ran
  });

  it.runIf(process.platform === 'win32')('a pane leaving a hung share for a healthy one resolves at once', async () => {
    const answer: ProbeIo = ({ op, path: p }) => {
      if (/^\\\\wsl\$\\A\\/i.test(p)) return new Promise(() => undefined); // distro A is wedged
      if (op === 'stat') return Promise.resolve(p === '\\\\wsl$\\B\\repo\\.git' ? 'dir' : 'missing');
      if (op === 'read') return Promise.resolve(p === '\\\\wsl$\\B\\repo\\.git\\HEAD' ? 'ref: refs/heads/b\n' : null);
      return Promise.resolve(p);
    };
    const w = new GitContextWatcher(fake.factory, { io: answer });
    watchers.push(w);
    w.on('git', (e) => events.push(e));
    w.update('s1', '\\\\wsl$\\A\\repo');
    await settle();
    w.update('s1', '\\\\wsl$\\B\\repo');
    await settle(); // no timer: not the 5 s deadline, not the resolve timeout
    expect(events).toEqual([{ sessionId: 's1', branch: 'b', isWorktree: false }]);
    expect(w.readerShares).toEqual(['b']); // A's reader went with its last pane
  });

  it('a poll answer read before a newer update never lands over that update\'s answer', async () => {
    // A reader that answers in whatever order the test says.
    const asked: Array<{ probe: Probe; answer: (a: ProbeAnswer) => void }> = [];
    const reader: ProbeReader = {
      read: (probe) => new Promise((resolve) => asked.push({ probe, answer: resolve })),
      get outstanding() { return asked.length; },
      close() { /* nothing to stop */ },
    };
    const answerAll = async () => {
      for (let entry = asked.shift(); entry; entry = asked.shift()) {
        entry.answer(await localIo(entry.probe));
        await settle();
      }
    };
    const w = new GitContextWatcher(fake.factory, { isRemote: () => true, readers: () => reader });
    watchers.push(w);
    w.on('git', (e) => events.push(e));
    const root = tmp();
    initFakeRepo(root, 'main');
    w.update('s1', root);
    await answerAll();
    expect(events).toEqual([{ sessionId: 's1', branch: 'main', isWorktree: false }]);

    // A poll round reads HEAD, and its answer is slow to come back.
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    const stale = asked.shift()!;
    expect(stale.probe.op).toBe('read');
    // Meanwhile the branch moves and the shell reports the same cwd again.
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/next\n');
    w.update('s1', root);
    await answerAll();
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: 'next', isWorktree: false });

    stale.answer('ref: refs/heads/main\n');
    await settle();
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: 'next', isWorktree: false });
    // The poll goes on, and reads the branch as it is.
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    await answerAll();
    expect(events.at(-1)?.branch).toBe('next');
  });

  it('a worktree retargeted in place whose re-walk misses its deadline is walked again by the poll', async () => {
    const a = tmp();
    const b = tmp();
    initFakeRepo(a, 'old');
    initFakeRepo(b, 'new');
    const wt = tmp();
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(a, '.git')}\n`);
    let failWalk = false;
    const io: ProbeIo = (probe) => {
      if (failWalk && probe.op === 'read' && probe.path === path.join(wt, '.git')) {
        failWalk = false;
        return Promise.reject(new Error('no answer within 5000 ms'));
      }
      return localIo(probe);
    };
    const watcher = makeRemoteWatcher(io);
    watcher.update('s1', wt);
    await settle();
    expect(events.at(-1)?.branch).toBe('old');

    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(b, '.git')}\n`);
    failWalk = true;
    watcher.update('s1', wt);
    await settle();
    expect(failWalk).toBe(false); // the re-walk failed
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    await settle();
    expect(events.at(-1)?.branch).toBe('new');
  });

  it('closes a share\'s reader once the last pane on it leaves', async () => {
    const opened: string[] = [];
    const closed: string[] = [];
    const readers = (share: string) => {
      opened.push(share);
      const reader = new InProcessProbeReader(localIo);
      const close = reader.close.bind(reader);
      reader.close = () => { closed.push(share); close(); };
      return reader;
    };
    const w = new GitContextWatcher(fake.factory, { isRemote: () => true, readers });
    watchers.push(w);
    const a = tmp();
    const b = tmp();
    w.update('s1', a);
    w.update('s2', b);
    await settle();
    expect(w.readerShares).toEqual(['']);
    w.remove('s1');
    expect(closed).toEqual([]); // s2 still watches there
    w.remove('s2');
    expect(closed).toEqual(['']);
    expect(w.readerShares).toEqual([]);
  });

  it('offLoop (the daemon) keeps a share cwd on the poll: fs.watch is never armed there', async () => {
    // Regression guard for the offLoop path, which arms fs.watch on host
    // paths its reader opened: a share must stay polled however it answers.
    const root = tmp();
    initFakeRepo(root, 'main');
    const openingIo: ProbeIo = (probe) => (probe.op === 'open' ? Promise.resolve('opened') : localIo(probe));
    // No links: on Windows a real lstat walk would outlast settle()'s microtasks.
    const noLinks: LinkFs = {
      lstat: async () => ({ isSymbolicLink: () => false }) as fs.Stats,
      readlink: async () => { throw new Error('not a link'); },
    };
    const w = new GitContextWatcher(fake.factory, { isRemote: () => true, io: openingIo, offLoop: true, linkFs: noLinks });
    watchers.push(w);
    w.on('git', (e) => events.push(e));
    w.update('s1', root);
    await settle();
    expect(events).toEqual([{ sessionId: 's1', branch: 'main', isWorktree: false }]);
    expect(fake.arms).toHaveLength(0);
  });

  it('1,000 cds behind a stuck probe walk only the last one', async () => {
    const io = holdableIo();
    const watcher = makeRemoteWatcher(io.io);
    const root = tmp();
    const last = path.join(root, 'd999');
    fs.mkdirSync(last);
    initFakeRepo(last, 'latest');
    io.hold();
    watcher.update('s1', path.join(root, 'first'));
    await settle();
    for (let i = 0; i < 1_000; i++) watcher.update('s1', path.join(root, `d${i}`));
    io.release();
    await settle();
    expect(events).toEqual([{ sessionId: 's1', branch: 'latest', isWorktree: false }]);
    // The stuck probe, then the last cwd's own walk and HEAD read: `.git` is a
    // directory there, so two probes.
    expect(io.probes).toBe(1 + 2);
  });
});

describe('GitContextWatcher offLoop (the daemon)', () => {
  /** Answers probes with fs.promises only, so a sync fs call can only come from the watcher. */
  const asyncIo: ProbeIo = async ({ op, path: p }) => {
    try {
      if (op === 'read') return await fs.promises.readFile(p, 'utf8');
      if (op === 'realpath') return await fs.promises.realpath(p);
      if (op === 'open') { await (await fs.promises.opendir(p)).close(); return 'opened'; }
      const st = await fs.promises.stat(p);
      return st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
    } catch (err) {
      if (op !== 'stat') return null;
      const code = (err as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'error';
    }
  };

  let fake: ReturnType<typeof fakeWatchFactory>;
  let events: Array<{ sessionId: string; branch: string | null; isWorktree: boolean; absent?: true }>;

  beforeEach(() => {
    fake = fakeWatchFactory();
    events = [];
  });

  function makeWatcher(readers: () => ProbeReader): GitContextWatcher {
    const w = new GitContextWatcher(fake.factory, { readers, offLoop: true });
    watchers.push(w);
    w.on('git', (e) => events.push(e));
    return w;
  }

  async function waitFor(check: () => boolean, ms = 5_000): Promise<void> {
    const until = Date.now() + ms;
    while (!check() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
  }

  /** The sync fs calls the watcher could make on a pane's path, counted while `run` runs. */
  function syncFsCalls(run: () => void): number {
    const spies = [
      vi.spyOn(fs, 'readFileSync'),
      vi.spyOn(fs, 'statSync'),
      vi.spyOn(fs, 'opendirSync'),
      vi.spyOn(fs.realpathSync, 'native'),
    ];
    try {
      run();
      return spies.reduce((n, spy) => n + spy.mock.calls.length, 0);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }

  it('answers a bounded tail read, in this process and in the reader process alike', async () => {
    const file = path.join(tmp(), 'HEAD');
    fs.writeFileSync(file, 'abcdef');
    const decode = (a: unknown) => {
      const t = JSON.parse(String(a)) as { size: number; ino: number; bytes: string };
      return { size: t.size, text: Buffer.from(t.bytes, 'base64').toString() };
    };
    const local = new GitContextWatcher(fake.factory);
    watchers.push(local);
    expect(decode(await local.readThroughReader({ op: 'tail', path: file, from: 2 }))).toEqual({ size: 6, text: 'cdef' });
    const child = new ChildProbeReader(5_000);
    try {
      expect(decode(await child.read({ op: 'tail', path: file, from: Number.MAX_SAFE_INTEGER }))).toEqual({ size: 6, text: '' });
      expect(await child.read({ op: 'tail', path: path.join(file, 'none'), from: 0 })).toBeNull();
    } finally {
      child.close();
    }
  });

  it('localRepos lists a repository armed with fs.watch, never one only polled', async () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    const w = makeWatcher(() => new InProcessProbeReader(asyncIo));
    w.update('s1', root);
    await waitFor(() => events.length > 0);
    expect(w.localRepos().map((r) => ({ ...r, gitDir: fs.realpathSync(r.gitDir) })))
      .toEqual([{ sessionId: 's1', gitDir: fs.realpathSync(path.join(root, '.git')) }]);
    w.remove('s1');
    expect(w.localRepos()).toEqual([]);
    const polled = new GitContextWatcher(fake.factory, { readers: () => new InProcessProbeReader(asyncIo), isRemote: () => true, offLoop: true });
    watchers.push(polled);
    const seen: unknown[] = [];
    polled.on('git', (e) => seen.push(e));
    polled.update('s2', root);
    await waitFor(() => seen.length > 0);
    expect(polled.localRepos()).toEqual([]);
  });

  it('a reader that never answers does not block the loop: a timer fires, and the cwd reads unknown', async () => {
    // A reader process stuck in open() (macOS waiting on its privacy check
    // for a folder under ~/Desktop) is what froze the daemon's loop.
    const stuck = SHARE_READER_SOURCE.replace('answer(req.op, req.path, req.from).then(', 'continue;\n    answer(req.op, req.path, req.from).then(');
    const reader = new ChildProbeReader(300, stuck);
    const root = tmp();
    initFakeRepo(root, 'main');
    const w = makeWatcher(() => reader);
    let ticks = 0;
    const tick = setInterval(() => { ticks++; }, 10);
    try {
      expect(syncFsCalls(() => w.update('s1', root))).toBe(0);
      expect(events).toEqual([]);
      await waitFor(() => events.length > 0);
    } finally {
      clearInterval(tick);
    }
    expect(ticks).toBeGreaterThan(5);
    expect(events).toEqual([{ sessionId: 's1', branch: null, isWorktree: false }]);
    expect(reader.kills).toBeGreaterThanOrEqual(1);
    expect(fake.arms).toHaveLength(0);
  }, 15_000);

  it('arms fs.watch only once the reader has opened the target, and polls one it cannot open', async () => {
    const root = tmp();
    const gate: { release?: () => void } = {};
    const holdingOpen: ProbeIo = (probe) => probe.op === 'open'
      ? new Promise((resolve) => { gate.release = () => resolve(asyncIo(probe)); })
      : asyncIo(probe);
    const w = makeWatcher(() => new InProcessProbeReader(holdingOpen));
    w.update('s1', root);
    await waitFor(() => gate.release !== undefined);
    expect(fake.arms).toHaveLength(0); // the walk is done, the open is not
    expect(events).toEqual([]);
    gate.release?.();
    await waitFor(() => events.length > 0);
    expect(fake.arms.map((a) => a.target)).toEqual([watchTarget(root)]);
    expect(events).toEqual([{ sessionId: 's1', branch: null, isWorktree: false, absent: true }]);

    const other = tmp();
    const refusing: ProbeIo = (probe) => (probe.op === 'open' ? Promise.resolve(null) : asyncIo(probe));
    const w2 = makeWatcher(() => new InProcessProbeReader(refusing));
    w2.update('s2', other);
    await waitFor(() => events.some((e) => e.sessionId === 's2'));
    expect(fake.arms).toHaveLength(1); // still only the first one: s2 is polled
    expect(events.at(-1)).toEqual({ sessionId: 's2', branch: null, isWorktree: false, absent: true });
  });

  it('an existing repo still gets its branch, and a HEAD switch is read through the reader', async () => {
    const root = tmp();
    initFakeRepo(root, 'main');
    const w = makeWatcher(() => new InProcessProbeReader(asyncIo));
    expect(syncFsCalls(() => w.update('s1', root))).toBe(0);
    await waitFor(() => events.length > 0);
    expect(events).toEqual([{ sessionId: 's1', branch: 'main', isWorktree: false }]);
    expect(fake.arms.map((a) => a.target)).toEqual([watchTarget(path.join(root, '.git'))]);

    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/feature\n');
    expect(syncFsCalls(() => fake.last().listener('rename', 'HEAD'))).toBe(0);
    await waitFor(() => events.length > 1);
    expect(events.at(-1)).toEqual({ sessionId: 's1', branch: 'feature', isWorktree: false });
  });
});

describe('offLoop readers per platform', () => {
  it('reads a Windows host drive in this process, and every other path in a reader process', () => {
    const win = offLoopReadersFor('win32');
    const readers = [win(''), win(UNC_READER), win('ubuntu')];
    try {
      expect(readers[0]).toBeInstanceOf(InProcessProbeReader);
      expect(readers[1]).toBeInstanceOf(ChildProbeReader);
      expect(readers[2]).toBeInstanceOf(ChildProbeReader);
    } finally {
      for (const r of readers) r.close();
    }
  });

  it('keeps a reader process for host paths on macOS and Linux', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const reader = offLoopReadersFor(platform)('');
      try {
        expect(reader).toBeInstanceOf(ChildProbeReader);
      } finally {
        reader.close();
      }
    }
  });

  /**
   * The reader keys the reads of a cwd's own entries go to on Windows, with
   * the drive-type check mocked: it says which drive roots are local fixed
   * disks, or throws. No real drive is classified. (Only reads under the cwd
   * count: off Windows, path.dirname cannot walk up a Windows path.)
   */
  async function keysOnWindows(localFixedDrive: (root: string) => boolean, cwd: string, linkFs?: LinkFs): Promise<string[]> {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const keys: string[] = [];
    const w = new GitContextWatcher(fakeWatchFactory().factory, {
      offLoop: true,
      localFixedDrive,
      linkFs,
      readers: (share) => new InProcessProbeReader(async ({ op, path: p }) => {
        if (p.startsWith(cwd)) keys.push(share);
        return op === 'stat' ? 'missing' : null;
      }),
    });
    watchers.push(w);
    try {
      w.update('s1', cwd);
      // The cwd's own .git and HEAD are read first, both through the same reader.
      await vi.waitFor(() => expect(keys.length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    return [...new Set(keys)];
  }

  it('reads a path on a local fixed disk (C:) in this process', async () => {
    const asked: string[] = [];
    expect(await keysOnWindows((root) => { asked.push(root); return root === 'C:\\'; }, 'C:\\work\\repo')).toEqual(['']);
    expect(new Set(asked)).toEqual(new Set(['C:\\']));
  });

  it('keeps a reader process for a mapped network drive (Z:), a \\\\server\\share path and a drive of unknown type', async () => {
    const local = (root: string) => root === 'C:\\';
    expect(await keysOnWindows(local, 'Z:\\team\\repo')).toEqual([UNC_READER]);
    expect(await keysOnWindows(local, 'E:\\removable\\repo')).toEqual([UNC_READER]);
    const asked: string[] = [];
    expect(await keysOnWindows((root) => { asked.push(root); return true; }, '\\\\fileserver\\team\\repo')).toEqual([UNC_READER]);
    // A \\server\share path has no drive to classify.
    expect(asked).toEqual([]);
  });

  it('keeps a reader process when the drive-type check throws', async () => {
    expect(await keysOnWindows(() => { throw new Error('koffi unavailable'); }, 'C:\\work\\repo')).toEqual([UNC_READER]);
  });

  it('a WSL share keeps its own reader, whatever the drive check says', async () => {
    expect(await keysOnWindows(() => true, '\\\\wsl.localhost\\Ubuntu\\home\\me')).toEqual(['ubuntu']);
  });

  /**
   * A fake drive for leavesLocalDiskAt: `links` maps a path to its link
   * target (as readlink returns it); every other path is a plain directory
   * unless listed in `missing` or `denied`. Paths compare case-insensitively.
   */
  function fakeLinkFs(links: Record<string, string>, opts: { missing?: string[]; denied?: string[] } = {}): LinkFs & { lstated: string[] } {
    const lower = (m: Record<string, string>) => new Map(Object.entries(m).map(([k, v]) => [k.toLowerCase(), v]));
    const linkMap = lower(links);
    const fail = (code: string) => Object.assign(new Error(code), { code });
    const lstated: string[] = [];
    return {
      lstated,
      lstat: async (p) => {
        lstated.push(p);
        const id = p.toLowerCase();
        if (opts.missing?.some((m) => m.toLowerCase() === id)) throw fail('ENOENT');
        if (opts.denied?.some((m) => m.toLowerCase() === id)) throw fail('EACCES');
        return { isSymbolicLink: () => linkMap.has(id) } as fs.Stats;
      },
      readlink: async (p) => {
        const target = linkMap.get(p.toLowerCase());
        if (target === undefined) throw fail('EINVAL');
        return target;
      },
    };
  }

  const cdLocal = (drive: string) => drive === 'C' || drive === 'D';

  it('finds where a path leaves the local disk through a junction or a symbolic link', async () => {
    // No link along the path: read here.
    expect(await leavesLocalDiskAt('C:\\work\\repo\\.git', cdLocal, fakeLinkFs({}))).toBeNull();
    // A junction to a \\server\share path, as Node reports it.
    expect(await leavesLocalDiskAt('C:\\link\\repo\\.git', cdLocal, fakeLinkFs({ 'C:\\link': '\\\\fs\\team' }))).toBe('C:\\link');
    // A .git that is a symbolic link to a remote gitdir, in its device spelling.
    expect(await leavesLocalDiskAt('C:\\repo\\.git\\HEAD', cdLocal, fakeLinkFs({ 'C:\\repo\\.git': '\\\\?\\UNC\\fs\\gitdirs\\repo' }))).toBe('C:\\repo\\.git');
    // A link to a drive that is not a local fixed disk.
    expect(await leavesLocalDiskAt('C:\\z\\repo', cdLocal, fakeLinkFs({ 'C:\\z': 'Z:\\team' }))).toBe('C:\\z');
  });

  it('follows a link that stays on local fixed disks, relative or chained, without reading past the disk', async () => {
    const linkFs = fakeLinkFs({ 'C:\\a': 'D:\\b', 'D:\\b\\rel': '..\\c', 'D:\\c\\far': '\\\\?\\C:\\work' });
    expect(await leavesLocalDiskAt('C:\\a\\rel\\far\\repo\\.git', cdLocal, linkFs)).toBeNull();
    expect(linkFs.lstated.at(-1)).toBe('C:\\work\\repo\\.git');
    // A chain off the disk is blamed on its first link, and the share is never read.
    const offDisk = fakeLinkFs({ 'C:\\a': 'D:\\b', 'D:\\b': '\\\\fs\\team' });
    expect(await leavesLocalDiskAt('C:\\a\\repo', cdLocal, offDisk)).toBe('C:\\a');
    expect(offDisk.lstated.some((p) => p.startsWith('\\\\'))).toBe(false);
  });

  it('a loop of links, or a component that cannot be read, is not provably local', async () => {
    expect(await leavesLocalDiskAt('C:\\x\\repo', cdLocal, fakeLinkFs({ 'C:\\x': 'C:\\y', 'C:\\y': 'C:\\x' }))).toBe('C:\\x');
    expect(await leavesLocalDiskAt('C:\\locked\\repo', cdLocal, fakeLinkFs({}, { denied: ['C:\\locked'] }))).toBe('C:\\locked');
    // A component that does not exist: nothing past it can be reached.
    expect(await leavesLocalDiskAt('C:\\gone\\repo\\.git', cdLocal, fakeLinkFs({}, { missing: ['C:\\gone'] }))).toBeNull();
  });

  it('keeps a reader process for a cwd on C: that a link takes to a share', async () => {
    const local = (root: string) => root === 'C:\\';
    expect(await keysOnWindows(local, 'C:\\link\\repo', fakeLinkFs({ 'C:\\link': '\\\\fs\\team' }))).toEqual([UNC_READER]);
    expect(await keysOnWindows(local, 'C:\\work\\repo', fakeLinkFs({ 'C:\\other': '\\\\fs\\team' }))).toEqual(['']);
  });

  it('a pane polled through a link keeps one reader process, not a new one per round', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const made: string[] = [];
    let rounds = 0;
    const w = new GitContextWatcher(fakeWatchFactory().factory, {
      offLoop: true,
      localFixedDrive: (root) => root === 'C:\\',
      linkFs: fakeLinkFs({ 'C:\\link': '\\\\fs\\team' }),
      readers: (share) => {
        made.push(share);
        // Off Windows, path.join adds a '/', so match the cwd's reads by prefix.
        return new InProcessProbeReader(async ({ op, path: p }) => {
          if (op === 'stat' && p.startsWith('C:\\link\\repo') && p.endsWith('.git')) rounds++;
          return op === 'stat' ? 'missing' : null;
        });
      },
    });
    watchers.push(w);
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
      w.update('s1', 'C:\\link\\repo');
      await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS * 3 + 100);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(process, 'platform', platform);
    }
    expect(rounds).toBeGreaterThanOrEqual(2);
    // On Windows the walk up from the cwd also reads C:\, a local path, through
    // the in-process reader; that reader costs nothing to make. Only one reader
    // process may be started.
    expect(made.filter((share) => share === UNC_READER)).toEqual([UNC_READER]);
  });

  it('asks the drive check once per drive letter, not once per read', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const asked: string[] = [];
    const read: string[] = [];
    const w = new GitContextWatcher(fakeWatchFactory().factory, {
      offLoop: true,
      localFixedDrive: (root) => { asked.push(root); return root === 'C:\\'; },
      readers: () => new InProcessProbeReader(async ({ op, path: p }) => { read.push(p); return op === 'stat' ? 'missing' : null; }),
    });
    watchers.push(w);
    try {
      w.update('s1', 'C:\\work\\a\\deep\\repo');
      w.update('s2', 'c:\\work\\b');
      w.update('s3', 'Z:\\team\\repo');
      await vi.waitFor(() => {
        for (const cwd of ['C:\\work\\a\\deep\\repo', 'c:\\work\\b', 'Z:\\team\\repo']) expect(read.some((p) => p.startsWith(cwd))).toBe(true);
      }, { timeout: 5_000 });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    expect(asked.sort()).toEqual(['C:\\', 'Z:\\']);
  });
});
