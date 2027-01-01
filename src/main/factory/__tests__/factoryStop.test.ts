// The owner's stop of running bot work: turns interrupted, open bot tasks
// cancelled ("stopped by owner") without waking their bots, running gates
// cancelled, worker processes stopped; idempotent; the main window only.
import * as fs from 'node:fs';
import { onBotHalted } from '../botHalts';
import { __resetHandForTesting, getHandGrants } from '../handGrants';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deliberateSleep } from '../../../test-utils/waitFor';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));

import { TaskLedger } from '../../../daemon/ledger/TaskLedger';
import type { LedgerEntry } from '../../../shared/ledger';
import { installBotFanoutWake } from '../../deck/fanoutCallerNotify';
import { WorkerStopPendingError } from '../factoryWiring';
import { UNKNOWN_ROOT_REFUSAL } from '../../../shared/rpc';
import { STOPPED_BY_OWNER, STOPPED_WAKE_KEEP_MS, WORKSPACES_LOADING_MESSAGE, __lateStopCountForTesting, __resetFactoryStopForTesting, installLateStopSweep, isOpenBotTask, isStoppedByOwnerRow, isWakeStoppedByOwner, stopFactoryTask, stopFactoryWork, type FactoryStopPorts } from '../factoryStop';
import { factoryBotNewConversationHandler, factorySettingsSetHandler, factoryStopHandler } from '../../ipc/handlers/factory.handler';
import { DEFAULT_FACTORY_SETTINGS, type FactorySettings, type FactorySettingsStore } from '../factorySettings';
import { HeldFanouts, setHeldFanouts } from '../heldFanouts';
import { WakeQueue, setWakeQueue, wakeQueuePath } from '../wakeQueue';
import { setSlotLivenessRefresh } from '../agentSlots';

const LEAD = 'bot-0000000a';
const TRIAGE = 'bot-0000000b';

let dir = '';
let ledger: TaskLedger;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-lifecycle-stop-'));
  ledger = new TaskLedger({ dir });
  __resetFactoryStopForTesting();
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

async function task(id: string, botId: string | null, status = 'working'): Promise<void> {
  await ledger.register({
    id, taskWorkspaceId: `${id}-ws`, ownerWorkspaceId: 'ws-1', title: id,
    dispatch: { origin: botId ? { kind: 'bot', botId } : { kind: 'pane' }, preset: 'default' },
  });
  if (status === 'working') return;
  const row = ledger.get(id) as LedgerEntry;
  const actor = status === 'completed' ? { kind: 'brain' as const, workspaceId: 'ws-1' } : { kind: 'worker' as const, workspaceId: `${id}-ws` };
  if (status === 'completed') {
    await ledger.update({ id, status: 'review_requested', actor: { kind: 'worker', workspaceId: `${id}-ws` }, expectedRev: row.rev });
    const reported = ledger.get(id) as LedgerEntry;
    await ledger.recordGate(id, { exitCode: 0, tail: '', at: 1, command: 'npm test' }, { kind: 'system', workspaceId: 'ws-daemon' }, reported.rev);
    const gated = ledger.get(id) as LedgerEntry;
    const r = await ledger.update({ id, status, actor, expectedRev: gated.rev });
    if (!r.ok) throw new Error(r.message);
    return;
  }
  const r = await ledger.update({ id, status, actor, expectedRev: row.rev });
  if (!r.ok) throw new Error(r.message);
}

function ports(over: Partial<FactoryStopPorts> = {}) {
  const turns = new Set([LEAD]);
  const runtime = {
    currentTurn: vi.fn((botId: string) => (turns.has(botId) ? { wakeId: `w-${botId}` } : null)),
    interrupt: vi.fn((botId: string) => {
      turns.delete(botId);
      return { ok: true };
    }),
  };
  const gatesRunning = new Set(['t-gated']);
  const gates = {
    isRunning: vi.fn((id: string) => gatesRunning.has(id)),
    cancel: vi.fn((id: string) => gatesRunning.delete(id)),
  };
  // One session per task, gone after its first stop.
  const alive = new Set<string>();
  const stopWorker = vi.fn(async (entry: LedgerEntry): Promise<number> => {
    if (alive.has(entry.id)) return 0;
    alive.add(entry.id);
    return 1;
  });
  const p: FactoryStopPorts = {
    runtime: () => runtime,
    botIds: () => [LEAD, TRIAGE],
    ledger,
    gates: () => gates,
    stopWorker,
    log: () => undefined,
    ...over,
  };
  return { p, runtime, gates, stopWorker };
}

describe('stopFactoryWork', () => {
  it('puts the bots the owner stopped to rest before their turn is interrupted, and no others', async () => {
    const calls: string[] = [];
    const run = async (scope: Parameters<typeof stopFactoryWork>[1], over: Partial<FactoryStopPorts> = {}) => {
      calls.length = 0;
      const { p, runtime } = ports(over);
      runtime.interrupt.mockImplementation((id: string) => { calls.push(`interrupt ${id}`); return { ok: true }; });
      await stopFactoryWork({ ...p, runtime: () => ({ ...runtime, rest: (id: string, by: string) => { calls.push(`rest ${id} ${by}`); return id === LEAD; }, }) }, scope);
      return [...calls];
    };
    expect(await run({ botId: LEAD })).toEqual([`rest ${LEAD} bot`, `interrupt ${LEAD}`]);
    expect(await run({})).toEqual([`rest ${LEAD} all`, `interrupt ${LEAD}`, `rest ${TRIAGE} all`]);
    expect(await run({ botId: LEAD, keepTurn: true })).toEqual([]);
    expect(await run({ off: true })).toEqual([`interrupt ${LEAD}`]);
    expect(await run({}, { isOff: () => true })).toEqual([`interrupt ${LEAD}`]);
    // Only a bot that rests gets its routines back with Resume.
    const pauseRoutines = vi.fn(() => 0);
    const { p, runtime } = ports({ pauseRoutines });
    const r = await stopFactoryWork({ ...p, runtime: () => ({ ...runtime, rest: (id: string) => id === LEAD }) });
    expect(pauseRoutines).toHaveBeenCalledWith(undefined, new Set([LEAD]));
    expect(r.botsRested).toBe(1);
  });

  it('reaches what runs beside a bot whose turn is over, and one listener that fails keeps no other from it', async () => {
    const heard: Array<string | null> = [];
    const off = [onBotHalted(() => { throw new Error('no'); }), onBotHalted((id) => heard.push(id))];
    const { p } = ports({ runtime: () => ({ currentTurn: () => null, interrupt: () => ({ ok: false, code: 'not_running' }) }) });
    await stopFactoryWork(p, { botId: TRIAGE });
    expect(heard).toEqual([TRIAGE]);
    await stopFactoryWork(p, {});
    expect(heard).toEqual([TRIAGE, LEAD, TRIAGE]);
    off.forEach((f) => f());
  });

  it('takes back the panes the owner handed the stopped bot, and only that bot\'s', async () => {
    __resetHandForTesting();
    const live = () => ({ live: true });
    getHandGrants().grant({ botId: LEAD, workspaceId: 'ws-dev', panes: [{ ptyId: 'pty-a', level: 'watch' }], until: Date.now() + 30 * 60_000 }, live);
    getHandGrants().grant({ botId: TRIAGE, workspaceId: 'ws-dev', panes: [{ ptyId: 'pty-b', level: 'watch' }], until: Date.now() + 30 * 60_000 }, live);
    await stopFactoryWork(ports().p, { botId: LEAD });
    expect(getHandGrants().list(LEAD)).toEqual([]);
    expect(getHandGrants().list(TRIAGE)).toHaveLength(1);
    await stopFactoryWork(ports().p, { off: true });
    expect(getHandGrants().list()).toEqual([]);
    __resetHandForTesting();
  });

  it('forgets the fan-outs the stopped bot had held for a worker slot, and their queued wakes', async () => {
    const queue = new WakeQueue(wakeQueuePath(dir));
    queue.load();
    setWakeQueue(queue);
    const held = new HeldFanouts({ budget: () => ({ maxConcurrentWorkers: 1 }), openWorkers: () => ({ bot: 1, factory: 1 }), wakes: () => queue });
    setHeldFanouts(held);
    try {
      held.hold({ botId: LEAD, workspaceId: 'ws-1', tainted: false, args: { titles: ['later'] } });
      held.hold({ botId: TRIAGE, workspaceId: 'ws-1', tainted: false, args: { titles: ['other'] } });
      const wake = queue.enqueue({ botId: LEAD, workspaceId: 'ws-1', priority: 1, reason: { kind: 'held_fanout', heldId: 'held-0', heldAt: 1, titles: ['earlier'], tainted: false } });
      // One that failed and was parked with the bot does not run on resume either.
      const parked = queue.enqueue({ botId: LEAD, workspaceId: 'ws-1', priority: 1, reason: { kind: 'held_fanout', heldId: 'held-p', heldAt: 1, titles: ['parked'], tainted: false } });
      queue.start(parked?.id ?? '');
      queue.park(parked?.id ?? '');
      expect(queue.get(parked?.id ?? '')?.state).toBe('parked');
      await stopFactoryWork(ports().p, { botId: LEAD });
      expect(held.list().map((h) => h.botId)).toEqual([TRIAGE]);
      expect(queue.get(wake?.id ?? '')?.state).toBe('dropped');
      expect(queue.get(parked?.id ?? '')?.state).toBe('dropped');
    } finally {
      setHeldFanouts(null);
      setWakeQueue(null);
      await queue.flush();
    }
  });

  it('awaits durable workflow stops and reports persistence failure without skipping task cancellation', async () => {
    const blockWorkflows = vi.fn(async (id?: string) => id ? 1 : 2);
    expect(await stopFactoryWork(ports({ blockWorkflows }).p, { botId: TRIAGE })).toMatchObject({ ok: true, workflowsBlocked: 1 });
    expect(blockWorkflows).toHaveBeenLastCalledWith(TRIAGE);
    expect(await stopFactoryWork(ports({ blockWorkflows }).p)).toMatchObject({ ok: true, workflowsBlocked: 2 });
    expect(blockWorkflows).toHaveBeenLastCalledWith(undefined);
    await task('t-workflow-failure', LEAD);
    const failed = await stopFactoryWork(ports({ blockWorkflows: async () => { throw new Error('disk full'); } }).p);
    expect(failed).toMatchObject({ ok: false, code: 'partial', tasksCancelled: 1 });
    expect(failed.workflowsBlocked).toBeUndefined();
  });

  it('interrupts running turns, cancels every open bot task as "stopped by owner", cancels its gate and stops its worker', async () => {
    await task('t-work', LEAD);
    await task('t-ask', TRIAGE, 'input_required');
    await task('t-gated', LEAD, 'review_requested');
    await task('t-human', null);
    await task('t-done', LEAD, 'completed');
    await task('t-failed', LEAD, 'failed');
    const r = ports();
    const res = await stopFactoryWork(r.p);
    expect(res).toEqual({ ok: true, botsInterrupted: 1, workersStopped: 3, tasksCancelled: 3, gatesCancelled: 1 });
    expect(r.runtime.interrupt).toHaveBeenCalledWith(LEAD);
    // The stopped wake launches nothing more, before its turn has even ended.
    expect(isWakeStoppedByOwner(`w-${LEAD}`)).toBe(true);
    expect(isWakeStoppedByOwner(`w-${TRIAGE}`)).toBe(false);
    expect(r.runtime.interrupt).not.toHaveBeenCalledWith(TRIAGE); // no turn running
    for (const id of ['t-work', 't-ask', 't-gated']) {
      expect(ledger.get(id)).toMatchObject({ status: 'cancelled', summary: STOPPED_BY_OWNER, updatedBy: { kind: 'system' } });
    }
    // Work that already ended, and work no bot started, is left alone.
    expect(ledger.get('t-human')?.status).toBe('working');
    expect(ledger.get('t-done')?.status).toBe('completed');
    expect(ledger.get('t-failed')?.status).toBe('failed');
    expect(r.stopWorker.mock.calls.map((c) => c[0].id).sort()).toEqual(['t-ask', 't-gated', 't-work']);
  });

  it('is idempotent: a second stop changes and counts nothing (it only checks the stopped worker is gone)', async () => {
    await task('t-work', LEAD);
    const r = ports();
    await stopFactoryWork(r.p);
    expect(await stopFactoryWork(r.p)).toEqual({ ok: true, botsInterrupted: 0, workersStopped: 0, tasksCancelled: 0, gatesCancelled: 0 });
    expect(r.stopWorker).toHaveBeenCalledTimes(2);
  });

  it('a worker that could not be stopped is stopped by the next stop, and counted then', async () => {
    await task('t-work', LEAD);
    const r = ports();
    r.stopWorker.mockRejectedValueOnce(new Error('daemon gone'));
    const first = await stopFactoryWork(r.p);
    // The row is cancelled (the task is stopped), the stop reports it was
    // partial, and a worker not confirmed gone is not counted.
    expect(first).toMatchObject({ ok: false, code: 'partial', workersStopped: 0, tasksCancelled: 1 });
    expect(ledger.get('t-work')?.status).toBe('cancelled');
    expect(await stopFactoryWork(r.p)).toEqual({ ok: true, botsInterrupted: 0, workersStopped: 1, tasksCancelled: 0, gatesCancelled: 0 });
  });

  it('a stop that left WSL panes alone while the app loads its workspaces (#2267): partial, with that reason, and the workers it did stop counted', async () => {
    await task('t-pend-native', LEAD);
    await task('t-pend-wsl', LEAD);
    // One native worker stopped beside an unjudged WSL pane; only an unjudged WSL pane.
    const stopWorker = vi.fn(async (entry: LedgerEntry): Promise<number> => {
      throw new WorkerStopPendingError(entry.id === 't-pend-native' ? 1 : 0, ['wsl']);
    });
    const r = ports({ stopWorker });
    expect(await stopFactoryWork(r.p)).toEqual({
      ok: false, botsInterrupted: 1, workersStopped: 1, tasksCancelled: 2, gatesCancelled: 0, code: 'partial', message: WORKSPACES_LOADING_MESSAGE,
    });
    // The re-stop of a task stopped before (agentsOnly), bot-wide and for one task.
    expect(await stopFactoryWork(r.p)).toMatchObject({ ok: false, code: 'partial', workersStopped: 1, message: WORKSPACES_LOADING_MESSAGE });
    expect(await stopFactoryTask(r.p, 't-pend-native')).toMatchObject({ ok: false, code: 'partial', workersStopped: 1, message: WORKSPACES_LOADING_MESSAGE });
    expect(await stopFactoryTask(r.p, 't-pend-wsl')).toMatchObject({ ok: false, code: 'partial', workersStopped: 0, message: WORKSPACES_LOADING_MESSAGE });
  });

  // #2388: a pane whose process identity is unknown cannot have its tree
  // taken; the daemon refuses, and every stop again is refused the same way.
  it('a pane left running (its identity unknown) says why on every stop, and under the task\'s room card once', async () => {
    await task('t-unknown', LEAD);
    const stopWorker = vi.fn(async (): Promise<number> => { throw new Error(UNKNOWN_ROOT_REFUSAL); });
    const noteLeftRunning = vi.fn();
    const r = ports({ stopWorker, noteLeftRunning });
    const why = `Some work could not be stopped: ${UNKNOWN_ROOT_REFUSAL}.`;
    expect(await stopFactoryWork(r.p, { botId: LEAD })).toMatchObject({ ok: false, code: 'partial', tasksCancelled: 1, message: why });
    expect(noteLeftRunning).toHaveBeenCalledTimes(1);
    expect(noteLeftRunning).toHaveBeenCalledWith(expect.objectContaining({ id: 't-unknown' }), UNKNOWN_ROOT_REFUSAL);
    // The re-stops (agentsOnly) are refused the same way and say so.
    expect(await stopFactoryWork(r.p, { botId: LEAD })).toMatchObject({ ok: false, code: 'partial', message: why });
    expect(await stopFactoryTask(r.p, 't-unknown')).toMatchObject({ ok: false, code: 'partial', message: `The worker could not be stopped: ${UNKNOWN_ROOT_REFUSAL}.` });
    expect(noteLeftRunning).toHaveBeenCalledTimes(1);
    expect(why).toMatch(/the owner can close the task with Close and keep folder/);
    expect(why).not.toMatch(/stop again/);
  });

  it('a refusal met first by a re-stop still tells the room, once', async () => {
    await task('t-late', LEAD);
    let refuse = false;
    const stopWorker = vi.fn(async (): Promise<number> => {
      if (!refuse) throw new WorkerStopPendingError(0, ['wsl']);
      throw new Error(UNKNOWN_ROOT_REFUSAL);
    });
    const noteLeftRunning = vi.fn();
    const r = ports({ stopWorker, noteLeftRunning });
    expect(await stopFactoryWork(r.p, { botId: LEAD })).toMatchObject({ ok: false, message: WORKSPACES_LOADING_MESSAGE });
    expect(noteLeftRunning).not.toHaveBeenCalled();
    refuse = true;
    expect(await stopFactoryTask(r.p, 't-late')).toMatchObject({ ok: false, message: `The worker could not be stopped: ${UNKNOWN_ROOT_REFUSAL}.` });
    expect(await stopFactoryWork(r.p, { botId: LEAD })).toMatchObject({ ok: false, message: `Some work could not be stopped: ${UNKNOWN_ROOT_REFUSAL}.` });
    expect(noteLeftRunning).toHaveBeenCalledTimes(1);
    expect(noteLeftRunning).toHaveBeenCalledWith(expect.objectContaining({ id: 't-late' }), UNKNOWN_ROOT_REFUSAL);
  });

  it('a pane left running beside another failure names both', async () => {
    await task('t-unknown', LEAD);
    await task('t-broken', LEAD);
    const stopWorker = vi.fn(async (entry: LedgerEntry): Promise<number> => {
      throw new Error(entry.id === 't-unknown' ? UNKNOWN_ROOT_REFUSAL : 'daemon gone');
    });
    expect(await stopFactoryWork(ports({ stopWorker }).p)).toMatchObject({
      ok: false, code: 'partial',
      message: `Some work could not be stopped: ${UNKNOWN_ROOT_REFUSAL}. Other work could not be stopped either; stop again to retry it.`,
    });
  });

  it('a loading stop beside another failure keeps the general message', async () => {
    await task('t-load', LEAD);
    await task('t-broken', LEAD);
    const stopWorker = vi.fn(async (entry: LedgerEntry): Promise<number> => {
      if (entry.id === 't-load') throw new WorkerStopPendingError(0, ['wsl']);
      throw new Error('daemon gone');
    });
    const r = ports({ stopWorker });
    expect(await stopFactoryWork(r.p)).toMatchObject({ ok: false, code: 'partial', message: 'Some work could not be stopped; stop again to retry.' });
    expect(await stopFactoryTask(r.p, 't-broken')).toMatchObject({ ok: false, code: 'partial', message: 'The worker could not be stopped; stop again to retry.' });
  });

  it('a task the stopped bot\'s fan-out was still launching is stopped when it registers', async () => {
    let now = 1_000;
    const r = ports({ now: () => now });
    const off = installLateStopSweep({ ...r.p, onTransition: (fn) => ledger.onTransition(fn) });
    await stopFactoryWork(r.p, { botId: LEAD });
    await task('t-late', LEAD);
    await task('t-other', TRIAGE);
    await vi.waitFor(() => expect(ledger.get('t-late')?.status).toBe('cancelled'), { timeout: 10_000 });
    expect(ledger.get('t-other')?.status).toBe('working');
    // Past the window a new task is the bot's own new work.
    now += 10 * 60_000;
    await task('t-next', LEAD);
    await deliberateSleep(30, 'negative: new work past the window is not cancelled');
    expect(ledger.get('t-next')?.status).toBe('working');
    off();
  });

  it('one bot: only its turn and its tasks', async () => {
    await task('t-lead', LEAD);
    await task('t-triage', TRIAGE);
    const r = ports();
    expect(await stopFactoryWork(r.p, { botId: TRIAGE })).toEqual({ ok: true, botsInterrupted: 0, workersStopped: 1, tasksCancelled: 1, gatesCancelled: 0 });
    expect(r.runtime.interrupt).not.toHaveBeenCalled();
    expect(ledger.get('t-lead')?.status).toBe('working');
    expect(ledger.get('t-triage')?.status).toBe('cancelled');
  });

  it('a worker that cannot be stopped, and no runtime or gate runner, still cancel the task', async () => {
    await task('t-work', LEAD);
    const r = ports({ runtime: () => null, gates: () => null, stopWorker: vi.fn(async (): Promise<number> => { throw new Error('daemon gone'); }) });
    expect(await stopFactoryWork(r.p)).toMatchObject({ ok: false, code: 'partial', botsInterrupted: 0, workersStopped: 0, tasksCancelled: 1, gatesCancelled: 0 });
    expect(ledger.get('t-work')?.status).toBe('cancelled');
  });

  it('a task the owner stopped wakes no bot; another cancel still does, and worker-hours end either way', async () => {
    await task('t-stop', LEAD);
    await task('t-other', LEAD);
    const enqueue = vi.fn();
    const ended = vi.fn();
    const off = installBotFanoutWake({ enqueue, onWorkerEnded: ended }, ledger);
    await stopFactoryWork(ports({ ledger: { ...ledger, list: (f) => ledger.list(f).filter((e) => e.id === 't-stop'), get: (id) => ledger.get(id), update: (i) => ledger.update(i) } }).p);
    expect(enqueue).not.toHaveBeenCalled();
    const other = ledger.get('t-other') as LedgerEntry;
    await ledger.update({ id: 't-other', status: 'cancelled', actor: { kind: 'brain', workspaceId: 'ws-1' }, expectedRev: other.rev });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][0].reason.factIds).toEqual([`task.cancelled:t-other@${other.rev + 1}`]);
    expect(ended.mock.calls.map((c) => c[1]).sort()).toEqual(['t-other', 't-stop']);
    off();
  });

  it.each([
    ['the bot itself', { botId: LEAD }, 0],
    ['another bot', { botId: TRIAGE }, 1],
    ['another agent of the workspace', {}, 1],
  ] as const)('a task cancelled by %s wakes its bot only when that is news to it, at once and after a restart alike; worker-hours end', async (_who, by, wakes) => {
    await task('t-1', LEAD);
    const enqueue = vi.fn();
    const ended = vi.fn();
    const off = installBotFanoutWake({ enqueue, onWorkerEnded: ended }, ledger);
    const row = ledger.get('t-1') as LedgerEntry;
    await ledger.update({ id: 't-1', status: 'cancelled', actor: { kind: 'brain', workspaceId: 'ws-1', ...by }, expectedRev: row.rev });
    off();
    expect(enqueue).toHaveBeenCalledTimes(wakes);
    expect(ended).toHaveBeenCalledTimes(1);
    // The app quit before the wake was written.
    const again = vi.fn();
    installBotFanoutWake({ enqueue: again, wakeKnown: () => false }, new TaskLedger({ dir }))();
    expect(again).toHaveBeenCalledTimes(wakes);
  });

  it('a stop whose cancel did not land leaves the task\'s later cancel waking its bot', async () => {
    await task('t-1', LEAD);
    const enqueue = vi.fn();
    const off = installBotFanoutWake({ enqueue }, ledger);
    const refused = ports({ ledger: { list: (f) => ledger.list(f), get: (id) => ledger.get(id), update: async () => ({ ok: false, error: 'persist_failed', message: 'disk full' }) } });
    // The row could not be written; the worker is stopped all the same.
    expect(await stopFactoryWork(refused.p)).toMatchObject({ ok: false, code: 'partial', workersStopped: 1 });
    expect(refused.stopWorker).toHaveBeenCalledTimes(1);
    const row = ledger.get('t-1') as LedgerEntry;
    await ledger.update({ id: 't-1', status: 'cancelled', actor: { kind: 'brain', workspaceId: 'ws-1' }, expectedRev: row.rev });
    expect(enqueue).toHaveBeenCalledTimes(1);
    off();
  });

  it('a bot that stopped itself: a task it registers while that turn runs is stopped; after the turn, new work stands', async () => {
    const r = ports();
    const off = installLateStopSweep({ ...r.p, onTransition: (fn) => ledger.onTransition(fn) });
    await stopFactoryWork(r.p, { botId: LEAD, keepTurn: true });
    await task('t-same-turn', LEAD);
    await vi.waitFor(() => expect(ledger.get('t-same-turn')?.status).toBe('cancelled'), { timeout: 10_000 });
    // The turn ended (no current turn): the owner may ask for work again at once.
    r.runtime.interrupt(LEAD);
    await task('t-after', LEAD);
    await deliberateSleep(30, 'negative: work after the turn ended is not cancelled');
    expect(ledger.get('t-after')?.status).toBe('working');
    off();
  });

  it('a bot stopping itself (keepTurn): its tasks stop and its wake launches nothing more, but its own turn runs on', async () => {
    await task('t-mine', LEAD);
    await task('t-other', TRIAGE);
    const r = ports();
    const res = await stopFactoryWork(r.p, { botId: LEAD, keepTurn: true });
    expect(res).toMatchObject({ ok: true, botsInterrupted: 0, workersStopped: 1 });
    expect(r.runtime.interrupt).not.toHaveBeenCalled();
    expect(isWakeStoppedByOwner(`w-${LEAD}`)).toBe(true);
    expect(ledger.get('t-mine')?.status).toBe('cancelled');
    expect(ledger.get('t-other')?.status).toBe('working');
  });

  it('pauses routines through its port: one bot\'s, or every bot\'s; a failing port makes the stop partial', async () => {
    const pauseRoutines = vi.fn((botId?: string) => (botId ? 1 : 3));
    const one = await stopFactoryWork(ports({ pauseRoutines }).p, { botId: TRIAGE });
    expect(one).toMatchObject({ ok: true, routinesPaused: 1 });
    expect(pauseRoutines).toHaveBeenLastCalledWith(TRIAGE, new Set());
    const all = await stopFactoryWork(ports({ pauseRoutines }).p);
    expect(all).toMatchObject({ ok: true, routinesPaused: 3 });
    expect(pauseRoutines).toHaveBeenLastCalledWith(undefined, new Set());
    // stop_my_work, turning the bots off, and a stop retried while they are off: Resume does not undo them.
    await stopFactoryWork(ports({ pauseRoutines }).p, { botId: TRIAGE, keepTurn: true });
    expect(pauseRoutines).toHaveBeenLastCalledWith(TRIAGE, undefined);
    await stopFactoryWork(ports({ pauseRoutines }).p, { off: true });
    expect(pauseRoutines).toHaveBeenLastCalledWith(undefined, undefined);
    await stopFactoryWork(ports({ pauseRoutines, isOff: () => true }).p);
    expect(pauseRoutines).toHaveBeenLastCalledWith(undefined, undefined);
    const broken = await stopFactoryWork(ports({ pauseRoutines: () => { throw new Error('disk'); } }).p);
    expect(broken).toMatchObject({ ok: false, code: 'partial' });
    expect(broken.routinesPaused).toBeUndefined();
  });

  it('isOpenBotTask: open statuses of a bot task, optionally one bot', () => {
    const row = { status: 'working', dispatch: { origin: { kind: 'bot', botId: LEAD } } } as LedgerEntry;
    expect(isOpenBotTask(row)).toBe(true);
    expect(isOpenBotTask(row, TRIAGE)).toBe(false);
    expect(isOpenBotTask({ ...row, status: 'failed' })).toBe(false);
    expect(isOpenBotTask({ ...row, dispatch: { origin: { kind: 'pane' } } })).toBe(false);
  });
});

describe('a bot task report wakes from the system gate, not from the fan-out path', () => {
  it('a non-verify report wakes nothing here; its input_required and failed still do', async () => {
    await task('t-1', LEAD);
    const enqueue = vi.fn();
    const off = installBotFanoutWake({ enqueue }, ledger);
    const row = ledger.get('t-1') as LedgerEntry;
    await ledger.update({ id: 't-1', status: 'review_requested', actor: { kind: 'worker', workspaceId: 't-1-ws' }, expectedRev: row.rev });
    expect(enqueue).not.toHaveBeenCalled();
    const reported = ledger.get('t-1') as LedgerEntry;
    await ledger.update({ id: 't-1', status: 'failed', actor: { kind: 'worker', workspaceId: 't-1-ws' }, expectedRev: reported.rev });
    expect(enqueue.mock.calls.map((c) => c[0].reason.trigger.kind)).toEqual(['task.failed']);
    off();
  });
});

describe('factoryBotNewConversationHandler (IPC guard)', () => {
  const mainFrame = { id: 'top' };
  const webContents = { mainFrame };
  const win = { isDestroyed: () => false, webContents } as unknown as Electron.BrowserWindow;

  it('answers only the main window\'s top frame, with a bot id, and passes the runtime\'s refusal on', () => {
    const asked: string[] = [];
    let running = false;
    const runtime = () => ({
      newConversation: (botId: string) => {
        asked.push(botId);
        return running ? { ok: false as const, code: 'running' as const, message: 'stop the turn first' } : { ok: true as const, status: {} as never };
      },
    });
    const handler = factoryBotNewConversationHandler(() => win, runtime);
    const ok = { sender: webContents, senderFrame: mainFrame };
    expect(handler({ sender: {}, senderFrame: mainFrame }, { botId: LEAD })).toMatchObject({ ok: false, code: 'operator_only' });
    expect(handler({ sender: webContents, senderFrame: { id: 'sub' } }, { botId: LEAD })).toMatchObject({ ok: false, code: 'operator_only' });
    expect(handler(ok, { botId: '../x' })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(asked).toEqual([]);
    expect(factoryBotNewConversationHandler(() => win, () => null)(ok, { botId: LEAD })).toMatchObject({ ok: false, code: 'not_started' });
    expect(handler(ok, { botId: LEAD })).toEqual({ ok: true });
    running = true;
    expect(handler(ok, { botId: LEAD })).toEqual({ ok: false, code: 'running', message: 'stop the turn first' });
    expect(asked).toEqual([LEAD, LEAD]);
  });
});

describe('factoryStopHandler (IPC guard)', () => {
  const mainFrame = { id: 'top' };
  const webContents = { mainFrame };
  const win = { isDestroyed: () => false, webContents } as unknown as Electron.BrowserWindow;
  const NONE = { botsInterrupted: 0, workersStopped: 0, tasksCancelled: 0, gatesCancelled: 0 };

  it('answers only the main window\'s top frame', async () => {
    await task('t-work', LEAD);
    const r = ports();
    const stopAll = factoryStopHandler(() => win, 'all', () => r.p);
    expect(await stopAll({ sender: {}, senderFrame: mainFrame })).toEqual({ ok: false, ...NONE, code: 'operator_only', message: 'only the main window may stop the bots' });
    expect(await stopAll({ sender: webContents, senderFrame: { id: 'sub' } })).toMatchObject({ ok: false, code: 'operator_only' });
    expect(await factoryStopHandler(() => null, 'all', () => r.p)({ sender: webContents, senderFrame: mainFrame })).toMatchObject({ ok: false, code: 'operator_only' });
    expect(ledger.get('t-work')?.status).toBe('working');
    expect(await stopAll({ sender: webContents, senderFrame: mainFrame })).toEqual({ ok: true, botsInterrupted: 1, workersStopped: 1, tasksCancelled: 1, gatesCancelled: 0 });
  });

  it('stop-bot needs a bot id; before the factory started there is nothing to stop', async () => {
    await task('t-work', TRIAGE);
    const r = ports();
    const stopBot = factoryStopHandler(() => win, 'bot', () => r.p);
    const ok = { sender: webContents, senderFrame: mainFrame };
    expect(await stopBot(ok, {})).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(await stopBot(ok, { botId: '../x' })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(await factoryStopHandler(() => win, 'all', () => null)(ok)).toEqual({ ok: false, ...NONE, code: 'not_started', message: 'The factory is not running.' });
    expect(await stopBot(ok, { botId: TRIAGE })).toEqual({ ok: true, botsInterrupted: 0, workersStopped: 1, tasksCancelled: 1, gatesCancelled: 0 });
  });
});

describe('stopFactoryWork and resumed workers', () => {
  it('stops the resumed workers of the bot (their tasks ended long ago) and counts them', async () => {
    const stopResumed = vi.fn(async (botId?: string) => (botId === TRIAGE ? 1 : 0));
    const r = ports({ stopResumed });
    expect(await stopFactoryWork(r.p, { botId: TRIAGE })).toMatchObject({ ok: true, workersStopped: 1 });
    expect(stopResumed).toHaveBeenCalledWith(TRIAGE);
    const failing = ports({ stopResumed: async () => { throw new Error('daemon gone'); } });
    expect(await stopFactoryWork(failing.p, {})).toMatchObject({ ok: false, code: 'partial' });
  });

  it('a resumed worker of an open task is counted once, though both its row and the resumed-worker stop reach it', async () => {
    await task('t-resumed', TRIAGE, 'review_requested');
    await task('t-other', TRIAGE, 'completed');
    // The resumed-worker stop reached the open task's worker and another
    // whose task ended long ago.
    const r = ports({ stopResumed: async () => ({ stopped: 2, failed: 0, taskIds: ['t-resumed', 't-other'] }) });
    expect(await stopFactoryWork(r.p, { botId: TRIAGE, off: true })).toMatchObject({ ok: true, workersStopped: 2, tasksCancelled: 1 });
    expect(r.stopWorker).toHaveBeenCalledWith(expect.objectContaining({ id: 't-resumed' }));
  });
});

describe('a task stopped before (Bots off after a Stop)', () => {
  it('re-stops only a leftover agent, keeps its panes, and counts nothing when none was left', async () => {
    await task('t-old', LEAD);
    await task('t-live', LEAD);
    const first = ports();
    await stopFactoryWork(first.p, { botId: LEAD });
    await task('t-run', LEAD);
    // t-old's pane was reopened as a plain shell; t-live's agent outlived the stop.
    const stopWorker = vi.fn(async (entry: LedgerEntry, opts?: { agentsOnly?: boolean }): Promise<number> => {
      if (opts?.agentsOnly === true) return entry.id === 't-live' ? 1 : 0;
      return 1;
    });
    const r = ports({ stopWorker });
    expect(await stopFactoryWork(r.p, { off: true })).toMatchObject({ ok: true, workersStopped: 2, tasksCancelled: 1 });
    for (const id of ['t-old', 't-live']) expect(stopWorker).toHaveBeenCalledWith(expect.objectContaining({ id }), { agentsOnly: true });
    expect(stopWorker.mock.calls.find((c) => c[0].id === 't-run')?.[1]).toBeUndefined();
  });
});

describe('late stops and stopped wakes (review fixes, PR #2164)', () => {
  it('stops only the tasks whose launch was under way at the stop; new work the bot starts right after runs', async () => {
    const r = ports({ now: () => 1_000, launchesInFlight: (botId) => (botId === LEAD ? ['t-late'] : []) });
    const off = installLateStopSweep({ ...r.p, onTransition: (fn) => ledger.onTransition(fn) });
    await stopFactoryWork(r.p, { botId: LEAD });
    await task('t-late', LEAD);
    await task('t-new', LEAD);
    await vi.waitFor(() => expect(ledger.get('t-late')?.status).toBe('cancelled'), { timeout: 10_000 });
    await deliberateSleep(30, 'negative: new work after the stop is not cancelled');
    expect(ledger.get('t-new')?.status).toBe('working');
    off();
  });

  it('a resumed worker the stop could not stop makes the stop partial, and those it stopped still count', async () => {
    const r = ports({ stopResumed: async () => ({ stopped: 1, failed: 1 }) });
    expect(await stopFactoryWork(r.p, { botId: TRIAGE })).toMatchObject({ ok: false, code: 'partial', workersStopped: 1 });
  });

  it('a stopped wake is remembered by age, not pushed out by later stops; late stops expire', async () => {
    let now = 1_000;
    let wake = 0;
    const runtime = { currentTurn: () => ({ wakeId: `w-${++wake}` }), interrupt: () => ({ ok: true }) };
    const r = ports({ now: () => now, runtime: () => runtime, botIds: () => [LEAD] });
    for (let i = 0; i < 600; i++) await stopFactoryWork(r.p, {});
    expect(isWakeStoppedByOwner('w-1')).toBe(true);
    expect(__lateStopCountForTesting()).toBe(1);
    now += STOPPED_WAKE_KEEP_MS + 1;
    await stopFactoryWork({ ...r.p, botIds: () => [] }, {});
    expect(__lateStopCountForTesting()).toBe(0);
    expect(isWakeStoppedByOwner('w-1')).toBe(true); // pruned only when another wake is remembered
    await stopFactoryWork(r.p, {});
    expect(isWakeStoppedByOwner('w-1')).toBe(false);
    expect(isWakeStoppedByOwner(`w-${wake}`)).toBe(true);
  });
});

describe('stop hardening (owner decision 2026-10-15)', () => {
  it('a turn that could not be interrupted, or a gate that could not be cancelled, makes the stop partial', async () => {
    const stuck = ports({ runtime: () => ({ currentTurn: () => ({ wakeId: 'w-x' }), interrupt: () => ({ ok: false, code: 'refused' }) }), botIds: () => [LEAD] });
    expect(await stopFactoryWork(stuck.p)).toMatchObject({ ok: false, code: 'partial', botsInterrupted: 0 });
    // A turn that ended by itself in between is no failure.
    const ended = ports({ runtime: () => ({ currentTurn: () => ({ wakeId: 'w-y' }), interrupt: () => ({ ok: false, code: 'not_running' }) }), botIds: () => [LEAD] });
    expect(await stopFactoryWork(ended.p)).toMatchObject({ ok: true });
    await task('t-gated', LEAD, 'review_requested');
    const gate = ports({ gates: () => ({ isRunning: () => true, cancel: () => false }) });
    expect(await stopFactoryWork(gate.p)).toMatchObject({ ok: false, code: 'partial', gatesCancelled: 0, tasksCancelled: 1 });
  });

  it('a task that ended by itself during the stop keeps its worker on Stop all, but not when bots are switched off', async () => {
    await task('t-race', LEAD);
    const open = ledger.get('t-race') as LedgerEntry;
    // The row was open when listed and ended before its cancel.
    const racing = { list: () => [open], get: () => ({ ...open, status: 'completed' as const }), update: ledger.update.bind(ledger) };
    const stop = ports({ ledger: racing });
    expect(await stopFactoryWork(stop.p)).toMatchObject({ ok: true, tasksCancelled: 0, workersStopped: 0 });
    expect(stop.stopWorker).not.toHaveBeenCalled();
    const off = ports({ ledger: racing });
    expect(await stopFactoryWork(off.p, { off: true })).toMatchObject({ ok: true, tasksCancelled: 0, workersStopped: 1 });
    expect(off.stopWorker).toHaveBeenCalledTimes(1);
  });

  it('while bots are off, a bot task that registers is stopped however late; once on again, new work runs', async () => {
    let now = 1_000;
    let isOff = true;
    const r = ports({ now: () => now, isOff: () => isOff, launchesInFlight: () => [] });
    const offSweep = installLateStopSweep({ ...r.p, onTransition: (fn) => ledger.onTransition(fn) });
    await stopFactoryWork(r.p, { off: true });
    now += 10 * 60_000; // far past the late-stop window
    await task('t-delayed', LEAD);
    await vi.waitFor(() => expect(ledger.get('t-delayed')).toMatchObject({ status: 'cancelled', summary: STOPPED_BY_OWNER }), { timeout: 10_000 });
    isOff = false;
    await task('t-after', LEAD);
    await deliberateSleep(30, 'negative: work after the switch-on is not cancelled');
    expect(ledger.get('t-after')?.status).toBe('working');
    offSweep();
  });
});

describe('"Run bots" off stops the work (factorySettingsSetHandler)', () => {
  const mainFrame = { id: 'top' };
  const webContents = { mainFrame };
  const win = { isDestroyed: () => false, webContents } as unknown as Electron.BrowserWindow;
  const ok = { sender: webContents, senderFrame: mainFrame };

  /** A settings store whose switch is live before its write lands, like the real one. */
  function settingsStore(enabled: boolean) {
    let current: FactorySettings = { ...DEFAULT_FACTORY_SETTINGS, enabled };
    const store = {
      get: () => ({ ...current }),
      update: vi.fn(async (patch: unknown) => {
        current = { ...current, ...(patch as Partial<FactorySettings>) };
        await deliberateSleep(5, 'stub latency: a slow settings write');
        return { ...current };
      }),
    };
    return { store, handle: () => store as unknown as FactorySettingsStore };
  }

  it('off: the switch is written first, then the same stop as Stop all runs; the answer says what it stopped', async () => {
    await task('t-work', LEAD);
    await task('t-ask', TRIAGE, 'input_required');
    const s = settingsStore(true);
    const seenEnabled: boolean[] = [];
    const stopWorker = vi.fn(async () => {
      seenEnabled.push(s.store.get().enabled);
      return 1;
    });
    const r = ports({ stopWorker });
    const set = factorySettingsSetHandler(() => win, s.handle, () => r.p);
    const res = await set(ok, { enabled: false });
    expect(res).toMatchObject({ enabled: false, stoppedWork: { workers: 2, tasks: 2, ok: true } });
    expect(seenEnabled).toEqual([false, false]);
    expect(r.runtime.interrupt).toHaveBeenCalledWith(LEAD);
    for (const id of ['t-work', 't-ask']) expect(ledger.get(id)).toMatchObject({ status: 'cancelled', summary: STOPPED_BY_OWNER });
    // Nothing to stop, or a change that is not a switch-off: no stoppedWork.
    expect(await set(ok, { enabled: false })).not.toHaveProperty('stoppedWork');
    expect(stopWorker).toHaveBeenCalledTimes(2);
  });

  // #2388: the toast of a partial switch-off says why a pane was left running.
  it('off: a pane left running (its identity unknown) is named in the answer', async () => {
    await task('t-unknown', LEAD);
    const s = settingsStore(true);
    const r = ports({ stopWorker: vi.fn(async (): Promise<number> => { throw new Error(UNKNOWN_ROOT_REFUSAL); }) });
    const res = await factorySettingsSetHandler(() => win, s.handle, () => r.p)(ok, { enabled: false });
    expect(res).toMatchObject({ enabled: false, stoppedWork: { ok: false, tasks: 1, message: `Some work could not be stopped: ${UNKNOWN_ROOT_REFUSAL}.` } });
  });

  it('off then on at once: cancelled tasks stay cancelled, the stopped wake stays refused, on stops nothing, and work started after on runs', async () => {
    await task('t-work', LEAD);
    await task('t-gated', LEAD, 'review_requested');
    const s = settingsStore(true);
    // A slow worker stop: the switch-on and new work land while the stop runs.
    const r = ports({ stopWorker: vi.fn(async () => { await deliberateSleep(20, 'stub latency: a slow worker stop'); return 1; }) });
    const set = factorySettingsSetHandler(() => win, s.handle, () => r.p);
    const offing = set(ok, { enabled: false });
    const onRes = await set(ok, { enabled: true });
    await task('t-new', LEAD);
    const offRes = await offing;
    expect(ledger.get('t-new')?.status).toBe('working');
    // The switch-off is carried out although the switch-on landed while it ran.
    expect(offRes).toMatchObject({ stoppedWork: { tasks: 2, ok: true } });
    expect(onRes).toMatchObject({ enabled: true });
    expect(onRes).not.toHaveProperty('stoppedWork');
    expect(s.store.get().enabled).toBe(true);
    for (const id of ['t-work', 't-gated']) expect(ledger.get(id)).toMatchObject({ status: 'cancelled', summary: STOPPED_BY_OWNER });
    expect(isWakeStoppedByOwner(`w-${LEAD}`)).toBe(true);
    // A cancelled task cannot be moved back to work.
    const row = ledger.get('t-work') as LedgerEntry;
    expect((await ledger.update({ id: 't-work', status: 'working', actor: { kind: 'brain', workspaceId: 'ws-1' }, expectedRev: row.rev })).ok).toBe(false);
    // On again stops nothing more.
    expect(vi.mocked(r.p.stopWorker)).toHaveBeenCalledTimes(2);
  });

  it('a gate an earlier stop could not cancel is cancelled by the next stop', async () => {
    await task('t-gated', LEAD, 'review_requested');
    let cancellable = false;
    let running = true;
    const gates = { isRunning: () => running, cancel: () => { if (cancellable) running = false; return cancellable; } };
    const r = ports({ gates: () => gates });
    expect(await stopFactoryWork(r.p)).toMatchObject({ ok: false, code: 'partial', gatesCancelled: 0 });
    cancellable = true;
    expect(await stopFactoryWork(r.p)).toMatchObject({ ok: true, gatesCancelled: 1 });
    expect(running).toBe(false);
  });
});

describe('stopFactoryTask (the Bots page Stop worker)', () => {
  it('cancels only that task as "stopped by owner", stops only its worker and gate, and leaves the bot turn, other tasks and routines alone', async () => {
    await task('t-gated', LEAD, 'review_requested');
    await task('t-other', LEAD);
    await task('t-triage', TRIAGE);
    const pauseRoutines = vi.fn(() => 0);
    const stopResumed = vi.fn(async () => 0);
    const r = ports({ pauseRoutines, stopResumed });
    expect(await stopFactoryTask(r.p, 't-gated')).toEqual({ ok: true, botsInterrupted: 0, workersStopped: 1, tasksCancelled: 1, gatesCancelled: 1 });
    expect(ledger.get('t-gated')).toMatchObject({ status: 'cancelled', summary: STOPPED_BY_OWNER, updatedBy: { kind: 'system' } });
    expect(ledger.get('t-other')?.status).toBe('working');
    expect(ledger.get('t-triage')?.status).toBe('working');
    // Its worker's processes only, the full stop (not the leftover-agent re-stop).
    expect(r.stopWorker).toHaveBeenCalledTimes(1);
    expect(r.stopWorker.mock.calls[0][0].id).toBe('t-gated');
    expect(r.stopWorker.mock.calls[0]).toHaveLength(1);
    expect(r.gates.cancel).toHaveBeenCalledWith('t-gated');
    // The bot keeps its turn and may launch new work at once.
    expect(r.runtime.interrupt).not.toHaveBeenCalled();
    expect(isWakeStoppedByOwner(`w-${LEAD}`)).toBe(false);
    expect(__lateStopCountForTesting()).toBe(0);
    expect(pauseRoutines).not.toHaveBeenCalled();
    expect(stopResumed).not.toHaveBeenCalled();
  });

  it('Stop worker and the bot-wide stop leave the same mark, which keeps the task folder (isStoppedByOwnerRow)', async () => {
    await task('t-one', LEAD);
    await task('t-all', TRIAGE);
    await task('t-done', LEAD, 'completed');
    await task('t-failed', LEAD, 'failed');
    const r = ports();
    await stopFactoryTask(r.p, 't-one');
    await stopFactoryWork(r.p, { botId: TRIAGE });
    expect(isStoppedByOwnerRow(ledger.get('t-one') as LedgerEntry)).toBe(true);
    expect(isStoppedByOwnerRow(ledger.get('t-all') as LedgerEntry)).toBe(true);
    // An end the owner did not stop is not.
    expect(isStoppedByOwnerRow(ledger.get('t-done') as LedgerEntry)).toBe(false);
    expect(isStoppedByOwnerRow(ledger.get('t-failed') as LedgerEntry)).toBe(false);
    const row = ledger.get('t-one') as LedgerEntry;
    expect(isStoppedByOwnerRow({ ...row, updatedBy: { kind: 'brain', workspaceId: 'ws-1' } })).toBe(false);
    expect(isStoppedByOwnerRow({ ...row, dispatch: { origin: { kind: 'pane' }, preset: 'default' } })).toBe(false);
  });

  it('asks for a liveness read that starts after the worker stopped, never one from before it', async () => {
    // The cancel tells the window before the worker is stopped, and the
    // read that look starts can see the worker still running.
    await task('t-read', LEAD);
    await task('t-none', LEAD);
    const sinces: Array<number | undefined> = [];
    setSlotLivenessRefresh(async (since) => { sinces.push(since); });
    try {
      let stoppedAt = 0;
      const r = ports({ stopWorker: vi.fn(async (entry: LedgerEntry) => {
        stoppedAt = Date.now();
        return entry.id === 't-read' ? 1 : 0;
      }) });
      await stopFactoryTask(r.p, 't-read');
      await Promise.resolve();
      expect(sinces).toHaveLength(1);
      expect(sinces[0]).toBeGreaterThanOrEqual(stoppedAt);
      // Nothing stopped: no read asked for.
      await stopFactoryTask(r.p, 't-none');
      await Promise.resolve();
      expect(sinces).toHaveLength(1);
    } finally {
      setSlotLivenessRefresh(null);
    }
  });

  it('wakes no bot, as the bot-wide stop does', async () => {
    await task('t-stop', LEAD);
    const enqueue = vi.fn();
    const off = installBotFanoutWake({ enqueue, onWorkerEnded: vi.fn() }, ledger);
    await stopFactoryTask(ports().p, 't-stop');
    expect(ledger.get('t-stop')?.status).toBe('cancelled');
    expect(enqueue).not.toHaveBeenCalled();
    off();
  });

  it('a task that already ended stops nothing; an unknown id or a task no bot started is not found', async () => {
    await task('t-done', LEAD, 'completed');
    await task('t-human', null);
    const r = ports();
    expect(await stopFactoryTask(r.p, 't-done')).toEqual({ ok: true, botsInterrupted: 0, workersStopped: 0, tasksCancelled: 0, gatesCancelled: 0 });
    expect(await stopFactoryTask(r.p, 't-nope')).toMatchObject({ ok: false, code: 'not_found' });
    expect(await stopFactoryTask(r.p, 't-human')).toMatchObject({ ok: false, code: 'not_found' });
    expect(ledger.get('t-human')?.status).toBe('working');
    expect(r.stopWorker).not.toHaveBeenCalled();
  });

  it('a worker that could not be stopped makes it partial; the task is cancelled all the same, and stopping again stops the agent that outlived it', async () => {
    await task('t-work', LEAD);
    const r = ports();
    r.stopWorker.mockRejectedValueOnce(new Error('daemon gone'));
    expect(await stopFactoryTask(r.p, 't-work')).toMatchObject({ ok: false, code: 'partial', workersStopped: 0, tasksCancelled: 1 });
    expect(ledger.get('t-work')?.status).toBe('cancelled');
    // The retry: the row is already cancelled; the leftover agent is stopped (panes kept).
    expect(await stopFactoryTask(r.p, 't-work')).toEqual({ ok: true, botsInterrupted: 0, workersStopped: 1, tasksCancelled: 0, gatesCancelled: 0 });
    expect(r.stopWorker).toHaveBeenCalledTimes(2);
    expect(r.stopWorker.mock.calls[1][0].id).toBe('t-work');
    expect(r.stopWorker.mock.calls[1]).toEqual([expect.objectContaining({ id: 't-work' }), { agentsOnly: true }]);
    // A third stop finds nothing left and says so.
    expect(await stopFactoryTask(r.p, 't-work')).toEqual({ ok: true, botsInterrupted: 0, workersStopped: 0, tasksCancelled: 0, gatesCancelled: 0 });
  });

  it('a task the bot-wide stop cancelled can be stopped again by its own Stop worker; one that ended otherwise is not reached', async () => {
    await task('t-work', LEAD);
    await task('t-gave-up', LEAD, 'failed');
    const r = ports();
    r.stopWorker.mockRejectedValueOnce(new Error('daemon gone'));
    expect(await stopFactoryWork(r.p, { botId: LEAD })).toMatchObject({ ok: false, code: 'partial' });
    expect(await stopFactoryTask(r.p, 't-work')).toMatchObject({ ok: true, workersStopped: 1 });
    expect(await stopFactoryTask(r.p, 't-gave-up')).toEqual({ ok: true, botsInterrupted: 0, workersStopped: 0, tasksCancelled: 0, gatesCancelled: 0 });
    expect(r.stopWorker.mock.calls.map((c) => c[0].id)).not.toContain('t-gave-up');
  });

  it('stops the task\'s resumed worker (a task that reopened after a resume) and counts the worker once', async () => {
    await task('t-work', LEAD);
    const stopResumedTask = vi.fn(async (id: string) => ({ stopped: id === 't-work' ? 1 : 0, failed: 0, taskIds: id === 't-work' ? [id] : [] }));
    const r = ports({ stopResumedTask });
    expect(await stopFactoryTask(r.p, 't-work')).toEqual({ ok: true, botsInterrupted: 0, workersStopped: 1, tasksCancelled: 1, gatesCancelled: 0 });
    expect(stopResumedTask).toHaveBeenCalledWith('t-work');
    expect(stopResumedTask).toHaveBeenCalledTimes(1);
    // One the resumed-worker stop could not stop makes it partial.
    await task('t-two', LEAD);
    const failing = ports({ stopResumedTask: vi.fn(async () => ({ stopped: 0, failed: 1, taskIds: [] })) });
    expect(await stopFactoryTask(failing.p, 't-two')).toMatchObject({ ok: false, code: 'partial', tasksCancelled: 1 });
  });

  it('the IPC answers only the main window and needs a task id', async () => {
    const mainFrame = { id: 'top' };
    const webContents = { mainFrame };
    const win = { isDestroyed: () => false, webContents } as unknown as Electron.BrowserWindow;
    const id = 'wtask-one-00000001';
    await task(id, LEAD);
    const r = ports();
    const stopTask = factoryStopHandler(() => win, 'task', () => r.p);
    const ok = { sender: webContents, senderFrame: mainFrame };
    expect(await stopTask({ sender: {}, senderFrame: mainFrame }, { taskId: id })).toMatchObject({ ok: false, code: 'operator_only' });
    expect(await stopTask(ok, {})).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(await stopTask(ok, { taskId: '../x' })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(await factoryStopHandler(() => win, 'task', () => null)(ok, { taskId: id })).toMatchObject({ ok: false, code: 'not_started' });
    expect(ledger.get(id)?.status).toBe('working');
    expect(await stopTask(ok, { taskId: id })).toEqual({ ok: true, botsInterrupted: 0, workersStopped: 1, tasksCancelled: 1, gatesCancelled: 0 });
    expect(ledger.get(id)?.status).toBe('cancelled');
    expect(r.runtime.interrupt).not.toHaveBeenCalled();
  });
});
