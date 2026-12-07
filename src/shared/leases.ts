// ─── Named resource leases: the shared contract ─────────────────────────────
//
// Parallel agents share things that are not files: a simulator, a dev port, a
// test DB, a GPU. A lease is an exclusive, named, advisory lock held by a
// PANE. The daemon owns the table (src/daemon/leases/LeaseService.ts); main
// resolves the calling pane and forwards (PR2); the renderer shows holders
// (PR3). Advisory like flock: a same-user process can forge the pane it
// claims to be (the #113 ceiling), so a lease coordinates cooperating agents,
// it is not a security boundary.
//
// The table is memory-only. A daemon restart drops every lease: recovery
// respawns each PTY under the SAME session id, so a persisted lease would
// belong to a fresh shell that never asked for it. Every answer carries the
// daemon's `bootId`, so a caller can tell that its lease went with a restart.

/** Lowercased name: `sim:iphone-16`, `port:5173`, `db/test`. Strict on
 *  purpose — the name is written into another agent's composer inside the
 *  fixed nudge line, so it can carry no spaces, quotes or control bytes. */
export const LEASE_NAME_RE = /^[a-z0-9][a-z0-9._:/-]{0,63}$/;

/** The canonical (lowercased, trimmed) name, or null when it is not one. */
export function normalizeLeaseName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim().toLowerCase();
  return LEASE_NAME_RE.test(name) ? name : null;
}

export interface LeaseHolder {
  ptyId: string;
  workspaceId: string;
}

export interface LeaseWaiter extends LeaseHolder {
  /** When the ticket was taken (ms). */
  since: number;
  /** When the ticket lapses unless the lease is granted first (ms). */
  expiresAt: number;
}

export type LeaseReleaseReason =
  | 'released'
  | 'forced'
  | 'pane-closed'
  | 'agent-exit'
  | 'agent-replaced'
  | 'idle-ttl'
  | 'max-hold'
  | 'reservation-lapsed';

export interface LeaseRow {
  name: string;
  /** Null only while the lease is reserved for a waiter that has not taken it yet. */
  holder: LeaseHolder | null;
  grantedAt: number;
  ttlSec: number;
  /** `<bootId>:<n>` — changes on every grant; the fencing token for release. */
  rev: string;
  /** When the holder's turn was first seen closed (ms); absent while it works. */
  idleSince?: number;
  /** The queue head this lease waits for, until `until` (wall clock). */
  reservedFor?: LeaseHolder & { until: number };
  waiters: LeaseWaiter[];
}

/** The last release of a name, kept so a holder that lost it can see why. */
export interface LeaseLastRelease {
  name: string;
  reason: LeaseReleaseReason;
  at: number;
  holder: LeaseHolder;
}

// ── daemon RPC (first party = main) ─────────────────────────────────────────
//
//   daemon.lease.claimV1   { name, holderPtyId, ttlSec?, waitSec? } → LeaseClaimResult
//   daemon.lease.releaseV1 { name, holderPtyId, rev?, force? }      → LeaseReleaseResult
//   daemon.lease.listV1    { name? }                                → LeaseListResult
//
// claim/release take `holderPtyId` only from a first-party client (main, which
// resolved it from the caller's own process tree); the daemon reads the
// holder's workspace from its own session record.

export const LEASE_RPC = {
  claim: 'daemon.lease.claimV1',
  release: 'daemon.lease.releaseV1',
  list: 'daemon.lease.listV1',
} as const;

export type LeaseErrorCode = 'INVALID_NAME' | 'NOT_A_PANE' | 'LIMIT' | 'FORCE_DISABLED' | 'NOT_ALLOWED';

export interface LeaseError {
  ok: false;
  error: { code: LeaseErrorCode; message: string };
  bootId: string;
}

export type LeaseClaimResult =
  | { ok: true; bootId: string; granted: true; rev: string; renewed?: true }
  | {
      ok: true;
      bootId: string;
      granted: false;
      /** True when a ticket holds the caller's place; false for a try-once claim. */
      queued: boolean;
      /** 1-based queue position, when queued. */
      position?: number;
      holder: LeaseHolder | null;
      /** How long to wait before claiming again (the MCP poll backoff hint). */
      retryAfterMs: number;
    }
  | LeaseError;

export type LeaseReleaseResult =
  | { ok: true; bootId: string; released: true; previousHolder: LeaseHolder }
  | { ok: true; bootId: string; released: false; reason: 'not_held' }
  | LeaseError;

export interface LeaseListResult {
  ok: true;
  bootId: string;
  rows: LeaseRow[];
  lastReleases: LeaseLastRelease[];
}

/** Daemon control-pipe event, broadcast on every change of one name. */
export interface LeaseChangedData {
  name: string;
  /** The row after the change; null when the name has no holder, reservation or waiter left. */
  row: LeaseRow | null;
  reason?: LeaseReleaseReason;
}

// ── limits (config.json → `leases`, permissive defaults, no admin gate) ────

export interface LeaseLimits {
  defaultTtlSeconds: number;
  maxTtlSeconds: number;
  maxWaitMinutes: number;
  /** Wall-clock window a non-polling queue head has to take a freed lease. */
  reserveSeconds: number;
  /** Hard cap regardless of activity; 0 = off. */
  maxHoldMinutes: number;
  allowForceRelease: boolean;
  /** Memory guards only. */
  maxLeases: number;
  maxWaitersPerName: number;
}

export const LEASE_LIMIT_DEFAULTS: Readonly<LeaseLimits> = Object.freeze({
  defaultTtlSeconds: 600,
  maxTtlSeconds: 86_400,
  maxWaitMinutes: 60,
  reserveSeconds: 60,
  maxHoldMinutes: 0,
  allowForceRelease: true,
  maxLeases: 512,
  maxWaitersPerName: 64,
});

/** The lowest TTL accepted: below it a holder between two tool calls would lose its lease. */
export const LEASE_MIN_TTL_SECONDS = 30;

/** Per-field backfill: absent or garbage → the default; numbers floored and clamped to sane ranges. */
export function coerceLeaseLimits(raw: unknown): LeaseLimits {
  const d = LEASE_LIMIT_DEFAULTS;
  const slice = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const int = (key: keyof LeaseLimits, min: number, max: number): number => {
    const v = slice[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) return d[key] as number;
    return Math.min(max, Math.max(min, Math.floor(v)));
  };
  const maxTtlSeconds = int('maxTtlSeconds', LEASE_MIN_TTL_SECONDS, 7 * 86_400);
  return {
    defaultTtlSeconds: Math.min(int('defaultTtlSeconds', LEASE_MIN_TTL_SECONDS, 7 * 86_400), maxTtlSeconds),
    maxTtlSeconds,
    maxWaitMinutes: int('maxWaitMinutes', 0, 24 * 60),
    reserveSeconds: int('reserveSeconds', 10, 3_600),
    maxHoldMinutes: int('maxHoldMinutes', 0, 7 * 24 * 60),
    allowForceRelease: typeof slice['allowForceRelease'] === 'boolean' ? slice['allowForceRelease'] : d.allowForceRelease,
    maxLeases: int('maxLeases', 1, 10_000),
    maxWaitersPerName: int('maxWaitersPerName', 1, 1_000),
  };
}

// ── the fixed nudge lines ────────────────────────────────────────────────────
//
// Built here, checked again by the daemon right before the write: only a name
// that passes LEASE_NAME_RE and a bounded number can reach another agent's
// composer, and the name is quoted so it reads as data, not as wmux speaking.

const PREFIX = '[wmux] ';
const NAME_SRC = LEASE_NAME_RE.source.slice(1, -1);

export function buildLeaseReservedNudge(name: string, reserveSec: number): string {
  return `${PREFIX}lease "${name}" is free and reserved for you for ${Math.floor(reserveSec)}s — call lease claim to take it`;
}

export function buildLeaseForcedNudge(name: string): string {
  return `${PREFIX}lease "${name}" was force-released by another pane — lease list`;
}

/** Told to a pane resumed from a pause: a lease it held lapsed while it was paused. */
export function buildLeasePausedNudge(name: string): string {
  return `${PREFIX}lease "${name}" lapsed while this pane was paused — lease list`;
}

const NUDGE_LINE = new RegExp(
  `^\\[wmux\\] lease "${NAME_SRC}" (?:is free and reserved for you for [1-9]\\d{0,4}s — call lease claim to take it|was force-released by another pane — lease list|lapsed while this pane was paused — lease list)$`,
);

/** True only for a line the two builders above can produce. */
export function isLeaseNudge(text: unknown): text is string {
  return typeof text === 'string' && text.length <= 200 && NUDGE_LINE.test(text);
}
