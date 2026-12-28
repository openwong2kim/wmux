// #2398 — a suspended session a pane holds without promoting it (the pane is
// hidden, so its reconnect asked not to promote) is still in use. The
// suspended TTL (StateWriter.load) prunes a suspended record once nothing has
// renewed it for the TTL, and before #2398 the boot promote of every pane
// renewed it. Now a session whose pane nobody opens is held, not promoted:
// without this it would be pruned after the TTL, and its pane would lose its
// WSL target, cwd, saved buffer and resume binding. A hold stamps `heldAt`,
// which the TTL counts as use; a session whose pane is gone is never held
// again and still ages out.
//
// A running session carries the same stamp while the app's layout holds its
// pane (applyLayoutHold): with nobody connected it then stays for
// LAYOUT_HELD_TTL_HOURS instead of the ordinary detached TTL.

import type { DaemonSession } from './types';

/** A hold renews the stamp at most this often: every reconnect of a hidden pane holds it. */
export const HOLD_RESTAMP_MS = 60 * 60 * 1000;

/**
 * Stamp `heldAt` on the suspended record `id` names: its pending-recovery
 * entry, or the disk-only record recovery left (both are what the next save
 * writes). Returns whether anything changed (a save is due).
 */
export function stampHeld(
  record: DaemonSession | undefined,
  nowMs: number,
): boolean {
  if (!record || record.state !== 'suspended') return false;
  return restamp(record, nowMs);
}

function restamp(record: DaemonSession, nowMs: number): boolean {
  const last = Date.parse(record.heldAt ?? '');
  if (!Number.isNaN(last) && nowMs - last < HOLD_RESTAMP_MS) return false;
  record.heldAt = new Date(nowMs).toISOString();
  return true;
}

/**
 * How long a running session a pane of the layout holds may stay silent with
 * nobody connected (wmux closed, or the pane stashed). A constant of its own:
 * config.json has the ordinary detached TTL written in for everybody.
 */
export const LAYOUT_HELD_TTL_HOURS = 7 * 24;

/**
 * The app's list of terminals its layout holds, applied to the running
 * sessions: those get `heldAt`, the others lose it. Only the open app reports,
 * so after a quit the marks say what the layout held when it was last open.
 * Returns whether anything changed (a save is due).
 */
export function applyLayoutHold(
  records: Iterable<DaemonSession>,
  layout: ReadonlySet<string>,
  nowMs: number,
  options: { preserveUnlisted?: boolean } = {},
): boolean {
  let changed = false;
  for (const record of records) {
    if (record.state !== 'attached' && record.state !== 'detached') continue;
    if (layout.has(record.id)) {
      if (restamp(record, nowMs)) changed = true;
    } else if (!options.preserveUnlisted && record.heldAt !== undefined) {
      delete record.heldAt;
      changed = true;
    }
  }
  return changed;
}

/**
 * Store a session the recovery cap skipped. One left by a daemon that had no
 * time to suspend it (a crash, a power cut) still says attached or detached,
 * and only a suspended one is listed and can be started: its pane took it for
 * ended and opened an empty shell. It was in use until then, so its TTL starts
 * now. False when it was stored already.
 */
export function storeCapSkipped(record: DaemonSession, nowMs: number): boolean {
  if (record.state === 'suspended' || record.state === 'dead') return false;
  record.state = 'suspended';
  record.heldAt = new Date(nowMs).toISOString();
  return true;
}

/** The time a TTL measures from: the last activity, or the last hold if later. */
export function suspendedClockMs(record: Pick<DaemonSession, 'lastActivity' | 'heldAt'>): number {
  const activity = new Date(record.lastActivity).getTime();
  const held = Date.parse(record.heldAt ?? '');
  return Number.isNaN(held) ? activity : Math.max(activity, held);
}

/**
 * R2 (a) — a boot with the terminal core ends a hold (DaemonSession.holdReason).
 * The outage is not retention: every clock the record ages on starts again now,
 * the suspended one (heldAt) and, for a WSL entry awaiting a retry, the
 * pending-recovery one (recoveryPendingSince). Otherwise an outage longer than
 * a TTL would let the next load prune the record and its buffer. False when
 * the record was not held.
 */
export function releaseCoreHold(record: DaemonSession, nowMs: number): boolean {
  if (!record.holdReason) return false;
  delete record.holdReason;
  const now = new Date(nowMs).toISOString();
  record.heldAt = now;
  if (record.recoveryError) record.recoveryPendingSince = now;
  return true;
}
