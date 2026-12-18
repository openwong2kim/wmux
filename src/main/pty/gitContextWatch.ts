import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { watchTarget } from '../../shared/watchTarget';
import { wslPathToHost } from '../../mcp/wslPaths';
import { onLocalFixedDrive } from '../../shared/netWinPaths';
import { ChildProbeReader, InProcessProbeReader, TAIL_MAX_BYTES, type ProbeReader, type ProbeReaderFactory } from './shareReader';

/**
 * X1 workspace-context sidebar — git branch tracking via fs.watch.
 *
 * Frozen contract (docs/internal/fable-window-schema-freeze.md §2):
 *   - `gitBranch`/`gitIsWorktree` come from an fs.watch on `<cwd>/.git/HEAD`
 *     (with linked-worktree `gitdir:` indirection). **No polling.**
 *   - Daemon broadcasts `{ type: 'context.git', sessionId,
 *     data: { branch: string | null, isWorktree: boolean, absent?: true } }`.
 *
 * Shared between the daemon (DaemonSessionManager wiring in daemon/index.ts)
 * and local-mode main (localContextWatch) exactly like cwdDetect — both PTY
 * ownership modes must emit the identical shape.
 */

export interface GitContext {
  branch: string | null;
  isWorktree: boolean;
  /**
   * Set only when `branch` is null because the cwd is outside any repository
   * (the walk up reached the root) and a live watch on the cwd will report a
   * `.git` appearing: a known "no branch", which main answers without
   * spawning git. A null branch without it (HEAD unreadable or unparseable,
   * an inconclusive walk, no live watch) is unknown, and main may ask git. Additive: a sender that predates it reads as
   * unknown, which is the old behaviour.
   * Known for the cwd itself only: a `.git` appearing in an ANCESTOR of the
   * cwd (`git init ..`) is not observed (watching every ancestor up to `/`
   * is not affordable), so the branch shows at the next cd or resync()
   * (an app subscribing to the daemon).
   */
  absent?: true;
}

interface ResolvedRepo {
  /** Directory whose HEAD file describes the checked-out branch. */
  gitDir: string;
  isWorktree: boolean;
}

/**
 * Maps a `gitdir:` value that is an absolute POSIX path (`/home/me/repo/.git/
 * worktrees/x`, what git inside WSL writes) to a path this process can open.
 * Only the daemon passes one, for a WSL session whose distro it knows
 * (#2407); without one, gitdirAsHostPath maps the drive mount only.
 */
export type GitDirMapper = (gitdir: string) => string;

/** Walk-up ceiling — a cwd nested deeper than this inside a repo is absurd. */
const MAX_WALK_UP = 24;
/** Re-read debounce after an fs.watch event (HEAD is rewritten via rename). */
const REREAD_DEBOUNCE_MS = 50;
/**
 * #2407 — a WSL distro's share (`\\wsl$\…`, `\\wsl.localhost\…`). Its 9P
 * filesystem raises no change notifications (fs.watch throws EISDIR on every
 * spelling) and every open waits on the distro, so the watcher never touches
 * it synchronously: it resolves asynchronously and polls.
 */
const WSL_SHARE = /^[\\/]{2}(wsl\.localhost|wsl\$)[\\/]/i;
/** How often a WSL-share watch re-reads HEAD, or looks for a `.git` appearing. */
export const REMOTE_POLL_MS = 2_500;
/** An inconclusive WSL-share walk is retried after 1, 2, 4… rounds, up to this (a minute). */
const REMOTE_REWALK_MAX_ROUNDS = 24;
/**
 * How long one poll round may wait on the share. Past it the pane reads as
 * unknown, the poll backs off, and no further round is queued until the
 * stuck one settles (its late answer is dropped).
 */
export const REMOTE_POLL_DEADLINE_MS = 5_000;
/** The longest a backed-off WSL-share poll waits between rounds. */
export const REMOTE_POLL_MAX_MS = 60_000;
/**
 * How long a WSL-share resolve may take before the session reads as unknown.
 * Sized for a cold start, where every recovered pane resolves at once, one
 * probe at a time: measured on a running distro, a non-repo cwd five levels
 * deep is 13 probes in ~12 ms, so 25 panes take ~0.3 s, and ~1.5 s at the
 * MAX_WALK_UP ceiling. A late answer still applies, unless the read it
 * waits on was itself out for SHARE_READ_DEADLINE_MS (shareReader.ts): that
 * read fails, and the poll the session falls back to walks again.
 */
export const REMOTE_RESOLVE_TIMEOUT_MS = 5_000;

/**
 * Resolve the git dir owning `startDir`, following the linked-worktree
 * `.git`-file indirection. Returns null when `startDir` is not inside a
 * repository (or anything on the way is unreadable — best-effort by design;
 * a permission error must never break PTY bookkeeping).
 */
export function resolveRepo(startDir: string): ResolvedRepo | null {
  return resolveRepoState(startDir).repo;
}

/**
 * resolveRepo, also telling whether a null answer is conclusive: the walk
 * reached the filesystem root and every `.git` probe on the way said "no
 * such file", along the cwd as given and along its physical path. A walk
 * that hit MAX_WALK_UP, an unreadable `.git`, a `.git` file without a
 * `gitdir:` line, a directory holding a `HEAD` (a bare repository), or a cwd
 * whose real path cannot be read is inconclusive — git may still find a repo.
 */
export function resolveRepoState(startDir: string, mapGitDir?: GitDirMapper): RepoState {
  const walk = resolveSteps(startDir, mapGitDir);
  let step = walk.next();
  while (!step.done) step = walk.next(answerSync(step.value));
  return step.value;
}

/** resolveRepoState off the event loop, every probe answered by `io` (#2407). */
export async function resolveRepoStateAsync(
  startDir: string,
  io: ProbeIo,
  mapGitDir?: GitDirMapper,
): Promise<RepoState> {
  const walk = resolveSteps(startDir, mapGitDir);
  let step = walk.next();
  while (!step.done) step = walk.next(await io(step.value));
  return step.value;
}

type RepoState = { repo: ResolvedRepo | null; conclusive: boolean };

/**
 * One filesystem question the walk asks. The walk is written once and the
 * caller answers it, synchronously for a local path or through a ProbeIo for
 * a WSL share (#2407):
 *   stat     → 'dir' | 'file' | 'other', 'missing' (ENOENT, ENOTDIR), 'error'
 *   read     → the file's text, or null when it cannot be read
 *   realpath → the physical path, or null when it cannot be resolved
 *   open     → 'opened' once the directory could be opened (what fs.watch
 *              does to its target), or null. Never asked by the walk.
 */
/**
 * `tail` reads at most TAIL_MAX_BYTES of a file from byte `from` and answers
 * `{"size","ino","bytes"}` (bytes as base64), or null when it cannot be read.
 */
export interface Probe { op: 'stat' | 'read' | 'realpath' | 'open' | 'tail'; path: string; from?: number }
export type ProbeAnswer = 'dir' | 'file' | 'other' | 'missing' | 'error' | string | null;
export type ProbeIo = (probe: Probe) => Promise<ProbeAnswer>;
type Walk = Generator<Probe, RepoState, ProbeAnswer>;

function* resolveSteps(startDir: string, mapGitDir?: GitDirMapper): Walk {
  const lexical = yield* walkUp(startDir, mapGitDir);
  if (lexical.repo || !lexical.conclusive) return lexical;
  // The shell reports its logical $PWD; git walks the physical one. Through
  // a symlink (`~/link` → `/repo/src`) only the latter passes `/repo/.git`.
  const real = yield { op: 'realpath', path: startDir };
  if (real === null) return { repo: null, conclusive: false };
  return real === startDir ? lexical : yield* walkUp(real, mapGitDir);
}

/**
 * A `gitdir:` value as this process can open it (#2407). A worktree added by
 * Linux git on a Windows drive (`/mnt/d/repo` from WSL) records its gitdir
 * as `/mnt/d/repo/.git/worktrees/x`; on win32 `path.resolve` would read that
 * as rooted on the current drive (`D:\mnt\d\…`), a directory that does not
 * exist, so HEAD could not be read. The drive mount is the host folder it
 * names (`D:\repo\.git\worktrees\x`); any other value is kept as given.
 */
function gitdirAsHostPath(value: string): string {
  if (process.platform !== 'win32' || !value.startsWith('/') || value.startsWith('//')) return value;
  const host = wslPathToHost(value, undefined);
  return 'path' in host ? host.path : value;
}

function* walkUp(startDir: string, mapGitDir?: GitDirMapper): Walk {
  let dir = startDir;
  let conclusive = true;
  for (let i = 0; i < MAX_WALK_UP; i++) {
    const dotGit = path.join(dir, '.git');
    const st = yield { op: 'stat', path: dotGit };
    if (st === 'dir') {
      return { repo: { gitDir: dotGit, isWorktree: false }, conclusive: true };
    }
    if (st === 'file') {
      // Linked worktree: `.git` is a file `gitdir: <abs-or-rel path>`
      const content = yield { op: 'read', path: dotGit };
      const m = content?.match(/^gitdir:\s*(.+)\s*$/m);
      if (m) {
        const gitdir = m[1].trim();
        const target = path.resolve(dir, mapGitDir && gitdir.startsWith('/') ? mapGitDir(gitdir) : gitdirAsHostPath(gitdir));
        // A submodule also uses the gitdir file (…/.git/modules/…); only
        // `…/worktrees/<name>` is a linked worktree. Either way the HEAD
        // at the target describes this checkout.
        const isWorktree = /[\\/]worktrees[\\/]/.test(target);
        return { repo: { gitDir: target, isWorktree }, conclusive: true };
      }
      if (content !== null) return { repo: null, conclusive: false };
      // Unreadable: might be hiding a repo.
      conclusive = false;
    }
    // ENOENT and friends — keep walking up. Only "no such file" is an
    // answer; anything else (EACCES, EPERM) might be hiding a repo.
    if (st === 'error') conclusive = false;
    // A bare repository has no `.git`, only `HEAD` and friends at its top:
    // git finds it, this walk does not, so a `HEAD` here makes it no answer.
    if (conclusive && (yield { op: 'stat', path: path.join(dir, 'HEAD') }) !== 'missing') conclusive = false;
    const parent = path.dirname(dir);
    if (parent === dir) return { repo: null, conclusive };
    dir = parent;
  }
  return { repo: null, conclusive: false };
}

/** A `tail` probe's answer (see Probe), from an open file's size, inode and bytes. */
function tailAnswer(size: number, ino: number, bytes: Buffer): string {
  return JSON.stringify({ size, ino, bytes: bytes.toString('base64') });
}

function tailStart(from: number | undefined, size: number): number {
  return Math.max(0, Math.min(from !== undefined && Number.isSafeInteger(from) ? from : size, size));
}

function tailSync(p: string, from: number | undefined): string {
  const fd = fs.openSync(p, 'r');
  try {
    const st = fs.fstatSync(fd);
    const start = tailStart(from, st.size);
    const buf = Buffer.alloc(Math.min(TAIL_MAX_BYTES, st.size - start));
    const n = buf.length > 0 ? fs.readSync(fd, buf, 0, buf.length, start) : 0;
    return tailAnswer(st.size, st.ino, buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
}

async function tailAsync(p: string, from: number | undefined): Promise<string> {
  const fh = await fs.promises.open(p, 'r');
  try {
    const st = await fh.stat();
    const start = tailStart(from, st.size);
    const buf = Buffer.alloc(Math.min(TAIL_MAX_BYTES, st.size - start));
    const { bytesRead } = buf.length > 0 ? await fh.read(buf, 0, buf.length, start) : { bytesRead: 0 };
    return tailAnswer(st.size, st.ino, buf.subarray(0, bytesRead));
  } finally {
    await fh.close();
  }
}

function answerSync(probe: Probe): ProbeAnswer {
  try {
    if (probe.op === 'tail') return tailSync(probe.path, probe.from);
    if (probe.op === 'read') return fs.readFileSync(probe.path, 'utf8');
    if (probe.op === 'realpath') return fs.realpathSync.native(probe.path);
    if (probe.op === 'open') { fs.opendirSync(probe.path).closeSync(); return 'opened'; }
    return statKind(fs.statSync(probe.path));
  } catch (err) {
    return probe.op === 'stat' ? statFailure(err) : null;
  }
}

async function answerAsync(probe: Probe): Promise<ProbeAnswer> {
  try {
    if (probe.op === 'tail') return await tailAsync(probe.path, probe.from);
    if (probe.op === 'read') return await fs.promises.readFile(probe.path, 'utf8');
    if (probe.op === 'realpath') return await fs.promises.realpath(probe.path);
    if (probe.op === 'open') { await (await fs.promises.opendir(probe.path)).close(); return 'opened'; }
    return statKind(await fs.promises.stat(probe.path));
  } catch (err) {
    return probe.op === 'stat' ? statFailure(err) : null;
  }
}

function statKind(st: fs.Stats): ProbeAnswer {
  return st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
}

function statFailure(err: unknown): ProbeAnswer {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'error';
}

/**
 * Where a probe is answered: a share's reads in that distro's own reader
 * process, every other path in this process (see shareReader.ts).
 */
export const defaultReaders: ProbeReaderFactory = (share) =>
  share ? new ChildProbeReader() : new InProcessProbeReader(answerAsync);

/**
 * How long the host-path reader process stays up with nothing to read. A
 * watched pane needs a read only on a cd or a HEAD change, so the process is
 * let go between them and started again on the next read.
 */
export const HOST_READER_IDLE_MS = 30_000;

/**
 * Readers for a watcher that never touches a pane's paths on its own thread
 * (`offLoop`). On macOS every path, a host drive included, is read in a
 * reader process: an open() under a privacy-protected folder (Desktop,
 * Documents, Downloads, iCloud, removable volumes) waits on the system's
 * consent check, with no deadline, for whatever process is responsible for
 * the caller. An in-process async read stuck there would hold one of
 * libuv's four fs threads for good; a reader process is killed at its
 * deadline instead.
 *
 * Windows has no such check, so a host drive is read in this process, as
 * the desktop app's own watcher always has: a reader process there is a
 * whole Electron runtime (about 85 MB) started again on every cd after it
 * idles out. Only a path on a local fixed disk is read here: anything else
 * (`\\server\share`, a mapped network, SUBST or removable drive letter, a
 * path whose drive cannot be classified, a local path that a junction or
 * symbolic link takes off the disk, see leavesLocalDiskAt) can stall with
 * no way to stop it, so it keeps a reader process of its own (key
 * UNC_READER), killed at its deadline. Linux keeps the macOS behaviour (unchanged; no measurement
 * there).
 */
export function offLoopReadersFor(platform: NodeJS.Platform): ProbeReaderFactory {
  return (share) => {
    if (share === UNC_READER) return new ChildProbeReader(undefined, undefined, HOST_READER_IDLE_MS);
    if (share) return new ChildProbeReader();
    return platform === 'win32'
      ? new InProcessProbeReader(answerAsync)
      : new ChildProbeReader(undefined, undefined, HOST_READER_IDLE_MS);
  };
}

/**
 * The reader key of a Windows path that is not a WSL share and not on a
 * local fixed disk, when host paths are read in this process (see
 * offLoopReadersFor).
 */
export const UNC_READER = '\\\\unc';

/** How long a drive letter's local-fixed-disk answer is trusted before it is asked again. */
export const DRIVE_KIND_TTL_MS = 60_000;

/** Paths whose link answer is kept at once; the cache starts over past this. */
const MAX_LINK_KINDS = 1_024;

/** The distro whose share `p` is on, lower-cased; '' for any other path. */
function shareOf(p: string): string {
  return /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)/i.exec(p)?.[1].toLowerCase() ?? '';
}

/** The two link reads leavesLocalDiskAt makes; neither follows the link it is asked about. */
export interface LinkFs {
  lstat: (p: string) => Promise<fs.Stats>;
  readlink: (p: string) => Promise<string>;
}

const realLinkFs: LinkFs = {
  lstat: (p) => fs.promises.lstat(p),
  readlink: (p) => fs.promises.readlink(p),
};

/** Links followed along one path before it is given up on as not provably local. */
const MAX_LINK_HOPS = 16;

/**
 * A Windows link target as a plain path: the `\\?\` and `\??\` prefixes a
 * reparse point can carry are dropped, so `\\?\UNC\server\share` reads as
 * `\\server\share` and `\??\C:\x` as `C:\x`.
 */
function plainLinkTarget(target: string): string {
  const unc = /^[\\/]{2}[?.][\\/]UNC[\\/]/i.exec(target) ?? /^\\\?\?\\UNC\\/i.exec(target);
  if (unc) return `\\\\${target.slice(unc[0].length)}`;
  const device = /^(?:[\\/]{2}[?.][\\/]|\\\?\?\\)/.exec(target);
  return device ? target.slice(device[0].length) : target;
}

/**
 * Where reading Windows path `p` leaves the local fixed disk, link by link,
 * or null when it does not. A drive letter alone does not say so:
 * `C:\link\repo` may be a junction or a symbolic link to `\\server\share`,
 * and so may a `.git` inside a repo. Each component is read with lstat,
 * which looks at a link without following it, from the drive root down; a
 * link is read with readlink (its target, again without following it) and
 * the walk goes on from that target, so no read here reaches past the local
 * disk. The answer is the prefix of `p` from which nothing is provably
 * local: the first link along it whose chain ends off a drive `onLocalDisk`
 * accepts (or runs past MAX_LINK_HOPS), or the first component that cannot
 * be read for any reason but its absence (`p` itself when its own drive is
 * not accepted). A component that does not exist ends the walk as local:
 * nothing past it can be reached.
 */
export async function leavesLocalDiskAt(
  p: string,
  onLocalDisk: (drive: string) => boolean,
  linkFs: LinkFs = realLinkFs,
): Promise<string | null> {
  let current = p;
  let firstLink: string | null = null;
  for (let hops = 0; hops <= MAX_LINK_HOPS; hops++) {
    const drive = /^([A-Za-z]):(?:[\\/]|$)/.exec(current)?.[1].toUpperCase();
    if (!drive || !onLocalDisk(drive)) return firstLink ?? p;
    const parts = current.slice(2).split(/[\\/]+/).filter((part) => part.length > 0);
    let prefix = `${drive}:\\`;
    let next: string | null = null;
    for (let i = 0; i < parts.length; i++) {
      prefix = path.win32.join(prefix, parts[i]);
      let stats: fs.Stats;
      try {
        stats = await linkFs.lstat(prefix);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        return code === 'ENOENT' || code === 'ENOTDIR' ? null : firstLink ?? prefix;
      }
      if (!stats.isSymbolicLink()) continue;
      firstLink ??= prefix;
      let target: string;
      try {
        target = plainLinkTarget(await linkFs.readlink(prefix));
      } catch {
        return firstLink;
      }
      const absolute = /^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(target)
        ? target
        : path.win32.resolve(path.win32.dirname(prefix), target);
      next = path.win32.join(absolute, ...parts.slice(i + 1));
      break;
    }
    if (next === null) return null;
    current = next;
  }
  return firstLink ?? p;
}

/** Settles with `work`'s value, or `undefined` once `ms` pass first or `work` fails. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([work.catch(() => undefined), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether `dir` holds a `.git` or a `HEAD` entry; true when it cannot tell. */
function hasGitEntry(dir: string): boolean {
  try {
    return !!fs.statSync(path.join(dir, '.git'), { throwIfNoEntry: false })
      || !!fs.statSync(path.join(dir, 'HEAD'), { throwIfNoEntry: false });
  } catch {
    return true;
  }
}

/** Parse a HEAD file's content into a branch label (short SHA when detached). */
export function parseHead(content: string): string | null {
  const trimmed = content.trim();
  if (!trimmed) return null;
  const ref = trimmed.match(/^ref:\s*refs\/heads\/(.+)$/);
  if (ref) return ref[1];
  // Detached HEAD — show the short commit id.
  if (/^[0-9a-f]{40}$/i.test(trimmed)) return trimmed.slice(0, 8);
  // Other refs (refs/tags/… via symbolic-ref) — last path segment.
  const otherRef = trimmed.match(/^ref:\s*refs\/(.+)$/);
  if (otherRef) return otherRef[1].split('/').pop() ?? null;
  return null;
}

/** Read the current branch out of a resolved repo. Best-effort. */
export function readGitContext(repo: ResolvedRepo): GitContext {
  try {
    const content = fs.readFileSync(path.join(repo.gitDir, 'HEAD'), 'utf8');
    return { branch: parseHead(content), isWorktree: repo.isWorktree };
  } catch {
    return { branch: null, isWorktree: repo.isWorktree };
  }
}

async function readGitContextAsync(repo: ResolvedRepo, io: ProbeIo): Promise<GitContext> {
  const content = await io({ op: 'read', path: path.join(repo.gitDir, 'HEAD') });
  return { branch: content === null ? null : parseHead(content), isWorktree: repo.isWorktree };
}

/** Listener shape `fs.watch` invokes: `(eventType, filename)`. */
export type GitWatchListener = (eventType: string, filename: string | Buffer | null) => void;

/** The subset of `fs.FSWatcher` this module uses. `fs.FSWatcher` satisfies it. */
export interface GitWatchHandle {
  close(): void;
  on(event: 'error', listener: () => void): unknown;
}

/**
 * Factory that arms a watch on `target`. Defaults to `fs.watch`; tests inject a
 * fake so watcher logic (filename filtering, debounce, re-resolve) is asserted
 * without depending on platform FSEvents/inotify delivery latency.
 */
export type GitWatchFactory = (target: string, listener: GitWatchListener) => GitWatchHandle;

const defaultWatchFactory: GitWatchFactory = (target, listener) => fs.watch(target, listener);

interface SessionWatch {
  cwd: string;
  mapGitDir?: GitDirMapper;
  repo: ResolvedRepo | null;
  /** With `repo` null: the search reached the root (see resolveRepoState). */
  conclusive: boolean;
  /** On a WSL share: resolved asynchronously, `watcher` is a poll (#2407). */
  remote: boolean;
  /** A remote repo's HEAD as last read; the poll keeps it current. */
  head?: GitContext;
  /** A remote poll round missed its deadline: the answer is unknown. */
  stalled?: boolean;
  /**
   * Outside a repo: the poll saw the cwd's `.git`/`HEAD` change and walks
   * again to learn what it means; cleared once a walk lands.
   */
  changed?: boolean;
  /**
   * In a repo: a re-walk of the cwd missed its deadline, so what its `.git`
   * points at is not known to be unchanged. The poll walks again, backing off.
   */
  rewalk?: boolean;
  watcher: GitWatchHandle | null;
  /** `watcher` is an fs.watch (arm), not a poll. */
  fsWatched?: boolean;
  debounce: NodeJS.Timeout | null;
  /** Last emitted value, JSON-encoded, to suppress no-op re-emits. */
  lastEmitted: string | null;
}

/** The latest WSL-share cwd a session asked for, until its walk applies. */
interface RemoteTarget {
  cwd: string;
  /** The session's generation when asked for; its walk applies only while it is current. */
  generation: number;
  mapGitDir?: GitDirMapper;
  /** Reads the session as unknown if the walk outlasts REMOTE_RESOLVE_TIMEOUT_MS. */
  timer: NodeJS.Timeout;
}

/**
 * Tracks the git branch per PTY session with fs.watch (no polling).
 *
 * Events:
 *  - 'git' → { sessionId: string, branch: string | null, isWorktree: boolean, absent?: true }
 *
 * `update(sessionId, cwd)` is called on session create and on every cwd
 * change (OSC 7 / prompt scrape). When the cwd is outside any repository the
 * watcher arms on the cwd itself so a later `git init` is picked up without
 * polling. A cwd on a WSL share is the exception (see WSL_SHARE): it is
 * resolved asynchronously and polled every REMOTE_POLL_MS, its reads done by
 * a reader process per distro (shareReader.ts), so a wedged distro holds up
 * only its own panes and never this process's fs threads.
 *
 * With `offLoop` (the daemon) no path a pane chose is read or watched on this
 * thread before a reader process has opened it: every cwd is resolved the
 * share's way, and fs.watch is armed only on a target the reader just opened
 * (an open() can block with no deadline, see offLoopReaders; fs.watch opens
 * its target synchronously). A target the reader could not open in time is
 * polled like a share, and reads as unknown until a round answers.
 */
export class GitContextWatcher extends EventEmitter {
  private sessions = new Map<string, SessionWatch>();
  private readonly watchFactory: GitWatchFactory;
  private readonly isRemote: (cwd: string) => boolean;
  /** Never read or watch a pane's path on this thread (see the class doc). */
  private readonly offLoop: boolean;
  private readonly makeReader: ProbeReaderFactory;
  private readonly localFixedDrive: (root: string) => boolean;
  /** Per drive letter (upper case): whether it is a local fixed disk, and when that was asked. */
  private readonly driveKinds = new Map<string, { local: boolean; at: number }>();
  private readonly linkFs: LinkFs | undefined;
  /** Per path on a local fixed disk (lower case): when its links were last found to stay on the disk (leavesLocalDiskAt). */
  private readonly localPaths = new Map<string, number>();
  /**
   * Per prefix (lower case) from which reads leave the local disk through a
   * link (leavesLocalDiskAt): when that was found. Every path under it is
   * read by the UNC_READER process, and readerKey keeps that reader for a
   * pane watched there.
   */
  private readonly offDiskPrefixes = new Map<string, number>();
  /** One reader per share in use ('' for host paths); closed once unused. */
  private readonly readers = new Map<string, ProbeReader>();
  /** The WSL-share cwd each session waits on; a superseded one is dropped. */
  private pending = new Map<string, RemoteTarget>();
  /** Sessions with a walk running: at most one each, which takes the latest target. */
  private resolving = new Set<string>();
  /** The running walk's reads, cancelled the moment its target is replaced or dropped. */
  private walks = new Map<string, AbortController>();
  /**
   * Each session's generation, renewed by every update() and dropped by
   * remove(). A walk or poll round notes it when it starts and applies its
   * answer only if it is still current, so an answer read for an earlier
   * cwd or watch never lands on a newer one.
   */
  private generations = new Map<string, number>();
  private lastGeneration = 0;

  /**
   * @param watchFactory Test seam only. Omitted in production, where the
   *   watcher arms `fs.watch` exactly as before.
   * @param remote Test seam only: which cwds take the WSL-share path, and
   *   what reads them: `readers` per share, or `io` answering in this process.
   *   `offLoop` is not a test seam: the daemon sets it (see the class doc).
   */
  constructor(
    watchFactory: GitWatchFactory = defaultWatchFactory,
    remote: {
      isRemote?: (cwd: string) => boolean;
      io?: ProbeIo;
      readers?: ProbeReaderFactory;
      offLoop?: boolean;
      /** Test seam: whether a drive root (`C:\\`) is a local fixed disk (see onLocalFixedDrive). */
      localFixedDrive?: (root: string) => boolean;
      /** Test seam: the link reads leavesLocalDiskAt makes. */
      linkFs?: LinkFs;
    } = {},
  ) {
    super();
    this.watchFactory = watchFactory;
    this.isRemote = remote.isRemote ?? ((cwd) => WSL_SHARE.test(cwd));
    this.offLoop = remote.offLoop === true;
    this.localFixedDrive = remote.localFixedDrive ?? onLocalFixedDrive;
    this.linkFs = remote.linkFs;
    const io = remote.io;
    this.makeReader = remote.readers
      ?? (io ? () => new InProcessProbeReader(io) : this.offLoop ? offLoopReadersFor(process.platform) : defaultReaders);
  }

  /** @param mapGitDir See GitDirMapper; kept for every later re-resolve. */
  update(sessionId: string, cwd: string, mapGitDir?: GitDirMapper): void {
    this.generations.set(sessionId, ++this.lastGeneration);
    if (this.offLoop || this.isRemote(cwd)) {
      this.updateRemote(sessionId, cwd, mapGitDir);
      return;
    }
    // A local answer supersedes a WSL-share resolve still in flight.
    this.dropPending(sessionId);
    const state = resolveRepoState(cwd, mapGitDir);
    if (state.repo && this.isRemote(state.repo.gitDir)) {
      // A worktree on a host drive whose repository lives in a distro: the
      // walk was local, but its HEAD is on the share. Read it the share's
      // way, timeout and stale guard included.
      this.updateRemote(sessionId, cwd, mapGitDir);
      return;
    }
    this.apply(sessionId, cwd, mapGitDir, state, 'local');
  }

  /**
   * Resolve a WSL-share cwd off the event loop. Requests coalesce: the
   * session's target is replaced, and its one walk (resolveRemote) lets go
   * of its read (taking it out of the distro's queue if it was not yet read)
   * and goes on with the latest, so a burst of cds leaves no more than one
   * read queued, and a read stuck on another distro never holds up the new
   * one. A walk slower than REMOTE_RESOLVE_TIMEOUT_MS reads as unknown until
   * it lands.
   */
  private updateRemote(sessionId: string, cwd: string, mapGitDir?: GitDirMapper): void {
    this.dropPending(sessionId);
    const target: RemoteTarget = {
      cwd,
      mapGitDir,
      generation: this.generations.get(sessionId) ?? 0,
      timer: setTimeout(() => {
        if (!this.isCurrent(sessionId, target.generation)) return;
        // A live poll on this same cwd (a resync or `git init` re-resolve) is
        // still the best answer there is; keep it.
        const live = this.sessions.get(sessionId);
        if (live && live.cwd === cwd && live.watcher) return;
        this.apply(sessionId, cwd, mapGitDir, { repo: null, conclusive: false }, 'timeout');
      }, REMOTE_RESOLVE_TIMEOUT_MS),
    };
    target.timer.unref?.();
    this.pending.set(sessionId, target);
    // Another directory: stop the old poll now, so it cannot re-resolve the
    // old cwd over this one.
    const existing = this.sessions.get(sessionId);
    if (existing && existing.cwd !== cwd) this.teardown(existing);
    if (!this.resolving.has(sessionId)) void this.resolveRemote(sessionId);
  }

  /** The session's one walk: resolves its pending target until none is left. */
  private async resolveRemote(sessionId: string): Promise<void> {
    this.resolving.add(sessionId);
    try {
      for (let target = this.pending.get(sessionId); target; target = this.pending.get(sessionId)) {
        const wanted = target;
        const live = () => this.isCurrent(sessionId, wanted.generation);
        const walk = new AbortController();
        this.walks.set(sessionId, walk);
        const io: ProbeIo = (probe) => this.probe(probe, walk.signal);
        let state: RepoState = { repo: null, conclusive: false };
        let head: GitContext | undefined;
        let failed = false;
        try {
          state = await resolveRepoStateAsync(wanted.cwd, io, wanted.mapGitDir);
        } catch {
          // Cancelled (superseded), or a read that missed its deadline.
          failed = true;
        }
        if (!failed && state.repo) {
          // The repository is known even if its HEAD does not answer: it is
          // applied with the branch unknown, and its poll reads HEAD.
          try { head = await readGitContextAsync(state.repo, io); } catch { /* unknown */ }
        }
        // offLoop, off any share: fs.watch opens its target on this thread,
        // so it may only be armed where the reader has just opened it.
        let watchable = false;
        if (!failed && this.offLoop && !this.isRemote(wanted.cwd) && !(state.repo && this.isRemote(state.repo.gitDir))) {
          const target = state.repo ? state.repo.gitDir : wanted.cwd;
          try { watchable = (await io({ op: 'open', path: target })) === 'opened'; } catch { /* poll instead */ }
        }
        // Superseded or removed meanwhile: go on with the latest, if any.
        if (!live()) continue;
        this.dropPending(sessionId);
        // A failed re-walk of the cwd a live poll already watches tells
        // nothing new; that poll keeps the answer (and reports a stall itself).
        const current = this.sessions.get(sessionId);
        if (failed && current?.cwd === wanted.cwd && current.watcher) {
          // Unless the poll saw the cwd change (a `.git` appearing) and this
          // walk was how it meant to learn what that is: it has recorded the
          // new entries already, so it would never ask again. The cwd is no
          // longer known to be absent, and the poll walks it again.
          if (current.changed) {
            current.changed = false;
            current.conclusive = false;
            this.readAndEmit(sessionId, current);
          }
          // In a repo the poll only reads HEAD and would never walk again,
          // so a `.git` retargeted in place would keep the old repository.
          if (current.repo) current.rewalk = true;
          return;
        }
        this.apply(sessionId, wanted.cwd, wanted.mapGitDir, state, watchable ? 'watched' : 'remote', head);
        return;
      }
    } finally {
      this.resolving.delete(sessionId);
      this.walks.delete(sessionId);
    }
  }

  private isCurrent(sessionId: string, generation: number | undefined): boolean {
    return generation !== undefined && this.generations.get(sessionId) === generation;
  }

  /**
   * Which reader answers for `p`: its WSL distro, '' for a path on a local
   * fixed disk, and UNC_READER for every other Windows path (offLoop on
   * Windows only): a network path, a mapped, SUBST or removable drive, a
   * drive that cannot be classified, or a local path last found to lead
   * through a link off the local disk (see checkLinks).
   */
  private readerKey(p: string): string {
    const share = shareOf(p);
    if (share || !this.offLoop || process.platform !== 'win32') return share;
    const drive = /^([A-Za-z]):[\\/]/.exec(p)?.[1].toUpperCase();
    if (!drive || !this.onLocalFixedDisk(drive)) return UNC_READER;
    return this.offDiskPrefixOf(p.toLowerCase(), Date.now()) ? UNC_READER : '';
  }

  /** Whether a fresh off-disk prefix covers `id` (a lower-cased path). */
  private offDiskPrefixOf(id: string, now: number): boolean {
    for (const [prefix, at] of this.offDiskPrefixes) {
      if (now - at >= DRIVE_KIND_TTL_MS) continue;
      if (id === prefix || id.startsWith(prefix.endsWith('\\') ? prefix : `${prefix}\\`)) return true;
    }
    return false;
  }

  /** Whether a drive letter is a local fixed disk, asked at most once per DRIVE_KIND_TTL_MS; false when the check fails. */
  private onLocalFixedDisk(drive: string): boolean {
    const now = Date.now();
    const known = this.driveKinds.get(drive);
    if (known && now - known.at < DRIVE_KIND_TTL_MS) return known.local;
    let local = false;
    try { local = this.localFixedDrive(`${drive}:\\`); } catch { local = false; }
    this.driveKinds.set(drive, { local, at: now });
    return local;
  }

  /**
   * Whether a path readerKey sends to this process still needs
   * leavesLocalDiskAt: only offLoop on Windows, and only once per
   * DRIVE_KIND_TTL_MS per path, so a polled HEAD is checked again at most
   * once a minute.
   */
  private needsLinkCheck(p: string): boolean {
    if (!this.offLoop || process.platform !== 'win32') return false;
    const checked = this.localPaths.get(p.toLowerCase());
    return checked === undefined || Date.now() - checked >= DRIVE_KIND_TTL_MS;
  }

  /**
   * A path on a local fixed disk is read in this process only once
   * leavesLocalDiskAt has found that no link along it leads off the disk;
   * otherwise the prefix it leaves from is noted, and readerKey sends every
   * path under it to the UNC_READER process.
   */
  private async checkLinks(p: string): Promise<void> {
    const offAt = await leavesLocalDiskAt(p, (drive) => this.onLocalFixedDisk(drive), this.linkFs)
      .catch(() => p);
    const now = Date.now();
    if (offAt === null) {
      if (this.localPaths.size >= MAX_LINK_KINDS) this.localPaths.clear();
      this.localPaths.set(p.toLowerCase(), now);
      return;
    }
    if (this.offDiskPrefixes.size >= MAX_LINK_KINDS) this.offDiskPrefixes.clear();
    this.offDiskPrefixes.set(offAt.toLowerCase(), now);
  }

  /** Through the share's own reader, so one wedged distro holds up only its panes. */
  private probe(probe: Probe, signal?: AbortSignal): Promise<ProbeAnswer> {
    const share = this.readerKey(probe.path);
    if (share === '' && this.needsLinkCheck(probe.path)) {
      return this.checkLinks(probe.path).then(() => this.readWith(this.readerKey(probe.path), probe, signal));
    }
    return this.readWith(share, probe, signal);
  }

  private readWith(share: string, probe: Probe, signal?: AbortSignal): Promise<ProbeAnswer> {
    let reader = this.readers.get(share);
    if (!reader) this.readers.set(share, reader = this.makeReader(share));
    return reader.read(probe, signal);
  }

  /** Drops the session's pending target and cancels the read its walk waits on. */
  private dropPending(sessionId: string): void {
    const target = this.pending.get(sessionId);
    if (target) clearTimeout(target.timer);
    this.pending.delete(sessionId);
    this.walks.get(sessionId)?.abort();
  }

  /**
   * Close every reader no session needs any more: none watches or is moving
   * to a path on its share, and it has no read in flight (one mid-walk is
   * looked at again on the next apply or remove). So a distro's reader
   * process lives exactly as long as some pane is watched there.
   */
  private pruneReaders(): void {
    const used = new Set<string>();
    for (const watch of this.sessions.values()) {
      if (!watch.remote) continue;
      used.add(this.readerKey(watch.cwd));
      if (watch.repo) used.add(this.readerKey(watch.repo.gitDir));
    }
    for (const target of this.pending.values()) used.add(this.readerKey(target.cwd));
    for (const [share, reader] of this.readers) {
      if (used.has(share) || reader.outstanding > 0) continue;
      reader.close();
      this.readers.delete(share);
    }
  }

  /**
   * Make `state` the session's watch and emit its answer. `mode`: 'local'
   * arms fs.watch, 'watched' fs.watch on a target a reader has opened, with
   * every read done by the readers (offLoop), 'remote' a poll, 'timeout'
   * nothing (the late answer replaces it). `head` is HEAD already read for a
   * repo resolved by the readers.
   */
  private apply(
    sessionId: string,
    cwd: string,
    mapGitDir: GitDirMapper | undefined,
    { repo, conclusive }: RepoState,
    mode: 'local' | 'watched' | 'remote' | 'timeout',
    head?: GitContext,
  ): void {
    const existing = this.sessions.get(sessionId);
    if (existing && existing.cwd === cwd && existing.repo?.gitDir === repo?.gitDir
      && existing.conclusive === conclusive && existing.watcher) {
      existing.changed = false;
      existing.rewalk = false;
      if (head) this.readAndEmit(sessionId, existing, head);
      // A walk that moved through another share and back may have left that
      // share's reader with no pane.
      this.pruneReaders();
      return; // same checkout — keep the live watcher.
    }
    if (existing) this.teardown(existing);

    const watch: SessionWatch = {
      cwd,
      mapGitDir,
      repo,
      conclusive,
      remote: mode !== 'local',
      watcher: null,
      debounce: null,
      lastEmitted: existing?.lastEmitted ?? null,
    };
    this.sessions.set(sessionId, watch);
    if (mode === 'local') {
      this.arm(sessionId, watch);
      // A `.git` (or bare `HEAD`) created between the walk and the watch going
      // live raised no event: look once more before calling the cwd absent.
      if (!repo && watch.watcher && watch.conclusive && hasGitEntry(cwd)) watch.conclusive = false;
    } else if (mode === 'watched') {
      this.arm(sessionId, watch);
      if (!watch.watcher) {
        watch.watcher = this.poll(sessionId, watch);
      } else if (!repo && watch.conclusive) {
        // As for 'local', but the look goes through the reader, and the
        // answer waits for it.
        void this.recheckAbsent(sessionId, watch);
        this.pruneReaders();
        return;
      }
    } else if (mode === 'remote') {
      watch.watcher = this.poll(sessionId, watch);
    }
    this.readAndEmit(sessionId, watch, head);
    this.pruneReaders();
  }

  /**
   * Re-emit every session's current answer, unchanged or not. The daemon
   * outlives the app, so a subscribing app starts with no git state, and one
   * that lost its subscription missed whatever changed meanwhile; without
   * this its poll would keep a stale "no branch". A session outside a repo
   * is resolved again (an ancestor's `.git` is not watched); one inside a
   * repo only has its HEAD re-read (a remote one re-sends what its poll read).
   */
  resync(): void {
    for (const sessionId of [...this.sessions.keys()]) {
      const watch = this.sessions.get(sessionId);
      if (!watch) continue;
      watch.lastEmitted = null;
      // Moving to another cwd on a WSL share: that resolve emits when it
      // lands; re-resolving the old cwd here would supersede it.
      const moving = this.pending.get(sessionId);
      if (moving && moving.cwd !== watch.cwd) continue;
      if (!watch.repo) this.update(sessionId, watch.cwd, watch.mapGitDir);
      // update() emitted already if it found a repo; otherwise emit here.
      const current = this.sessions.get(sessionId);
      if (current && current.lastEmitted === null) this.readAndEmit(sessionId, current);
    }
  }

  remove(sessionId: string): void {
    this.generations.delete(sessionId);
    this.dropPending(sessionId);
    const watch = this.sessions.get(sessionId);
    if (watch) {
      this.teardown(watch);
      this.sessions.delete(sessionId);
    }
    this.pruneReaders();
  }

  dispose(): void {
    for (const sessionId of [...this.pending.keys()]) this.dropPending(sessionId);
    for (const watch of this.sessions.values()) this.teardown(watch);
    this.sessions.clear();
    this.generations.clear();
    for (const reader of this.readers.values()) reader.close();
    this.readers.clear();
    this.removeAllListeners();
  }

  /**
   * The sessions in a repository this process watches with fs.watch (its
   * gitDir opened by a reader in time, when offLoop), with that gitDir. A
   * polled one (a WSL share, or a target the reader could not open in time)
   * is left out: nothing more may be read there on this thread.
   */
  localRepos(): Array<{ sessionId: string; gitDir: string }> {
    const out: Array<{ sessionId: string; gitDir: string }> = [];
    for (const [sessionId, watch] of this.sessions) {
      if (watch.repo && watch.watcher && watch.fsWatched) out.push({ sessionId, gitDir: watch.repo.gitDir });
    }
    return out;
  }

  /** One read through this process's reader for host paths (see the class
   *  doc): never on this thread, and given up past the reader's deadline. */
  readThroughReader(probe: Probe): Promise<ProbeAnswer> {
    const p = this.probe(probe);
    // A reader made only for this read is closed once no session needs it.
    void p.finally(() => this.pruneReaders()).catch(() => undefined);
    return p;
  }

  /** Current session count — observability/testing only. */
  get size(): number {
    return this.sessions.size;
  }

  /** Reads asked of the readers and not yet settled — observability/testing only. */
  get probesOutstanding(): number {
    let count = 0;
    for (const reader of this.readers.values()) count += reader.outstanding;
    return count;
  }

  /** Sessions with a walk running — observability/testing only. */
  get walksRunning(): number {
    return this.resolving.size;
  }

  /** Readers open, by share ('' for host paths) — observability/testing only. */
  get readerShares(): string[] {
    return [...this.readers.keys()];
  }

  private teardown(watch: SessionWatch): void {
    if (watch.debounce) { clearTimeout(watch.debounce); watch.debounce = null; }
    try { watch.watcher?.close(); } catch { /* already closed */ }
    watch.watcher = null;
    watch.fsWatched = false;
  }

  /**
   * Arm the fs.watch. Inside a repo, watch the directory that holds HEAD —
   * git rewrites HEAD atomically via rename, and watching the file directly
   * loses tracking after the rename on some platforms. Outside a repo, watch
   * the cwd itself so a `.git` appearing (git init/clone into cwd) triggers a
   * re-resolve.
   */
  private arm(sessionId: string, watch: SessionWatch): void {
    // Long spelling: libuv 1.52 mishandles an 8.3 short dir (watchTarget, #984).
    const target = watchTarget(watch.repo ? watch.repo.gitDir : watch.cwd);
    try {
      watch.watcher = this.watchFactory(target, (_event, filename) => {
        if (watch.repo) {
          // Only HEAD transitions matter (HEAD.lock → HEAD rename included).
          if (filename && !/^HEAD(\.lock)?$/i.test(String(filename))) return;
        } else if (filename && !/^(\.git|HEAD)$/.test(String(filename))) {
          // `.git` for init/clone; `HEAD` for a bare clone into the cwd,
          // which turns a known "not a repo" into unknown.
          return;
        }
        if (watch.debounce) clearTimeout(watch.debounce);
        watch.debounce = setTimeout(() => {
          watch.debounce = null;
          if (!watch.repo) {
            // `.git` may have just appeared — re-resolve and re-arm.
            this.update(sessionId, watch.cwd, watch.mapGitDir);
            return;
          }
          // A watch armed for offLoop reads HEAD through the reader too.
          if (watch.remote) void this.refreshHead(sessionId, watch);
          else this.readAndEmit(sessionId, watch);
        }, REREAD_DEBOUNCE_MS);
        watch.debounce.unref?.();
      });
      watch.fsWatched = true;
      watch.watcher.on('error', () => {
        // Directory vanished (worktree pruned, repo deleted) — drop the
        // watcher; the next cwd update re-arms.
        this.teardown(watch);
        // Outside a repo, "no branch" was known only while the watch could
        // see a `.git` appear; without it the answer is unknown again.
        if (!watch.repo && this.sessions.get(sessionId) === watch) this.readAndEmit(sessionId, watch);
      });
    } catch {
      // Watch target unreadable — degrade to "value at update time" only.
      watch.watcher = null;
    }
  }

  /** A HEAD event on a 'watched' repo: read HEAD through the reader, then emit. */
  private async refreshHead(sessionId: string, watch: SessionWatch): Promise<void> {
    if (!watch.repo) return;
    let head: GitContext | undefined;
    try { head = await readGitContextAsync(watch.repo, (probe) => this.probe(probe)); } catch { /* unknown */ }
    // Torn down, or replaced by a newer watch, meanwhile.
    if (this.sessions.get(sessionId) !== watch || !watch.watcher) return;
    watch.stalled = head === undefined;
    this.readAndEmit(sessionId, watch, head);
  }

  /**
   * A 'watched' cwd outside any repo: a `.git` (or bare `HEAD`) created
   * between the walk and the watch going live raised no event, so look once
   * more, through the reader, before calling the cwd absent. Emits either way.
   */
  private async recheckAbsent(sessionId: string, watch: SessionWatch): Promise<void> {
    let seen = true;
    try {
      const gitEntry = await this.probe({ op: 'stat', path: path.join(watch.cwd, '.git') });
      const headEntry = await this.probe({ op: 'stat', path: path.join(watch.cwd, 'HEAD') });
      seen = gitEntry !== 'missing' || headEntry !== 'missing';
    } catch { /* cannot tell: not known absent */ }
    if (this.sessions.get(sessionId) !== watch) return;
    if (seen) watch.conclusive = false;
    this.readAndEmit(sessionId, watch);
  }

  /**
   * The watch for a WSL share: one async probe round every REMOTE_POLL_MS.
   * Inside a repo, re-read HEAD; outside, look at the cwd's `.git` (and the
   * text of a `.git` file) and `HEAD`, and re-resolve when any of it changes
   * (a `git init`, a clone, a gitdir line written in place); an inconclusive
   * walk is also retried, backing off to once a minute. A round that misses
   * REMOTE_POLL_DEADLINE_MS reads as unknown and doubles the interval (up to
   * REMOTE_POLL_MAX_MS); no new round is queued while it is still out, and
   * its late answer is dropped. No git process is spawned.
   */
  private poll(sessionId: string, watch: SessionWatch): GitWatchHandle {
    let timer: NodeJS.Timeout | null = null;
    let closed = false;
    let interval = REMOTE_POLL_MS;
    /** The last round's probes are still queued or running. */
    let out = false;
    // A conclusive walk saw neither entry in the cwd; otherwise the first
    // round only records what is there.
    let entries: string | null = watch.conclusive ? 'missing missing ' : null;
    let walkEvery = 1;
    let roundsSinceWalk = 0;
    // Closing the poll cancels its read, so nothing waits on a share for a
    // pane that has gone.
    const rounds = new AbortController();
    const io: ProbeIo = (probe) => this.probe(probe, rounds.signal);
    const look = async (): Promise<{ head: GitContext } | { seen: string }> => {
      if (watch.repo) return { head: await readGitContextAsync(watch.repo, io) };
      const gitEntry = await io({ op: 'stat', path: path.join(watch.cwd, '.git') });
      const headEntry = await io({ op: 'stat', path: path.join(watch.cwd, 'HEAD') });
      // A `.git` file without a `gitdir:` line can be fixed in place.
      const gitText = gitEntry === 'file' ? await io({ op: 'read', path: path.join(watch.cwd, '.git') }) : '';
      return { seen: `${gitEntry} ${headEntry} ${gitText}` };
    };
    const tick = async () => {
      timer = null;
      if (out) {
        // Still waiting on the distro: queue nothing more behind it.
        interval = Math.min(interval * 2, REMOTE_POLL_MAX_MS);
        schedule();
        return;
      }
      out = true;
      const generation = this.generations.get(sessionId);
      const round = look().finally(() => { out = false; });
      const result = await within(round, REMOTE_POLL_DEADLINE_MS);
      if (closed) return;
      if (!this.isCurrent(sessionId, generation)) {
        // Read before a newer update(): that one's answer is the current one.
        schedule();
        return;
      }
      if (!result) {
        interval = Math.min(interval * 2, REMOTE_POLL_MAX_MS);
        watch.stalled = true;
        this.readAndEmit(sessionId, watch);
      } else {
        interval = REMOTE_POLL_MS;
        watch.stalled = false;
        if ('head' in result) {
          this.readAndEmit(sessionId, watch, result.head);
          if (watch.rewalk && ++roundsSinceWalk >= walkEvery) {
            roundsSinceWalk = 0;
            walkEvery = Math.min(walkEvery * 2, REMOTE_REWALK_MAX_ROUNDS);
            watch.rewalk = false;
            this.update(sessionId, watch.cwd, watch.mapGitDir);
          }
        } else {
          let again = entries !== null && result.seen !== entries;
          if (again) watch.changed = true;
          entries = result.seen;
          // An inconclusive walk may have met a passing error (a distro still
          // booting) anywhere up the tree: walk again, backing off.
          if (!watch.conclusive && ++roundsSinceWalk >= walkEvery) {
            roundsSinceWalk = 0;
            walkEvery = Math.min(walkEvery * 2, REMOTE_REWALK_MAX_ROUNDS);
            again = true;
          }
          this.readAndEmit(sessionId, watch);
          if (again) this.update(sessionId, watch.cwd, watch.mapGitDir);
        }
      }
      if (!closed) schedule();
    };
    const schedule = () => {
      timer = setTimeout(() => { void tick().catch(() => { if (!closed) schedule(); }); }, interval);
      timer.unref?.();
    };
    schedule();
    return {
      close() { closed = true; if (timer) clearTimeout(timer); timer = null; rounds.abort(); },
      on() { return this; },
    };
  }

  /** `head`: HEAD just read for a remote repo, kept as its current answer. */
  private readAndEmit(sessionId: string, watch: SessionWatch, head?: GitContext): void {
    if (head) watch.head = head;
    const ctx: GitContext = watch.stalled
      ? { branch: null, isWorktree: watch.repo?.isWorktree ?? false }
      : watch.repo
        ? watch.remote ? watch.head ?? { branch: null, isWorktree: watch.repo.isWorktree } : readGitContext(watch.repo)
        : watch.watcher && watch.conclusive
          ? { branch: null, isWorktree: false, absent: true }
          : { branch: null, isWorktree: false };
    const encoded = JSON.stringify(ctx);
    if (encoded === watch.lastEmitted) return;
    watch.lastEmitted = encoded;
    this.emit('git', { sessionId, ...ctx });
  }
}

