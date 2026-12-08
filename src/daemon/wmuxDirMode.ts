import fs from 'node:fs';

export type WmuxDirModeOutcome =
  | 'skipped-platform'
  | 'missing'
  | 'not-a-directory'
  | 'foreign-owner'
  | 'already-private'
  | 'tightened'
  | 'failed';

export interface WmuxDirModeDeps {
  platform: NodeJS.Platform;
  uid: number | undefined;
  lstat: (p: string) => fs.Stats;
  chmod: (p: string, mode: number) => void;
}

const defaultDeps = (): WmuxDirModeDeps => ({
  platform: process.platform,
  uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
  lstat: (p) => fs.lstatSync(p),
  chmod: (p, mode) => fs.chmodSync(p, mode),
});

/**
 * Make the wmux data directory private to its owner (0700) on POSIX.
 *
 * `mkdirSync(..., { mode: 0o700 })` only applies when the daemon is the one
 * that creates the directory. When the CLI, the desktop app or an older build
 * created it first, it inherits the process umask (commonly 0002 or 0022), so
 * every sub-directory and every file not written with an explicit mode (the
 * daemon log, the event log, the socket) becomes readable by other local
 * users once the home directory is traversable. Tightening the one parent
 * directory closes all of them at once without touching the umask the
 * daemon's PTY children inherit.
 *
 * Never follows a link and never touches a directory another user owns.
 */
export function tightenWmuxDirMode(dir: string, deps: WmuxDirModeDeps = defaultDeps()): WmuxDirModeOutcome {
  if (deps.platform === 'win32') return 'skipped-platform';
  let st: fs.Stats;
  try {
    st = deps.lstat(dir);
  } catch {
    return 'missing';
  }
  if (!st.isDirectory() || st.isSymbolicLink()) return 'not-a-directory';
  if (deps.uid !== undefined && st.uid !== deps.uid) return 'foreign-owner';
  if ((st.mode & 0o077) === 0) return 'already-private';
  try {
    deps.chmod(dir, 0o700);
    return 'tightened';
  } catch {
    return 'failed';
  }
}
