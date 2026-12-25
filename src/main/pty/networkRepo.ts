import fs from 'node:fs';
import path from 'node:path';
import { containsControlChars, isUncOrDevicePath } from '../../shared/cwdShape';
import { askInTurn, driveOf, SilentDrive } from '../../shared/driveLanes';
import { mayReadGitDir } from '../../shared/networkServers';
import type { DriveTrouble } from '../../shared/suspendedSession';
import { answerAsync, within, type Probe, type ProbeAnswer } from './gitContextWatch';

// Asked before wmux starts git or gh in a pane's folder on its own: would git
// come to a repository at a network address that is not opened
// (networkServers.ts)? Reads the files git finds its repository by, never such
// an address.

/** How long a look may take in all. */
const LOOK_MS = 10_000;

/**
 * Why git is not started in a folder: its repository is at a network address
 * that is not opened; a drive on the way does not answer, and git would wait
 * on it too; or it cannot be told, as a file on the way cannot be read or the
 * person's drives are not known.
 */
export type RepoRefusal = 'network' | 'silent' | 'unknown';
/** What git makes of a folder: no repository, or one it goes no further than. */
type Found = 'none' | 'here' | RepoRefusal;

/** Why git is not to be started in `startDir`; null when it may be, as always off Windows. */
export async function networkRepoRefusal(startDir: string): Promise<RepoRefusal | null> {
  if (process.platform !== 'win32') return null;
  const look = lookUp(startDir).catch((err: unknown): Found => (err instanceof SilentDrive ? 'silent' : 'unknown'));
  const found = await within(look, LOOK_MS) ?? 'silent';
  return found === 'none' || found === 'here' ? null : found;
}

/** What a drive gets that has to start up, or to connect, first. For something that waits alone, with nothing else held up. */
export const DRIVE_PATIENCE_MS = 30_000;
/** The same for the start of a chat: the app waits 30 s for its answer. */
export const CHAT_DRIVE_PATIENCE_MS = 10_000;
/** How soon it is asked again meanwhile. */
const AGAIN_MS = 250;
/** What a look fails with where the drive does answer. */
const OF_THE_FOLDER = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG', 'EINVAL']);

/** On a Mac: where a disk or a server is while it is connected. */
const VOLUME = /^\/Volumes\/[^/]+/;

/**
 * What is wrong with the drive `dir` is really on, asked off this thread:
 * `silent` where it does not answer or cannot be reached, `missing` where there
 * is none, as for a disk that is not plugged in. Null where it can be used,
 * also when the folder itself is not there or may not be read; for a network
 * address, which is not asked about; and outside Windows for anything but a
 * folder on a volume of a Mac.
 */
export async function driveTrouble(dir: string): Promise<DriveTrouble | null> {
  return (await troubleOnTheWay(dir))?.trouble ?? null;
}

/** The same with the drive it is about, by the name driveOf gives it: the one `dir` leads to, or a link on the way. */
export async function troubleOnTheWay(dir: string): Promise<{ trouble: DriveTrouble; drive: string } | null> {
  const windows = process.platform === 'win32';
  if (windows ? isUncOrDevicePath(dir) : process.platform !== 'darwin' || !VOLUME.test(dir)) return null;
  let at = dir;
  try {
    if (windows) at = await placeOnDrive(dir);
    const isThere = (place: string): Promise<boolean> => askInTurn(driveOf(at), () => fs.promises.stat(place)).then(() => true, (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false;
      throw err;
    });
    return await isThere(at) || await isThere(windows ? path.parse(at).root : (VOLUME.exec(at) as RegExpExecArray)[0]) ? null : { trouble: 'missing', drive: driveOf(at) };
  } catch (err) {
    if (OF_THE_FOLDER.has((err as NodeJS.ErrnoException).code ?? '')) return null;
    return { trouble: 'silent', drive: err instanceof SilentDrive ? err.drive : driveOf(at) };
  }
}

/**
 * Whether the drive `dir` is really on answers. It comes before wmux looks at a
 * folder directly, or starts a program in it: both hold this thread up for as
 * long as the drive is silent. True for a folder that is not there, or whose
 * drive is not. A drive that does not answer is asked again for `patience`
 * milliseconds.
 */
export async function folderAnswers(dir: string, patience = 0): Promise<boolean> {
  if (process.platform !== 'win32') return true;
  const end = Date.now() + patience;
  while (await driveTrouble(dir) === 'silent') {
    if (Date.now() >= end) return false;
    await new Promise((resolve) => setTimeout(resolve, AGAIN_MS));
  }
  return true;
}

/** The questions of the looks that are under way. Looks at once share the ones about the folders above. */
const asking = new Map<string, Promise<ProbeAnswer>>();

/** Asked in the lane of the drive or share the path is on. */
const ask = (probe: Probe): Promise<ProbeAnswer> => {
  const what = `${probe.op} ${probe.path}`;
  const answer = asking.get(what)
    ?? askInTurn(driveOf(probe.path), () => answerAsync(probe)).finally(() => { asking.delete(what); });
  asking.set(what, answer);
  return answer;
};

/** From `startDir` up, through the folders it is really in, as far as git goes. */
async function lookUp(startDir: string): Promise<Found> {
  const named = placeIn(startDir, '');
  if (named === null) return 'unknown';
  const dir = await withoutLinks(named);
  const found = await walkUp(dir);
  if (found !== 'none') return found;
  // A drive letter can stand for a folder. What is above that counts too.
  const behind = await ask({ op: 'realpath', path: path.parse(dir).root });
  return behind === null || path.dirname(behind) === behind ? 'none' : walkUp(path.dirname(behind));
}

/**
 * Where a question about the drive of `dir` goes: the folder it is really in.
 * Its name is taken as in a look; of one that is not taken, the drive it starts
 * on is asked about, and nothing else.
 */
export async function placeOnDrive(dir: string): Promise<string> {
  const place = placeIn(dir, '');
  return place === null ? path.parse(path.resolve(dir)).root : withoutLinks(place);
}

/** Links on the way are read, not followed: the question is for the drive they lead to. */
export async function withoutLinks(dir: string): Promise<string> {
  for (let links = 0; links < 40; links++) {
    const { root } = path.parse(dir);
    const names = dir.slice(root.length).split(/[\\/]+/).filter(Boolean);
    let to: string | null = null;
    for (let i = 1; to === null && i <= names.length; i++) {
      const at = path.join(root, ...names.slice(0, i));
      to = await ask({ op: 'readlink', path: at });
      if (to !== null) dir = path.resolve(path.dirname(at), to, ...names.slice(i));
    }
    if (to === null) return dir;
  }
  throw Object.assign(new Error('too many links'), { code: 'ELOOP' });
}

/** From this length of a folder's path on, git does not see all files of a repository in it, and may go on up. */
const LONG_PATH = 260 - '/.git/commondir'.length;

async function walkUp(dir: string): Promise<Found> {
  for (;;) {
    const found = await foundIn(dir);
    if (found === 'here' && dir.length >= LONG_PATH) return 'unknown';
    const up = path.dirname(dir);
    if (found !== 'none' || up === dir) return found;
    dir = up;
  }
}

/** What git finds in `dir`: its `.git`, else `dir` as a bare repository. */
async function foundIn(dir: string): Promise<Found> {
  const dotGit = path.join(dir, '.git');
  const kind = await ask({ op: 'stat', path: dotGit });
  if (kind === 'error') return 'unknown';
  if (kind === 'file') {
    const text = await ask({ op: 'read', path: dotGit });
    if (text === null) return 'unknown';
    // git goes no further than a `.git` file, whether it can use it or not.
    if (!text.startsWith('gitdir: ')) return 'here';
    const target = placeIn(text.slice('gitdir: '.length).replace(/[\r\n]+$/, ''), dir);
    if (target === null) return 'unknown';
    const found = await refusalOf(target, dir) ?? await asRepository(target);
    return found === 'none' ? 'here' : found;
  }
  const inDotGit = kind === 'missing' ? 'none' : await asRepository(dotGit);
  return inDotGit === 'none' ? asRepository(dir) : inDotGit;
}

/** A name that git does not write: bytes that are no text, a drive without its root, a part that ends in a period or a space. */
const ODD_NAME = /\uFFFD|^[^\\/]:(?![\\/])|(?:^|[\\/])(?!\.{1,2}(?:[\\/]|$))[^\\/]*[. ](?:[\\/]|$)/;
/**
 * The place that a file in the folder `from` names: as it is written, as git
 * takes it, and from there where it is relative. Null for a name that git does
 * not write. A pane's own folder is taken the same way.
 */
const placeIn = (named: string, from: string): string | null =>
  (containsControlChars(named) || ODD_NAME.test(named) ? null : isUncOrDevicePath(named) ? named : path.resolve(from, named));

/** Why `gitDir`, named by a file in `from`, is not opened; null when it is. */
async function refusalOf(gitDir: string, from: string): Promise<RepoRefusal | null> {
  // By its real path a folder on a mapped drive is on that drive's server.
  const at = isUncOrDevicePath(gitDir) ? await ask({ op: 'realpath', path: from }) : null;
  const may = await mayReadGitDir(gitDir, at ?? from);
  return may ? null : may === undefined ? 'unknown' : 'network';
}

/** git's own test of a git dir: a valid `HEAD`, then `objects` and `refs`, which are where a `commondir` file says. */
async function asRepository(gitDir: string): Promise<Found> {
  const headFile = path.join(gitDir, 'HEAD');
  const kind = await ask({ op: 'stat', path: headFile });
  if (kind === 'missing' || kind === 'dir') return 'none';
  const head = kind === 'file' ? await ask({ op: 'read', path: headFile }) : null;
  if (head === null) return 'unknown';
  // git reads this much of it.
  const start = head.slice(0, 255);
  if (!/^ref:[ \t\n\r]*refs\//.test(start) && !/^[0-9a-f]{40}/i.test(start)) return 'none';

  const file = path.join(gitDir, 'commondir');
  let common = gitDir;
  if ((await ask({ op: 'stat', path: file })) !== 'missing') {
    const named = await ask({ op: 'read', path: file });
    if (named === null) return 'unknown';
    const place = placeIn(named.replace(/[\r\n]+$/, ''), gitDir);
    if (place === null) return 'unknown';
    common = place;
    const refusal = await refusalOf(common, gitDir);
    if (refusal) return refusal;
  }
  for (const part of ['objects', 'refs']) {
    const st = await ask({ op: 'stat', path: path.join(common, part) });
    if (st === 'missing' || st === 'error') return 'none';
  }
  return 'here';
}
