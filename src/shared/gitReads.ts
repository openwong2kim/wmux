// How wmux runs git where it reads a repository on its own: the branch and the
// change counts beside a pane and in Fleet, and files two worktrees both
// change. The person's git settings apply as in a terminal. Of the settings
// kept in the repository, the ones that name a program do not: its file system
// monitor, its content filters and merge drivers (repositoryProgramArgs), its
// diff and signature programs. Nothing is fetched, and the index is read,
// never written. A submodule has settings of its own, so a command that reads
// files takes `--ignore-submodules=dirty`: a submodule at another commit is
// seen, changes inside it are not. The phone's diff has GIT_READ_SETTINGS too.
// All of it holds for Microsoft's build of git as well, which has settings and
// hooks of its own for VFS for Git and Scalar.
import fs from 'node:fs';
import path from 'node:path';
import { askInTurn, SilentDrive } from './driveLanes';
import { parseRawGitConfigList } from './taskGitRelay';

/** Microsoft's build of git asks a virtual file system about the files whenever it reads the index. */
const NO_VIRTUAL_FILES = ['-c', 'core.virtualFilesystem='] as const;

/**
 * `-c` settings of a read that has looked at the repository's settings
 * (programArgsIn), which name no virtual file system then. Nor do these: on
 * Windows any git leaves the person's file system monitor off where one is
 * named, an empty name included.
 */
export const GIT_KNOWN_READ_SETTINGS: readonly string[] = [
  '-c', 'core.fsmonitor=false',
  '-c', 'diff.external=',
  '-c', 'diff.submodule=short',
  '-c', 'log.showSignature=false',
  // `git diff` leaves the index as it is; GIT_OPTIONAL_LOCKS does that for `git status`.
  '-c', 'diff.autoRefreshIndex=false',
  // What is missing is not fetched by Microsoft's build either, which has two more ways to.
  '-c', 'core.virtualizeObjects=false',
  '-c', 'core.useGvfsHelper=false',
];
/** `-c` settings of every other such read. A patch also takes `--no-ext-diff --no-textconv`. */
export const GIT_READ_SETTINGS: readonly string[] = [...NO_VIRTUAL_FILES, ...GIT_KNOWN_READ_SETTINGS];

/** For every such git, and the ones that `gh` and `glab` start: Microsoft's build runs no hook before and after the command. */
export const NO_COMMAND_HOOKS: Readonly<Record<string, string>> = { COMMAND_HOOK_LOCK: 'true' };

/** Whether git only looks up names, commits and files in conflict. `args` may start with options of git's own. */
function isLookup(args: readonly string[]): boolean {
  let at = 0;
  while (args[at]?.startsWith('-')) at += args[at] === '-c' || args[at] === '-C' ? 2 : 1;
  const [command, ...rest] = args.slice(at);
  if (command === 'worktree') return rest[0] === 'list';
  if (command === 'remote') return rest[0] === 'get-url';
  if (command === 'ls-files') return rest[0] === '--unmerged';
  // With a second name it writes, with `-d` it deletes.
  if (command === 'symbolic-ref') return rest.filter((a) => !a.startsWith('-')).length === 1 && !rest.some((a) => a === '-d' || a === '--delete');
  return command === 'rev-parse' || command === 'merge-base';
}

/**
 * What git takes besides where wmux runs it as by hand (main/git/git.ts):
 * nothing, but for a lookup. That one is the same with every build of git. A
 * commit it lacks it still fetches: where wmux looks one up on its own, it
 * does so by GIT_READ_SETTINGS.
 */
export const lookupExtras = (args: readonly string[]): { args: readonly string[]; env?: Readonly<Record<string, string>> } =>
  isLookup(args) ? { args: NO_VIRTUAL_FILES, env: NO_COMMAND_HOOKS } : { args: [] };

/** Environment of the reads the app does on its own. */
export const GIT_READ_ENV: Readonly<Record<string, string>> = {
  GIT_OPTIONAL_LOCKS: '0',
  // A partial clone does not fetch the objects it lacks: git 2.45 and later by
  // the first, any git by the second, which leaves it no transport.
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: 'none',
  ...NO_COMMAND_HOOKS,
};

const FILTER_COMMANDS = ['clean', 'smudge', 'process'] as const;
/** git-lfs's filter commands as `git lfs install` writes them, now and in earlier versions. */
const LFS_COMMAND = /^git-lfs (?:clean (?:-- )?%f|smudge (?:--skip )?(?:-- )?%f|filter-process(?: --skip)?)$/;

/** What git does for a file with no merge driver, as a driver. A file that is no text is a conflict. */
const TEXT_MERGE = 'git merge-file -q %A %O %B || exit 1';

/** Whether `-c` can carry the name of this filter or driver. */
const isNameable = (name: string): boolean => !/[=\uFFFD]/.test(name);
const isOwn = (scope: string): boolean => scope === 'local' || scope === 'worktree';
/** git's own words for yes and no, or no value. */
const YES = /^(?:true|yes|on|1)$/i;
const NO = /^(?:false|no|off|0|)$/i;

/**
 * `-c` settings under which a read uses none of the content filters and merge
 * drivers that the repository's own settings define: each is what the person's
 * settings make of it, else a filter is off and a driver is git's own text
 * merge. git-lfs set up for this one repository stays on, and so does the
 * driver `true`, which keeps one side. The person's file system monitor is on
 * as they set it, and git's own, which `true` stands for. `list` is the output
 * of `git config -z --list --show-scope`. Throws when the settings hold one
 * that cannot be replaced this way, and where a virtual file system gives the
 * files.
 */
export function repositoryProgramArgs(list: string): string[] {
  const own = new Map<string, Record<string, string>>();
  const person = new Map<string, Record<string, string>>();
  let monitor = '';
  for (const { scope, key, value } of parseRawGitConfigList(list)) {
    if (key === 'core.fsmonitor' && scope !== 'command') monitor = !isOwn(scope) || YES.test(value) ? value : '';
    // Nothing `-c` can take back, and files that git does not know by itself.
    if ((isOwn(scope) && /^lfs\.extension\./i.test(key)) || (key === 'core.virtualfilesystem' && value)) {
      throw new Error(`the repository's git config sets ${key}`);
    }
    const m = /^((?:filter|merge)\..*)\.(clean|smudge|process|required|driver)$/s.exec(key);
    if (!m) continue;
    const named = isOwn(scope) ? own : person;
    named.set(m[1], { ...named.get(m[1]), [m[2]]: value });
  }
  const args = NO.test(monitor) ? [] : ['-c', `core.fsmonitor=${monitor}`];
  for (const [name, set] of own) {
    if (FILTER_COMMANDS.every((k) => set[k] === undefined || LFS_COMMAND.test(set[k])) && (set.driver === undefined || set.driver === 'true')) continue;
    if (!isNameable(name)) throw new Error('the repository\'s git config names a filter or merge driver that cannot be replaced');
    const theirs = person.get(name);
    if (set.driver !== undefined) {
      args.push('-c', `${name}.driver=${theirs?.driver ?? TEXT_MERGE}`);
      continue;
    }
    for (const k of FILTER_COMMANDS) if (set[k] !== undefined) args.push('-c', `${name}.${k}=${theirs?.[k] ?? ''}`);
    // An emptied `process` keeps git from using `clean` and `smudge` too, and a required filter that is off is an error.
    const off = !theirs || (set.process !== undefined && !theirs.process);
    args.push('-c', `${name}.required=${off ? 'false' : theirs.required ?? 'false'}`);
  }
  return args;
}

/** Runs git with these arguments in one folder; its output. Rejects when git fails. */
export type GitRead = (args: string[]) => Promise<string>;

/** The drives a folder and its repository's settings are on, by the names of their lanes. */
interface Drives {
  folder: string;
  settings: string;
}
interface Known {
  /** The git dir and the common dir, as git printed them. */
  dirs: string[];
  drives: Drives;
  stamp: string;
  args: readonly string[];
  until: number;
}
const known = new Map<string, Known>();
/** The looks that are still running, by folder. */
const looks = new Map<string, Promise<readonly string[]>>();
/** Bound on remembered folders. */
const KNOWN_MAX = 256;
/** How long arguments stand that hold some of the person's settings, which can change on their own. */
const PERSONS_MS = 5 * 60_000;

/**
 * repositoryProgramArgs for the repository git finds from `cwd`. Git is asked
 * once per folder, and again only when what it answered from has changed. One
 * look per folder at a time: where git does not come back, no second one is
 * started beside it.
 */
export function programArgsIn(cwd: string, git: GitRead): Promise<readonly string[]> {
  const running = looks.get(cwd) ?? lookIn(cwd, git).finally(() => looks.delete(cwd));
  looks.set(cwd, running);
  return running;
}

async function lookIn(cwd: string, git: GitRead): Promise<readonly string[]> {
  const before = known.get(cwd);
  if (before && performance.now() < before.until && before.stamp === (await stampOf(cwd, before.dirs, before.drives))) return before.args;
  known.delete(cwd);
  const printed = (await git(['rev-parse', '--absolute-git-dir', '--git-common-dir'])).split('\n');
  const dirs = printed.slice(0, 2);
  const drives = await drivesOf(cwd, dirs);
  const stamp = await stampOf(cwd, dirs, drives);
  const list = await git(['config', '-z', '--list', '--show-scope']).catch(async (err: { code?: unknown }) => {
    if (err.code !== 129) throw err;
    // Before git 2.26 it does not tell whose a setting is: each counts as the repository's.
    return (await git(['config', '-z', '--list'])).split('\0').filter(Boolean).map((entry) => `local\0${entry}\0`).join('');
  });
  const args = repositoryProgramArgs(list);
  // A file the repository's settings include can change without them. A name
  // with a line break in it does not say which files to go by.
  const includes = parseRawGitConfigList(list).some((e) => isOwn(e.scope) && /^include(?:if)?\./i.test(e.key));
  if (!includes && printed.length === 3) {
    if (known.size >= KNOWN_MAX) known.delete(known.keys().next().value as string);
    known.set(cwd, { dirs, drives, stamp, args, until: args.length ? performance.now() + PERSONS_MS : Infinity });
  }
  return args;
}

/** Asked about a folder git has just answered for, in a lane of its own while its drive is not known. */
async function drivesOf(cwd: string, dirs: readonly string[]): Promise<Drives> {
  const laneOf = async (dir: string): Promise<string> => {
    const st = await askInTurn(cwd, () => fs.promises.stat(dir).catch(() => null));
    return st ? `drive ${st.dev}` : cwd;
  };
  const start = await askInTurn(cwd, () => fs.promises.realpath(cwd));
  return { folder: await laneOf(start), settings: await laneOf(path.resolve(start, dirs[1])) };
}

/**
 * What git goes by from `cwd` to find a repository and to read its settings,
 * as one text that stays the same while none of it changes. Only looked at,
 * never opened. Fails where one of the drives is silent.
 */
async function stampOf(cwd: string, dirs: readonly string[], drives: Drives): Promise<string> {
  const start = await askInTurn(drives.folder, () => fs.promises.realpath(cwd));
  const [gitDir, commonDir] = dirs.map((d) => path.resolve(start, d));
  const marks = [start];
  for (const file of [path.join(gitDir, 'HEAD'), path.join(gitDir, 'commondir'), path.join(gitDir, 'config.worktree'), path.join(commonDir, 'config')]) {
    marks.push(await mark(file, drives.settings));
  }
  // Every level up to the root: a repository can be made between here and
  // there, in a `.git` or, for git before 2.38, as the folder itself.
  for (let dir = start, up = path.dirname(dir); ; dir = up, up = path.dirname(dir)) {
    const dotGit = path.join(dir, '.git');
    marks.push(await mark(dotGit, drives.folder));
    for (const at of marks[marks.length - 1] === 'ENOENT' ? [dir] : [dotGit, dir]) {
      marks.push(await mark(path.join(at, 'HEAD'), drives.folder));
      if (marks[marks.length - 1] !== 'ENOENT') for (const part of ['objects', 'refs']) marks.push(await mark(path.join(at, part), drives.folder));
    }
    if (up === dir) return marks.join('\n');
  }
}

async function mark(file: string, drive: string): Promise<string> {
  try {
    const st = await askInTurn(drive, () => fs.promises.stat(file));
    // A folder's own times change with every file made in it.
    return st.isDirectory() ? `${st.ino}` : `${st.ino} ${st.size} ${st.mtimeMs} ${st.ctimeMs}`;
  } catch (err) {
    if (err instanceof SilentDrive) throw err;
    return String((err as NodeJS.ErrnoException).code);
  }
}
