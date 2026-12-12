/**
 * Removing a phone-created worktree from the desktop cleanup list (contract
 * item 5, "desktop cleanup"). A phone worktree has no task, so the task close
 * flow cannot reclaim it; this is its path-based counterpart.
 *
 * The path comes from the renderer, so it is checked against the one shape
 * the daemon creates — `{wmux home}/worktrees/<12 hex>/phone-<slug>` — with
 * every component a real directory (no link, no junction) and the realpath
 * equal to the path walked. A pane still running inside it refuses; a
 * worktree with changes, a locked one, or a leftover directory git does not
 * know, needs the caller's explicit `force` (the UI asks first). The branch is deleted only in
 * a separate, confirmed call, and only a `phone/<slug>` branch.
 *
 * The same checks remove a company seat's worktree (company/seatCleanup.ts),
 * through a WorktreeShape of its own.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { heldByLock, WMUX_TASK_LOCK_REASON } from './taskWorktreeLock';
import { execFile } from 'node:child_process';
import { getExecEnv } from '../../shared/execEnv';
import { PHONE_WORKTREE_BRANCH_PREFIX, PHONE_WORKTREE_DIR_PREFIX, PHONE_WORKTREE_SLUG } from '../../shared/phoneGitV1';
import { directoryHold, type DirectoryHold } from '../../shared/directoryHold';

export type PhoneWorktreeRemoveResult =
  /** `oid`: a company seat's branch commit at removal (removeCompanySeat). */
  | { ok: true; branch?: string; repo?: string; oid?: string }
  /** `unpushed`: a company seat with HEAD on no branch and commits on no remote (removeCompanySeat). */
  | { ok: false; reason: 'invalid' | 'in-use' | 'held' | 'dirty' | 'locked' | 'unregistered' | 'unpushed' | 'error'; error?: string };

export type PhoneGit = (args: string[], cwd: string) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

export interface PhoneWorktreeRemoveDeps {
  /** `{wmux home}/worktrees`. */
  root: string;
  /** The working directories of every live pane (spawn and current). */
  livePaneCwds: () => Promise<string[]>;
  git?: PhoneGit;
  /** Whether the directory may be deleted now. Defaults to the shared Windows probe, `free` elsewhere. */
  directoryHold?: (dir: string) => Promise<DirectoryHold>;
}

const defaultGit: PhoneGit = (args, cwd) => new Promise((resolve) => {
  execFile('git', ['-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never', ...args],
    { cwd, timeout: 60_000, windowsHide: true, env: { ...getExecEnv(), GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' } },
    (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }));
});

const canonical = (p: string) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };

const BRANCH = new RegExp(`^${PHONE_WORKTREE_BRANCH_PREFIX}${PHONE_WORKTREE_SLUG.source.slice(1)}`);

/** A kind of worktree removed by its path: `<root>/<12 hex>/<folder>`. */
export interface WorktreeShape {
  /** Whether `name` is a folder of this kind. */
  folder: (name: string) => boolean;
  /** Whether the checked-out `branch` of `folder` is reported for the separate, confirmed delete. */
  branch: (branch: string, folder: string) => boolean;
}

const PHONE_SHAPE: WorktreeShape = {
  folder: (name) => name.startsWith(PHONE_WORKTREE_DIR_PREFIX) && PHONE_WORKTREE_SLUG.test(name.slice(PHONE_WORKTREE_DIR_PREFIX.length)),
  branch: (branch) => BRANCH.test(branch),
};

/** The root it was found under and the two parts below it, when `worktreePath`
 *  is spelled as a folder of `shape`; the disk is not asked. */
function shapedParts(root: string, worktreePath: string, shape: WorktreeShape): { rootReal: string; base: string; parts: string[] } | null {
  let rootReal: string;
  try { rootReal = fs.realpathSync.native(root); } catch { return null; }
  // The root as configured or as resolved (a home reached through a link).
  const base = [path.resolve(root), rootReal].find((b) => {
    const rel = path.relative(b, path.resolve(worktreePath));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
  if (!base) return null;
  const parts = path.relative(base, path.resolve(worktreePath)).split(path.sep);
  if (parts.length !== 2 || !/^[a-f0-9]{12}$/.test(parts[0]) || !shape.folder(parts[1])) return null;
  return { rootReal, base, parts };
}

/** The folder name when `worktreePath` is spelled as a folder of `shape`
 *  (it may be gone already), or null. */
export function shapedWorktreeName(root: string, worktreePath: string, shape: WorktreeShape): string | null {
  return shapedParts(root, worktreePath, shape)?.parts[1] ?? null;
}

/** The canonical phone worktree directory, or null when `worktreePath` is not one. */
export function phoneWorktreeDir(root: string, worktreePath: string): string | null {
  return shapedWorktreeDir(root, worktreePath, PHONE_SHAPE);
}

/** The canonical directory of a worktree of `shape`, or null when
 *  `worktreePath` is not one: every component a real directory, no link. */
export function shapedWorktreeDir(root: string, worktreePath: string, shape: WorktreeShape): string | null {
  const named = shapedParts(root, worktreePath, shape);
  if (!named) return null;
  const { rootReal, base, parts } = named;
  let current = base;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    } catch { return null; }
  }
  const dir = path.join(rootReal, ...parts);
  return canonical(current) === dir ? dir : null;
}

export async function removePhoneWorktree(worktreePath: string, force: boolean, deps: PhoneWorktreeRemoveDeps): Promise<PhoneWorktreeRemoveResult> {
  return removeShapedWorktree(worktreePath, force, deps, PHONE_SHAPE);
}

/** removePhoneWorktree for a worktree of any `shape`. */
export async function removeShapedWorktree(worktreePath: string, force: boolean, deps: PhoneWorktreeRemoveDeps, shape: WorktreeShape): Promise<PhoneWorktreeRemoveResult> {
  const git = deps.git ?? defaultGit;
  const dir = shapedWorktreeDir(deps.root, worktreePath, shape);
  if (!dir) return { ok: false, reason: 'invalid' };
  const inUse = (await deps.livePaneCwds()).some((cwd) => {
    const real = canonical(cwd);
    return real === dir || real.startsWith(dir + path.sep);
  });
  if (inUse) return { ok: false, reason: 'in-use' };
  const hold = await (deps.directoryHold ?? directoryHold)(dir);
  if (hold === 'in-use') return { ok: false, reason: 'in-use' };
  // A handle below the directory and a missing delete permission look the same from here.
  if (hold === 'refused') return { ok: false, reason: 'held' };

  const top = await git(['rev-parse', '--show-toplevel'], dir);
  const registered = top.ok && canonical(top.stdout.trim()) === dir;
  if (!registered) {
    // A directory git does not know (a half-written checkout): only on request.
    if (!force) return { ok: false, reason: 'unregistered' };
    try { await fs.promises.rm(dir, { recursive: true }); } catch (e) { return { ok: false, reason: 'error', error: String(e) }; }
    return { ok: true };
  }
  const common = await git(['rev-parse', '--git-common-dir'], dir);
  if (!common.ok) return { ok: false, reason: 'error', error: common.stderr.trim() };
  const repo = path.resolve(dir, common.stdout.trim());
  const head = await git(['symbolic-ref', '-q', '--short', 'HEAD'], dir);
  const branch = head.ok && shape.branch(head.stdout.trim(), path.basename(dir)) ? head.stdout.trim() : undefined;
  // wmux's own lock (a repository inside WSL) comes off only right before
  // the removal, and goes back on if git refuses it.
  let ownLock = false;
  if (!force) {
    // Git keeps a locked worktree until it is unlocked; with `force` it is unlocked first.
    const lock = await git(['rev-parse', '--git-path', 'locked'], dir);
    if (!lock.ok) return { ok: false, reason: 'error', error: lock.stderr.trim() };
    const lockFile = path.resolve(dir, lock.stdout.trim());
    if (heldByLock(lockFile)) return { ok: false, reason: 'locked' };
    ownLock = fs.existsSync(lockFile);
    const status = await git(['status', '--porcelain', '--untracked-files=all'], dir);
    if (!status.ok) return { ok: false, reason: 'error', error: status.stderr.trim() };
    if (status.stdout.trim()) return { ok: false, reason: 'dirty' };
    if (ownLock) await git(['worktree', 'unlock', '--', dir], repo);
  } else {
    await git(['worktree', 'unlock', '--', dir], repo);
  }
  const removed = await git(['worktree', 'remove', ...(force ? ['--force'] : []), '--', dir], repo);
  if (!removed.ok) {
    if (ownLock) await git(['worktree', 'lock', '--reason', WMUX_TASK_LOCK_REASON, '--', dir], repo);
    return /modified or untracked/.test(removed.stderr) ? { ok: false, reason: 'dirty' } : { ok: false, reason: 'error', error: removed.stderr.trim() };
  }
  return { ok: true, ...(branch ? { branch, repo } : {}) };
}

/** Delete a `phone/<slug>` branch after the user confirmed it. Git refuses a branch still checked out. */
export async function deletePhoneBranch(repo: string, branch: string, git: PhoneGit = defaultGit): Promise<{ ok: boolean; error?: string }> {
  if (!BRANCH.test(branch)) return { ok: false, error: 'not a phone branch' };
  return deleteConfirmedBranch(repo, branch, git);
}

/** Delete a branch the user confirmed, once the caller has checked it is its shape's. Git refuses a branch still checked out. */
export async function deleteConfirmedBranch(repo: string, branch: string, git: PhoneGit = defaultGit): Promise<{ ok: boolean; error?: string }> {
  const gitDir = await git(['rev-parse', '--git-dir'], repo);
  if (!gitDir.ok) return { ok: false, error: 'not a repository' };
  const deleted = await git(['branch', '-D', branch], repo);
  return deleted.ok ? { ok: true } : { ok: false, error: deleted.stderr.trim() };
}
