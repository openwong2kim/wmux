import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TaskLedger,
  copyConnectorCalls,
  copyPrGrades,
  getTaskLedgerPath,
  truncateTail,
  truncateHead,
  LEDGER_SUMMARY_MAX_BYTES,
  LEDGER_GATE_COMMAND_MAX_BYTES,
  type LedgerTransition,
} from '../TaskLedger';
import {
  LEDGER_STATUSES,
  LEDGER_TRANSITIONS,
  LEDGER_TERMINAL_RETENTION_MS,
  LEDGER_GATE_TAIL_MAX_BYTES,
  type LedgerActor,
  type LedgerStatus,
} from '../../../shared/ledger';

let dir: string;
let clock = 1_000;
const now = () => clock;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-task-ledger-'));
  clock = 1_000;
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const BRAIN: LedgerActor = { kind: 'brain', workspaceId: 'ws-owner' };
const WORKER: LedgerActor = { kind: 'worker', workspaceId: 'ws-task' };
const SYSTEM: LedgerActor = { kind: 'system', workspaceId: 'daemon' };
const PASS = { exitCode: 0, tail: 'ok', at: 1, command: 'npm test' };

function open(extra: Partial<ConstructorParameters<typeof TaskLedger>[0]> = {}): TaskLedger {
  return new TaskLedger({ dir, now, ...extra });
}

async function seed(ledger: TaskLedger, id = 'wtask-1') {
  return ledger.register({ id, taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 'lane' });
}

/** Drive an entry to `status` with system writes (authz-free), for matrix tests.
 *  `completed` goes through a system-recorded gate, as production does. */
async function driveTo(ledger: TaskLedger, id: string, status: LedgerStatus): Promise<void> {
  const route: Record<LedgerStatus, LedgerStatus[]> = {
    working: [],
    input_required: ['input_required'],
    review_requested: ['review_requested'],
    completed: ['review_requested', 'completed'],
    failed: ['failed'],
    cancelled: ['cancelled'],
  };
  for (const step of route[status]) {
    if (step === 'completed') {
      const g = await ledger.recordGate(id, PASS);
      if (!g.ok) throw new Error(`recordGate failed: ${g.message}`);
    }
    const cur = ledger.get(id)!;
    const res = await ledger.update({ id, status: step, actor: step === 'completed' ? BRAIN : SYSTEM, expectedRev: cur.rev });
    if (!res.ok) throw new Error(`driveTo ${status} failed at ${step}: ${res.message}`);
  }
}

/** Bounce an entry working ↔ input_required `n` times: the log grows, the
 *  snapshot does not — the shape that makes rotation worthwhile. */
async function churn(ledger: TaskLedger, id: string, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const cur = ledger.get(id)!;
    const res = await ledger.update({ id, status: cur.status === 'working' ? 'input_required' : 'working', actor: SYSTEM, expectedRev: cur.rev });
    if (!res.ok) throw new Error(res.message);
  }
}

describe('TaskLedger — append / replay / truncation', () => {
  it('registers working, persists, and replays after restart (data-dir scoped)', async () => {
    const a = open();
    const entry = await seed(a);
    expect(entry.status).toBe('working');
    expect(entry.rev).toBe(1);
    await a.flush();
    expect(fs.existsSync(getTaskLedgerPath(dir))).toBe(true);

    const b = open();
    expect(b.get('wtask-1')).toEqual(entry);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-task-ledger-other-'));
    try {
      expect(new TaskLedger({ dir: other, now }).list()).toEqual([]);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it('register is idempotent — a second call returns the live entry and writes nothing', async () => {
    const a = open();
    const first = await seed(a);
    await a.update({ id: 'wtask-1', status: 'input_required', actor: WORKER, expectedRev: 1 });
    const again = await seed(a);
    expect(again.status).toBe('input_required');
    expect(again).not.toEqual(first);
    await a.flush();
    const lines = fs.readFileSync(getTaskLedgerPath(dir), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
  });

  it('a log that is there and cannot be read counts as skipped lines, not as an empty one', () => {
    fs.mkdirSync(getTaskLedgerPath(dir), { recursive: true });
    const a = open();
    expect(a.list({})).toEqual([]);
    expect(a.skippedLines).toBe(1);
    expect(a.unreadable).toBe(true);
  });

  it('ignores a truncated last line on replay and keeps every whole line', async () => {
    const a = open();
    await seed(a);
    await a.update({ id: 'wtask-1', status: 'review_requested', actor: WORKER, expectedRev: 1, summary: 'done' });
    await a.flush();
    fs.appendFileSync(getTaskLedgerPath(dir), '{"op":"entry","entry":{"id":"wtask-1","status":"fail', 'utf8');
    const b = open();
    expect(b.skippedLines).toBe(1);
    expect(b.get('wtask-1')?.status).toBe('review_requested');
    expect(b.get('wtask-1')?.summary).toBe('done');
    expect(b.unreadable).toBe(false);
  });

  it('notes once when it found a line it cannot read, and the next entry is not lost with it', async () => {
    const file = getTaskLedgerPath(dir);
    const at = (now: number, opts: object = {}) => new TaskLedger({ dir, now: () => now, ...opts });
    const a = at(1_000);
    await seed(a);
    await a.flush();
    expect(a.lostUpTo).toBe(0);
    fs.appendFileSync(file, '{"op":"entry","entry":{"id":"wt', 'utf8');
    const b = at(2_000);
    expect(b.lostUpTo).toBe(2_000);
    await b.update({ id: 'wtask-1', status: 'review_requested', actor: WORKER, expectedRev: 1, summary: 'done' });
    await b.flush();
    // Later starts find the same line, and do not move the time on.
    const c = at(9_000);
    expect(c.skippedLines).toBe(1);
    expect(c.lostUpTo).toBe(2_000);
    expect(c.get('wtask-1')?.status).toBe('review_requested');
    // A rotation keeps the time without the line; another damaged line has its own.
    const d = at(10_000, { rotateBytes: fs.statSync(file).size });
    await d.update({ id: 'wtask-1', status: 'working', actor: WORKER, expectedRev: 2 });
    await d.flush();
    expect(fs.readFileSync(file, 'utf8').startsWith('{"op":"snapshot"')).toBe(true);
    expect(at(11_000)).toMatchObject({ skippedLines: 0, lostUpTo: 2_000 });
    fs.appendFileSync(file, 'torn\n', 'utf8');
    expect(at(12_000).lostUpTo).toBe(12_000);
    expect(at(13_000).lostUpTo).toBe(12_000);
  });

  it('writes no new log beside a rotated one it recovered from', async () => {
    const file = getTaskLedgerPath(dir);
    const a = open();
    await seed(a);
    await a.flush();
    fs.appendFileSync(file, 'torn\n', 'utf8');
    fs.renameSync(file, `${file}.1`);
    const b = open();
    expect(b.lostUpTo).toBeGreaterThan(0);
    expect(fs.existsSync(file)).toBe(false);
    expect(open().get('wtask-1')).not.toBeNull();
  });

  it('a failed disk write commits nothing: ok:false, memory unchanged, no listener fired', async () => {
    const a = open();
    await seed(a);
    const seen: LedgerTransition[] = [];
    a.onTransition((t) => seen.push(t));
    vi.spyOn(fs.promises, 'appendFile').mockRejectedValueOnce(new Error('ENOSPC'));
    const res = await a.update({ id: 'wtask-1', status: 'review_requested', actor: WORKER, expectedRev: 1 });
    expect(res).toMatchObject({ ok: false, error: 'persist_failed' });
    expect(a.get('wtask-1')?.status).toBe('working');
    expect(a.get('wtask-1')?.rev).toBe(1);
    expect(seen).toEqual([]);
    // The ledger keeps working after the failure.
    const retry = await a.update({ id: 'wtask-1', status: 'review_requested', actor: WORKER, expectedRev: 1 });
    expect(retry.ok).toBe(true);
    expect(seen).toHaveLength(1);
    vi.spyOn(fs.promises, 'appendFile').mockRejectedValueOnce(new Error('ENOSPC'));
    await expect(a.register({ id: 'wtask-2', taskWorkspaceId: 't', ownerWorkspaceId: 'o', title: 'x' })).rejects.toThrow('ENOSPC');
    expect(a.get('wtask-2')).toBeNull();
  });

  it('serializes concurrent updates so only one of two writers with the same rev wins', async () => {
    const a = open();
    await seed(a);
    const [x, y] = await Promise.all([
      a.update({ id: 'wtask-1', status: 'review_requested', actor: WORKER, expectedRev: 1 }),
      a.update({ id: 'wtask-1', status: 'failed', actor: WORKER, expectedRev: 1 }),
    ]);
    expect([x.ok, y.ok].sort()).toEqual([false, true]);
    expect(a.get('wtask-1')?.rev).toBe(2);
  });

  it('rotates past the byte cap: old log linked to .1 first, snapshot renamed over live, fresh file replays', async () => {
    const a = open({ rotateBytes: 1200 });
    await seed(a, 'wtask-1');
    await seed(a, 'wtask-2');
    await a.recordOrphanedEvent({ ownerWorkspaceId: 'ws-owner', seq: 7, payload: { kind: 'agent.stop' } });
    await seed(a, 'wtask-3');
    await churn(a, 'wtask-1', 6);
    await a.flush();
    expect(fs.existsSync(`${getTaskLedgerPath(dir)}.1`)).toBe(true);
    const fresh = fs.readFileSync(getTaskLedgerPath(dir), 'utf8').trim().split('\n');
    expect(JSON.parse(fresh[0]).op).toBe('snapshot');
    expect(fs.readdirSync(dir).filter((f) => f.includes('.tmp-'))).toEqual([]);
    const b = open();
    expect(b.recoveredFromRotated).toBe(false);
    expect(b.list().map((e) => e.id).sort()).toEqual(['wtask-1', 'wtask-2', 'wtask-3']);
    expect(b.peekOrphanedEvents('ws-owner')).toHaveLength(1);
  });

  it('recovers from .1 when the live file is missing', async () => {
    const a = open({ rotateBytes: 1200 });
    await seed(a, 'wtask-1');
    await seed(a, 'wtask-2');
    await seed(a, 'wtask-3');
    await churn(a, 'wtask-1', 6);
    await a.flush();
    expect(fs.existsSync(`${getTaskLedgerPath(dir)}.1`)).toBe(true);
    fs.rmSync(getTaskLedgerPath(dir));
    const b = open();
    expect(b.recoveredFromRotated).toBe(true);
    expect(b.list().map((e) => e.id).sort()).toEqual(['wtask-1', 'wtask-2', 'wtask-3']);
  });

  it('refuses to rotate when the snapshot itself would exceed the cap (no recursive rotation)', async () => {
    const logs: string[] = [];
    const a = open({ rotateBytes: 300, log: (l) => logs.push(l) });
    await seed(a, 'wtask-1');
    await seed(a, 'wtask-2');
    await a.flush();
    expect(fs.existsSync(`${getTaskLedgerPath(dir)}.1`)).toBe(false);
    expect(logs.some((l) => l.includes('snapshot would exceed'))).toBe(true);
    expect(open().list()).toHaveLength(2);
  });

  it('prunes terminal entries past the retention window on load and tells the host', async () => {
    const a = open();
    await seed(a);
    await driveTo(a, 'wtask-1', 'cancelled');
    await a.flush();
    clock += LEDGER_TERMINAL_RETENTION_MS + 1;
    const pruned: string[] = [];
    expect(open({ onPrune: (id) => pruned.push(id) }).get('wtask-1')).toBeNull();
    expect(pruned).toEqual(['wtask-1']);
  });

  it('validates snapshot orphans on replay like orphaned_event lines', async () => {
    fs.writeFileSync(
      getTaskLedgerPath(dir),
      `${JSON.stringify({ op: 'snapshot', entries: [], orphans: [{ ownerWorkspaceId: 'ws', seq: 1, payload: {} }, { bogus: true }, 'x', null] })}\n`,
      'utf8',
    );
    expect(open().peekOrphanedEvents('ws')).toHaveLength(1);
  });
});

describe('TaskLedger — transition matrix', () => {
  for (const from of LEDGER_STATUSES) {
    for (const to of LEDGER_STATUSES) {
      const allowed = from === to || LEDGER_TRANSITIONS[from].includes(to);
      it(`${from} → ${to} is ${allowed ? 'accepted' : 'refused'} (system actor)`, async () => {
        const a = open();
        await seed(a);
        await driveTo(a, 'wtask-1', from);
        if (to === 'completed' && allowed && from !== to) await a.recordGate('wtask-1', PASS);
        const cur = a.get('wtask-1')!;
        const res = await a.update({ id: 'wtask-1', status: to, actor: to === 'completed' ? BRAIN : SYSTEM, expectedRev: cur.rev });
        expect(res.ok).toBe(allowed);
        if (!res.ok) expect(res.error).toBe('illegal_transition');
        if (res.ok && from === to) expect(res.noop).toBe(true);
      });
    }
  }

  // Wave 3, finding 14: the brain tried working → completed and was told only
  // that it was wrong. The message now names the moves it CAN make from here.
  it('an illegal transition names the legal moves from the current status', async () => {
    const a = open();
    await seed(a);
    const res = await a.update({ id: 'wtask-1', status: 'completed', actor: BRAIN, expectedRev: 1 });
    expect(res).toMatchObject({ ok: false, error: 'illegal_transition' });
    if (res.ok) throw new Error('unreachable');
    expect(res.message).toContain('working → completed is not an allowed transition');
    expect(res.message).toContain('allowed from working for brain: input_required, review_requested, failed, cancelled');
  });

  // The list must not advertise a move the authorization check refuses one line
  // later: a worker may not cancel its own task, so `cancelled` is not offered
  // even though the transition table reaches it.
  it('the legal moves are filtered to what the CALLING actor may set', async () => {
    const a = open();
    await seed(a);
    await driveTo(a, 'wtask-1', 'failed');
    const cur = a.get('wtask-1')!;
    const res = await a.update({ id: 'wtask-1', status: 'review_requested', actor: WORKER, expectedRev: cur.rev });
    expect(res).toMatchObject({ ok: false, error: 'illegal_transition' });
    if (res.ok) throw new Error('unreachable');
    // The table says failed → working | cancelled; a worker may only do the first.
    expect(res.message).toContain('allowed from failed for worker: working');
    expect(res.message).not.toContain('cancelled');
  });

  it('a terminal status says so instead of listing nothing', async () => {
    const a = open();
    await seed(a);
    await driveTo(a, 'wtask-1', 'cancelled');
    const cur = a.get('wtask-1')!;
    const res = await a.update({ id: 'wtask-1', status: 'working', actor: SYSTEM, expectedRev: cur.rev });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('unreachable');
    expect(res.message).toContain('allowed from cancelled for system: none — terminal');
  });

  it('refuses an unknown status and a stale rev', async () => {
    const a = open();
    await seed(a);
    expect(await a.update({ id: 'wtask-1', status: 'done', actor: SYSTEM, expectedRev: 1 })).toMatchObject({ ok: false, error: 'invalid_status' });
    expect(await a.update({ id: 'wtask-1', status: 'failed', actor: SYSTEM, expectedRev: 0 })).toMatchObject({ ok: false, error: 'stale_rev' });
    expect(await a.update({ id: 'nope', status: 'failed', actor: SYSTEM, expectedRev: 1 })).toMatchObject({ ok: false, error: 'not_found' });
  });

  it('a no-gate system record keeps its skipped label in the persisted entry, and a plain record carries none', async () => {
    const a = open();
    await seed(a);
    await a.recordGate('wtask-1', { ...PASS, command: 'none', skipped: 'no_gate_command' });
    expect(a.get('wtask-1')!.gate).toMatchObject({ exitCode: 0, command: 'none', skipped: 'no_gate_command', recordedBy: 'system' });
    await a.recordGate('wtask-1', PASS);
    expect(a.get('wtask-1')!.gate).not.toHaveProperty('skipped');
  });

  it('a no-changes system record keeps its skipped label and the report it is for, on disk too; only on a reported row', async () => {
    const a = open();
    await seed(a);
    expect(await a.recordGate('wtask-1', { ...PASS, command: 'none', skipped: 'no_changes' })).toMatchObject({ ok: false, error: 'illegal_transition' });
    await driveTo(a, 'wtask-1', 'review_requested');
    const reportedAt = a.get('wtask-1')?.reportedAtRev;
    expect(reportedAt).toBe(2);
    // A caller-supplied reportRev is not the ledger's: it stamps its own.
    await a.recordGate('wtask-1', { ...PASS, command: 'none', skipped: 'no_changes', reportRev: 99 });
    expect(a.get('wtask-1')?.gate).toMatchObject({ exitCode: 0, command: 'none', skipped: 'no_changes', recordedBy: 'system', reportRev: reportedAt });
    expect(open().get('wtask-1')?.gate).toMatchObject({ skipped: 'no_changes', reportRev: reportedAt });
    expect(open().get('wtask-1')?.reportedAtRev).toBe(reportedAt);
  });

  it('a no-changes skip completes only the report it was recorded on: a new report needs a new one', async () => {
    const a = open();
    await seed(a);
    await driveTo(a, 'wtask-1', 'review_requested');
    await a.recordGate('wtask-1', { ...PASS, command: 'none', skipped: 'no_changes' });
    // Sent back, worked on, reported again: the skip on the row is the old report's.
    for (const [status, actor] of [['working', BRAIN], ['review_requested', WORKER]] as const) {
      const r = await a.update({ id: 'wtask-1', status, actor, expectedRev: a.get('wtask-1')?.rev ?? 0 });
      if (!r.ok) throw new Error(r.message);
    }
    const stale = await a.update({ id: 'wtask-1', status: 'completed', actor: BRAIN, expectedRev: a.get('wtask-1')?.rev ?? 0 });
    expect(stale).toMatchObject({ ok: false, error: 'gate_required' });
    expect(stale.ok ? '' : stale.message).toContain('earlier report');
    // A skip recorded for this report completes it.
    await a.recordGate('wtask-1', { ...PASS, command: 'none', skipped: 'no_changes' });
    expect(await a.update({ id: 'wtask-1', status: 'completed', actor: BRAIN, expectedRev: a.get('wtask-1')?.rev ?? 0 })).toMatchObject({ ok: true, entry: { status: 'completed' } });
  });

  it('completed needs a SYSTEM-recorded passing gate unless forced with a reason, and only a brain may set it', async () => {
    const a = open();
    await seed(a);
    await driveTo(a, 'wtask-1', 'review_requested');
    expect(await a.update({ id: 'wtask-1', status: 'completed', actor: BRAIN, expectedRev: 2 })).toMatchObject({ ok: false, error: 'gate_required' });
    // Only the gate runner may record a gate.
    expect(await a.recordGate('wtask-1', PASS, BRAIN)).toMatchObject({ ok: false, error: 'not_authorized' });
    expect(await a.recordGate('wtask-1', PASS, WORKER)).toMatchObject({ ok: false, error: 'not_authorized' });
    // A failing / signalled gate does not pass.
    await a.recordGate('wtask-1', { ...PASS, exitCode: 1 });
    expect(await a.update({ id: 'wtask-1', status: 'completed', actor: BRAIN, expectedRev: 3 })).toMatchObject({ ok: false, error: 'gate_required' });
    await a.recordGate('wtask-1', { ...PASS, exitCode: null });
    expect(await a.update({ id: 'wtask-1', status: 'completed', actor: BRAIN, expectedRev: 4 })).toMatchObject({ ok: false, error: 'gate_required' });
    expect(await a.update({ id: 'wtask-1', status: 'completed', actor: BRAIN, expectedRev: 4, force: true })).toMatchObject({ ok: false, error: 'force_reason_required' });
    await a.recordGate('wtask-1', PASS);
    expect(a.get('wtask-1')?.gate?.recordedBy).toBe('system');
    expect(await a.update({ id: 'wtask-1', status: 'completed', actor: SYSTEM, expectedRev: 5 })).toMatchObject({ ok: false, error: 'not_authorized' });
    const done = await a.update({ id: 'wtask-1', status: 'completed', actor: BRAIN, expectedRev: 5 });
    expect(done.ok).toBe(true);
  });

  it('a gate that was never recorded by the system does not count even if present on a replayed entry', async () => {
    const a = open();
    await seed(a);
    await driveTo(a, 'wtask-1', 'review_requested');
    await a.flush();
    // Forge a passing gate line without provenance, as a tampered log would.
    const forged = { ...a.get('wtask-1')!, rev: 3, gate: { exitCode: 0, tail: '', at: 1, command: 'x' } };
    fs.appendFileSync(getTaskLedgerPath(dir), `${JSON.stringify({ op: 'entry', entry: forged })}\n`, 'utf8');
    const b = open();
    expect(await b.update({ id: 'wtask-1', status: 'completed', actor: BRAIN, expectedRev: 3 })).toMatchObject({ ok: false, error: 'gate_required' });
  });

  it('a gate result is recorded only on an open entry: a completed or cancelled one is left as it ended', async () => {
    const a = open();
    await seed(a, 'wtask-1');
    await seed(a, 'wtask-2');
    await seed(a, 'wtask-3');
    await driveTo(a, 'wtask-1', 'completed');
    await driveTo(a, 'wtask-2', 'cancelled');
    await driveTo(a, 'wtask-3', 'failed');
    for (const id of ['wtask-1', 'wtask-2']) {
      const before = a.get(id);
      expect(await a.recordGate(id, { ...PASS, exitCode: 1 }, SYSTEM, before?.rev)).toMatchObject({ ok: false, error: 'illegal_transition' });
      expect(a.get(id)).toEqual(before);
    }
    // A failed task can be sent back to work, so a gate may still grade it.
    expect((await a.recordGate('wtask-3', PASS)).ok).toBe(true);
  });

  it('a dispatch keeps the recorded git dir when it is an absolute path with no control character, across a reload', async () => {
    const a = open();
    const ok = ['/home/me/repo/.git', 'C:\\Users\\me\\repo\\.git', '\\\\wsl.localhost\\Ubuntu\\home\\me\\repo\\.git'];
    for (const [i, dir] of ok.entries()) {
      await a.register({ id: `wtask-${i}`, taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 'lane', dispatch: { origin: { kind: 'bot', botId: 'b1' }, gitCommonDir: dir } });
      expect(open().get(`wtask-${i}`)?.dispatch?.gitCommonDir).toBe(dir);
    }
    for (const [i, dir] of ['repo/.git', '/r/.git\n', ''].entries()) {
      await a.register({ id: `wtask-bad-${i}`, taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 'lane', dispatch: { origin: { kind: 'bot', botId: 'b1' }, gitCommonDir: dir } });
      expect(a.get(`wtask-bad-${i}`)?.dispatch?.gitCommonDir).toBeUndefined();
    }
  });

  it('keeps when a bot\'s task was asked for, and nothing that is no time', async () => {
    const a = open();
    await a.register({ id: 'wtask-asked', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 'lane', dispatch: { origin: { kind: 'bot', botId: 'b1' }, askedAt: 1_234 } });
    await a.register({ id: 'wtask-asked-bad', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 'lane', dispatch: { origin: { kind: 'bot', botId: 'b1' }, askedAt: 'yesterday' as never } });
    const b = open();
    expect(b.get('wtask-asked')?.dispatch?.askedAt).toBe(1_234);
    expect(b.get('wtask-asked-bad')?.dispatch).not.toHaveProperty('askedAt');
  });

  it('a dispatch keeps origin\'s pin, a plain address as written, across a reload', async () => {
    const a = open();
    const pin = 'ssh://git@git.corp.example:2222/Team/App';
    await a.register({ id: 'wtask-pin', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 'lane', dispatch: { origin: { kind: 'bot', botId: 'b1' }, originPin: pin } });
    expect(open().get('wtask-pin')?.dispatch?.originPin).toBe(pin);
    for (const [i, bad] of [' https://x.example/o/r', 'file:///x/o/r', '/srv/r.git', ''].entries()) {
      await a.register({ id: `wtask-pin-bad-${i}`, taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 'lane', dispatch: { origin: { kind: 'bot', botId: 'b1' }, originPin: bad } });
      expect(a.get(`wtask-pin-bad-${i}`)?.dispatch?.originPin).toBeUndefined();
    }
  });

  it('a row with no pin is pinned once: a recorded pin is never replaced, and survives a reload', async () => {
    const a = open();
    await a.register({ id: 'wtask-old', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 'lane', dispatch: { origin: { kind: 'bot', botId: 'b1' }, repoKey: 'github.com/acme/app' } });
    const rev = a.get('wtask-old')?.rev;
    expect(await a.recordOriginPin('wtask-old', 'not a pin')).toBeNull();
    expect(await a.recordOriginPin('wtask-old', 'git@github.com:acme/app')).toBe('git@github.com:acme/app');
    expect(await a.recordOriginPin('wtask-old', 'https://github.com:443/acme/app')).toBe('git@github.com:acme/app');
    const reloaded = open().get('wtask-old');
    expect(reloaded?.dispatch).toMatchObject({ repoKey: 'github.com/acme/app', originPin: 'git@github.com:acme/app' });
    expect(reloaded?.rev).toBe(rev);
    await a.register({ id: 'wtask-none', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 'lane' });
    expect(await a.recordOriginPin('wtask-none', 'git@github.com:acme/app')).toBeNull();
    expect(await a.recordOriginPin('wtask-missing', 'git@github.com:acme/app')).toBeNull();
  });

  it('records a capped connection\'s call count in place by connection id, without a rev bump, across a reload', async () => {
    const a = open();
    await a.register({ id: 'wtask-1', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 'lane', dispatch: { origin: { kind: 'bot', botId: 'b1' } } });
    const rev = a.get('wtask-1')?.rev;
    const seen = vi.fn();
    a.onTransition(seen);
    expect((await a.recordConnectorCalls('wtask-1', 'con-0000000a', { name: 'image-gen', calls: 12, limit: 20 }))?.connectorCalls).toEqual({ 'con-0000000a': { name: 'image-gen', calls: 12, limit: 20 } });
    // A rename keeps the count on the same row entry.
    await a.recordConnectorCalls('wtask-1', 'con-0000000a', { name: 'images', calls: 20, limit: 20, reached: true });
    expect(await a.recordConnectorCalls('wtask-1', 'image-gen', { name: 'image-gen', calls: 1, limit: 2 })).toBeNull();
    expect(await a.recordConnectorCalls('wtask-1', 'con-0000000b', { name: 'Bad Name', calls: 1, limit: 2 })).toBeNull();
    expect(await a.recordConnectorCalls('wtask-1', 'con-0000000b', { name: 'notion', calls: 1, limit: 0 })).toBeNull();
    expect(await a.recordConnectorCalls('wtask-missing', 'con-0000000b', { name: 'notion', calls: 1, limit: 2 })).toBeNull();
    const reloaded = open().get('wtask-1');
    expect(reloaded?.connectorCalls).toEqual({ 'con-0000000a': { name: 'images', calls: 20, limit: 20, reached: true } });
    expect(reloaded?.rev).toBe(rev);
    expect(seen).not.toHaveBeenCalled();
  });

  it('never lowers a stored call count, keeps a refusal until the limit is raised past it, and keeps every connection', async () => {
    const a = open();
    await a.register({ id: 'wtask-1', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 'lane', dispatch: { origin: { kind: 'bot', botId: 'b1' } } });
    const one = async (calls: number, limit: number, reached?: true) =>
      (await a.recordConnectorCalls('wtask-1', 'con-0000000a', { name: 'notion', calls, limit, ...(reached ? { reached } : {}) }))?.connectorCalls?.['con-0000000a'];
    expect(await one(5, 5, true)).toEqual({ name: 'notion', calls: 5, limit: 5, reached: true });
    // A late, lower write (an older process's count) neither lowers it nor clears the refusal.
    expect(await one(3, 5)).toEqual({ name: 'notion', calls: 5, limit: 5, reached: true });
    // The owner raised the limit and the worker made one more call.
    expect(await one(6, 8)).toEqual({ name: 'notion', calls: 6, limit: 8 });
    // Ten connections in one task: none dropped.
    for (let i = 0; i < 10; i++) {
      expect(await a.recordConnectorCalls('wtask-1', `con-1000000${i}`, { name: `c-${i}x`, calls: 1, limit: 2 })).not.toBeNull();
    }
    expect(Object.keys(open().get('wtask-1')?.connectorCalls ?? {})).toHaveLength(11);
  });

  it('leaves out a call count stored by connection name (an unreleased shape) or without a name', () => {
    expect(copyConnectorCalls({ notion: { calls: 2, limit: 5 } })).toBeNull();
    expect(copyConnectorCalls({ 'con-0000000a': { calls: 2, limit: 5 } })).toBeNull();
    expect(copyConnectorCalls({ notion: { calls: 2, limit: 5 }, 'con-0000000a': { name: 'notion', calls: 2, limit: 5 } })).toEqual({ 'con-0000000a': { name: 'notion', calls: 2, limit: 5 } });
  });

  it('keeps a PR grade main records, without a rev bump or transition, writes only a change, and keeps it across a reload and a later move', async () => {
    const a = open();
    await seed(a);
    const seen = vi.fn();
    a.onTransition(seen);
    const url = 'https://github.com/acme/app/pull/42';
    const sha = 'a'.repeat(40);
    const rev = a.get('wtask-1')!.rev;
    const first = await a.recordPrGrade('wtask-1', url, { prNumber: 42, headSha: sha, grade: 'pending', at: 5 });
    expect(first).toEqual({ entry: expect.objectContaining({ prGrades: { [url]: { prNumber: 42, headSha: sha, grade: 'pending', at: 5 } } }), changed: true });
    // The same grade again keeps the first time it was seen, and says nothing changed.
    const again = await a.recordPrGrade('wtask-1', url, { prNumber: 42, headSha: sha, grade: 'pending', at: 9 });
    expect(again?.changed).toBe(false);
    expect(again?.entry.prGrades?.[url].at).toBe(5);
    await a.recordPrGrade('wtask-1', url, { prNumber: 42, headSha: sha, grade: 'red', failing: ['lint', 'unit'], at: 7 });
    expect(await a.recordPrGrade('wtask-1', 'https://github.com/acme/app/pull/42/files', { prNumber: 42, headSha: sha, grade: 'green', at: 7 })).toBeNull();
    expect(await a.recordPrGrade('wtask-1', url, { prNumber: 42, headSha: sha, grade: 'gold' as never, at: 7 })).toBeNull();
    expect(await a.recordPrGrade('wtask-missing', url, { prNumber: 42, headSha: sha, grade: 'green', at: 7 })).toBeNull();
    expect(a.get('wtask-1')?.rev).toBe(rev);
    expect(seen).not.toHaveBeenCalled();
    await a.update({ id: 'wtask-1', status: 'review_requested', actor: SYSTEM, expectedRev: rev });
    const reloaded = open().get('wtask-1');
    expect(reloaded?.status).toBe('review_requested');
    expect(reloaded?.prGrades).toEqual({ [url]: { prNumber: 42, headSha: sha, grade: 'red', failing: ['lint', 'unit'], at: 7 } });
  });

  it('keeps the changed files main compared, bounded and redacted, with no rev bump, across a reload; a broken record is dropped on load', async () => {
    const a = open({ redact: <T,>(v: T): T => JSON.parse(JSON.stringify(v).replaceAll('sk-live-123', '[redacted]')) as T });
    await seed(a);
    const rev = a.get('wtask-1')!.rev;
    const headSha = 'a'.repeat(40);
    // Masked whole, before a long name is cut and a hidden character written out.
    const long = `${'d'.repeat(150)}sk-live-123.ts`;
    const paths = ['sk-live-123\u202e.ts', long, ...Array.from({ length: 30 }, (_, i) => `src/${i}.ts`)];
    expect(await a.recordChanged('wtask-1', { headSha, count: 31, paths, outsideCount: 1, outside: ['x'] })).toBe(true);
    expect(await a.recordChanged('wtask-missing', { headSha, count: 0, paths: [], outsideCount: 0, outside: [] })).toBe(false);
    expect(await a.recordChanged('wtask-1', { headSha: 'HEAD', count: 1, paths: [], outsideCount: 0, outside: [] })).toBe(false);
    expect(a.get('wtask-1')?.rev).toBe(rev);
    const kept = open().get('wtask-1')?.changed;
    expect(kept).toMatchObject({ headSha, count: 31, outsideCount: 1, outside: ['x'] });
    expect(kept?.paths).toHaveLength(20);
    expect(kept?.paths[0]).toBe('"[redacted]\\u202e.ts"');
    expect(kept?.paths[1]).toBe(`${'d'.repeat(150)}[redact...`);
    const file = getTaskLedgerPath(dir);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('"count":31', '"count":-1'));
    const broken = open().get('wtask-1');
    expect(broken).toMatchObject({ id: 'wtask-1' });
    expect(broken?.changed).toBeUndefined();
  });

  it('keeps who wrote the summary across a status change without one', async () => {
    const a = open();
    await seed(a);
    const at = async (status: LedgerStatus, actor: LedgerActor, summary?: string) => {
      expect(await a.update({ id: 'wtask-1', status, actor, expectedRev: a.get('wtask-1')!.rev, ...(summary ? { summary } : {}) })).toMatchObject({ ok: true });
      return a.get('wtask-1');
    };
    expect(await at('failed', SYSTEM, 'could not start')).toMatchObject({ summaryBy: 'system' });
    expect(await at('working', BRAIN)).toMatchObject({ summary: 'could not start', summaryBy: 'system' });
  });

  it('a PR grade passes the ledger\'s secret redactor before it is kept', async () => {
    const a = open({ redact: <T,>(v: T): T => JSON.parse(JSON.stringify(v).replaceAll('sk-live-123', '[redacted]')) as T });
    await seed(a);
    const url = 'https://github.com/acme/app/pull/7';
    await a.recordPrGrade('wtask-1', url, { prNumber: 7, headSha: 'a'.repeat(40), grade: 'red', failing: ['deploy sk-live-123'], at: 1 });
    expect(open().get('wtask-1')?.prGrades?.[url].failing).toEqual(['deploy [redacted]']);
  });

  it('a transition says what its own write supplied: the summary as stored, whether it was cut, and the evidence', async () => {
    const a = open();
    await seed(a);
    const seen: LedgerTransition[] = [];
    a.onTransition((t) => seen.push(t));
    await a.update({ id: 'wtask-1', status: 'input_required', actor: SYSTEM, expectedRev: 1, summary: 'first https://github.com/a/b/pull/1' });
    await a.update({ id: 'wtask-1', status: 'working', actor: SYSTEM, expectedRev: 2 });
    await a.update({ id: 'wtask-1', status: 'review_requested', actor: SYSTEM, expectedRev: 3, summary: 'x'.repeat(LEDGER_SUMMARY_MAX_BYTES + 10) });
    expect(seen[0].report).toEqual({ summary: 'first https://github.com/a/b/pull/1' });
    // No summary given: the row keeps the earlier one, the report has none.
    expect(seen[1].summary).toBe('first https://github.com/a/b/pull/1');
    expect(seen[1].report).toEqual({});
    expect(seen[2].report?.summaryCut).toBe(true);
  });

  it('keeps at most five PR grades a row, and drops an unreadable one on load', async () => {
    const a = open();
    await seed(a);
    const sha = 'b'.repeat(40);
    for (let n = 1; n <= 5; n++) {
      expect(await a.recordPrGrade('wtask-1', `https://github.com/acme/app/pull/${n}`, { prNumber: n, headSha: sha, grade: 'green', at: n })).not.toBeNull();
    }
    expect(await a.recordPrGrade('wtask-1', 'https://github.com/acme/app/pull/6', { prNumber: 6, headSha: sha, grade: 'green', at: 6 })).toBeNull();
    expect(copyPrGrades({ 'https://github.com/acme/app/pull/1': { prNumber: 1, headSha: 'nope', grade: 'green', at: 1 } })).toBeNull();
    expect(copyPrGrades({ 'not a url': { prNumber: 1, headSha: sha, grade: 'green', at: 1 } })).toBeNull();
    // Failing names are kept on a red grade only.
    expect(copyPrGrades({ 'https://github.com/acme/app/pull/1': { prNumber: 1, headSha: sha, grade: 'green', failing: ['x'], at: 1 } }))
      .toEqual({ 'https://github.com/acme/app/pull/1': { prNumber: 1, headSha: sha, grade: 'green', at: 1 } });
  });

  it('a dispatch keeps the base commit main created the branch from, a full commit id only, across a reload', async () => {
    const a = open();
    const base = 'b'.repeat(40);
    await a.register({ id: 'wtask-1', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 'lane', dispatch: { origin: { kind: 'bot', botId: 'b1' }, baseOid: base } });
    await a.register({ id: 'wtask-2', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 'lane', dispatch: { origin: { kind: 'bot', botId: 'b1' }, baseOid: 'HEAD' } });
    expect(a.get('wtask-1')?.dispatch?.baseOid).toBe(base);
    expect(a.get('wtask-2')?.dispatch?.baseOid).toBeUndefined();
    expect(open().get('wtask-1')?.dispatch?.baseOid).toBe(base);
  });

  it('a merge completion is recorded only on a move to completed; a dispatch keeps a well-formed repo key only', async () => {
    const a = open();
    await a.register({ id: 'wtask-1', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 'lane', dispatch: { origin: { kind: 'bot', botId: 'b1' }, repoKey: 'github.com/acme/app' } });
    await a.register({ id: 'wtask-2', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 'lane', dispatch: { origin: { kind: 'bot', botId: 'b1' }, repoKey: 'GitHub.com/Acme/App' } });
    expect(a.get('wtask-1')?.dispatch?.repoKey).toBe('github.com/acme/app');
    expect(a.get('wtask-2')?.dispatch?.repoKey).toBeUndefined();
    await driveTo(a, 'wtask-1', 'review_requested');
    const sent = await a.update({ id: 'wtask-1', status: 'input_required', actor: BRAIN, expectedRev: 2, completion: { source: 'merge', pr: 4 } });
    expect(sent.ok && sent.entry.completion).toBeUndefined();
    await a.update({ id: 'wtask-1', status: 'review_requested', actor: SYSTEM, expectedRev: 3 });
    const done = await a.update({ id: 'wtask-1', status: 'completed', actor: BRAIN, expectedRev: 4, force: true, reason: 'merged', completion: { source: 'merge', pr: 4 } });
    expect(done.ok && done.entry.completion).toEqual({ source: 'merge', pr: 4 });
    // Persisted: a restart reads it back.
    expect(open().get('wtask-1')?.completion).toEqual({ source: 'merge', pr: 4 });
  });

  it('forced completion logs the reason on the entry', async () => {
    const a = open();
    await seed(a);
    await driveTo(a, 'wtask-1', 'review_requested');
    const forced = await a.update({ id: 'wtask-1', status: 'completed', actor: BRAIN, expectedRev: 2, force: true, reason: 'owner waived' });
    expect(forced.ok).toBe(true);
    expect(a.get('wtask-1')?.summary).toContain('[forced: owner waived]');
  });

  it('clamps the gate tail, the gate command and the summary by bytes', async () => {
    const a = open();
    await seed(a);
    const tail = `${'x'.repeat(LEDGER_GATE_TAIL_MAX_BYTES)}END`;
    await a.recordGate('wtask-1', { ...PASS, tail, command: 'c'.repeat(LEDGER_GATE_COMMAND_MAX_BYTES + 50) });
    const gate = a.get('wtask-1')!.gate!;
    expect(Buffer.byteLength(gate.tail)).toBe(LEDGER_GATE_TAIL_MAX_BYTES);
    expect(gate.tail.endsWith('END')).toBe(true);
    expect(Buffer.byteLength(gate.command)).toBe(LEDGER_GATE_COMMAND_MAX_BYTES);
    const res = await a.update({ id: 'wtask-1', status: 'review_requested', actor: SYSTEM, expectedRev: 2, summary: 's'.repeat(LEDGER_SUMMARY_MAX_BYTES * 2) });
    expect(res.ok).toBe(true);
    expect(Buffer.byteLength(a.get('wtask-1')!.summary!)).toBe(LEDGER_SUMMARY_MAX_BYTES);
  });
});

describe('truncateTail / truncateHead — UTF-8 safe', () => {
  it('never splits a multibyte sequence', () => {
    const text = `ab${'한'.repeat(10)}`; // 한 = 3 bytes
    const tail = truncateTail(text, 10); // 10 bytes lands inside a 한
    expect(tail).toBe('한한한');
    expect(Buffer.byteLength(tail)).toBe(9);
    const head = truncateHead(text, 4); // a b + 2 bytes of 한
    expect(head).toBe('ab');
    expect(truncateTail(text, 1000)).toBe(text);
    expect(truncateHead('😀😀', 5)).toBe('😀');
  });
});

describe('TaskLedger — authz matrix', () => {
  const cases: Array<{ actor: LedgerActor; status: LedgerStatus; ok: boolean; why: string }> = [
    { actor: WORKER, status: 'review_requested', ok: true, why: 'worker on its own task, worker-settable' },
    { actor: WORKER, status: 'cancelled', ok: false, why: 'worker may not cancel' },
    { actor: { kind: 'worker', workspaceId: 'ws-other' }, status: 'failed', ok: false, why: 'worker on someone else\'s task' },
    { actor: BRAIN, status: 'cancelled', ok: true, why: 'owning brain' },
    { actor: { kind: 'brain', workspaceId: 'ws-stranger' }, status: 'cancelled', ok: false, why: 'non-owning brain' },
    { actor: SYSTEM, status: 'failed', ok: true, why: 'daemon' },
  ];
  for (const c of cases) {
    it(`${c.actor.kind}@${c.actor.workspaceId} → ${c.status}: ${c.ok ? 'allowed' : 'refused'} (${c.why})`, async () => {
      const a = open();
      await seed(a);
      const res = await a.update({ id: 'wtask-1', status: c.status, actor: c.actor, expectedRev: 1 });
      expect(res.ok).toBe(c.ok);
      if (!res.ok) expect(res.error).toBe('not_authorized');
    });
  }
});

describe('TaskLedger — a refusal reveals only a task the caller may see', () => {
  const STRANGER_WORKER: LedgerActor = { kind: 'worker', workspaceId: 'ws-other' };
  const STRANGER_BRAIN: LedgerActor = { kind: 'brain', workspaceId: 'ws-stranger' };

  it('refuses a caller unrelated to the task before the rev, and returns no entry, whatever the rev or status', async () => {
    const a = open();
    await seed(a);
    for (const actor of [STRANGER_WORKER, STRANGER_BRAIN]) {
      for (const expectedRev of [1, 99]) {
        for (const status of ['review_requested', 'bogus'] as LedgerStatus[]) {
          const res = await a.update({ id: 'wtask-1', status, actor, expectedRev });
          expect(res).toMatchObject({ ok: false, error: 'not_authorized' });
          expect(res).not.toHaveProperty('entry');
          expect(JSON.stringify(res)).not.toContain('lane');
        }
      }
      expect(await a.recordGate('wtask-1', PASS, actor)).not.toHaveProperty('entry');
      expect(await a.rebindTaskWorkspace({ id: 'wtask-1', taskWorkspaceId: 'ws-new', actor, expectedRev: 1 })).not.toHaveProperty('entry');
    }
  });

  it('still hands its own task back to a caller that may see it', async () => {
    const a = open();
    await seed(a);
    expect(await a.update({ id: 'wtask-1', status: 'review_requested', actor: WORKER, expectedRev: 99 })).toMatchObject({ ok: false, error: 'stale_rev', entry: { id: 'wtask-1' } });
    expect(await a.update({ id: 'wtask-1', status: 'cancelled', actor: WORKER, expectedRev: 1 })).toMatchObject({ ok: false, error: 'not_authorized', entry: { id: 'wtask-1' } });
    expect(await a.update({ id: 'wtask-1', status: 'failed', actor: BRAIN, expectedRev: 99 })).toMatchObject({ ok: false, error: 'stale_rev', entry: { id: 'wtask-1' } });
  });
});

describe('TaskLedger — close, orphans, listeners', () => {
  it('closeTask forces cancelled unless already completed', async () => {
    const a = open();
    await seed(a, 'wtask-1');
    await seed(a, 'wtask-2');
    await driveTo(a, 'wtask-2', 'completed');
    expect((await a.closeTask('wtask-1'))?.status).toBe('cancelled');
    expect((await a.closeTask('wtask-2'))?.status).toBe('completed');
    expect(await a.closeTask('wtask-9')).toBeNull();
  });

  it('findOpenByTaskWorkspace ignores finished tasks', async () => {
    const a = open();
    await seed(a);
    expect(a.findOpenByTaskWorkspace('ws-task')?.id).toBe('wtask-1');
    await a.closeTask('wtask-1');
    expect(a.findOpenByTaskWorkspace('ws-task')).toBeNull();
    expect(a.findByTaskWorkspace('ws-task')?.id).toBe('wtask-1');
  });

  it('parks orphaned events per owner; peek is non-destructive, ack releases up to a seq, both survive restart', async () => {
    const a = open();
    await a.recordOrphanedEvent({ ownerWorkspaceId: 'ws-owner', seq: 12, payload: { kind: 'agent.stop' } });
    await a.recordOrphanedEvent({ ownerWorkspaceId: 'ws-owner', seq: 9, payload: { kind: 'agent.awaiting_input' } });
    await a.recordOrphanedEvent({ ownerWorkspaceId: 'ws-else', seq: 10, payload: {} });
    const b = open();
    expect(b.peekOrphanedEvents('ws-owner').map((o) => o.seq)).toEqual([9, 12]);
    expect(b.peekOrphanedEvents('ws-owner').map((o) => o.seq)).toEqual([9, 12]);
    await b.ackOrphanedEvents('ws-owner', 9);
    expect(b.peekOrphanedEvents('ws-owner').map((o) => o.seq)).toEqual([12]);
    const c = open();
    expect(c.peekOrphanedEvents('ws-owner').map((o) => o.seq)).toEqual([12]);
    expect(c.peekOrphanedEvents('ws-else')).toHaveLength(1);
  });

  it('bounds the orphan backlog by count and by bytes, dropping the oldest and logging it', async () => {
    const logs: string[] = [];
    const a = open({ orphanMaxCount: 3, log: (l) => logs.push(l) });
    for (let seq = 1; seq <= 5; seq++) await a.recordOrphanedEvent({ ownerWorkspaceId: 'ws', seq, payload: {} });
    expect(a.peekOrphanedEvents('ws').map((o) => o.seq)).toEqual([3, 4, 5]);
    expect(logs.some((l) => l.includes('orphan backlog over cap'))).toBe(true);
    const b = open({ orphanMaxBytes: 200 });
    await b.recordOrphanedEvent({ ownerWorkspaceId: 'ws2', seq: 1, payload: { pad: 'x'.repeat(150) } });
    await b.recordOrphanedEvent({ ownerWorkspaceId: 'ws2', seq: 2, payload: { pad: 'y'.repeat(150) } });
    expect(b.peekOrphanedEvents('ws2').map((o) => o.seq)).toEqual([2]);
  });

  it('emits one transition per accepted write, none for refusals or no-ops', async () => {
    const a = open();
    const seen: LedgerTransition[] = [];
    a.onTransition((t) => seen.push(t));
    await seed(a);
    await a.update({ id: 'wtask-1', status: 'working', actor: WORKER, expectedRev: 1 });
    await a.update({ id: 'wtask-1', status: 'cancelled', actor: WORKER, expectedRev: 1 });
    await a.update({ id: 'wtask-1', status: 'review_requested', actor: WORKER, expectedRev: 1, summary: 'gate green' });
    expect(seen.map((t) => `${t.from}→${t.to}`)).toEqual(['null→working', 'working→review_requested']);
    expect(seen[1].summary).toBe('gate green');
    expect(a.list({ ownerWorkspaceId: 'ws-owner', openOnly: true })).toHaveLength(1);
    expect(a.list({ taskWorkspaceId: 'ws-nope' })).toHaveLength(0);
  });
});

describe('rebindTaskWorkspace', () => {
  it('moves the task to the new workspace (persisted, rev bumped, no transition): the worker there owns the row', async () => {
    const a = open();
    const e = await seed(a);
    const seen: LedgerTransition[] = [];
    a.onTransition((t) => seen.push(t));
    const r = await a.rebindTaskWorkspace({ id: 'wtask-1', taskWorkspaceId: 'ws-new', actor: SYSTEM, expectedRev: e.rev });
    expect(r).toMatchObject({ ok: true, entry: { taskWorkspaceId: 'ws-new', rev: e.rev + 1, status: 'working' } });
    expect(seen).toHaveLength(0);
    expect(a.findByTaskWorkspace('ws-task')).toBeNull();
    const moved = await a.update({ id: 'wtask-1', status: 'review_requested', actor: { kind: 'worker', workspaceId: 'ws-new' }, expectedRev: e.rev + 1 });
    expect(moved.ok).toBe(true);
    await a.flush();
    expect(open().get('wtask-1')).toMatchObject({ taskWorkspaceId: 'ws-new' });
  });

  it('only the system may move it, and only at the rev it read', async () => {
    const a = open();
    const e = await seed(a);
    expect(await a.rebindTaskWorkspace({ id: 'wtask-1', taskWorkspaceId: 'ws-new', actor: WORKER, expectedRev: e.rev })).toMatchObject({ ok: false, error: 'not_authorized' });
    expect(await a.rebindTaskWorkspace({ id: 'wtask-1', taskWorkspaceId: 'ws-new', actor: BRAIN, expectedRev: e.rev })).toMatchObject({ ok: false, error: 'not_authorized' });
    expect(await a.rebindTaskWorkspace({ id: 'wtask-1', taskWorkspaceId: 'ws-new', actor: SYSTEM, expectedRev: e.rev + 5 })).toMatchObject({ ok: false, error: 'stale_rev' });
    expect(await a.rebindTaskWorkspace({ id: 'wtask-x', taskWorkspaceId: 'ws-new', actor: SYSTEM, expectedRev: 1 })).toMatchObject({ ok: false, error: 'not_found' });
    expect(a.get('wtask-1')).toMatchObject({ taskWorkspaceId: 'ws-task', rev: e.rev });
  });
});

describe('TaskLedger — dispatch', () => {
  it('keeps a bot task\'s thread, handoff and routine, and drops a malformed id', async () => {
    const ledger = open();
    await ledger.register({ id: 'wtask-h', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 't', dispatch: { origin: { kind: 'bot', botId: 'bot-00000001', tainted: false }, threadId: 'handoff:h-1', handoffId: 'h-1', routineRun: { routineId: 'rt-1', wakeId: 'w-1' }, readFolders: ['/docs'] } });
    await ledger.register({ id: 'wtask-x', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 't', dispatch: { origin: { kind: 'bot' }, handoffId: 'not a handoff id', routineRun: { routineId: 'rt-1', wakeId: 'no such\nid' } } });
    expect(ledger.get('wtask-h')?.dispatch).toEqual({ origin: { kind: 'bot', botId: 'bot-00000001', tainted: false }, threadId: 'handoff:h-1', handoffId: 'h-1', routineRun: { routineId: 'rt-1', wakeId: 'w-1' }, readFolders: ['/docs'] });
    expect(ledger.get('wtask-x')?.dispatch).toEqual({ origin: { kind: 'bot' } });
    // More of them, as words from elsewhere reach its worker: the rev stays.
    expect(await ledger.recordReadFolders('wtask-x', [])).toBe(true);
    expect(await ledger.recordReadFolders('wtask-x', ['/letters'])).toBe(true);
    expect(await ledger.recordReadFolders('wtask-gone', ['/letters'])).toBe(false);
    expect(open().get('wtask-x')).toMatchObject({ rev: 1, dispatch: { readFolders: ['?', '/letters'] } });
    // It survives a reload.
    expect(open().get('wtask-h')?.dispatch).toMatchObject({ handoffId: 'h-1', routineRun: { routineId: 'rt-1', wakeId: 'w-1' }, readFolders: ['/docs'] });
  });

  it('keeps which connections went through the signed-in gateway, only as a subset of its connections', async () => {
    const ledger = open();
    const origin = { kind: 'bot' as const, botId: 'bot-00000001', tainted: true };
    await ledger.register({ id: 'wtask-g', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 't', dispatch: { origin, preset: 'research', connectors: ['notion'], gatewayConnectors: ['notion'] } });
    await ledger.register({ id: 'wtask-y', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 't', dispatch: { origin, connectors: ['notion'], gatewayConnectors: ['linear'] } });
    expect(ledger.get('wtask-g')?.dispatch).toMatchObject({ connectors: ['notion'], gatewayConnectors: ['notion'] });
    expect(ledger.get('wtask-y')?.dispatch).not.toHaveProperty('gatewayConnectors');
    await ledger.register({ id: 'wtask-b', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 't', dispatch: { origin, preset: 'browser', browser: { source: 'bot', signedIn: true } } });
    expect(ledger.get('wtask-b')?.dispatch).toMatchObject({ preset: 'browser', browser: { source: 'bot', signedIn: true } });
    expect(open().get('wtask-g')?.dispatch?.gatewayConnectors).toEqual(['notion']);
  });
});

describe('TaskLedger — non-code verifiedItemCount grade', () => {
  const researchDispatch = {
    origin: { kind: 'bot' as const, botId: 'bot-00000001' },
    preset: 'research' as const,
    criteria: ['Cite sources'],
  };
  const oneVerified = {
    summary: 'Findings',
    items: [{ kind: 'inspection' as const, status: 'verified' as const, summary: 'Source A', location: 'https://a.example' }],
  };

  async function seedResearchReported(ledger: TaskLedger): Promise<{ id: string; rev: number }> {
    const id = 'wtask-research';
    await ledger.register({
      id,
      taskWorkspaceId: 'ws-task',
      ownerWorkspaceId: 'ws-owner',
      title: 'look into X',
      dispatch: researchDispatch,
    });
    const reported = await ledger.update({
      id,
      status: 'review_requested',
      actor: WORKER,
      expectedRev: 1,
      summary: 'done',
      evidence: oneVerified,
    });
    if (!reported.ok) throw new Error(reported.message);
    return { id, rev: reported.entry.rev };
  }

  it('a new report replaces the evidence: none or malformed leaves Not verified, never the earlier grade', async () => {
    const a = open();
    const { id, rev } = await seedResearchReported(a);
    expect(a.get(id)?.verifiedItemCount).toBe(1);
    const resumed = await a.update({ id, status: 'working', actor: WORKER, expectedRev: rev });
    if (!resumed.ok) throw new Error(resumed.message);
    const bare = await a.update({ id, status: 'review_requested', actor: WORKER, expectedRev: resumed.entry.rev, summary: 'again' });
    expect(bare.ok && bare.entry.evidence === undefined && bare.entry.verifiedItemCount === undefined).toBe(true);
    if (!bare.ok) throw new Error(bare.message);
    const resumed2 = await a.update({ id, status: 'working', actor: WORKER, expectedRev: bare.entry.rev });
    if (!resumed2.ok) throw new Error(resumed2.message);
    const malformed = await a.update({ id, status: 'review_requested', actor: WORKER, expectedRev: resumed2.entry.rev, evidence: { nope: true } });
    if (!malformed.ok) throw new Error(malformed.message);
    expect(malformed.entry.evidence).toBeUndefined();
    const done = await a.update({ id, status: 'completed', actor: BRAIN, expectedRev: malformed.entry.rev });
    expect(done).toMatchObject({ ok: true, entry: { status: 'completed', verifiedItemCount: 0 } });
  });

  it('grades evidence on completed; a caller-supplied verifiedItemCount is ignored', async () => {
    const a = open();
    const { id, rev } = await seedResearchReported(a);
    // Brain settle tries to claim 99 verified items — ledger grades the evidence (1).
    const done = await a.update({
      id,
      status: 'completed',
      actor: BRAIN,
      expectedRev: rev,
      evidence: oneVerified,
      verifiedItemCount: 99,
    });
    expect(done).toMatchObject({ ok: true, entry: { status: 'completed', verifiedItemCount: 1 } });
  });

  it('rejects a worker that tries to complete with a supplied verifiedItemCount', async () => {
    const a = open();
    const { id, rev } = await seedResearchReported(a);
    const refused = await a.update({
      id,
      status: 'completed',
      actor: WORKER,
      expectedRev: rev,
      verifiedItemCount: 99,
    });
    expect(refused).toMatchObject({ ok: false, error: 'not_authorized' });
    expect(a.get(id)?.verifiedItemCount).toBe(1); // still the report-time grade
  });
});
