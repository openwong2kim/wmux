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
//   - The change is the net difference from the merge base, so commits that
//     came in from the default branch do not count and a commit that puts a
//     file back is enough. A path counts only when it differs from every
//     merge base, from the default branch's tip (a change picked from there
//     adds nothing) and, for a task that did not start on the default branch,
//     from the commit it started at.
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

/** The paths `sha` changes outside the list, and the commit they are
 *  measured from. Throws an Error saying what could not be read. */
async function outsidePaths(run: Run, url: string, input: AgreedFilesInput & { defaultBranch: string }, inWslDistro: boolean): Promise<{ outside: ChangedPath[]; base: string }> {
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
  // Exit 1: no common commit.
  const found = await run(['merge-base', '--all', tip, input.sha]);
  if (found.code !== 0 && found.code !== 1) throw new Error(`the merge base could not be read: ${found.stderr.trim().slice(0, 300)}`);
  const bases = lines(found.stdout);
  // Exit 1: it is not on the default branch (another branch, or one rewritten since).
  if (input.baseOid && !bases.includes(input.baseOid) && (await run(['merge-base', '--is-ancestor', input.baseOid, tip])).code === 1) bases.push(input.baseOid);
  if (bases.length === 0) throw new Error('the branch and the default branch have no commit in common');
  let changed: ChangedPath[] | null = null;
  for (const from of [...bases, tip]) {
    const diff = parseNameStatusZ(await need(['diff-tree', '-r', '-z', '--name-status', '--no-renames', '--ignore-submodules=none', from, input.sha], 'the changed files could not be listed'));
    const here = new Set(diff.map((c) => c.path));
    changed = changed === null ? diff : changed.filter((c) => here.has(c.path));
    if (changed.length === 0) break;
  }
  if (!changed?.length) return { outside: [], base: bases[0] };
  // Whether the file system ignores case, as git found it when main made the
  // relay (the worker's own repository says it too, but the worker can write
  // that). A WSL distro's relay lies on the Windows drive, its repository not.
  const ignoreCase = !inWslDistro && (await run(['config', '--type=bool', '--get', 'core.ignorecase'])).stdout.trim() === 'true';
  const outside = pathsOutsideAgreed(input.files, changed, ignoreCase);
  if (!outside.some((c) => fragmentFolderOf(c))) return { outside, base: bases[0] };
  const kept = new Set((await need(['ls-tree', '-d', '-z', '--name-only', tip, '--', ...FRAGMENT_FOLDERS], 'the changelog folder could not be read')).split('\0'));
  const goesAlong = (folder: string | null): boolean => folder !== null && kept.has(folder);
  return { outside: outside.filter((c) => !goesAlong(fragmentFolderOf(c))), base: bases[0] };
}

/** Why main does not push `input.sha`, or null when all it changes is in the
 *  list. Never throws. */
export async function agreedFilesRefusal(repo: Pick<TaskGitRepo, 'inRelay' | 'inWslDistro'>, url: string, input: AgreedFilesInput): Promise<AgreedFilesRefusal | null> {
  const unchecked = (why: string): AgreedFilesRefusal => ({
    ok: false,
    reason: 'files-unchecked',
    error: `not pushed: this task may change only ${listed(input.files)}, and what the branch changed could not be compared with that (${why}). `
      + `Your commits are safe. Run task_push again; if it fails the same way, report input_required with this message: ${OWNER_BUTTON}`,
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
  const { outside, base } = r.value;
  if (outside.length === 0) return null;
  const paths = outside.slice(0, SHOWN).map((c) => shownPath(c.path));
  return { ok: false, reason: 'outside-files', error: outsideFilesText(input.files, paths, outside.length, base), outsideFiles: paths };
}

/** What stays open when nothing else does. */
const OWNER_BUTTON = 'the owner can publish the branch with their own Create PR button, which no bot or worker can ask wmux to press';

function outsideFilesText(files: readonly string[], paths: readonly string[], count: number, base: string): string {
  const more = count > paths.length ? ` and ${count - paths.length} more` : '';
  return `not pushed: this task may change only ${listed(files)}, and the branch also changes ${paths.join(', ')}${more}. `
    + `Take those changes out: a new commit that puts the files back as they are in ${base.slice(0, 12)} is enough, then run task_push again. `
    + 'If the job needs them, ask the bot that started this task: set your ledger row to input_required and name the paths and why. '
    + `The bot can allow them with worker_message (worker_resume for an ended task) and a line of its own in the message: "${ADD_FILES_PREFIX}path, path". Then run task_push again. `
    + `If the bot may not, ${OWNER_BUTTON}.`;
}

function listed(files: readonly string[]): string {
  const shown = files.slice(0, SHOWN).map(shownPath).join(', ');
  return files.length > SHOWN ? `${shown} and ${files.length - SHOWN} more` : shown;
}
