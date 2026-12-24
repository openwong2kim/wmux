import { execFile, execFileSync } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { isUncOrDevicePath } from './cwdShape';

// Which git dirs named by a `.git` file wmux opens. Git writes a repository on
// a mapped drive by its server (`gitdir: //server/share/repo/…` in each of its
// worktrees), so an address on a server the person has a drive from stands for
// that drive and is opened. One on any other server is not, and none is while
// the drives are not known. `net use` lists them, run only once such an
// address turns up; the server itself is asked nothing.

const execFileAsync = promisify(execFile);
const NET = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'net.exe');
/** Given up after 2 s. */
const OPTIONS = { encoding: 'utf8', timeout: 2_000, windowsHide: true } as const;
/** How long the last answer, or none, stands for a server that has no drive in it. */
export const ASK_AGAIN_MS = 30_000;

/** The servers the drives led to when `net use` last answered; null before it did. */
let servers: ReadonlySet<string> | null = null;
let askedAt = Number.NEGATIVE_INFINITY;
let asking: Promise<void> | null = null;

/** The servers in what `net use` prints: a line holds a drive letter, then the address it leads to. */
export function serversIn(stdout: string): Set<string> {
  return new Set([...stdout.matchAll(/\b[A-Z]:\s+\\\\([^\\\s]+)\\/gi)].map((m) => m[1].toLowerCase()));
}

const isDue = () => performance.now() - askedAt >= ASK_AGAIN_MS;
/** Null: no answer, which leaves what was known. */
function learn(stdout: string | null): void {
  askedAt = performance.now();
  if (stdout !== null) servers = serversIn(stdout);
}

/** Runs `net use` off this thread, one at a time. Never fails. */
function ask(): Promise<void> {
  if (!asking && isDue()) {
    asking = Promise.resolve()
      .then(() => execFileAsync(NET, ['use'], OPTIONS))
      .then((r) => learn(r.stdout), () => learn(null))
      .then(() => { asking = null; });
  }
  return asking ?? Promise.resolve();
}

/** Test hook: forget the drives. */
export function forgetServers(): void {
  servers = null;
  askedAt = Number.NEGATIVE_INFINITY;
  asking = null;
}

/** The server of a network path, lower case; for a device path, its device. Null for any other path. */
function serverOf(p: string): string | null {
  if (!isUncOrDevicePath(p)) return null;
  return /^[\\/]{2}((?:[?.][\\/](?:unc[\\/])?)?[^\\/]*)/i.exec(p)?.[1].replace(/\//g, '\\').toLowerCase() ?? null;
}

/** The server `gitDir` is on; null for one that is not on the network, or on the same server as the folder `from`. */
function otherServer(gitDir: string, from: string): string | null {
  // No folder on Windows has a `?` in its name, so such a path is not opened.
  if (process.platform === 'win32' && gitDir.slice(path.win32.parse(gitDir).root.length).includes('?')) return '?';
  const server = serverOf(gitDir);
  return server === serverOf(from) ? null : server;
}

/**
 * Whether wmux opens `gitDir`, named by a file in the folder `from`. False on
 * a server neither `from` nor a drive of the person's is on; undefined where
 * `net use` has not told, which is no leave to open it either.
 */
export async function mayReadGitDir(gitDir: string, from: string): Promise<boolean | undefined> {
  const server = otherServer(gitDir, from);
  if (server === null || servers?.has(server)) return true;
  await ask();
  return servers?.has(server);
}

/**
 * mayReadGitDir for a caller that cannot await it: by what is known now, and
 * the drives are asked for in the background. With `wait` (a bot's launch,
 * refused otherwise) this thread asks for them each time.
 */
export function mayReadGitDirSync(gitDir: string, from: string, { wait = false } = {}): boolean | undefined {
  const server = otherServer(gitDir, from);
  if (server === null || servers?.has(server)) return true;
  if (!wait) {
    void ask();
  } else {
    try {
      learn(execFileSync(NET, ['use'], { ...OPTIONS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }));
    } catch {
      learn(null);
    }
  }
  return servers?.has(server);
}
