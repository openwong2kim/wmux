// ─── Fan-out policy (Settings → Agents) ─────────────────────────────────────
//
// Two operator settings for pipe/MCP fan-out, both kept main-side in the wmux
// data dir rather than in the renderer's session.json:
//
//   permissionMode   — the Claude Code permission mode a worker launches with.
//                      `bypassPermissions` loosens what an unattended agent may
//                      do, and session.json is restored into the renderer and
//                      written back freely, so it lives where only the
//                      Settings IPC writes it.
//   requireApproval  — whether a fan-out waits for the operator's dialog.
//                      Main makes the decision, so a request that arrives
//                      before the renderer has loaded its session cannot be
//                      waved through by a not-yet-restored default.
//   trustAgyFolders  — whether main may list a fan-out task folder in agy's
//                      own trustedWorkspaces (main/agents/agyTrust). Off by
//                      default (owner decision): a persistent write into
//                      another CLI's global settings is opt-in.
//   tasksPerCall     — tasks one fan-out call may start (default 8), and how
//   fanoutDepth        deep fan-out may go (default 1). Main-side, like the
//                      caps below, so an agent cannot raise them.
//   liveTaskCap      — the app-wide fan-out caps (worktask/fanoutGuards.ts):
//   hourlyTaskCap      tasks live at once, and starts per rolling hour. Each
//                      is optional; null (the default) is no limit. An agent
//                      must not set its own brakes, so they live here, where
//                      only the Settings IPC writes, clamped to
//                      shared/fanoutTaskCaps.ts's bounds.
//   ownerAnswers     — what a task's orchestrator may answer on its workers'
//                      panes through the owner lane (input.rpc.ts): every
//                      prompt (the default), Claude Code's selection menus
//                      only, or none. Human-only, like the rest.
//
// A missing file is the defaults (auto, no approval — owner decision
// 2026-09-24). A file that exists but cannot be read resolves to the SAFE side
// of each setting: approval required, the default permission mode, and the
// caps at their old defaults (8 live, 24 per hour), and ownerAnswers off; that
// is logged once. A missing file has no
// caps (no limit). A file written before the caps were optional reads those
// old defaults as unset; see `taskCapsVersion`. A depth of 2 or 3 stored
// before tasks could start tasks of their own reads as 1 once; see
// `depthVersion`.

import fs from 'node:fs';
import path from 'node:path';
import { getWmuxDir } from '../../daemon/config';
import { atomicWriteJSON } from '../../daemon/util/atomicWrite';
import {
  DEFAULT_FANOUT_OWNER_ANSWERS,
  DEFAULT_FANOUT_NESTED_CLOSE,
  DEFAULT_FANOUT_WORKER_PERMISSION_MODE,
  isFanoutOwnerAnswers,
  isFanoutNestedClose,
  type FanoutNestedClose,
  isFanoutWorkerPermissionMode,
  type FanoutOwnerAnswers,
  type FanoutWorkerPermissionMode,
} from '../../shared/workerLaunch';
import {
  LEGACY_FANOUT_HOURLY_TASK_CAP,
  LEGACY_FANOUT_LIVE_TASK_CAP,
  DEFAULT_FANOUT_DEPTH,
  DEFAULT_FANOUT_TASKS_PER_CALL,
  clampFanoutDepth,
  clampFanoutHourlyTaskCap,
  clampFanoutLiveTaskCap,
  clampFanoutTasksPerCall,
} from '../../shared/fanoutTaskCaps';

export const DEFAULT_FANOUT_REQUIRE_APPROVAL = false;
export const DEFAULT_FANOUT_TRUST_AGY_FOLDERS = false;

interface FanoutPolicy {
  permissionMode: FanoutWorkerPermissionMode;
  requireApproval: boolean;
  trustAgyFolders: boolean;
  /** null: no limit (the default). */
  liveTaskCap: number | null;
  hourlyTaskCap: number | null;
  /** Tasks one fan-out call may start (default 8, up to the wire maximum). */
  tasksPerCall: number;
  /** How deep fan-out may go (default 1: a task cannot fan out again). */
  fanoutDepth: number;
  /** What a task's orchestrator may answer on its workers' panes. */
  ownerAnswers: FanoutOwnerAnswers;
  /** An agent's close of a task with open tasks of its own: refused, or left running. */
  nestedClose: FanoutNestedClose;
  /**
   * TASK_CAPS_VERSION once the caps were read as optional. A file without it
   * was written when they were always stored: there, a cap equal to the old
   * default reads as unset, any other value as the owner's choice. Every
   * write carries the version, so that reading happens until the first write
   * and never again (a cap the owner then sets to 8 or 24 stays).
   */
  taskCapsVersion: typeof TASK_CAPS_VERSION;
  /**
   * DEPTH_VERSION once the depth was stored while tasks could start tasks of
   * their own. A depth above 1 in a file without it was chosen when that
   * setting did nothing on this PC, so it reads as 1 (#3021); every write
   * carries the version, so that happens once and a depth set later stays.
   */
  depthVersion: typeof DEPTH_VERSION;
  /** The depth that reset replaced, for its one-line notice in Settings;
   *  kept until Settings has shown it or the owner sets the depth. */
  depthResetFrom?: number;
}

const TASK_CAPS_VERSION = 2;
const DEPTH_VERSION = 1;

/** A stored depth, and what it replaced when a file from before
 *  DEPTH_VERSION held a depth above 1. */
function storedDepth(raw: Record<string, unknown>): { fanoutDepth: number; depthResetFrom?: number } {
  const depth = clampFanoutDepth(raw.fanoutDepth);
  if (raw.depthVersion !== DEPTH_VERSION && depth > DEFAULT_FANOUT_DEPTH) {
    return { fanoutDepth: DEFAULT_FANOUT_DEPTH, depthResetFrom: depth };
  }
  const from = raw.depthResetFrom === undefined ? undefined : clampFanoutDepth(raw.depthResetFrom);
  return { fanoutDepth: depth, ...(from !== undefined && from > DEFAULT_FANOUT_DEPTH ? { depthResetFrom: from } : {}) };
}

/** A stored cap: the old default in a file from before the caps were optional is unset. */
function storedCap(raw: Record<string, unknown>, key: 'liveTaskCap' | 'hourlyTaskCap', legacyDefault: number, clamp: (v: unknown) => number | null): number | null {
  const value = raw[key] === null ? null : clamp(raw[key]);
  if (raw.taskCapsVersion !== TASK_CAPS_VERSION && value === legacyDefault) return null;
  return value;
}

export function getFanoutWorkerPolicyPath(dir: string = getWmuxDir()): string {
  return path.join(dir, 'fanout-worker-policy.json');
}

/** Whether the unreadable-file warning was logged since the file last read. */
let unreadableLogged = false;

function loadPolicy(dir?: string): FanoutPolicy {
  const p = getFanoutWorkerPolicyPath(dir);
  if (!fs.existsSync(p)) {
    return {
      permissionMode: DEFAULT_FANOUT_WORKER_PERMISSION_MODE,
      requireApproval: DEFAULT_FANOUT_REQUIRE_APPROVAL,
      trustAgyFolders: DEFAULT_FANOUT_TRUST_AGY_FOLDERS,
      liveTaskCap: null,
      hourlyTaskCap: null,
      tasksPerCall: DEFAULT_FANOUT_TASKS_PER_CALL,
      fanoutDepth: DEFAULT_FANOUT_DEPTH,
      ownerAnswers: DEFAULT_FANOUT_OWNER_ANSWERS,
      nestedClose: DEFAULT_FANOUT_NESTED_CLOSE,
      taskCapsVersion: TASK_CAPS_VERSION,
      depthVersion: DEPTH_VERSION,
    };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
    const policy: FanoutPolicy = {
      permissionMode: isFanoutWorkerPermissionMode(raw.permissionMode)
        ? raw.permissionMode
        : DEFAULT_FANOUT_WORKER_PERMISSION_MODE,
      requireApproval:
        typeof raw.requireApproval === 'boolean' ? raw.requireApproval : DEFAULT_FANOUT_REQUIRE_APPROVAL,
      // Only a literal true opts in.
      trustAgyFolders: raw.trustAgyFolders === true,
      liveTaskCap: storedCap(raw, 'liveTaskCap', LEGACY_FANOUT_LIVE_TASK_CAP, clampFanoutLiveTaskCap),
      hourlyTaskCap: storedCap(raw, 'hourlyTaskCap', LEGACY_FANOUT_HOURLY_TASK_CAP, clampFanoutHourlyTaskCap),
      tasksPerCall: clampFanoutTasksPerCall(raw.tasksPerCall),
      ...storedDepth(raw),
      ownerAnswers: isFanoutOwnerAnswers(raw.ownerAnswers) ? raw.ownerAnswers : DEFAULT_FANOUT_OWNER_ANSWERS,
      nestedClose: isFanoutNestedClose(raw.nestedClose) ? raw.nestedClose : DEFAULT_FANOUT_NESTED_CLOSE,
      taskCapsVersion: TASK_CAPS_VERSION,
      depthVersion: DEPTH_VERSION,
    };
    unreadableLogged = false;
    return policy;
  } catch {
    if (!unreadableLogged) {
      unreadableLogged = true;
      console.warn(`[fanout] ${p} could not be read: fan-out approval is required, the task caps are at their old defaults, and orchestrators answer no prompts on their workers' panes until it reads again`);
    }
    return {
      permissionMode: DEFAULT_FANOUT_WORKER_PERMISSION_MODE,
      requireApproval: true,
      trustAgyFolders: false,
      // The safe side: the brakes the old defaults were, until the file is readable again.
      liveTaskCap: LEGACY_FANOUT_LIVE_TASK_CAP,
      hourlyTaskCap: LEGACY_FANOUT_HOURLY_TASK_CAP,
      tasksPerCall: DEFAULT_FANOUT_TASKS_PER_CALL,
      fanoutDepth: DEFAULT_FANOUT_DEPTH,
      ownerAnswers: 'off',
      nestedClose: 'refuse',
      taskCapsVersion: TASK_CAPS_VERSION,
      depthVersion: DEPTH_VERSION,
    };
  }
}

/** Every write of the policy file, one at a time: each reads the file when
 *  its turn comes, so two writes (a setting saved while the reset notice is
 *  cleared) never commit a copy read before the other landed. */
let policyWrites: Promise<unknown> = Promise.resolve();

/** Read the policy, change it (`null`: write nothing) and write it, after
 *  every write queued before this one. */
function updatePolicy(dir: string | undefined, change: (p: FanoutPolicy) => FanoutPolicy | null): Promise<void> {
  const run = policyWrites.then(async () => {
    const next = change(loadPolicy(dir));
    if (next) await atomicWriteJSON(getFanoutWorkerPolicyPath(dir), next);
  });
  policyWrites = run.catch(() => undefined);
  return run;
}

/** The worker permission mode in force. */
export function loadFanoutWorkerPermissionMode(dir?: string): FanoutWorkerPermissionMode {
  return loadPolicy(dir).permissionMode;
}

/** Whether a pipe/MCP fan-out waits for the operator's approval. */
export function loadFanoutRequireApproval(dir?: string): boolean {
  return loadPolicy(dir).requireApproval;
}

/** Persist the mode. Returns the mode now in force (an unknown value writes
 *  nothing and reports what is stored). */
export async function setFanoutWorkerPermissionMode(
  mode: unknown,
  dir?: string,
): Promise<FanoutWorkerPermissionMode> {
  if (!isFanoutWorkerPermissionMode(mode)) return loadFanoutWorkerPermissionMode(dir);
  await updatePolicy(dir, (p) => ({ ...p, permissionMode: mode }));
  return mode;
}

/** Whether main may pre-trust fan-out task folders in agy's settings. */
export function loadFanoutTrustAgyFolders(dir?: string): boolean {
  return loadPolicy(dir).trustAgyFolders;
}

/** Persist the agy trust switch. Only a literal boolean writes. */
export async function setFanoutTrustAgyFolders(value: unknown, dir?: string): Promise<boolean> {
  if (typeof value !== 'boolean') return loadFanoutTrustAgyFolders(dir);
  await updatePolicy(dir, (p) => ({ ...p, trustAgyFolders: value }));
  return value;
}

/** Persist the approval switch. Only a literal boolean writes. */
export async function setFanoutRequireApproval(value: unknown, dir?: string): Promise<boolean> {
  if (typeof value !== 'boolean') return loadFanoutRequireApproval(dir);
  await updatePolicy(dir, (p) => ({ ...p, requireApproval: value }));
  return value;
}

/** How many fan-out tasks may be live at once across wmux; null: no limit. */
export function loadFanoutLiveTaskCap(dir?: string): number | null {
  return loadPolicy(dir).liveTaskCap;
}

/** How many fan-out tasks may start per rolling hour across wmux; null: no limit. */
export function loadFanoutHourlyTaskCap(dir?: string): number | null {
  return loadPolicy(dir).hourlyTaskCap;
}

/** Persist the live cap, clamped to its bounds, or null for no limit. Anything
 *  else writes nothing; returns the cap now in force. */
export async function setFanoutLiveTaskCap(value: unknown, dir?: string): Promise<number | null> {
  if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) return loadFanoutLiveTaskCap(dir);
  const cap = clampFanoutLiveTaskCap(value);
  await updatePolicy(dir, (p) => ({ ...p, liveTaskCap: cap }));
  return cap;
}

/** Persist the hourly cap, clamped to its bounds, or null for no limit.
 *  Anything else writes nothing; returns the cap now in force. */
export async function setFanoutHourlyTaskCap(value: unknown, dir?: string): Promise<number | null> {
  if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) return loadFanoutHourlyTaskCap(dir);
  const cap = clampFanoutHourlyTaskCap(value);
  await updatePolicy(dir, (p) => ({ ...p, hourlyTaskCap: cap }));
  return cap;
}

/** Tasks one fan-out call may start, the owner's setting (default 8). */
export function loadFanoutTasksPerCall(dir?: string): number {
  return loadPolicy(dir).tasksPerCall;
}

/** Persist tasks per call, clamped to its bounds. Only a finite number writes;
 *  returns the value now in force. */
export async function setFanoutTasksPerCall(value: unknown, dir?: string): Promise<number> {
  if (typeof value !== 'number' || !Number.isFinite(value)) return loadFanoutTasksPerCall(dir);
  const n = clampFanoutTasksPerCall(value);
  await updatePolicy(dir, (p) => ({ ...p, tasksPerCall: n }));
  return n;
}

/** How deep fan-out may go, the owner's setting (default 1). */
export function loadFanoutDepth(dir?: string): number {
  return loadPolicy(dir).fanoutDepth;
}

/**
 * The depth a fan-out task on this PC is held to: the owner's setting
 * (#3021). The fan-out checks read it through here, so a test can hold it.
 */
export function effectiveFanoutDepth(): number {
  return loadFanoutDepth();
}

/**
 * How many tasks of one tree (all the tasks under one human-owned root) may
 * be live at once when a task fans out again (#3021). Counted only for a
 * start whose caller is itself a task; a root workspace's own fan-out is held
 * to the app-wide caps alone. No setting yet.
 */
export const FANOUT_SUBTREE_LIVE_BUDGET = 16;

export function fanoutSubtreeLiveBudget(): number {
  return FANOUT_SUBTREE_LIVE_BUDGET;
}

/** The depth a stored 2 or 3 was reset from (see `depthVersion`), or null
 *  when there is nothing to tell the owner. Read only: the notice stays until
 *  Settings has shown it (`ackFanoutDepthResetFrom`). */
export function loadFanoutDepthResetFrom(dir?: string): number | null {
  return loadPolicy(dir).depthResetFrom ?? null;
}

/** Settings showed the notice for `from`: write the reset down and clear it.
 *  A notice that changed meanwhile (or is gone) is left as it is. */
export async function ackFanoutDepthResetFrom(from: unknown, dir?: string): Promise<void> {
  if (typeof from !== 'number') return;
  await updatePolicy(dir, (p) => {
    if (p.depthResetFrom !== from) return null;
    const { depthResetFrom: _shown, ...policy } = p;
    return policy;
  });
}

/** Persist the depth, clamped to its bounds. Only a finite number writes;
 *  returns the value now in force. Clears the reset notice. */
export async function setFanoutDepth(value: unknown, dir?: string): Promise<number> {
  if (typeof value !== 'number' || !Number.isFinite(value)) return loadFanoutDepth(dir);
  const n = clampFanoutDepth(value);
  await updatePolicy(dir, (p) => {
    const { depthResetFrom: _notice, ...policy } = p;
    return { ...policy, fanoutDepth: n };
  });
  return n;
}

/** What a task's orchestrator may answer on its workers' panes (default all;
 *  off while the file cannot be read). */
export function loadFanoutOwnerAnswers(dir?: string): FanoutOwnerAnswers {
  return loadPolicy(dir).ownerAnswers;
}

/** Persist the owner setting. Only a known value writes; returns the value
 *  now in force. */
export async function setFanoutOwnerAnswers(value: unknown, dir?: string): Promise<FanoutOwnerAnswers> {
  if (!isFanoutOwnerAnswers(value)) return loadFanoutOwnerAnswers(dir);
  await updatePolicy(dir, (p) => ({ ...p, ownerAnswers: value }));
  return value;
}

/** An agent's close of a task with open tasks of its own (default: refused). */
export function loadFanoutNestedClose(dir?: string): FanoutNestedClose {
  return loadPolicy(dir).nestedClose;
}

/** The same, once every write queued before this read has landed: what
 *  Settings shows after it was changed a moment ago. */
export async function readFanoutNestedClose(dir?: string): Promise<FanoutNestedClose> {
  await policyWrites;
  return loadFanoutNestedClose(dir);
}

/** Persist it. Only a known value writes; returns the value now in force. */
export async function setFanoutNestedClose(value: unknown, dir?: string): Promise<FanoutNestedClose> {
  if (!isFanoutNestedClose(value)) return loadFanoutNestedClose(dir);
  await updatePolicy(dir, (p) => ({ ...p, nestedClose: value }));
  return value;
}
