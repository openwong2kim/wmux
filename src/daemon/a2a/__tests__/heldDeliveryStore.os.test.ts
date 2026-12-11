// The daemon's copy of the deliveries main held for a busy pane: kept across
// an app restart within one daemon run, never across a daemon restart, never
// read back from an older generation of the file.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { AppendOnlyLog } from '../../eventlog/AppendOnlyLog';
import { A2aTaskService } from '../A2aTaskService';
import { HELD_DELIVERIES_FILE, HeldDeliveryStore, parseHeldRecord, type HeldAgentStamp, type HeldSessionStart, type HeldTaskState } from '../heldDeliveryStore';
import { HELD_NAME_MAX, PENDING_DELIVERY_TTL_MS, PENDING_PER_TASK_CAP, PENDING_TASK_ROW_GRACE_MS, type HeldDeliveryRecord } from '../../../shared/heldDelivery';
import { TERMINAL_STATES, type CompletionEvidence } from '../../../shared/types';

const DONE: CompletionEvidence = { summary: 'done', items: [{ kind: 'inspection', status: 'verified', summary: 'checked' }] };

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-held-store-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function world(svc?: A2aTaskService) {
  const w = {
    t: 1_000_000,
    sessions: new Map<string, string>([['pty-1', 'inc-1'], ['pty-2', 'inc-2']]),
    stamps: new Map<string, HeldAgentStamp>([['pty-1', { pid: 100, startedAt: 5 }], ['pty-2', { pid: 200, startedAt: 6 }]]),
    tasks: new Map<string, HeldTaskState>(),
    starts: new Map<string, HeldSessionStart>(),
    failWrite: false,
  };
  const taskState = (taskId: string): HeldTaskState => {
    if (svc) {
      const task = svc.getTask(taskId);
      if (!task) return 'missing';
      return (TERMINAL_STATES as readonly string[]).includes(task.status.state) ? 'ended' : 'open';
    }
    return w.tasks.get(taskId) ?? 'open';
  };
  const make = (runId = 'run-1', write?: (file: string, data: unknown) => void) => new HeldDeliveryStore({
    dir,
    runId,
    taskState,
    sessionStart: (ptyId) => w.starts.get(ptyId),
    ...(write ? { write } : {}),
    session: (ptyId) => (w.sessions.has(ptyId) ? { incarnationId: w.sessions.get(ptyId) ?? null } : undefined),
    agentStamp: (ptyId) => w.stamps.get(ptyId),
    now: () => w.t,
  });
  const rec = (id: string, over: Partial<HeldDeliveryRecord> = {}): HeldDeliveryRecord => ({
    id, taskId: 't1', ptyId: 'pty-1', text: `text ${id}`, agent: 'claude', opts: { senderTaskIds: ['t1'] },
    agentName: 'Claude Code', incarnationId: 'inc-1', sessionStartAt: null, storedAt: w.t, reason: 'gate_unavailable', ...over,
  });
  return { w, make, rec };
}

describe('HeldDeliveryStore', () => {
  it('keeps its copies for the same daemon run, with the identity read now', () => {
    const { w, make, rec } = world();
    const a = make();
    expect(a.put(rec('h1'))).toEqual({ ok: true });
    expect(a.attempt('h1')).toEqual({ ok: true });
    const b = make();
    const [entry] = b.list().entries;
    expect(entry).toMatchObject({ id: 'h1', text: 'text h1', identity: 'same', attemptedAt: w.t });
    expect(entry).not.toHaveProperty('runId');
    // The agent started again on the same pid, or the pane session is another one.
    w.stamps.set('pty-1', { pid: 100, startedAt: 9 });
    expect(b.list().entries[0].identity).toBe('changed');
    w.sessions.set('pty-1', 'inc-9');
    expect(b.list().entries[0].identity).toBe('changed');
    w.sessions.delete('pty-1');
    expect(b.list().entries[0].identity).toBe('gone');
  });

  it('drops every copy from an earlier daemon run when it reads the file, and rewrites it at once', () => {
    const { make, rec } = world();
    make('run-1').put(rec('h1'));
    const next = make('run-2');
    expect(next.size).toBe(0);
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, HELD_DELIVERIES_FILE), 'utf-8')) as { entries: unknown[] };
    expect(onDisk.entries).toEqual([]);
  });

  it('drops a copy past its age when it reads the file and on a sweep', () => {
    const { w, make, rec } = world();
    const a = make();
    a.put(rec('h1'));
    w.t += PENDING_DELIVERY_TTL_MS;
    expect(make().size).toBe(0);
    const b = make();
    b.put(rec('h2'));
    w.t += PENDING_DELIVERY_TTL_MS;
    expect(b.sweep()).toBe(1);
    expect(b.size).toBe(0);
  });

  it('refuses a copy it cannot stamp: no known agent process, or another pane session', () => {
    const { w, make, rec } = world();
    const s = make();
    w.stamps.delete('pty-1');
    expect(s.put(rec('h1'))).toEqual({ ok: false, reason: 'identity-unknown' });
    w.stamps.set('pty-1', { pid: 100, startedAt: 5 });
    expect(s.put(rec('h1', { incarnationId: 'inc-old' }))).toEqual({ ok: false, reason: 'identity-unknown' });
    expect(s.size).toBe(0);
  });

  it('keeps the caps: a task gives up its own oldest, never another sender\'s', () => {
    const { make, rec } = world();
    const s = make();
    for (let i = 0; i < PENDING_PER_TASK_CAP; i++) expect(s.put(rec(`h${i}`))).toEqual({ ok: true });
    expect(s.put(rec('h-next'))).toEqual({ ok: true, evicted: ['h0'] });
    expect(s.list().entries.map((e) => e.id)).toEqual(['h1', 'h2', 'h3', 'h-next']);
    for (let i = 0; i < 4; i++) expect(s.put(rec(`o${i}`, { taskId: 'other' }))).toEqual({ ok: true });
    // The pane is full and the third task has nothing of its own there.
    expect(s.put(rec('x', { taskId: 'third' }))).toEqual({ ok: false, reason: 'cap' });
  });

  it('a put again by id keeps the age and the paste mark and takes the new stamp', () => {
    const { w, make, rec } = world();
    const s = make();
    s.put(rec('h1'));
    s.attempt('h1');
    const storedAt = w.t;
    w.t += 1_000;
    w.stamps.set('pty-1', { pid: 101, startedAt: 7 });
    expect(s.put(rec('h1', { storedAt: w.t }))).toEqual({ ok: true });
    expect(s.list().entries).toMatchObject([{ id: 'h1', storedAt, attemptedAt: storedAt, identity: 'same' }]);
    expect(s.settle('h1', 'user_typing', { taskId: 't1' })).toEqual({ ok: true });
    expect(s.list().entries[0]).not.toHaveProperty('attemptedAt');
    expect(s.list().entries[0]).toMatchObject({ reason: 'user_typing', opts: { taskId: 't1' } });
    expect(s.attempt('nope')).toEqual({ ok: false, reason: 'unknown-id' });
  });

  it('a sweep drops the copies of a task that ended, with a real task log', async () => {
    const log = new AppendOnlyLog({ dir: path.join(dir, 'events'), fsync: () => undefined });
    log.open();
    const svc = new A2aTaskService({ log, origin: { machineId: 'm1', daemonEpoch: 1 } });
    await svc.createTask({ id: 'T', title: 'T', from: { workspaceId: 'ws-a', name: 'A' }, to: { workspaceId: 'ws-b', name: 'B' } });
    const { make, rec } = world(svc);
    const s = make();
    expect(s.put(rec('h1', { taskId: 'T' }))).toEqual({ ok: true });
    expect(s.sweep()).toBe(0);
    await svc.transition({ taskId: 'T', to: 'working', callerWorkspaceId: 'ws-b' });
    await svc.transition({ taskId: 'T', to: 'completed', callerWorkspaceId: 'ws-b', trustedLane: true, evidence: DONE });
    expect(svc.getTask('T')?.status.state).toBe('completed');
    expect(s.put(rec('h2', { taskId: 'T' }))).toEqual({ ok: false, reason: 'task-ended' });
    expect(s.sweep()).toBe(1);
    expect(s.size).toBe(0);
  });

  it('a sweep drops the copies of a pane session that is gone', () => {
    const { w, make, rec } = world();
    const s = make();
    s.put(rec('h1'));
    s.put(rec('h2', { ptyId: 'pty-2', incarnationId: 'inc-2' }));
    w.sessions.delete('pty-1');
    expect(s.sweep()).toBe(1);
    expect(s.list().entries.map((e) => e.id)).toEqual(['h2']);
  });

  it('sets a corrupt file aside and starts empty, and leaves no older generation or corrupt copy once it writes again', () => {
    const { make, rec } = world();
    make().put(rec('h1'));
    make().put(rec('h2'));
    const file = path.join(dir, HELD_DELIVERIES_FILE);
    // A removed or typed text never stays in a backup generation.
    expect(fs.existsSync(`${file}.bak`)).toBe(false);
    fs.writeFileSync(`${file}.bak`, JSON.stringify({ v: 1, entries: [] }));
    fs.writeFileSync(file, '{not json');
    const s = make();
    expect(s.size).toBe(0);
    expect(fs.readdirSync(dir).some((f) => f.startsWith(`${HELD_DELIVERIES_FILE}.corrupt-`))).toBe(true);
    expect(s.put(rec('h3'))).toEqual({ ok: true });
    expect(fs.readdirSync(dir).filter((f) => f !== HELD_DELIVERIES_FILE)).toEqual([]);
  });

  it('a paste mark given with a put, or already on the copy, is kept by every later put', () => {
    const { make, rec } = world();
    const s = make();
    expect(s.put(rec('h1'), 42)).toEqual({ ok: true });
    expect(s.list().entries[0].attemptedAt).toBe(42);
    expect(s.put(rec('h1'))).toEqual({ ok: true });
    expect(s.list().entries[0].attemptedAt).toBe(42);
  });

  it('attempt refuses and removes a copy whose pane no longer runs the stamped agent', () => {
    const { w, make, rec } = world();
    const s = make();
    s.put(rec('h1'));
    w.stamps.set('pty-1', { pid: 101, startedAt: 5 });
    expect(s.attempt('h1')).toEqual({ ok: false, reason: 'agent-changed' });
    expect(s.size).toBe(0);
  });

  it('a conversation started again in the same agent (/clear, /resume) reads changed; the agent\'s first start within the grace does not', () => {
    const { w, make, rec } = world();
    const s = make();
    s.put(rec('h1'));
    w.starts.set('pty-1', { seq: 1, at: w.t + 1_000 });
    expect(s.list().entries[0].identity).toBe('same');
    w.starts.set('pty-1', { seq: 2, at: w.t + 2_000 });
    expect(s.list().entries[0].identity).toBe('changed');
    s.put(rec('h2', { ptyId: 'pty-2', incarnationId: 'inc-2' }));
    w.starts.set('pty-2', { seq: 1, at: w.t + PENDING_TASK_ROW_GRACE_MS });
    expect(s.list().entries.find((e) => e.id === 'h2')?.identity).toBe('changed');
  });

  it("wmux's own /clear between two pastes does not drop the copy: attempt skips the conversation check and settle re-stamps it", () => {
    const { w, make, rec } = world();
    const s = make();
    w.starts.set('pty-1', { seq: 3, at: w.t });
    s.put(rec('h1'));
    expect(s.attempt('h1')).toEqual({ ok: true });
    // The fresh-context step's own /clear, then a refusal that pasted nothing.
    w.starts.set('pty-1', { seq: 4, at: w.t + 1_000 });
    expect(s.attempt('h1')).toEqual({ ok: true });
    expect(s.settle('h1', 'user_typing')).toEqual({ ok: true });
    expect(s.list().entries[0].identity).toBe('same');
    expect(s.attempt('h1')).toEqual({ ok: true });
  });

  it("wmux's own /clear landing between the paste mark and a settle is taken by the settle, so the copy reads same across an app restart and is typed once", () => {
    const { w, make, rec } = world();
    const s = make();
    w.starts.set('pty-1', { seq: 3, at: w.t });
    s.put(rec('h1', { opts: { newTask: true, taskId: 't1', senderTaskIds: ['t1'] } }));
    expect(s.attempt('h1')).toEqual({ ok: true });
    // The fresh-context step's /clear, then the paste refused with nothing written.
    w.starts.set('pty-1', { seq: 4, at: w.t + 1_000 });
    expect(s.settle('h1', 'user_typing', { taskId: 't1', senderTaskIds: ['t1'] })).toEqual({ ok: true });
    // The app restarts: a new main reads the copies of the same daemon run.
    const restarted = make();
    expect(restarted.list().entries).toMatchObject([{ id: 'h1', identity: 'same', opts: { taskId: 't1' } }]);
    expect(restarted.list().entries[0]).not.toHaveProperty('attemptedAt');
    expect(restarted.list().entries[0].opts).not.toHaveProperty('newTask');
    expect(restarted.attempt('h1')).toEqual({ ok: true });
    expect(restarted.remove({ id: 'h1' })).toBe(1);
    expect(make().list().entries).toEqual([]);
  });

  it("removes the writer's kept copies of this file after a write, and no other file's", () => {
    const { make, rec } = world();
    const s = make();
    s.put(rec('h1'));
    fs.mkdirSync(path.join(dir, 'corrupted'), { recursive: true });
    const mine = [path.join(dir, 'corrupted', `${HELD_DELIVERIES_FILE}.1.bak`), path.join(dir, `${HELD_DELIVERIES_FILE}.kept-1`)];
    const other = path.join(dir, 'corrupted', 'outbox.json.1.bak');
    for (const f of [...mine, other]) fs.writeFileSync(f, 'old text');
    expect(s.remove({ id: 'h1' })).toBe(1);
    for (const f of mine) expect(fs.existsSync(f)).toBe(false);
    expect(fs.existsSync(other)).toBe(true);
  });

  it('a user /clear while the app was down (no settle since) still reads changed on restore', () => {
    const { w, make, rec } = world();
    const s = make();
    w.starts.set('pty-1', { seq: 3, at: w.t });
    s.put(rec('h1'));
    w.starts.set('pty-1', { seq: 4, at: w.t + 1_000 });
    expect(make().list().entries[0].identity).toBe('changed');
  });

  it('a delivery held for a relaunched agent before its first start reads same once that start arrives', () => {
    const { w, make, rec } = world();
    const s = make();
    // The old agent's starts were counted; its death edge resets the count (daemon/index.ts).
    w.starts.delete('pty-1');
    w.stamps.set('pty-1', { pid: 300, startedAt: 9 });
    s.put(rec('h1'));
    w.starts.set('pty-1', { seq: 1, at: w.t + 2_000 });
    expect(s.list().entries[0].identity).toBe('same');
    expect(s.attempt('h1')).toEqual({ ok: true });
  });

  it('keeps the sender pane and receiver name, validated, and fills them from the task row when the copy has none', () => {
    const { make, rec } = world();
    const s = make();
    expect(s.put(rec('h1', { fromPaneId: 'pane-a', toName: 'B.worker' }))).toEqual({ ok: true });
    // A later put without them keeps them.
    expect(s.put(rec('h1'))).toEqual({ ok: true });
    expect(make().list().entries[0]).toMatchObject({ fromPaneId: 'pane-a', toName: 'B.worker' });
    expect(parseHeldRecord({ ...rec('h2'), toName: 'x'.repeat(HELD_NAME_MAX + 1) })).toBeNull();
    expect(parseHeldRecord({ ...rec('h2'), fromPaneId: 7 })).toBeNull();
    const filled = new HeldDeliveryStore({
      dir, runId: 'run-1', taskState: () => 'open', session: () => ({ incarnationId: 'inc-1' }), agentStamp: () => ({ pid: 1, startedAt: 1 }),
      taskSides: () => ({ fromPaneId: 'pane-row', toName: 'Row.name' }), write: () => undefined,
    });
    filled.put(rec('h3'));
    expect(filled.list().entries.find((e) => e.id === 'h3')).toMatchObject({ fromPaneId: 'pane-row', toName: 'Row.name' });
  });

  it('pages by the last listed copy, so a copy removed between pages does not skip another', () => {
    const { make, rec } = world();
    const s = make();
    for (const id of ['a', 'b', 'c']) s.put(rec(id));
    const first = s.list(0, 1);
    expect(first.entries.map((e) => e.id)).toEqual(['a']);
    s.remove({ id: 'a' });
    const second = s.list(first.next, 1);
    expect(second.entries.map((e) => e.id)).toEqual(['b']);
    expect(s.list(second.next, 1).entries.map((e) => e.id)).toEqual(['c']);
  });

  it('a write that fails leaves remove and settle refused, and nothing changed', () => {
    const { w, make, rec } = world();
    const s = make('run-1', (file, data) => {
      if (w.failWrite) throw new Error('disk full');
      fs.writeFileSync(file, JSON.stringify(data));
    });
    s.put(rec('h1'));
    s.attempt('h1');
    w.failWrite = true;
    expect(s.remove({ id: 'h1' })).toBeNull();
    expect(s.settle('h1', 'user_typing')).toEqual({ ok: false, reason: 'unavailable' });
    expect(s.list().entries).toMatchObject([{ id: 'h1', attemptedAt: w.t }]);
  });

  it('copies from an earlier run are gone from memory even when the rewrite fails, and never count against the caps', () => {
    const { make, rec } = world();
    const old = make('run-0');
    for (let i = 0; i < PENDING_PER_TASK_CAP; i++) old.put(rec(`o${i}`));
    const s = make('run-1', () => { throw new Error('disk full'); });
    expect(s.size).toBe(0);
    expect(s.list().entries).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('writes the file owner-only', () => {
    const { make, rec } = world();
    make().put(rec('h1'));
    expect(fs.statSync(path.join(dir, HELD_DELIVERIES_FILE)).mode & 0o777).toBe(0o600);
  });

  it('removes one copy by id or every copy of a task', () => {
    const { make, rec } = world();
    const s = make();
    s.put(rec('h1'));
    s.put(rec('h2'));
    s.put(rec('h3', { taskId: 't2' }));
    expect(s.remove({ id: 'h1' })).toBe(1);
    expect(s.remove({ taskId: 't2' })).toBe(1);
    expect(s.list().entries.map((e) => e.id)).toEqual(['h2']);
  });
});
