// ─── Named resource leases: the daemon's table ──────────────────────────────
//
// One exclusive, named, advisory lease per name, held by a pane (shared/
// leases.ts has the contract and why it is memory-only). Pure: the clock, the
// daemon's view of a pane, the limits, the nudge writer and the broadcast are
// injected, so every rule below is testable without a daemon.
//
// Waiting. The RPC never blocks. A claim with `waitSec > 0` takes a FIFO
// ticket and the caller claims again to keep it fresh (the MCP tool polls).
// When the lease frees, the queue head is served:
//   - polled within POLL_FRESH_MS → granted to it at once; its next claim
//     answers `granted`;
//   - not polling (its tool call returned, the agent went on) → the lease is
//     RESERVED for it for `reserveSeconds` of wall-clock time and it is told
//     with one fixed nudge line. A claim inside the window takes it; a lapsed
//     window serves the next waiter. Wall clock on purpose: a busy waiter can
//     never park the resource, since nothing here waits on its turn.
//
// Release. Explicitly (`rev` is the fencing token), by force from another
// pane, or by the daemon: the pane is gone, its agent exited or was replaced
// by another process, its turn stayed closed past the lease's TTL, or the
// optional hard cap ran out.

import {
  LEASE_MIN_TTL_SECONDS,
  buildLeaseForcedNudge,
  buildLeaseReservedNudge,
  normalizeLeaseName,
  type LeaseChangedData,
  type LeaseClaimResult,
  type LeaseErrorCode,
  type LeaseHolder,
  type LeaseLastRelease,
  type LeaseLimits,
  type LeaseListResult,
  type LeaseReleaseReason,
  type LeaseReleaseResult,
  type LeaseRow,
} from '../../shared/leases';
import { paneTurnClosed } from '../agentStop';

/** A ticket polled this recently belongs to a caller that is still waiting in its tool call. */
export const LEASE_POLL_FRESH_MS = 5_000;
/** The poll backoff hint returned to a queued caller. */
export const LEASE_RETRY_AFTER_MS = 1_000;

/** A hookless agent's output must be quiet this long before its turn reads closed. */
export const LEASE_HOOKLESS_QUIET_MS = 30_000;

/**
 * Whether a holder's turn is over, by the daemon's own state. With hook
 * reports the daemon knows the turn (paneTurnClosed). Without them a working
 * agent can read turnOpen=false, so the status must say it is not working
 * AND its output must have been quiet for LEASE_HOOKLESS_QUIET_MS.
 */
export function leaseTurnClosed(s: {
  hasHookReports: boolean;
  agentStatus: string;
  turnOpen: boolean;
  lastOutputAt: number;
  now: number;
}): boolean {
  if (s.hasHookReports) return paneTurnClosed({ agentStatus: s.agentStatus, turnOpen: s.turnOpen });
  return s.agentStatus !== 'running' && s.agentStatus !== 'awaiting_input' && s.now - s.lastOutputAt >= LEASE_HOOKLESS_QUIET_MS;
}

/**
 * When a holder's current closed stretch began: the last settled turn with
 * hook reports, the last output without them (the same evidence
 * leaseTurnClosed reads). Undefined when the daemon has no such time.
 */
export function leaseClosedSince(s: {
  hasHookReports: boolean;
  settledAgoMs: number | null;
  lastOutputAt: number;
  now: number;
}): number | undefined {
  if (!s.hasHookReports) return s.lastOutputAt;
  return s.settledAgoMs === null ? undefined : s.now - s.settledAgoMs;
}

/** What the daemon knows about a pane right now; undefined = no live session. */
export interface LeasePaneState {
  workspaceId: string;
  /** The pane's verified agent process, when the tracker has one. */
  agentPid?: number;
  /** The pane's turn is over by the daemon's own state (computed by the wiring). */
  turnClosed: boolean;
  /** When the current closed stretch began, when the daemon knows it (a turn
   *  that opened and closed between two sweeps moves it forward). */
  closedSince?: number;
}

/** `sent` = written; `held` = try again later; `gone` = the pane cannot take it. */
export type LeaseNudgeOutcome = 'sent' | 'held' | 'gone';

export interface LeaseServiceDeps {
  bootId: string;
  now?: () => number;
  pane: (ptyId: string) => LeasePaneState | undefined;
  limits: () => LeaseLimits;
  /** Write one fixed line into a pane. `stillCurrent` is asked right before the write. */
  nudge: (ptyId: string, line: string, stillCurrent: () => boolean) => Promise<LeaseNudgeOutcome>;
  /** Broadcast one name's change; `sessionId` is the pane it concerns ('' for none). */
  emit: (data: LeaseChangedData, sessionId: string) => void;
  log?: (line: string) => void;
}

interface Ticket extends LeaseHolder {
  since: number;
  expiresAt: number;
  lastPollAt: number;
  ttlSec: number;
}

interface Reservation extends LeaseHolder {
  until: number;
  ttlSec: number;
  token: number;
  nudged: boolean;
  inFlight: boolean;
}

interface Entry {
  name: string;
  holder: (LeaseHolder & { agentPid?: number }) | null;
  grantedAt: number;
  ttlSec: number;
  rev: string;
  /** False until the holder's first claim after a grant it did not see (queue grant). */
  acknowledged: boolean;
  idleSince?: number;
  /** The last grant or renewal: the idle clock never starts before it. */
  activeAt: number;
  reserved?: Reservation;
  waiters: Ticket[];
}

export class LeaseService {
  private readonly entries = new Map<string, Entry>();
  private readonly lastReleases = new Map<string, LeaseLastRelease>();
  private counter = 0;
  private reservationToken = 0;
  private limitsNow: LeaseLimits;
  private readonly now: () => number;

  constructor(private readonly deps: LeaseServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.limitsNow = deps.limits();
  }

  get bootId(): string {
    return this.deps.bootId;
  }

  claim(params: { name: unknown; ptyId: string; ttlSec?: unknown; waitSec?: unknown }): LeaseClaimResult {
    const name = normalizeLeaseName(params.name);
    if (!name) return this.error('INVALID_NAME', 'lease name: 1-64 chars of a-z 0-9 . _ : / - , starting with a letter or digit');
    const pane = params.ptyId ? this.deps.pane(params.ptyId) : undefined;
    if (!pane) return this.error('NOT_A_PANE', 'only a live wmux pane in a workspace can hold a lease');
    // An empty table is not swept, so the first claim reads the settings itself.
    if (this.entries.size === 0) this.limitsNow = this.deps.limits();
    const limits = this.limitsNow;
    const now = this.now();
    const ttlSec = this.ttlOf(params.ttlSec);
    const waitSec = this.waitOf(params.waitSec);
    const me: LeaseHolder = { ptyId: params.ptyId, workspaceId: pane.workspaceId };

    let entry = this.entries.get(name);
    if (entry) {
      // Settle what the sweep has not reached yet, so this claim sees the
      // queue as it stands now: an expired ticket joins at the tail again,
      // and a lapsed reservation already belongs to the next waiter.
      this.pruneTickets(entry, now);
      const r = this.entries.get(name) === entry ? entry.reserved : undefined;
      if (r && !entry.holder && now >= r.until) this.lapse(entry, now);
      entry = this.entries.get(name);
    }
    if (!entry) {
      if (this.entries.size >= limits.maxLeases) return this.error('LIMIT', `at most ${limits.maxLeases} leases at once (leases.maxLeases)`);
      entry = { name, holder: null, grantedAt: now, activeAt: now, ttlSec, rev: '', acknowledged: true, waiters: [] };
      this.entries.set(name, entry);
      this.grant(entry, me, ttlSec, pane.agentPid, true);
      return { ok: true, bootId: this.bootId, granted: true, rev: entry.rev };
    }

    if (entry.holder?.ptyId === me.ptyId) {
      const visible = entry.ttlSec !== ttlSec || entry.idleSince !== undefined;
      entry.ttlSec = ttlSec;
      entry.activeAt = now;
      delete entry.idleSince;
      if (visible) this.changed(entry);
      if (!entry.acknowledged) {
        entry.acknowledged = true;
        return { ok: true, bootId: this.bootId, granted: true, rev: entry.rev };
      }
      return { ok: true, bootId: this.bootId, granted: true, rev: entry.rev, renewed: true };
    }

    if (!entry.holder && entry.reserved?.ptyId === me.ptyId) {
      this.dropTicket(entry, me.ptyId);
      this.grant(entry, me, ttlSec, pane.agentPid, true);
      return { ok: true, bootId: this.bootId, granted: true, rev: entry.rev };
    }

    if (!entry.holder && !entry.reserved && entry.waiters.length === 0) {
      // Free with nobody waiting (a name is normally forgotten once free).
      this.grant(entry, me, ttlSec, pane.agentPid, true);
      return { ok: true, bootId: this.bootId, granted: true, rev: entry.rev };
    }

    // Busy: hold or refresh a ticket when the caller asked to wait.
    let ticket = entry.waiters.find((w) => w.ptyId === me.ptyId);
    if (ticket) {
      ticket.lastPollAt = now;
      ticket.ttlSec = ttlSec;
      // The wait counts from joining the queue, so a re-poll with the same
      // wait_timeout changes nothing; asking for a longer one extends it.
      const expiresAt = waitSec > 0 ? Math.max(ticket.expiresAt, ticket.since + waitSec * 1000) : ticket.expiresAt;
      if (expiresAt !== ticket.expiresAt) {
        ticket.expiresAt = expiresAt;
        this.changed(entry);
      }
    } else if (waitSec > 0) {
      if (entry.waiters.length >= limits.maxWaitersPerName) {
        return this.error('LIMIT', `at most ${limits.maxWaitersPerName} waiters per lease (leases.maxWaitersPerName)`);
      }
      ticket = { ...me, since: now, expiresAt: now + waitSec * 1000, lastPollAt: now, ttlSec };
      entry.waiters.push(ticket);
      this.changed(entry);
    }
    if (!entry.holder && !entry.reserved) {
      this.serve(entry);
      // serve() may have granted it to the caller (the head that just polled).
      const served = entry.holder as Entry['holder'];
      if (served?.ptyId === me.ptyId) {
        entry.acknowledged = true;
        return { ok: true, bootId: this.bootId, granted: true, rev: entry.rev };
      }
    }
    const position = ticket ? entry.waiters.indexOf(ticket) + 1 : 0;
    return {
      ok: true,
      bootId: this.bootId,
      granted: false,
      queued: position > 0,
      ...(position > 0 ? { position } : {}),
      holder: entry.holder ? { ptyId: entry.holder.ptyId, workspaceId: entry.holder.workspaceId } : null,
      retryAfterMs: LEASE_RETRY_AFTER_MS,
    };
  }

  release(params: { name: unknown; ptyId: string; rev?: unknown; force?: unknown }): LeaseReleaseResult {
    const name = normalizeLeaseName(params.name);
    if (!name) return this.error('INVALID_NAME', 'lease name: 1-64 chars of a-z 0-9 . _ : / - , starting with a letter or digit');
    if (!params.ptyId || !this.deps.pane(params.ptyId)) return this.error('NOT_A_PANE', 'only a live wmux pane in a workspace can release a lease');
    const entry = this.entries.get(name);
    const notHeld = (): LeaseReleaseResult => {
      // Releasing a lease one only waits for gives up the wait.
      if (entry) this.giveUpWait(entry, params.ptyId);
      return { ok: true, bootId: this.bootId, released: false, reason: 'not_held' };
    };
    if (!entry?.holder) return notHeld();
    const previous: LeaseHolder = { ptyId: entry.holder.ptyId, workspaceId: entry.holder.workspaceId };
    if (previous.ptyId !== params.ptyId) {
      if (params.force !== true) return notHeld();
      if (!this.limitsNow.allowForceRelease) return this.error('FORCE_DISABLED', 'force release is turned off (leases.allowForceRelease)');
      this.end(entry, 'forced');
      void this.deps.nudge(previous.ptyId, buildLeaseForcedNudge(name), () => true).catch(() => undefined);
      return { ok: true, bootId: this.bootId, released: true, previousHolder: previous };
    }
    if (typeof params.rev === 'string' && params.rev !== entry.rev) return notHeld();
    this.end(entry, 'released');
    return { ok: true, bootId: this.bootId, released: true, previousHolder: previous };
  }

  list(name?: unknown): LeaseListResult {
    // A name that is not a valid one matches nothing, rather than everything.
    const filtered = name !== undefined && name !== '';
    const only = filtered ? normalizeLeaseName(name) : null;
    const keep = (n: string): boolean => !filtered || n === only;
    const rows = [...this.entries.values()].filter((e) => keep(e.name)).map((e) => this.rowOf(e));
    const lastReleases = [...this.lastReleases.values()].filter((r) => keep(r.name));
    return { ok: true, bootId: this.bootId, rows, lastReleases };
  }

  /** The pane's session ended (died or closed): everything it held or waited for goes. */
  paneGone(ptyId: string): void {
    this.forPane(ptyId, 'pane-closed');
  }

  /** The tracker's edge for a pane's agent. `alive === undefined` is never read as dead. */
  agentState(ptyId: string, state: { alive: boolean; replacedLive?: boolean }): void {
    if (!state.alive) this.forPane(ptyId, 'agent-exit');
    else if (state.replacedLive) this.forPane(ptyId, 'agent-replaced');
  }

  /** Periodic pass: limits, liveness, idle TTL, hard cap, tickets, reservations, nudge retries. */
  sweep(): void {
    if (this.entries.size === 0) return;
    this.limitsNow = this.deps.limits();
    const now = this.now();
    for (const entry of [...this.entries.values()]) {
      if (entry.holder) {
        const pane = this.deps.pane(entry.holder.ptyId);
        const reason = this.holderEnd(entry, pane, now);
        if (reason) {
          this.end(entry, reason);
          continue;
        }
      }
      this.pruneTickets(entry, now);
      if (!entry.holder && entry.reserved) {
        const r = entry.reserved;
        if (now >= r.until || !this.deps.pane(r.ptyId)) {
          this.lapse(entry, now);
        } else if (!r.nudged && !r.inFlight) {
          this.nudgeReserved(entry, r);
        }
      }
      if (!entry.holder && !entry.reserved) this.serve(entry);
    }
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private holderEnd(entry: Entry, pane: LeasePaneState | undefined, now: number): LeaseReleaseReason | null {
    const holder = entry.holder;
    if (!holder) return null;
    if (!pane) return 'pane-closed';
    if (holder.agentPid !== undefined && pane.agentPid !== undefined && pane.agentPid !== holder.agentPid) return 'agent-replaced';
    if (holder.agentPid === undefined && pane.agentPid !== undefined) holder.agentPid = pane.agentPid;
    const cap = this.limitsNow.maxHoldMinutes;
    if (cap > 0 && now - entry.grantedAt >= cap * 60_000) return 'max-hold';
    if (pane.turnClosed) {
      // The stretch the daemon itself dates wins over the first sweep that
      // saw it closed: a turn that ran between two sweeps restarts the clock.
      entry.idleSince = Math.max(entry.activeAt, pane.closedSince ?? entry.idleSince ?? now);
      if (now - entry.idleSince >= entry.ttlSec * 1000) return 'idle-ttl';
    } else {
      delete entry.idleSince;
    }
    return null;
  }

  private forPane(ptyId: string, reason: LeaseReleaseReason): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.holder?.ptyId === ptyId) {
        this.end(entry, reason);
        continue;
      }
      this.giveUpWait(entry, ptyId);
    }
  }

  /** Drop a pane's ticket or reservation on one name (it no longer waits). */
  private giveUpWait(entry: Entry, ptyId: string): void {
    const hadTicket = this.dropTicket(entry, ptyId);
    if (entry.reserved?.ptyId === ptyId) {
      delete entry.reserved;
      this.serve(entry);
      return;
    }
    if (hadTicket) this.settle(entry);
  }

  private dropTicket(entry: Entry, ptyId: string): boolean {
    const before = entry.waiters.length;
    entry.waiters = entry.waiters.filter((w) => w.ptyId !== ptyId);
    return entry.waiters.length !== before;
  }

  private pruneTickets(entry: Entry, now: number): void {
    const before = entry.waiters.length;
    entry.waiters = entry.waiters.filter((w) => w.expiresAt > now && this.deps.pane(w.ptyId) !== undefined);
    if (entry.waiters.length !== before) this.settle(entry);
  }

  private end(entry: Entry, reason: LeaseReleaseReason): void {
    const holder = entry.holder;
    if (!holder) return;
    this.recordRelease(entry.name, reason, { ptyId: holder.ptyId, workspaceId: holder.workspaceId });
    entry.holder = null;
    delete entry.idleSince;
    this.deps.log?.(`[lease] ${entry.name} released (${reason}) by ${holder.ptyId}`);
    this.serve(entry, reason, holder.ptyId);
  }

  private lapse(entry: Entry, now: number): void {
    const r = entry.reserved;
    if (!r) return;
    this.recordRelease(entry.name, 'reservation-lapsed', { ptyId: r.ptyId, workspaceId: r.workspaceId }, now);
    delete entry.reserved;
    this.serve(entry, 'reservation-lapsed', r.ptyId);
  }

  /** Hand a free lease to the queue head (grant or reserve), or forget the name. */
  private serve(entry: Entry, reason?: LeaseReleaseReason, concerns = ''): void {
    const now = this.now();
    entry.waiters = entry.waiters.filter((w) => w.expiresAt > now && this.deps.pane(w.ptyId) !== undefined);
    const head = entry.waiters.shift();
    if (!head) {
      this.entries.delete(entry.name);
      this.deps.emit({ name: entry.name, row: null, ...(reason ? { reason } : {}) }, concerns);
      return;
    }
    if (now - head.lastPollAt < LEASE_POLL_FRESH_MS) {
      this.grant(entry, head, head.ttlSec, this.deps.pane(head.ptyId)?.agentPid, false, reason);
      return;
    }
    const r: Reservation = {
      ptyId: head.ptyId,
      workspaceId: head.workspaceId,
      until: now + this.limitsNow.reserveSeconds * 1000,
      ttlSec: head.ttlSec,
      token: ++this.reservationToken,
      nudged: false,
      inFlight: false,
    };
    entry.reserved = r;
    this.deps.emit({ name: entry.name, row: this.rowOf(entry), ...(reason ? { reason } : {}) }, head.ptyId);
    this.nudgeReserved(entry, r);
  }

  private nudgeReserved(entry: Entry, r: Reservation): void {
    const stillCurrent = (): boolean =>
      this.entries.get(entry.name) === entry && !entry.holder && entry.reserved?.token === r.token && this.now() < r.until;
    // A retry tells the time actually left, and nothing once none is.
    const leftSec = Math.floor((r.until - this.now()) / 1000);
    if (leftSec < 1) return;
    r.inFlight = true;
    const line = buildLeaseReservedNudge(entry.name, leftSec);
    this.deps
      .nudge(r.ptyId, line, stillCurrent)
      .then((outcome) => {
        if (outcome === 'sent') r.nudged = true;
      })
      .catch(() => undefined)
      .finally(() => {
        r.inFlight = false;
      });
  }

  private grant(
    entry: Entry,
    who: LeaseHolder,
    ttlSec: number,
    agentPid: number | undefined,
    acknowledged: boolean,
    reason?: LeaseReleaseReason,
  ): void {
    entry.holder = { ptyId: who.ptyId, workspaceId: who.workspaceId, ...(agentPid !== undefined ? { agentPid } : {}) };
    entry.grantedAt = this.now();
    entry.activeAt = entry.grantedAt;
    entry.ttlSec = ttlSec;
    entry.rev = `${this.bootId}:${++this.counter}`;
    entry.acknowledged = acknowledged;
    delete entry.idleSince;
    delete entry.reserved;
    this.deps.emit({ name: entry.name, row: this.rowOf(entry), ...(reason ? { reason } : {}) }, who.ptyId);
  }

  /** Broadcast after a waiter-only change, or forget a name nobody holds or waits for. */
  private settle(entry: Entry): void {
    if (!entry.holder && !entry.reserved && entry.waiters.length === 0) {
      this.entries.delete(entry.name);
      this.deps.emit({ name: entry.name, row: null }, '');
      return;
    }
    this.changed(entry);
  }

  private changed(entry: Entry): void {
    this.deps.emit({ name: entry.name, row: this.rowOf(entry) }, entry.holder?.ptyId ?? '');
  }

  private recordRelease(name: string, reason: LeaseReleaseReason, holder: LeaseHolder, at = this.now()): void {
    this.lastReleases.delete(name);
    this.lastReleases.set(name, { name, reason, at, holder });
    while (this.lastReleases.size > this.limitsNow.maxLeases) {
      const oldest = this.lastReleases.keys().next().value;
      if (oldest === undefined) break;
      this.lastReleases.delete(oldest);
    }
  }

  private rowOf(entry: Entry): LeaseRow {
    return {
      name: entry.name,
      holder: entry.holder ? { ptyId: entry.holder.ptyId, workspaceId: entry.holder.workspaceId } : null,
      grantedAt: entry.grantedAt,
      ttlSec: entry.ttlSec,
      rev: entry.rev,
      ...(entry.idleSince !== undefined ? { idleSince: entry.idleSince } : {}),
      ...(entry.reserved
        ? { reservedFor: { ptyId: entry.reserved.ptyId, workspaceId: entry.reserved.workspaceId, until: entry.reserved.until } }
        : {}),
      waiters: entry.waiters.map((w) => ({ ptyId: w.ptyId, workspaceId: w.workspaceId, since: w.since, expiresAt: w.expiresAt })),
    };
  }

  private ttlOf(raw: unknown): number {
    const limits = this.limitsNow;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return limits.defaultTtlSeconds;
    return Math.min(limits.maxTtlSeconds, Math.max(LEASE_MIN_TTL_SECONDS, Math.floor(raw)));
  }

  private waitOf(raw: unknown): number {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
    return Math.min(this.limitsNow.maxWaitMinutes * 60, Math.floor(raw));
  }

  private error(code: LeaseErrorCode, message: string): { ok: false; error: { code: LeaseErrorCode; message: string }; bootId: string } {
    return { ok: false, error: { code, message }, bootId: this.bootId };
  }
}
