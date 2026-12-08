import { describe, it, expect, beforeEach } from 'vitest';
import { LeaseService, LEASE_POLL_FRESH_MS, LEASE_HOOKLESS_QUIET_MS, leaseClosedSince, leaseTurnClosed, type LeasePaneState, type LeaseNudgeOutcome } from '../LeaseService';
import { LEASE_LIMIT_DEFAULTS, isLeaseNudge, type LeaseChangedData, type LeaseLimits } from '../../../shared/leases';

interface Harness {
  service: LeaseService;
  panes: Map<string, LeasePaneState>;
  clock: { t: number };
  limits: LeaseLimits;
  events: LeaseChangedData[];
  nudges: { ptyId: string; line: string; current: boolean }[];
  nudgeOutcome: { value: LeaseNudgeOutcome };
  advance: (ms: number) => void;
}

function harness(bootId = 'boot1'): Harness {
  const panes = new Map<string, LeasePaneState>();
  const clock = { t: 1_000_000 };
  const limits: LeaseLimits = { ...LEASE_LIMIT_DEFAULTS };
  const events: LeaseChangedData[] = [];
  const nudges: Harness['nudges'] = [];
  const nudgeOutcome = { value: 'sent' as LeaseNudgeOutcome };
  const service = new LeaseService({
    bootId,
    now: () => clock.t,
    pane: (id) => panes.get(id),
    limits: () => limits,
    nudge: async (ptyId, line, stillCurrent) => {
      nudges.push({ ptyId, line, current: stillCurrent() });
      return nudgeOutcome.value;
    },
    emit: (data) => events.push(data),
  });
  return { service, panes, clock, limits, events, nudges, nudgeOutcome, advance: (ms) => { clock.t += ms; } };
}

const pane = (workspaceId: string, extra: Partial<LeasePaneState> = {}): LeasePaneState => ({ workspaceId, turnClosed: false, ...extra });
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('LeaseService', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
    h.panes.set('pa', pane('ws-a'));
    h.panes.set('pb', pane('ws-b'));
    h.panes.set('pc', pane('ws-c'));
  });

  it('grants a free name, carries the boot id, and broadcasts', () => {
    const r = h.service.claim({ name: 'Sim', ptyId: 'pa' });
    expect(r).toMatchObject({ ok: true, granted: true, bootId: 'boot1' });
    expect(r.ok && r.granted && r.rev.startsWith('boot1:')).toBe(true);
    expect(h.events.at(-1)).toMatchObject({ name: 'sim', row: { holder: { ptyId: 'pa', workspaceId: 'ws-a' } } });
  });

  it('refuses a bad name and a caller that is not a live pane', () => {
    expect(h.service.claim({ name: 'a b', ptyId: 'pa' })).toMatchObject({ ok: false, error: { code: 'INVALID_NAME' } });
    expect(h.service.claim({ name: 'sim', ptyId: 'ghost' })).toMatchObject({ ok: false, error: { code: 'NOT_A_PANE' } });
  });

  it('the same pane re-claiming renews: same rev, idle clock reset', () => {
    const first = h.service.claim({ name: 'sim', ptyId: 'pa', ttlSec: 60 });
    h.panes.set('pa', pane('ws-a', { turnClosed: true }));
    h.service.sweep();
    expect(h.service.list().rows[0].idleSince).toBeDefined();
    const again = h.service.claim({ name: 'sim', ptyId: 'pa', ttlSec: 120 });
    expect(again).toMatchObject({ ok: true, granted: true, renewed: true });
    expect(again.ok && again.granted && first.ok && first.granted && again.rev === first.rev).toBe(true);
    expect(h.service.list().rows[0]).toMatchObject({ ttlSec: 120 });
    expect(h.service.list().rows[0].idleSince).toBeUndefined();
  });

  it('a try-once claim on a busy name takes no ticket', () => {
    h.service.claim({ name: 'sim', ptyId: 'pa' });
    expect(h.service.claim({ name: 'sim', ptyId: 'pb' })).toMatchObject({ ok: true, granted: false, queued: false, holder: { ptyId: 'pa' } });
    expect(h.service.list().rows[0].waiters).toEqual([]);
  });

  it('queues FIFO and grants to a polling head on release', () => {
    h.service.claim({ name: 'sim', ptyId: 'pa' });
    expect(h.service.claim({ name: 'sim', ptyId: 'pb', waitSec: 600 })).toMatchObject({ queued: true, position: 1 });
    expect(h.service.claim({ name: 'sim', ptyId: 'pc', waitSec: 600 })).toMatchObject({ queued: true, position: 2 });
    // pb re-polls: same place.
    expect(h.service.claim({ name: 'sim', ptyId: 'pb', waitSec: 600 })).toMatchObject({ queued: true, position: 1 });
    expect(h.service.release({ name: 'sim', ptyId: 'pa' })).toMatchObject({ released: true, previousHolder: { ptyId: 'pa' } });
    expect(h.service.list().rows[0].holder?.ptyId).toBe('pb');
    // pb's next poll is told it was granted (not "renewed").
    const seen = h.service.claim({ name: 'sim', ptyId: 'pb', waitSec: 600 });
    expect(seen).toMatchObject({ granted: true });
    expect(seen).not.toHaveProperty('renewed');
    expect(h.nudges).toEqual([]);
  });

  it('reserves for a non-polling head, nudges it once, and lets it take the lease in the window', async () => {
    h.service.claim({ name: 'sim', ptyId: 'pa' });
    h.service.claim({ name: 'sim', ptyId: 'pb', waitSec: 600 });
    h.service.claim({ name: 'sim', ptyId: 'pc', waitSec: 600 });
    h.advance(LEASE_POLL_FRESH_MS + 1);
    h.service.release({ name: 'sim', ptyId: 'pa' });
    const row = h.service.list().rows[0];
    expect(row.holder).toBeNull();
    expect(row.reservedFor).toMatchObject({ ptyId: 'pb' });
    await flush();
    expect(h.nudges).toHaveLength(1);
    expect(h.nudges[0]).toMatchObject({ ptyId: 'pb', current: true });
    expect(isLeaseNudge(h.nudges[0].line)).toBe(true);
    // Another waiter cannot jump the reservation.
    expect(h.service.claim({ name: 'sim', ptyId: 'pc', waitSec: 600 })).toMatchObject({ granted: false });
    expect(h.service.claim({ name: 'sim', ptyId: 'pb' })).toMatchObject({ granted: true });
    h.service.sweep();
    await flush();
    expect(h.nudges).toHaveLength(1);
  });

  it('a reservation lapses on the wall clock even while the head stays busy, then serves the next waiter', async () => {
    h.service.claim({ name: 'sim', ptyId: 'pa' });
    h.service.claim({ name: 'sim', ptyId: 'pb', waitSec: 3600 });
    h.service.claim({ name: 'sim', ptyId: 'pc', waitSec: 3600 });
    h.advance(LEASE_POLL_FRESH_MS + 1);
    h.nudgeOutcome.value = 'held'; // pb is mid-turn: the line never lands
    h.service.release({ name: 'sim', ptyId: 'pa' });
    await flush();
    h.advance(30_000);
    h.service.sweep(); // retried while current
    await flush();
    expect(h.nudges.filter((n) => n.ptyId === 'pb')).toHaveLength(2);
    h.advance(31_000);
    h.service.sweep();
    await flush();
    expect(h.service.list().rows[0].reservedFor).toMatchObject({ ptyId: 'pc' });
    expect(h.service.list().lastReleases[0]).toMatchObject({ reason: 'reservation-lapsed', holder: { ptyId: 'pb' } });
  });

  it('a retried nudge is not written once the reservation moved on', async () => {
    let resolveNudge: (o: LeaseNudgeOutcome) => void = () => undefined;
    let current: () => boolean = () => true;
    const service = new LeaseService({
      bootId: 'b', now: () => h.clock.t, pane: (id) => h.panes.get(id), limits: () => h.limits,
      nudge: (_p, _l, stillCurrent) => { current = stillCurrent; return new Promise((r) => { resolveNudge = r; }); },
      emit: () => undefined,
    });
    service.claim({ name: 'sim', ptyId: 'pa' });
    service.claim({ name: 'sim', ptyId: 'pb', waitSec: 3600 });
    h.advance(LEASE_POLL_FRESH_MS + 1);
    service.release({ name: 'sim', ptyId: 'pa' });
    expect(current()).toBe(true);
    service.claim({ name: 'sim', ptyId: 'pb' }); // took it by polling meanwhile
    expect(current()).toBe(false);
    resolveNudge('held');
  });

  it('a claim after a reservation lapsed (before any sweep) does not take it; the next waiter is served', async () => {
    h.service.claim({ name: 'sim', ptyId: 'pa' });
    h.service.claim({ name: 'sim', ptyId: 'pb', waitSec: 3600 });
    h.service.claim({ name: 'sim', ptyId: 'pc', waitSec: 3600 });
    h.advance(LEASE_POLL_FRESH_MS + 1);
    h.service.release({ name: 'sim', ptyId: 'pa' });
    h.advance(h.limits.reserveSeconds * 1000);
    expect(h.service.claim({ name: 'sim', ptyId: 'pb' })).toMatchObject({ granted: false });
    expect(h.service.list().rows[0].reservedFor).toMatchObject({ ptyId: 'pc' });
    expect(h.service.list().lastReleases[0]).toMatchObject({ reason: 'reservation-lapsed', holder: { ptyId: 'pb' } });
  });

  it('an expired ticket is not refreshed in place: its pane joins at the tail again', () => {
    h.service.claim({ name: 'sim', ptyId: 'pa' });
    h.service.claim({ name: 'sim', ptyId: 'pb', waitSec: 1 });
    h.service.claim({ name: 'sim', ptyId: 'pc', waitSec: 600 });
    h.advance(2_000);
    expect(h.service.claim({ name: 'sim', ptyId: 'pb', waitSec: 600 })).toMatchObject({ queued: true, position: 2 });
    h.service.claim({ name: 'sim', ptyId: 'pc', waitSec: 600 });
    h.service.release({ name: 'sim', ptyId: 'pa' });
    expect(h.service.list().rows[0].holder?.ptyId).toBe('pc');
  });

  it('broadcasts a renewal that changes the row, and stays quiet for a poll that changes nothing', () => {
    h.service.claim({ name: 'sim', ptyId: 'pa', ttlSec: 60 });
    h.service.claim({ name: 'sim', ptyId: 'pb', waitSec: 600 });
    const before = h.events.length;
    h.service.claim({ name: 'sim', ptyId: 'pb', waitSec: 600 });
    h.advance(1_000);
    h.service.claim({ name: 'sim', ptyId: 'pb', waitSec: 600 });
    expect(h.events.length).toBe(before);
    h.service.claim({ name: 'sim', ptyId: 'pa', ttlSec: 60 });
    expect(h.events.length).toBe(before);
    h.service.claim({ name: 'sim', ptyId: 'pa', ttlSec: 120 });
    expect(h.events.at(-1)).toMatchObject({ row: { ttlSec: 120 } });
    h.service.claim({ name: 'sim', ptyId: 'pb', waitSec: 1200 });
    expect(h.events.at(-1)?.row?.waiters[0].expiresAt).toBe(h.events.at(-1)!.row!.waiters[0].since + 1_200_000);
  });

  it('release with a stale rev releases nothing (fencing)', () => {
    const r = h.service.claim({ name: 'sim', ptyId: 'pa' });
    expect(h.service.release({ name: 'sim', ptyId: 'pa', rev: 'boot1:999' })).toMatchObject({ released: false, reason: 'not_held' });
    expect(h.service.list().rows[0].holder?.ptyId).toBe('pa');
    expect(h.service.release({ name: 'sim', ptyId: 'pa', rev: r.ok && r.granted ? r.rev : '' })).toMatchObject({ released: true });
  });

  it('another pane cannot release without force; force is allowed by default and nudges the old holder', async () => {
    h.service.claim({ name: 'sim', ptyId: 'pa' });
    expect(h.service.release({ name: 'sim', ptyId: 'pb' })).toMatchObject({ released: false });
    expect(h.service.release({ name: 'sim', ptyId: 'pb', force: true })).toMatchObject({ released: true, previousHolder: { ptyId: 'pa' } });
    await flush();
    expect(h.nudges[0]).toMatchObject({ ptyId: 'pa' });
    expect(h.service.list().lastReleases[0]).toMatchObject({ reason: 'forced' });
    h.service.claim({ name: 'gpu', ptyId: 'pa' });
    h.limits.allowForceRelease = false;
    h.service.sweep();
    expect(h.service.release({ name: 'gpu', ptyId: 'pb', force: true })).toMatchObject({ ok: false, error: { code: 'FORCE_DISABLED' } });
  });

  it('holder crash: the agent exit edge releases and serves the next waiter', () => {
    h.service.claim({ name: 'sim', ptyId: 'pa' });
    h.service.claim({ name: 'sim', ptyId: 'pb', waitSec: 600 });
    h.service.agentState('pa', { alive: false });
    expect(h.service.list().rows[0].holder?.ptyId).toBe('pb');
    expect(h.service.list().lastReleases[0]).toMatchObject({ reason: 'agent-exit', holder: { ptyId: 'pa' } });
  });

  it('an agent relaunched over a live one ends the lease; a plain alive edge does not', () => {
    h.service.claim({ name: 'sim', ptyId: 'pa' });
    h.service.agentState('pa', { alive: true });
    expect(h.service.list().rows).toHaveLength(1);
    h.service.agentState('pa', { alive: true, replacedLive: true });
    expect(h.service.list().rows).toHaveLength(0);
    expect(h.service.list().lastReleases[0]).toMatchObject({ reason: 'agent-replaced' });
  });

  it('a changed agent pid ends the lease on the sweep', () => {
    h.panes.set('pa', pane('ws-a', { agentPid: 100 }));
    h.service.claim({ name: 'sim', ptyId: 'pa' });
    h.panes.set('pa', pane('ws-a', { agentPid: 200 }));
    h.service.sweep();
    expect(h.service.list().lastReleases[0]).toMatchObject({ reason: 'agent-replaced' });
  });

  it('pane closed: releases what it held and drops its tickets', () => {
    h.service.claim({ name: 'sim', ptyId: 'pa' });
    h.service.claim({ name: 'gpu', ptyId: 'pb' });
    h.service.claim({ name: 'gpu', ptyId: 'pa', waitSec: 600 });
    h.panes.delete('pa');
    h.service.paneGone('pa');
    expect(h.service.list('sim').rows).toHaveLength(0);
    expect(h.service.list('gpu').rows[0].waiters).toEqual([]);
  });

  it('idle TTL counts only while the turn stays closed', () => {
    h.service.claim({ name: 'sim', ptyId: 'pa', ttlSec: 60 });
    h.panes.set('pa', pane('ws-a', { turnClosed: true }));
    h.service.sweep();
    h.advance(45_000);
    h.panes.set('pa', pane('ws-a', { turnClosed: false })); // worked again
    h.service.sweep();
    h.advance(45_000);
    h.panes.set('pa', pane('ws-a', { turnClosed: true }));
    h.service.sweep();
    expect(h.service.list().rows).toHaveLength(1);
    h.advance(60_000);
    h.service.sweep();
    expect(h.service.list().rows).toHaveLength(0);
    expect(h.service.list().lastReleases[0]).toMatchObject({ reason: 'idle-ttl' });
  });

  it('a turn that ran between two sweeps restarts the idle clock', () => {
    h.service.claim({ name: 'sim', ptyId: 'pa', ttlSec: 60 });
    const t0 = h.clock.t;
    h.panes.set('pa', pane('ws-a', { turnClosed: true, closedSince: t0 }));
    h.service.sweep();
    h.advance(50_000);
    // Closed again at the next sweep, but a turn ran and settled at t0+40s.
    h.panes.set('pa', pane('ws-a', { turnClosed: true, closedSince: t0 + 40_000 }));
    h.service.sweep();
    h.advance(30_000); // t0+80s: 40 s idle, under the 60 s TTL
    h.service.sweep();
    expect(h.service.list().rows).toHaveLength(1);
    h.advance(20_000); // t0+100s: 60 s idle
    h.service.sweep();
    expect(h.service.list().lastReleases[0]).toMatchObject({ reason: 'idle-ttl' });
  });

  it('the idle clock never starts before the grant or the last renewal', () => {
    const before = h.clock.t - 3_600_000;
    h.panes.set('pa', pane('ws-a', { turnClosed: true, closedSince: before }));
    h.service.claim({ name: 'sim', ptyId: 'pa', ttlSec: 60 });
    h.service.sweep();
    expect(h.service.list().rows[0].idleSince).toBe(h.clock.t);
    h.advance(50_000);
    h.service.claim({ name: 'sim', ptyId: 'pa', ttlSec: 60 }); // renew
    h.advance(50_000);
    h.service.sweep();
    expect(h.service.list().rows).toHaveLength(1);
  });

  it('a retried nudge tells the time left, and is not authorized past the deadline', async () => {
    h.service.claim({ name: 'sim', ptyId: 'pa' });
    h.service.claim({ name: 'sim', ptyId: 'pb', waitSec: 3600 });
    h.advance(LEASE_POLL_FRESH_MS + 1);
    h.nudgeOutcome.value = 'held';
    h.service.release({ name: 'sim', ptyId: 'pa' });
    await flush();
    expect(h.nudges[0].line).toContain('for 60s');
    h.advance(30_000);
    h.service.sweep();
    await flush();
    expect(h.nudges[1].line).toContain('for 30s');
    expect(h.nudges[1].current).toBe(true);
  });

  it('stillCurrent turns false once the reservation deadline passes mid-delivery', async () => {
    let current: () => boolean = () => true;
    const service = new LeaseService({
      bootId: 'b', now: () => h.clock.t, pane: (id) => h.panes.get(id), limits: () => h.limits,
      nudge: (_p, _l, stillCurrent) => { current = stillCurrent; return new Promise(() => undefined); },
      emit: () => undefined,
    });
    service.claim({ name: 'sim', ptyId: 'pa' });
    service.claim({ name: 'sim', ptyId: 'pb', waitSec: 3600 });
    h.advance(LEASE_POLL_FRESH_MS + 1);
    service.release({ name: 'sim', ptyId: 'pa' });
    expect(current()).toBe(true);
    h.advance(h.limits.reserveSeconds * 1000);
    expect(current()).toBe(false);
  });

  it('optional hard cap releases regardless of activity', () => {
    h.limits.maxHoldMinutes = 1;
    h.service.sweep();
    h.service.claim({ name: 'sim', ptyId: 'pa' });
    h.advance(61_000);
    h.service.sweep();
    expect(h.service.list().lastReleases[0]).toMatchObject({ reason: 'max-hold' });
  });

  it('expired tickets and dead waiters are skipped', () => {
    h.service.claim({ name: 'sim', ptyId: 'pa' });
    h.service.claim({ name: 'sim', ptyId: 'pb', waitSec: 10 });
    h.service.claim({ name: 'sim', ptyId: 'pc', waitSec: 600 });
    h.advance(11_000);
    h.service.claim({ name: 'sim', ptyId: 'pc', waitSec: 600 }); // still polling
    h.service.release({ name: 'sim', ptyId: 'pa' });
    expect(h.service.list().rows[0].holder?.ptyId).toBe('pc');
  });

  it('releasing a name one only waits for gives up the wait', () => {
    h.service.claim({ name: 'sim', ptyId: 'pa' });
    h.service.claim({ name: 'sim', ptyId: 'pb', waitSec: 600 });
    expect(h.service.release({ name: 'sim', ptyId: 'pb' })).toMatchObject({ released: false, reason: 'not_held' });
    expect(h.service.list().rows[0].waiters).toEqual([]);
  });

  it('limits refuse past the memory guards', () => {
    h.limits.maxLeases = 1;
    h.limits.maxWaitersPerName = 1;
    h.service.sweep();
    h.service.claim({ name: 'a', ptyId: 'pa' });
    expect(h.service.claim({ name: 'b', ptyId: 'pa' })).toMatchObject({ ok: false, error: { code: 'LIMIT' } });
    h.service.claim({ name: 'a', ptyId: 'pb', waitSec: 60 });
    expect(h.service.claim({ name: 'a', ptyId: 'pc', waitSec: 60 })).toMatchObject({ ok: false, error: { code: 'LIMIT' } });
  });

  it('a daemon restart drops every lease: a new boot id, and a pre-restart release is not_held', () => {
    const before = h.service.claim({ name: 'sim', ptyId: 'pa' });
    // The table is memory-only: a new daemon is a new service with a new boot id.
    const after = harness('boot2');
    after.panes.set('pa', pane('ws-a'));
    expect(after.service.list()).toMatchObject({ bootId: 'boot2', rows: [] });
    expect(after.service.release({ name: 'sim', ptyId: 'pa', rev: before.ok && before.granted ? before.rev : '' }))
      .toMatchObject({ released: false, reason: 'not_held', bootId: 'boot2' });
    const fresh = after.service.claim({ name: 'sim', ptyId: 'pa' });
    expect(fresh.ok && fresh.granted && fresh.rev.startsWith('boot2:')).toBe(true);
  });
});

describe('leaseTurnClosed', () => {
  const now = 10_000_000;
  it('with hook reports, follows the turn: awaiting_input and running keep it open', () => {
    expect(leaseTurnClosed({ hasHookReports: true, agentStatus: 'waiting', turnOpen: false, lastOutputAt: now, now })).toBe(true);
    expect(leaseTurnClosed({ hasHookReports: true, agentStatus: 'waiting', turnOpen: true, lastOutputAt: 0, now })).toBe(false);
    expect(leaseTurnClosed({ hasHookReports: true, agentStatus: 'awaiting_input', turnOpen: false, lastOutputAt: 0, now })).toBe(false);
  });

  it('without hook reports, a pane still printing is not idle even when turnOpen reads false', () => {
    expect(leaseTurnClosed({ hasHookReports: false, agentStatus: 'idle', turnOpen: false, lastOutputAt: now - 1_000, now })).toBe(false);
    expect(leaseTurnClosed({ hasHookReports: false, agentStatus: 'idle', turnOpen: false, lastOutputAt: now - LEASE_HOOKLESS_QUIET_MS, now })).toBe(true);
    expect(leaseTurnClosed({ hasHookReports: false, agentStatus: 'running', turnOpen: false, lastOutputAt: 0, now })).toBe(false);
  });
});

describe('leaseClosedSince', () => {
  it('dates the stretch by the last settled turn with hooks, by the last output without', () => {
    expect(leaseClosedSince({ hasHookReports: true, settledAgoMs: 5_000, lastOutputAt: 1, now: 100_000 })).toBe(95_000);
    expect(leaseClosedSince({ hasHookReports: true, settledAgoMs: null, lastOutputAt: 1, now: 100_000 })).toBeUndefined();
    expect(leaseClosedSince({ hasHookReports: false, settledAgoMs: 5_000, lastOutputAt: 42, now: 100_000 })).toBe(42);
  });
});
