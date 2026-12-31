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
import type { TaskGitRepo } from './taskPush';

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
}

export type AgreedFilesRefusal =
  | { ok: false; reason: 'outside-files'; error: string; outsideFiles: string[] }
  | { ok: false; reason: 'files-unchecked'; error: string };

/** How many paths a refusal names. */
const SHOWN = 10;

/** Main's own ref in the relay for the default branch it compares with. */
const DEFAULT_REF = 'refs/wmux/default';

const lines = (s: string): string[] => s.split('\n').map((l) => l.trim()).filter(Boolean);

type Run = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

/** The paths `sha` changes outside the list, and the commit to put them back
 *  from. Throws an Error saying what could not be read. */
async function outsidePaths(run: Run, url: string, input: AgreedFilesInput & { defaultBranch: string }, inWslDistro: boolean): Promise<{ outside: ChangedPath[]; restore: string }> {
  const need = async (args: string[], what: string): Promise<string> => {
    const r = await run(args);
    if (r.code !== 0) throw new Error(`${what}: ${r.stderr.trim().slice(0, 300) || `git exited ${r.code}`}`);
    return r.stdout;
  };
  await need([
    'fetch', '--no-tags', '--recurse-submodules=no', '--no-write-fetch-head', '--no-auto-maintenance', '--no-write-commit-graph',
    '--', url, `+refs/heads/${input.defaultBranch}:${DEFAULT_REF}`,
  ], `origin's ${shownPath(input.defaultBranch)} could not be fetched`);
  const tip = (await need(['rev-parse', '--verify', '--quiet', `${DEFAULT_REF}^{commit}`], 'the default branch could not be read')).trim();
  const diff = async (from: string, to: string): Promise<ChangedPath[]> => parseNameStatusZ(
    await need(['diff-tree', '-r', '-z', '--name-status', '--no-renames', '--ignore-submodules=none', from, to], 'the changed files could not be listed'));
  // The merge into the default branch, in the relay's objects only. Exit 1: it
  // has conflicts, named after the tree. Without renames: a folder main
  // renamed would otherwise move the branch's files.
  const merged = await run(['-c', 'merge.renames=false', '-c', 'merge.directoryRenames=false', 'merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', tip, input.sha]);
  const [tree, ...conflicts] = merged.stdout.split('\0');
  if ((merged.code !== 0 && merged.code !== 1) || !/^[0-9a-f]{40,64}$/.test(tree)) {
    throw new Error(`the branch could not be compared with the default branch: ${merged.stderr.trim().slice(0, 300) || `git exited ${merged.code}`}`);
  }
  let changed = await diff(tip, tree);
  // Both sides changed these. The tree may hold main's side alone (a file one
  // side deleted, a binary), which reads as no change.
  const seen = new Set(changed.map((c) => c.path));
  for (const path of new Set(conflicts)) if (path && !seen.has(path)) changed.push({ path, added: false });
  // Exit 1: the commit it started at is not on the default branch.
  const elsewhere = changed.length > 0 && input.baseOid !== undefined && (await run(['merge-base', '--is-ancestor', input.baseOid, tip])).code === 1 ? input.baseOid : null;
  if (elsewhere) {
    const since = new Set((await diff(elsewhere, input.sha)).map((c) => c.path));
    changed = changed.filter((c) => since.has(c.path));
  }
  if (changed.length === 0) return { outside: [], restore: '' };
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
  const bases = lines((await run(['merge-base', '--all', tip, input.sha])).stdout);
  return { outside, restore: elsewhere ?? (bases.length === 1 ? bases[0] : tip) };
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
  // No list, or one for the whole repository: nothing to compare.
  if (input.files.length === 0 || input.files.includes('.') || input.files.includes('**')) return null;
  const { defaultBranch } = input;
  if (!defaultBranch) return unchecked('origin\'s default branch could not be read');
  const r = await repo.inRelay(url, async (run) => {
    try {
      return await outsidePaths(run, url, { ...input, defaultBranch }, repo.inWslDistro);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  });
  if (!r.ok) return unchecked(r.error);
  if (typeof r.value === 'string') return unchecked(r.value);
  const { outside, restore } = r.value;
  if (outside.length === 0) return null;
  const paths = outside.slice(0, SHOWN).map((c) => shownPath(c.path));
  return { ok: false, reason: 'outside-files', error: outsideFilesText(input, paths, outside.length, restore), outsideFiles: paths };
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
    + `Take those changes out: a new commit that puts the files back as they are in ${restore.slice(0, 12)} is enough, then run task_push again. `
    + (input.ownerRead
      ? `The owner read that list before the task started, so neither you nor the bot can add to it. If the job needs those changes, ${input.ended ? 'say so in your last reply' : 'set your ledger row to input_required and say so'}, for the bot to tell the owner: ${OWNER_BUTTON}.`
      : `If the job needs them, ask the bot that started this task: ${ask}. If the bot answers that it cannot add them, do not ask again: ${OWNER_BUTTON}.`);
}

function listed(files: readonly string[]): string {
  const shown = files.slice(0, SHOWN).map(shownPath).join(', ');
  return files.length > SHOWN ? `${shown} and ${files.length - SHOWN} more` : shown;
}
