// ─── TaskAdoptService — take a task's whole result into the parent checkout ───
//
// The GUI already has an adopt path: read a task worktree's diff, tick the hunks
// you want, apply them into the parent. That is a HUMAN loop — it exists so a
// person can take three of five files. An orchestrator brain does not select
// hunks; it decides "this task's work is good, land it", and the only thing it
// was missing was a task-level verb for that. So hunk selection stays in the
// GUI and this service is the all-or-nothing sibling of it.
//
// Everything below is argv only — no shell, and no caller string ever reaches
// git. The four properties that took a review round to get right:
//
//   THE BASE IS THE MERGE BASE, NOT THE PARENT'S HEAD. Diffing against the
//   parent's current HEAD makes every commit the parent has and the task does
//   not appear in the patch as a REVERSAL. Adopt task 1, commit it, adopt task
//   2 — and task 1's work is silently deleted, because task 2's worktree was
//   branched before it. `merge-base` is the last commit both sides share, so
//   the patch contains the task's changes and nothing else.
//
//   THE TARGET IS NEVER LEFT HALF-APPLIED. `git apply --3way` writes files as
//   it goes and can stop in the middle with conflict markers on disk. So the
//   patch is validated with `--check` first, and if the real apply still fails
//   the touched paths are restored (`checkout` + `reset`) before returning.
//
//   WHAT LANDS IS STAGED, NEVER COMMITTED — UNLESS THE CALLER ASKS. `git apply
//   --3way` needs the index to do its merge, so the adopted changes arrive
//   staged: `git diff --cached` in the parent is exactly what was taken.
//   Nothing is pushed either way.
//
//   That default makes ONE adopt reviewable and makes the SECOND one
//   impossible: the first adopt leaves the target dirty, and the dirty-target
//   check (rightly) refuses everything after it. A brain adopting four tasks in
//   a row therefore dead-ended on task two. `commit: true` closes the loop — the
//   index already holds exactly the adopted patch, so the service commits it
//   with a message naming the task and hands back the short sha. The
//   dirty-target check is unchanged: a target dirtied by a HUMAN is still
//   refused, because that is the state the check exists for — and because a
//   pathspec-free commit takes the whole index, that check is REPEATED in the
//   instant before committing. Anything outside the adopted paths that appeared
//   in between (a human staging a file, the GUI's own apply path) is a refusal,
//   not a passenger in someone else's commit.
//
//   THE TASK'S INDEX IS NOT TOUCHED. Untracked files only appear in a diff
//   once added, which would change the index of a worktree an agent is still
//   working in. The add and the diffs run against a TEMPORARY index
//   (GIT_INDEX_FILE) that is deleted afterwards.
//
//   ADOPTS ARE SERIALIZED PER TARGET REPOSITORY. The clean check and the apply
//   are separated by several git invocations; two concurrent adopts would both
//   see a clean tree and the second would apply onto the first's output.

import { describeScanFailure, describeSecretFindings, type SecretFinding } from '../../shared/secretGuard';
import { scanDiff } from '../git/secretScan';
import { secretGuardEnabled } from '../git/secretGuardSetting';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { getExecEnv } from '../../shared/execEnv';
import { filesOutsideScope } from '../../shared/fanoutTaskGraph';
import type { GitResult } from '../git/git';

const execFileAsync = promisify(execFile);

/** Injectable git. `env` carries GIT_INDEX_FILE for the temp-index steps. */
export type AdoptGit = (
  args: string[],
  cwd: string,
  env?: Record<string, string>,
) => Promise<GitResult>;

/** Default git: argv only, cwd fixed, never throws — a non-zero exit is data
 *  the caller branches on, exactly like the shared helper. */
const defaultGit: AdoptGit = async (args, cwd, env) => {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: 60_000,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...getExecEnv(), ...(env ?? {}) },
    });
    return { stdout, stderr, code: 0 };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? String(e),
      code: typeof err.code === 'number' ? err.code : 1,
    };
  }
};

export interface TaskAdoptServiceOptions {
  git?: AdoptGit;
  /** Injected for tests; defaults to a 0600 file in a private temp directory. */
  writePatch?: (patch: string) => string;
  removePatch?: (file: string) => void;
  /** Injected for tests; defaults to mkdtemp + rm. */
  makeTempIndex?: () => { indexFile: string; cleanup: () => void };
}

export interface AdoptTaskInput {
  taskId: string;
  worktreePath: string;
  /** Commit what was applied instead of leaving it staged. Default false =
   *  the behaviour this service shipped with. Needed to adopt several tasks in
   *  sequence: without it the second adopt hits `dirty-target`. */
  commit?: boolean;
  /** The task's title, used in the commit subject. Falls back to the task id —
   *  the caller (the RPC handler) reads it from the SERVER's own projection
   *  row, so it is never caller-supplied text. */
  title?: string;
}

/** A nested task's adopt into the task that started it (#3021). */
export interface AdoptNestedInput {
  taskId: string;
  /** The child task's worktree. */
  worktreePath: string;
  /** The parent task's worktree, whose branch the work is merged onto. */
  parentWorktreePath: string;
  /** The parent task's branch, which that worktree must have checked out. */
  parentBranch: string;
  /** The child's title, from the server's own projection row. */
  title?: string;
  /** The commit the child's branch was created from (its ledger row's
   *  dispatch.baseOid); absent means the merge base is used. */
  baseOid?: string;
  /** The child's stored write scope; empty or absent means unrestricted. */
  scope?: readonly string[];
  /** Read once more with both worktrees held, just before the merge: a
   *  reason to stop (another agent there started a turn), or null. */
  beforeMerge?: () => Promise<string | null>;
}

export type AdoptFailureReason =
  | 'no-repo'
  | 'not-a-task-worktree'
  | 'dirty-target'
  | 'empty'
  | 'needs_rebase'
  | 'conflict'
  /** The patch applied and the commit did not (a hook refused it, no author
   *  identity, an index lock). The applied paths were restored. */
  | 'commit-failed'
  /** The task's changes carry a secret file or a key-shaped value
   *  (shared/secretGuard.ts). Nothing was written. */
  | 'secret'
  /** A nested task changed paths outside its stored write scope. */
  | 'scope'
  /** Another agent in the parent task's workspace is mid-turn. */
  | 'busy'
  | 'error';

/** Longest commit SUBJECT this service will build from a task title, in CODE
 *  POINTS. A title is a line from a fan-out prompt, not prose, but a pasted
 *  paragraph should not become a 4 KB subject line. */
export const ADOPT_SUBJECT_MAX = 120;

/**
 * `adopt: <title> (<taskId>)`, first line only and bounded.
 *
 * The title reaches this function from the daemon's own projection row, but the
 * row's text was written by the BRAIN — an LLM authored it when the task was
 * fanned out — so it is untrusted text that happens to arrive by a trusted
 * route. It never becomes a shell string (git is argv-only here), so what is
 * being defended against is a subject nobody can read: control characters and
 * escape sequences are replaced, and the bound is applied per code point so a
 * cut never lands between the halves of a surrogate pair and leaves a lone
 * surrogate in the commit message.
 */
export function adoptCommitMessage(taskId: string, title?: string): string {
  const firstLine = (title ?? '').split('\n')[0] ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = firstLine.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  const name = clean.length > 0 ? clean : taskId;
  const points = Array.from(name);
  const bounded =
    points.length > ADOPT_SUBJECT_MAX ? `${points.slice(0, ADOPT_SUBJECT_MAX - 1).join('')}…` : name;
  return `adopt: ${bounded} (${taskId})`;
}

export type AdoptTaskResult =
  | {
      ok: true;
      taskId: string;
      /** Repository the changes landed in. */
      targetRepo: string;
      /** Paths the patch touched, as git reported them. */
      files: string[];
      /** The merge base the patch was taken against. */
      base: string;
      /** Short sha of the commit, present only when `commit: true` was asked
       *  for AND the sha could be read back. Absent means the changes are
       *  staged and uncommitted — or, with `warning` set, committed but
       *  unnamed. Never an empty string: '' read as "no commit" to every caller
       *  that checks truthiness, which is the opposite of what happened. */
      commit?: string;
      /** Set when something non-fatal could not be established — currently only
       *  "the commit was made and `git rev-parse` would not name it". */
      warning?: string;
    }
  | {
      ok: false;
      taskId: string;
      reason: AdoptFailureReason;
      error: string;
      /** For `conflict`: the paths that could not be applied. */
      files?: string[];
      /** For `secret`: where, and what kind — never the value. */
      secrets?: SecretFinding[];
    };

/** `--porcelain=v1 -z` output → entries. NUL-framed because a path may contain
 *  a newline, and `-z` also stops git quoting non-ASCII names — a line parse
 *  reported `"src/\303\251.ts"` as a path that does not exist. Rename entries
 *  are TWO records (destination first, then origin), so the origin record is
 *  consumed with the rename that owns it. */
export function parsePorcelainZ(stdout: string): { status: string; path: string }[] {
  const records = stdout.split('\0');
  const out: { status: string; path: string }[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec || rec.length < 4) continue;
    const status = rec.slice(0, 2);
    out.push({ status, path: rec.slice(3) });
    // R/C carry their source path in the next record.
    if (status[0] === 'R' || status[0] === 'C') i += 1;
  }
  return out;
}

export class TaskAdoptService {
  private readonly git: AdoptGit;
  private readonly writePatch: (patch: string) => string;
  private readonly removePatch: (file: string) => void;
  private readonly makeTempIndex: () => { indexFile: string; cleanup: () => void };
  /**
   * One promise chain per target repository. The clean check and the apply are
   * several git calls apart, so without this two adopts landing at once both
   * observe a clean tree and the second writes on top of the first's result —
   * and neither operator sees a conflict, because there is no conflict: the
   * patches simply merge into one unreviewable state.
   *
   * In-process only, and that is the honest scope: the GUI's own apply path and
   * a second wmux instance are not covered. It closes the window this service
   * creates (a brain adopting N tasks in a loop), not every window that exists.
   */
  private readonly repoLocks = new Map<string, Promise<unknown>>();

  constructor(opts: TaskAdoptServiceOptions = {}) {
    this.git = opts.git ?? defaultGit;
    this.writePatch =
      opts.writePatch ??
      ((patch) => {
        // Private directory + 0600: the patch is the task's entire diff, and
        // os.tmpdir() is world-readable on every platform this ships on.
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-adopt-'));
        const file = path.join(dir, 'task.patch');
        fs.writeFileSync(file, patch, { mode: 0o600 });
        return file;
      });
    this.removePatch =
      opts.removePatch ??
      ((file) => {
        try {
          fs.rmSync(path.dirname(file), { recursive: true, force: true });
        } catch {
          // Best effort — a leftover temp patch is not worth an error path.
        }
      });
    this.makeTempIndex =
      opts.makeTempIndex ??
      (() => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-adopt-index-'));
        return {
          indexFile: path.join(dir, 'index'),
          cleanup: () => {
            try {
              fs.rmSync(dir, { recursive: true, force: true });
            } catch {
              // Best effort.
            }
          },
        };
      });
  }

  async adopt(input: AdoptTaskInput): Promise<AdoptTaskResult> {
    const { taskId, worktreePath, commit = false, title } = input;

    // ── The target, derived ──────────────────────────────────────────────
    const commonDir = await this.git(['rev-parse', '--path-format=absolute', '--git-common-dir'], worktreePath);
    if (commonDir.code !== 0 || commonDir.stdout.trim().length === 0) {
      return { ok: false, taskId, reason: 'no-repo', error: 'the task worktree is not inside a git repository' };
    }
    const top = await this.git(['rev-parse', '--show-toplevel'], path.dirname(commonDir.stdout.trim()));
    const targetRepo = top.code === 0 ? top.stdout.trim() : '';
    if (!targetRepo) {
      return { ok: false, taskId, reason: 'no-repo', error: "the task worktree's parent repository could not be resolved" };
    }
    if (path.resolve(targetRepo) === path.resolve(worktreePath)) {
      // The task is the main checkout, not a worktree of it — there is nothing
      // to adopt INTO, and applying a repo's own diff onto itself is a no-op at
      // best and a corruption at worst.
      return {
        ok: false,
        taskId,
        reason: 'not-a-task-worktree',
        error: 'this task runs in the main checkout, not in a worktree of it, so there is no parent to adopt into',
      };
    }

    // The task's own worktree is held too: a nested task's adopt into this
    // task's worktree (adoptNested) must not interleave with this one.
    return this.withLocks([targetRepo, worktreePath], () =>
      this.applyInto(taskId, worktreePath, targetRepo, commit, title),
    );
  }

  /**
   * A nested task's adopt (#3021): the child's whole work, committed and not,
   * is merged onto the parent task's branch in the parent's worktree, never
   * into the main checkout. The child's branch and index are not touched: its
   * work is read through a temporary index. Its change is measured from what
   * the parent's branch and the child share (or from the last adopt of this
   * task), checked against its scope and for secrets, and merged as ONE
   * commit holding exactly that change, so none of the child's own commits
   * reach the parent's history. Always a merge commit; nothing is pushed.
   */
  async adoptNested(input: AdoptNestedInput): Promise<AdoptTaskResult> {
    const { taskId, worktreePath, parentWorktreePath } = input;
    const common = async (dir: string): Promise<string> => {
      const r = await this.git(['rev-parse', '--path-format=absolute', '--git-common-dir'], dir);
      return r.code === 0 ? r.stdout.trim() : '';
    };
    const [childCommon, parentCommon] = await Promise.all([common(worktreePath), common(parentWorktreePath)]);
    if (!childCommon || !parentCommon) {
      return { ok: false, taskId, reason: 'no-repo', error: 'the task worktree or its parent task\'s worktree is not inside a git repository' };
    }
    if (path.resolve(childCommon) !== path.resolve(parentCommon)) {
      return {
        ok: false,
        taskId,
        reason: 'not-a-task-worktree',
        error: 'this task and the task that started it are not in the same repository, so its work cannot be merged onto that task\'s branch',
      };
    }
    // Both worktrees are held, in a fixed order: this adopt writes the
    // parent's worktree and reads the child's, and the parent's own adopt
    // reads the parent's worktree.
    return this.withLocks([parentWorktreePath, worktreePath], () => this.mergeInto(input));
  }

  private async mergeInto(input: AdoptNestedInput): Promise<AdoptTaskResult> {
    const { taskId, worktreePath, parentWorktreePath, parentBranch, title, baseOid, scope } = input;
    const targetRepo = parentWorktreePath;

    // ── The parent's worktree must be clean ──────────────────────────────
    const status = await this.git(['status', '--porcelain=v1', '-z'], targetRepo);
    if (status.code !== 0) {
      return { ok: false, taskId, reason: 'error', error: `git status failed in ${targetRepo}: ${status.stderr.trim()}` };
    }
    if (parsePorcelainZ(status.stdout).length > 0) {
      return {
        ok: false,
        taskId,
        reason: 'dirty-target',
        error: `the worktree of the task that started this one (${targetRepo}) has uncommitted changes; commit them there first, then adopt again`,
      };
    }
    // The merge lands on the parent task's own branch, never on a detached
    // HEAD or a branch the parent switched to.
    const onBranch = (await this.git(['symbolic-ref', '--quiet', '--short', 'HEAD'], targetRepo)).stdout.trim();
    if (onBranch !== parentBranch) {
      return {
        ok: false,
        taskId,
        reason: 'not-a-task-worktree',
        error: `the worktree of the task that started this one (${targetRepo}) is not on its task branch ${parentBranch} (it is on ${onBranch || 'a detached HEAD'}); switch back to it, then adopt again`,
      };
    }
    const parentHead = (await this.git(['rev-parse', 'HEAD'], targetRepo)).stdout.trim();
    const childHead = (await this.git(['rev-parse', 'HEAD'], worktreePath)).stdout.trim();
    if (!parentHead) return { ok: false, taskId, reason: 'error', error: `${targetRepo} has no HEAD commit to merge onto` };
    if (!childHead) return { ok: false, taskId, reason: 'error', error: 'the task worktree has no HEAD commit' };

    // ── The child's work as a tree, built from a temporary index ─────────
    // `snapshot` is an unreferenced commit on top of the child's HEAD, used
    // only to find what the child shares with the parent; it is never merged.
    const temp = this.makeTempIndex();
    const env = { GIT_INDEX_FILE: temp.indexFile };
    let snapshot = childHead;
    let treeOid = '';
    try {
      const seed = await this.git(['read-tree', childHead], worktreePath, env);
      if (seed.code !== 0) return { ok: false, taskId, reason: 'error', error: `could not seed a temporary index: ${seed.stderr.trim()}` };
      const added = await this.git(['add', '-A'], worktreePath, env);
      if (added.code !== 0) return { ok: false, taskId, reason: 'error', error: `could not stage the task's new files: ${added.stderr.trim()}` };
      const tree = await this.git(['write-tree'], worktreePath, env);
      treeOid = tree.stdout.trim();
      if (tree.code !== 0 || !treeOid) return { ok: false, taskId, reason: 'error', error: `could not record the task's work: ${tree.stderr.trim()}` };
      const headTree = (await this.git(['rev-parse', `${childHead}^{tree}`], worktreePath)).stdout.trim();
      if (treeOid !== headTree) {
        const made = await this.git(['commit-tree', treeOid, '-p', childHead, '-m', `snapshot of ${taskId}'s uncommitted work`], worktreePath);
        snapshot = made.stdout.trim();
        if (made.code !== 0 || !snapshot) {
          return { ok: false, taskId, reason: 'error', error: `could not record the task's uncommitted work as a commit: ${(made.stderr || made.stdout).trim()}` };
        }
      }
    } finally {
      temp.cleanup();
    }

    // ── The base the child's change is measured from ─────────────────────
    const isAncestor = async (a: string, b: string): Promise<boolean> => (await this.git(['merge-base', '--is-ancestor', a, b], targetRepo)).code === 0;
    // The branch must still hold the commit the child started from; a branch
    // rewritten since then would pull its old commits in as the child's.
    if (baseOid && (await this.git(['cat-file', '-e', `${baseOid}^{commit}`], targetRepo)).code === 0 && !(await isAncestor(baseOid, parentHead))) {
      return {
        ok: false,
        taskId,
        reason: 'needs_rebase',
        error: `the branch in ${targetRepo} was rewritten after this task started from it, so its work cannot be told apart from the old commits; rebase the task onto that branch, then adopt again`,
      };
    }
    // What the parent's HEAD and the child's work share: the parent's commits,
    // and any the child took in from it, are never counted as the child's.
    let base = (await this.git(['merge-base', parentHead, snapshot], targetRepo)).stdout.trim();
    if (!base) {
      return {
        ok: false,
        taskId,
        reason: 'needs_rebase',
        error: `the task and the branch in ${targetRepo} share no common commit, so its work cannot be merged there`,
      };
    }
    // An earlier adopt of this task already brought its work up to that
    // point: measure from there, so the next edits build on it.
    const prior = await this.lastAdopted(targetRepo, parentHead, taskId);
    if (prior && prior !== base && (await isAncestor(base, prior))) base = prior;

    // ── What the child changed, checked against its scope and for secrets ─
    const names = await this.git(['diff', '--name-only', '--no-renames', '-z', base, treeOid], targetRepo);
    if (names.code !== 0) return { ok: false, taskId, reason: 'error', error: `git diff failed: ${names.stderr.trim()}` };
    const files = names.stdout.split('\0').filter((l) => l.length > 0);
    // Nothing to bring when the parent already has every changed file as the
    // child has it. (Compared without a pathspec, so a large change set never
    // meets an argv length limit.)
    let same = files.length === 0;
    if (!same) {
      const differs = await this.git(['diff', '--name-only', '--no-renames', '-z', parentHead, treeOid], targetRepo);
      if (differs.code !== 0) return { ok: false, taskId, reason: 'error', error: `git diff failed: ${differs.stderr.trim()}` };
      const changed = new Set(differs.stdout.split('\0').filter((l) => l.length > 0));
      same = !files.some((f) => changed.has(f));
    }
    if (same) {
      return { ok: false, taskId, reason: 'empty', error: 'this task has no changes the branch it would be merged onto does not already have, so there is nothing to adopt' };
    }
    const outside = filesOutsideScope(scope ?? [], files);
    if (outside.length > 0) {
      return {
        ok: false,
        taskId,
        reason: 'scope',
        error: `not adopted: this task changed files outside the scope it was started with (${(scope ?? []).join(', ')}): ${outside.slice(0, 5).join(', ')}${outside.length > 5 ? ` and ${outside.length - 5} more` : ''}`,
        files: outside,
      };
    }
    if (secretGuardEnabled()) {
      const scan = await scanDiff(async (args, onLine) => {
        const r = await this.git(args, targetRepo);
        if (r.code !== 0) return false;
        for (const l of r.stdout.split('\n')) onLine(l);
        return true;
      }, [base, treeOid]);
      if (!scan.ok) return { ok: false, taskId, reason: 'secret', error: `not adopted: ${describeScanFailure('adopted')}` };
      if (scan.findings.length) {
        return { ok: false, taskId, reason: 'secret', error: `not adopted: ${describeSecretFindings(scan.findings, 'adopted')}`, secrets: scan.findings };
      }
    }

    // ── Exactly what was checked, as one commit on the base ──────────────
    // Its only parent is the base, which the parent's branch already holds,
    // so the merge brings in the checked change and none of the child's own
    // commits (nor anything they once held).
    const delta = await this.git(['commit-tree', treeOid, '-p', base, '-m', `${taskId}: its work since ${base.slice(0, 12)}`], targetRepo);
    const deltaOid = delta.stdout.trim();
    if (delta.code !== 0 || !deltaOid) {
      return { ok: false, taskId, reason: 'error', error: `could not record the task's work as one commit: ${(delta.stderr || delta.stdout).trim()}` };
    }

    // A pane may have started a turn while this adopt waited for its locks.
    const busy = input.beforeMerge ? await input.beforeMerge() : null;
    if (busy) return { ok: false, taskId, reason: 'busy', error: busy };

    // ── Merge onto the parent's branch; a conflict leaves it as it was ───
    const merged = await this.git(['merge', '--no-ff', '--no-edit', '-m', adoptCommitMessage(taskId, title), deltaOid], targetRepo);
    if (merged.code !== 0) {
      const conflicted = await this.git(['diff', '--name-only', '--diff-filter=U', '-z'], targetRepo);
      const aborted = await this.git(['merge', '--abort'], targetRepo);
      const unmerged = conflicted.stdout.split('\0').filter((l) => l.length > 0);
      if (aborted.code !== 0) {
        return {
          ok: false,
          taskId,
          reason: 'error',
          error:
            `the task's work did not merge onto the branch in ${targetRepo} (${(merged.stderr || merged.stdout).trim()}), and undoing the merge failed too ` +
            `(${(aborted.stderr || aborted.stdout).trim()}): that worktree may be mid-merge. Check it with git status there, then run git merge --abort or finish the merge.`,
          files: unmerged.length > 0 ? unmerged : files,
        };
      }
      return {
        ok: false,
        taskId,
        reason: 'conflict',
        error: `the task's work does not merge cleanly onto the branch in ${targetRepo}, so nothing was merged: ${(merged.stderr || merged.stdout).trim()}`,
        files: unmerged.length > 0 ? unmerged : files,
      };
    }
    const head = await this.git(['rev-parse', '--short', 'HEAD'], targetRepo);
    const sha = head.code === 0 ? head.stdout.trim() : '';
    return {
      ok: true,
      taskId,
      targetRepo,
      files,
      base,
      ...(sha ? { commit: sha } : { warning: `the merge was made in ${targetRepo} but git would not name it: ${head.stderr.trim()}` }),
    };
  }

  /** The second parent of the latest adopt merge of `taskId` on the
   *  branch's first-parent line (its subject ends with the task id), or ''. */
  private async lastAdopted(repo: string, head: string, taskId: string): Promise<string> {
    const log = await this.git(['log', '--first-parent', '--merges', '-n', '500', '--format=%P%x1f%s', head], repo);
    if (log.code !== 0) return '';
    for (const line of log.stdout.split('\n')) {
      const [parents = '', subject = ''] = line.split('\x1f');
      if (subject.startsWith('adopt: ') && subject.endsWith(`(${taskId})`)) return parents.split(' ')[1] ?? '';
    }
    return '';
  }

  /** Serialize on every key at once (taken in sorted order, so two calls that
   *  name the same pair cannot each hold one), and never let one adopt's
   *  failure poison the chain for the next. */
  private withLocks<T>(dirs: string[], work: () => Promise<T>): Promise<T> {
    const keys = [...new Set(dirs.map((d) => path.resolve(d)))].sort();
    const run = keys.reduceRight<() => Promise<T>>((inner, key) => () => this.withRepoLock(key, inner), work);
    return run();
  }

  private withRepoLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const prior = this.repoLocks.get(key) ?? Promise.resolve();
    const run = prior.then(work, work);
    // Swallow on the CHAIN only; the returned promise still rejects normally.
    this.repoLocks.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  private async applyInto(
    taskId: string,
    worktreePath: string,
    targetRepo: string,
    commit: boolean,
    title: string | undefined,
  ): Promise<AdoptTaskResult> {
    // ── The target must be clean ─────────────────────────────────────────
    const status = await this.git(['status', '--porcelain=v1', '-z'], targetRepo);
    if (status.code !== 0) {
      return { ok: false, taskId, reason: 'error', error: `git status failed in ${targetRepo}: ${status.stderr.trim()}` };
    }
    if (parsePorcelainZ(status.stdout).length > 0) {
      return {
        ok: false,
        taskId,
        reason: 'dirty-target',
        error:
          `${targetRepo} has uncommitted changes; adopting on top of them would mix two authors' edits ` +
          'into one unreviewable state. Commit or stash there first.',
      };
    }

    // ── The base: what the two sides SHARE ───────────────────────────────
    const parentHead = await this.git(['rev-parse', 'HEAD'], targetRepo);
    const taskHead = await this.git(['rev-parse', 'HEAD'], worktreePath);
    if (parentHead.code !== 0 || parentHead.stdout.trim().length === 0) {
      return { ok: false, taskId, reason: 'error', error: `${targetRepo} has no HEAD commit to adopt against` };
    }
    if (taskHead.code !== 0 || taskHead.stdout.trim().length === 0) {
      return { ok: false, taskId, reason: 'error', error: 'the task worktree has no HEAD commit' };
    }
    const mergeBase = await this.git(
      ['merge-base', parentHead.stdout.trim(), taskHead.stdout.trim()],
      targetRepo,
    );
    const base = mergeBase.code === 0 ? mergeBase.stdout.trim() : '';
    if (!base) {
      // No shared commit: the task branched from something this repository no
      // longer contains (a rewritten base, a force-push, an unrelated history).
      // Any patch we could build would delete work rather than add it.
      return {
        ok: false,
        taskId,
        reason: 'needs_rebase',
        error:
          `the task and ${targetRepo} share no common commit, so the task's changes cannot be expressed as a patch ` +
          'against this repository — rebase the task branch onto the current base and adopt again',
      };
    }

    // ── The patch, built against a TEMPORARY index ───────────────────────
    // `add -A` is what makes new files appear in a diff at all, and doing it in
    // the task's real index would change a worktree an agent is still using
    // (its next `git status` reads differently, and its own commit picks up
    // files it never staged). Staged in full, so the patch, the secret check
    // and the file list all read the same snapshot (`diff --cached`), whatever
    // the agent writes meanwhile.
    const temp = this.makeTempIndex();
    const env = { GIT_INDEX_FILE: temp.indexFile };
    let patch: string;
    let files: string[];
    try {
      const seed = await this.git(['read-tree', taskHead.stdout.trim()], worktreePath, env);
      if (seed.code !== 0) {
        return { ok: false, taskId, reason: 'error', error: `could not seed a temporary index: ${seed.stderr.trim()}` };
      }
      const added = await this.git(['add', '-A'], worktreePath, env);
      if (added.code !== 0) {
        return {
          ok: false,
          taskId,
          reason: 'error',
          error: `could not stage the task's new files for diffing: ${added.stderr.trim()}`,
        };
      }
      const diff = await this.git(['diff', '--cached', '--binary', base], worktreePath, env);
      if (diff.code !== 0) {
        return { ok: false, taskId, reason: 'error', error: `git diff failed in the task worktree: ${diff.stderr.trim()}` };
      }
      if (diff.stdout.trim().length === 0) {
        return {
          ok: false,
          taskId,
          reason: 'empty',
          error: 'this task has produced no changes against the shared base, so there is nothing to adopt',
        };
      }
      patch = diff.stdout;
      // A task never brings a secret into its parent: a .env file, a private
      // key, a key-shaped value. Refused before anything is written.
      if (secretGuardEnabled()) {
        const scan = await scanDiff(async (args, onLine) => {
          const r = await this.git(args, worktreePath, env);
          if (r.code !== 0) return false;
          for (const l of r.stdout.split('\n')) onLine(l);
          return true;
        }, ['--cached', base]);
        if (!scan.ok) {
          // Fail closed: a patch nobody could check is not adopted.
          return { ok: false, taskId, reason: 'secret', error: `not adopted: ${describeScanFailure('adopted')}` };
        }
        if (scan.findings.length) {
          return { ok: false, taskId, reason: 'secret', error: `not adopted: ${describeSecretFindings(scan.findings, 'adopted')}`, secrets: scan.findings };
        }
      }
      const names = await this.git(['diff', '--cached', '--name-only', '-z', base], worktreePath, env);
      files = names.stdout.split('\0').map((l) => l.trim()).filter((l) => l.length > 0);
    } finally {
      temp.cleanup();
    }

    // ── Validate, then apply, then restore on failure ────────────────────
    const patchFile = this.writePatch(patch);
    try {
      const check = await this.git(['apply', '--check', '--3way', '--whitespace=nowarn', patchFile], targetRepo);
      if (check.code !== 0) {
        // Nothing has been written yet — this is the cheap, safe refusal.
        return {
          ok: false,
          taskId,
          reason: 'conflict',
          error: `the task's changes do not apply cleanly to ${targetRepo}: ${check.stderr.trim()}`,
          files,
        };
      }
      const applied = await this.git(['apply', '--3way', '--whitespace=nowarn', patchFile], targetRepo);
      if (applied.code !== 0) {
        // --check passed and the real apply still failed, so the tree may be
        // half-written with conflict markers in it. Put the touched paths back
        // rather than handing back a repository nobody asked for.
        await this.restore(targetRepo, files);
        return {
          ok: false,
          taskId,
          reason: 'conflict',
          error:
            `the task's changes failed to apply to ${targetRepo} and the affected paths were restored: ` +
            applied.stderr.trim(),
          files,
        };
      }
    } finally {
      this.removePatch(patchFile);
    }

    if (!commit) return { ok: true, taskId, targetRepo, files, base };

    // ── Nothing but the adopted patch may be in this commit ──────────────
    // `git commit` with no pathspec commits the WHOLE index, and the clean
    // check that justifies that ran several git invocations ago. A human (or
    // the GUI's own apply path, or a second wmux) staging a file in that window
    // would have their work swept into a commit whose message says it is one
    // task's adoption. So the tree is re-read HERE, immediately before the
    // commit, and anything outside the adopted set is a refusal.
    //
    // The pathspec alternative was rejected: `git commit -- <paths>` (and its
    // `-o` spelling) commits the WORKING TREE's version of those paths, not the
    // index `--3way` just filled, which is a different and wrong thing to
    // record. Verifying the index is what makes the pathspec-free commit exact.
    const before = await this.git(['status', '--porcelain=v1', '-z'], targetRepo);
    if (before.code !== 0) {
      await this.restore(targetRepo, files);
      return {
        ok: false,
        taskId,
        reason: 'commit-failed',
        error:
          `the task's changes applied to ${targetRepo} but its state could not be re-read before committing, ` +
          `so nothing was committed and the affected paths were restored: ${before.stderr.trim()}`,
        files,
      };
    }
    const adopted = new Set(files);
    const stray = parsePorcelainZ(before.stdout)
      .map((e) => e.path)
      .filter((p) => !adopted.has(p));
    if (stray.length > 0) {
      await this.restore(targetRepo, files);
      return {
        ok: false,
        taskId,
        reason: 'commit-failed',
        error:
          `${targetRepo} changed while this task was being adopted — ${stray.slice(0, 5).join(', ')}` +
          `${stray.length > 5 ? ` and ${stray.length - 5} more` : ''} ` +
          'are not part of this task, and committing would have swept them into it. The adopted paths were ' +
          'restored; commit or stash the other changes and adopt again.',
        files,
      };
    }

    // No pathspec, now that the index has been verified to hold the adopted
    // patch and nothing else.
    const committed = await this.git(['commit', '-m', adoptCommitMessage(taskId, title)], targetRepo);
    if (committed.code !== 0) {
      // A hook refused it, there is no author identity, the index is locked.
      // Whatever it was, leaving the patch staged is the one outcome the caller
      // did not ask for — it is the state that blocks the NEXT adopt — so put
      // the target back exactly as the apply-failure path does.
      await this.restore(targetRepo, files);
      return {
        ok: false,
        taskId,
        reason: 'commit-failed',
        error:
          `the task's changes applied to ${targetRepo} but could not be committed, and the affected paths were restored: ` +
          (committed.stderr.trim() || committed.stdout.trim()),
        files,
      };
    }
    const head = await this.git(['rev-parse', '--short', 'HEAD'], targetRepo);
    const sha = head.code === 0 ? head.stdout.trim() : '';
    return {
      ok: true,
      taskId,
      targetRepo,
      files,
      base,
      // The commit happened; only its name is missing. Reporting `commit: ''`
      // told every caller that checks truthiness the opposite — that nothing
      // was committed — and the next adopt would then be refused dirty-target
      // for a reason the caller had been told did not exist.
      ...(sha
        ? { commit: sha }
        : { warning: `the commit was made in ${targetRepo} but git would not name it: ${head.stderr.trim()}` }),
    };
  }

  /** Undo a half-applied patch: unstage anything `--3way` staged, then restore
   *  the working copies. Limited to the patch's own paths so unrelated state in
   *  the repository is never touched. */
  private async restore(targetRepo: string, files: string[]): Promise<void> {
    if (files.length === 0) return;
    // These are PATHSPECS, not filenames: git reads `*`, `?`, `[…]` and a
    // leading `:` as pattern syntax, so restoring a file genuinely named
    // `a*.ts` would reset, check out and CLEAN every path that glob matches —
    // a wider blast radius than the patch had, in the error path. `:(literal)`
    // says the rest is exactly one path.
    const specs = files.map((f) => `:(literal)${f}`);
    await this.git(['reset', '-q', '--', ...specs], targetRepo);
    await this.git(['checkout', '--', ...specs], targetRepo);
    // A file the patch CREATED has nothing to check out; remove the leftovers.
    await this.git(['clean', '-qfd', '--', ...specs], targetRepo);
  }
}
