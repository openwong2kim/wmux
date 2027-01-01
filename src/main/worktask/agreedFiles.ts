// ─── The push check of a task started with `files` ──────────────────────────
//
// A bot that starts a code task may name the files it agreed to touch. Main
// is the only one who pushes that task's branch (taskPush.ts), so this is
// where the promise is held: the commit about to be pushed is compared with
// the default branch, and a change outside the list refuses the push. A task
// with no list is never looked at.
//
//   - The default branch is fetched from the remote into the task's relay and
//     read there. The repository's own `origin/<default>` is a ref the worker
//     can move, or one that is merely old.
//   - The change is what merging the commit would do to the default branch, so
//     what came in from there (merged or picked) does not count, undoing it
//     does, and a commit that puts a file back is enough. A task that did not
//     start on the default branch is not held to what the commit it started
//     at already had.
//   - Renames are read as a deletion and a new file: both paths must be in
//     the list. A submodule is its own path.
//   - A comparison that fails refuses the push under its own reason. The
//     owner's own Create PR does not pass here, so work is never locked in.

import { ADD_FILES_PREFIX, FRAGMENT_FOLDERS, fragmentFolderOf, parseNameStatusZ, pathsOutsideAgreed, shownPath, type ChangedPath } from '../../shared/agreedFiles';
import { parseMergeTreeOutput, supportsMergeTreeWriteTree } from '../git/siblingCollision';
import type { TaskGitRepo } from './taskPush';
import { LEDGER_CHANGED_PATHS_MAX, type LedgerChangedFiles } from '../../shared/ledger';

export interface AgreedFilesInput {
  /** What the task may change, as main recorded it (allowedFilesOf). */
  files: readonly string[];
  /** The commit about to be pushed. */
  sha: string;
  /** The remote's default branch, or null when it could not be read. */
  defaultBranch: string | null;
  /** The commit main created the task's branch from. */
  baseOid?: string;
  /** The task has ended: its resumed worker is the one that pushes. */
  ended?: boolean;
  /** The owner read the list on a card: its bot does not add to it alone. */
  ownerRead?: boolean;
  /** Gets what the comparison found, whether or not it refuses. */
  onCompared?: (changed: LedgerChangedFiles) => void;
}

export type AgreedFilesRefusal =
  | { ok: false; reason: 'outside-files'; error: string; outsideFiles: string[] }
  | { ok: false; reason: 'files-unchecked'; error: string };

/** How many paths a refusal names. */
const SHOWN = 10;

/** Main's own ref in the relay for the default branch it compares with. */
const DEFAULT_REF = 'refs/wmux/default';

/** How long the fetch of the default branch may take: what it takes is
 *  missing from the time the worker's tool leaves for the push
 *  (mcp/taskPush.ts adds as much). */
export const AGREED_FILES_FETCH_MS = 45_000;

const lines = (s: string): string[] => s.split('\n').map((l) => l.trim()).filter(Boolean);

interface Compared { changed: ChangedPath[]; outside: ChangedPath[]; restore: string }

/** No list, or one for the whole repository: nothing can lie outside. */
const wholeRepository = (files: readonly string[]): boolean => files.length === 0 || files.includes('.') || files.includes('**');

type Run = (args: string[], timeoutMs?: number) => Promise<{ code: number; stdout: string; stderr: string }>;

/** The paths `sha` changes, those outside the list (none without one), and in
 *  words the commit to put these back from. Throws an Error saying what could
 *  not be read. */
async function comparePaths(run: Run, url: string, input: AgreedFilesInput & { defaultBranch: string }, inWslDistro: boolean): Promise<Compared> {
  const need = async (args: string[], what: string, timeoutMs?: number): Promise<string> => {
    const r = await run(args, timeoutMs);
    if (r.code !== 0) throw new Error(`${what}: ${r.stderr.trim().slice(0, 300) || `git exited ${r.code}`}`);
    return r.stdout;
  };
  await need([
    'fetch', '--no-tags', '--recurse-submodules=no', '--no-write-fetch-head', '--no-auto-maintenance', '--no-write-commit-graph',
    '--', url, `+refs/heads/${input.defaultBranch}:${DEFAULT_REF}`,
  ], `origin's ${shownPath(input.defaultBranch)} could not be fetched within ${AGREED_FILES_FETCH_MS / 1000} s; task_fetch takes longer over it, and task_push then finds it there`, AGREED_FILES_FETCH_MS);
  const tip = (await need(['rev-parse', '--verify', '--quiet', `${DEFAULT_REF}^{commit}`], 'the default branch could not be read')).trim();
  const diff = async (from: string, to: string): Promise<ChangedPath[]> => parseNameStatusZ(
    await need(['diff-tree', '-r', '-z', '--name-status', '--no-renames', '--ignore-submodules=none', from, to], 'the changed files could not be listed'));
  const bases = lines((await run(['merge-base', '--all', tip, input.sha])).stdout);
  let changed: ChangedPath[];
  if (supportsMergeTreeWriteTree(await need(['--version'], 'git\'s version could not be read'))) {
    // The merge into the default branch, in the relay's objects only. Exit 1:
    // it has conflicts, named after the tree. Without renames: a folder main
    // renamed would otherwise move the branch's files.
    const r = await run(['-c', 'merge.renames=false', '-c', 'merge.directoryRenames=false', 'merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', tip, input.sha]);
    const merged = parseMergeTreeOutput(r.stdout);
    if ((r.code !== 0 && r.code !== 1) || !merged.ok) {
      throw new Error(`the branch could not be compared with the default branch: ${r.stderr.trim().slice(0, 300) || `git exited ${r.code}`}`);
    }
    // Both sides changed a conflicted file. The tree may hold main's side alone
    // (a file one side deleted, a binary), which reads as no change.
    const both = new Set(merged.conflicts);
    changed = [...(await diff(tip, merged.tree)).filter((c) => !both.has(c.path)), ...merged.conflicts.map((path) => ({ path, added: false }))];
  } else {
    // A git before 2.38 (Ubuntu 22.04's) cannot merge without a checkout. A
    // file the merge would change differs from the tip and from a merge base,
    // so nothing is missed; a file taken over from main that main changed
    // again since may count too.
    if (bases.length === 0) throw new Error('the branch and the default branch have no commit in common');
    // Path → how many of the bases do not have it: all of them, for a new file.
    const since = new Map<string, number>();
    for (const b of bases) for (const c of await diff(b, input.sha)) since.set(c.path, (since.get(c.path) ?? 0) + (c.added ? 1 : 0));
    changed = (await diff(tip, input.sha)).filter((c) => since.has(c.path)).map((c) => ({ path: c.path, added: c.added && since.get(c.path) === bases.length }));
  }
  let elsewhere: string | null = null;
  if (changed.length > 0 && input.baseOid !== undefined) {
    const r = await run(['merge-base', '--is-ancestor', input.baseOid, tip]);
    if (r.code !== 0 && r.code !== 1) throw new Error(`the commit the task started at could not be read: ${r.stderr.trim().slice(0, 300) || `git exited ${r.code}`}`);
    // Exit 1: the commit it started at is not on the default branch.
    if (r.code === 1) elsewhere = input.baseOid;
  }
  if (elsewhere) {
    // What that commit had changed already, and the task left as it was, is
    // not the task's. A file that came from the default branch later is not
    // among these, so undoing it still counts.
    const fork = lines((await run(['merge-base', tip, elsewhere])).stdout)[0];
    if (!fork) throw new Error('the commit the task started at and the default branch have no commit in common');
    const had = new Set((await diff(fork, elsewhere)).map((c) => c.path));
    const since = new Set((await diff(elsewhere, input.sha)).map((c) => c.path));
    changed = changed.filter((c) => since.has(c.path) || !had.has(c.path));
  }
  if (changed.length === 0 || wholeRepository(input.files)) return { changed, outside: [], restore: '' };
  // Whether the file system ignores case, as git found it when main made the
  // relay (the worker's own repository says it too, but the worker can write
  // that). A WSL distro's relay lies on the Windows drive, its repository not.
  const ignoreCase = !inWslDistro && (await run(['config', '--type=bool', '--get', 'core.ignorecase'])).stdout.trim() === 'true';
  let outside = pathsOutsideAgreed(input.files, changed, ignoreCase);
  if (outside.some((c) => fragmentFolderOf(c))) {
    const there = new Set((await need(['ls-tree', '-d', '-z', '--name-only', tip, '--', ...FRAGMENT_FOLDERS], 'the changelog folder could not be read')).split('\0'));
    const goesAlong = (folder: string | null): boolean => folder !== null && there.has(folder);
    outside = outside.filter((c) => !goesAlong(fragmentFolderOf(c)));
  }
  // Where the worker finds the files as they were: with more than one merge
  // base only the default branch's tip is right for every file.
  const onDefault = (bases.length === 1 ? bases[0] : tip).slice(0, 12);
  return { changed, outside, restore: elsewhere ? `${elsewhere.slice(0, 12)}, where this task started (in ${onDefault} for a file that came in from the default branch since),` : onDefault };
}

/** Why main does not push `input.sha`, or null when all it changes is in the
 *  list. Never throws. */
export async function agreedFilesRefusal(repo: Pick<TaskGitRepo, 'inRelay' | 'inWslDistro'>, url: string, input: AgreedFilesInput): Promise<AgreedFilesRefusal | null> {
  const unchecked = (why: string): AgreedFilesRefusal => ({
    ok: false,
    reason: 'files-unchecked',
    error: `not pushed: this task may change only ${listed(input.files)}, and what the branch changed could not be compared with that (${why}). `
      + `Your commits are safe. Run task_push again; if it fails the same way, report this message to the bot that started the task: ${OWNER_BUTTON}`,
  });
  if (wholeRepository(input.files)) return null;
  const { defaultBranch } = input;
  if (!defaultBranch) return unchecked('origin\'s default branch could not be read');
  const r = await repo.inRelay(url, async (run) => {
    try {
      return await comparePaths(run, url, { ...input, defaultBranch }, repo.inWslDistro);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  });
  if (!r.ok) return unchecked(r.error);
  if (typeof r.value === 'string') return unchecked(r.value);
  const { outside, restore } = r.value;
  input.onCompared?.(changedRecord(input.sha, r.value));
  if (outside.length === 0) return null;
  const paths = outside.slice(0, SHOWN).map((c) => shownPath(c.path));
  return { ok: false, reason: 'outside-files', error: outsideFilesText(input, paths, outside.length, restore), outsideFiles: paths };
}

/** The names as git has them: the ledger masks them before it cuts any. */
function changedRecord(sha: string, c: Compared): LedgerChangedFiles {
  const first = (paths: readonly ChangedPath[]): string[] => paths.slice(0, LEDGER_CHANGED_PATHS_MAX).map((p) => p.path);
  return { headSha: sha, count: c.changed.length, paths: first(c.changed), outsideCount: c.outside.length, outside: first(c.outside) };
}

/** What `sha` changes, for a task whose push is held to no list: the same
 *  comparison. Null when it could not be made. Never throws. */
export async function changedFilesOf(repo: Pick<TaskGitRepo, 'inRelay' | 'inWslDistro'>, url: string, input: { sha: string; defaultBranch: string | null; baseOid?: string }): Promise<LedgerChangedFiles | null> {
  const { defaultBranch } = input;
  if (!defaultBranch) return null;
  try {
    const r = await repo.inRelay(url, (run) => comparePaths(run, url, { ...input, files: [], defaultBranch }, repo.inWslDistro));
    return r.ok ? changedRecord(input.sha, r.value) : null;
  } catch {
    return null;
  }
}

/** What stays open when nothing else does. */
const OWNER_BUTTON = 'the owner can publish the branch with their own Create PR button, which no bot or worker can ask wmux to press';

function outsideFilesText(input: AgreedFilesInput, paths: readonly string[], count: number, restore: string): string {
  const more = count > paths.length ? ` and ${count - paths.length} more` : '';
  // An ended task takes no status, and its worker no message while it runs:
  // the bot adds the files when it resumes the worker again.
  const ask = input.ended
    ? `say in your last reply which paths and why, and end the turn. The bot can allow them once you were stopped, when it resumes you with worker_resume and a line of its own in the message: "${ADD_FILES_PREFIX}path, path"`
    : `set your ledger row to input_required and name the paths and why. The bot can allow them with worker_message and a line of its own in the message: "${ADD_FILES_PREFIX}path, path". Then run task_push again`;
  return `not pushed: this task may change only ${listed(input.files)}, and the branch also changes ${paths.join(', ')}${more}. `
    + `Take those changes out: a new commit that puts the files back as they are in ${restore} is enough, then run task_push again. `
    + (input.ownerRead
      ? `The owner read that list before the task started, so neither you nor the bot can add to it. If the job needs those changes, ${input.ended ? 'say so in your last reply' : 'set your ledger row to input_required and say so'}, for the bot to tell the owner: ${OWNER_BUTTON}.`
      : `If the job needs them, ask the bot that started this task: ${ask}. If the bot answers that it cannot add them, do not ask again: ${OWNER_BUTTON}.`);
}

function listed(files: readonly string[]): string {
  const shown = files.slice(0, SHOWN).map(shownPath).join(', ');
  return files.length > SHOWN ? `${shown} and ${files.length - SHOWN} more` : shown;
}
