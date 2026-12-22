import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskLedger } from '../../../daemon/ledger/TaskLedger';
import {
  fanoutCallerTaskClosed,
  BOT_TASK_WAKE_RECOVER_MS,
  installBotFanoutWake,
  installFanoutCallerLedgerNotify,
  notifyFanoutCaller,
  shouldNotifyCaller,
  type FanoutCallerEvent,
  notifyOrphanedTasks,
} from '../fanoutCallerNotify';
import type { FanoutOrigin } from '../../../shared/fanoutOrigin';
import { WORKER_IDLE_SUMMARY, WORKER_PROMPT_SUMMARY, workerSignedOutSummary, workerUsageLimitSummary } from '../fanoutWorkerWatch';
import { remoteReplyWaitText } from '../../worktask/remoteFanout';
import { buildFanoutCallerNudge, isFanoutCallerNudge, moreSevereKind } from '../../../shared/fanoutCallerNudge';
import { isCallerNudge } from '../../../shared/prOwnerNudge';

const PANE: FanoutOrigin = { kind: 'pane', paneId: 'pane-a', surfaceId: 'surf-a', label: 'w1 · caller' };

function run(
  stamps: Record<string, { owner: string; origin?: FanoutOrigin }>,
  kind = 'agent.stop',
  windowUp = true,
): { sent: FanoutCallerEvent[]; ok: boolean } {
  const sent: FanoutCallerEvent[] = [];
  const ok = notifyFanoutCaller('ws-parent', 'ws-task', 'wtask-1', kind, 7, {
    lineageOf: (ws) => stamps[ws],
    send: (ev) => {
      if (!windowUp) return false;
      sent.push(ev);
      return true;
    },
  });
  return { sent, ok };
}

const STAMPED = { 'ws-task': { owner: 'ws-parent', origin: PANE } };

describe('notifyFanoutCaller for a task another PC runs', () => {
  const REMOTE_WS = 'remote:sp-0f6c1d2e-3a4b-4c5d-8e9f-000000000001';
  const call = (origin: { owner: string; paneId: string } | undefined, stamps: Record<string, { owner: string; origin?: FanoutOrigin }> = {}) => {
    const sent: FanoutCallerEvent[] = [];
    const ok = notifyFanoutCaller('ws-parent', REMOTE_WS, 'wtask-r1', 'ledger.failed', 3, {
      lineageOf: (ws) => stamps[ws],
      remoteOriginOf: () => origin,
      send: (ev) => { sent.push(ev); return true; },
    });
    return { ok, sent };
  };

  it('is addressed to the pane on its row, with no lineage stamp', () => {
    const { ok, sent } = call({ owner: 'ws-parent', paneId: 'pane-a' });
    expect(ok).toBe(true);
    expect(sent).toEqual([{ ownerWorkspaceId: 'ws-parent', taskWorkspaceId: REMOTE_WS, taskId: 'wtask-r1', kind: 'ledger.failed', seq: 3, origin: { paneId: 'pane-a' } }]);
  });

  it('sends nothing for another owner, a row without its pane, or a nested owner', () => {
    expect(call({ owner: 'ws-other', paneId: 'pane-a' }).sent).toEqual([]);
    expect(call(undefined).sent).toEqual([]);
    expect(call({ owner: 'ws-parent', paneId: 'pane-a' }, { 'ws-parent': { owner: 'ws-grand' } }).sent).toEqual([]);
  });
});

describe('notifyFanoutCaller', () => {
  it('sends the pane origin ids and the task pointer only', () => {
    const { sent, ok } = run(STAMPED);
    expect(ok).toBe(true);
    expect(sent).toEqual([
      {
        ownerWorkspaceId: 'ws-parent',
        taskWorkspaceId: 'ws-task',
        taskId: 'wtask-1',
        kind: 'agent.stop',
        seq: 7,
        origin: { paneId: 'pane-a', surfaceId: 'surf-a' },
      },
    ]);
  });

  it('includes stop_failure and the ledger moves, not a worker awaiting input', () => {
    for (const kind of ['agent.stop_failure', 'ledger.failed', 'ledger.review_requested']) {
      expect(run(STAMPED, kind).sent).toHaveLength(1);
    }
    expect(run(STAMPED, 'agent.awaiting_input').sent).toHaveLength(0);
  });

  it('sends nothing without a pane origin, when the stamp names another owner, or to a nested owner', () => {
    expect(run({}).sent).toHaveLength(0);
    expect(run({ 'ws-task': { owner: 'ws-parent' } }).sent).toHaveLength(0);
    expect(run({ 'ws-task': { owner: 'ws-parent', origin: { kind: 'gui' } } }).sent).toHaveLength(0);
    expect(run({ 'ws-task': { owner: 'ws-parent', origin: { kind: 'orchestrator' } } }).sent).toHaveLength(0);
    expect(run({ 'ws-task': { owner: 'ws-other', origin: PANE } }).sent).toHaveLength(0);
    expect(run({ ...STAMPED, 'ws-parent': { owner: 'ws-root', origin: PANE } }).sent).toHaveLength(0);
  });

  it('reports false with no window (headless) and never throws', () => {
    expect(run(STAMPED, 'agent.stop', false).ok).toBe(false);
    expect(
      notifyFanoutCaller('ws-parent', 'ws-task', 'wtask-1', 'agent.stop', 1, {
        lineageOf: () => { throw new Error('torn'); },
        send: () => true,
      }),
    ).toBe(false);
  });
});

describe('shouldNotifyCaller', () => {
  it('only a first report of an agent turn end nudges', () => {
    expect(shouldNotifyCaller({ source: 'hook', decision: 'emit' })).toBe(true);
    expect(shouldNotifyCaller({ source: 'detector', decision: 'emit' })).toBe(true);
    expect(shouldNotifyCaller({ source: 'hook', decision: 'dedup' })).toBe(false);
    expect(shouldNotifyCaller({ source: 'osc133', decision: 'emit' })).toBe(false);
    expect(shouldNotifyCaller({ source: 'hook', decision: 'internal' })).toBe(false);
  });
});

describe('installFanoutCallerLedgerNotify', () => {
  let dir: string;
  let ledger: TaskLedger;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-caller-ledger-'));
    ledger = new TaskLedger({ dir });
    await ledger.register({ id: 'wtask-1', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-parent', title: 'lane' });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('tells the caller when a worker records failed or review_requested, with the rev as seq', async () => {
    const calls: unknown[][] = [];
    installFanoutCallerLedgerNotify(() => false, (...a) => { calls.push(a); }, ledger);
    await ledger.update({ id: 'wtask-1', status: 'review_requested', actor: { kind: 'worker', workspaceId: 'ws-task' }, expectedRev: 1 });
    await ledger.update({ id: 'wtask-1', status: 'failed', actor: { kind: 'worker', workspaceId: 'ws-task' }, expectedRev: 2 });
    expect(calls).toEqual([
      ['ws-parent', 'ws-task', 'wtask-1', 'ledger.review_requested', 2],
      ['ws-parent', 'ws-task', 'wtask-1', 'ledger.failed', 3],
    ]);
  });

  it('stays quiet for other actors, other statuses, and an owner with a brain', async () => {
    const calls: unknown[][] = [];
    let brain = false;
    installFanoutCallerLedgerNotify(() => brain, (...a) => { calls.push(a); }, ledger);
    await ledger.update({ id: 'wtask-1', status: 'input_required', actor: { kind: 'worker', workspaceId: 'ws-task' }, expectedRev: 1 });
    brain = true;
    await ledger.update({ id: 'wtask-1', status: 'review_requested', actor: { kind: 'worker', workspaceId: 'ws-task' }, expectedRev: 2 });
    brain = false;
    await ledger.update({ id: 'wtask-1', status: 'failed', actor: { kind: 'brain', workspaceId: 'ws-parent' }, expectedRev: 3 });
    expect(calls).toEqual([]);
  });

  it('tells the caller when wmux itself moves the row to input_required (#1919: the agent never started)', async () => {
    const calls: unknown[][] = [];
    installFanoutCallerLedgerNotify(() => false, (...a) => { calls.push(a); }, ledger);
    await ledger.update({
      id: 'wtask-1',
      status: 'input_required',
      actor: { kind: 'system', workspaceId: 'ws-parent' },
      expectedRev: 1,
      summary: 'launch failed',
    });
    // A system move to anything else is not a caller event.
    await ledger.update({ id: 'wtask-1', status: 'working', actor: { kind: 'system', workspaceId: 'ws-parent' }, expectedRev: 2 });
    expect(calls).toEqual([['ws-parent', 'ws-task', 'wtask-1', 'ledger.input_required', 2]]);
  });

  it.each([WORKER_IDLE_SUMMARY, workerSignedOutSummary('claude'), workerUsageLimitSummary('codex')])('stays quiet for a flag that repeats the worker\'s last turn end: %s', async (summary) => {
    const calls: unknown[][] = [];
    installFanoutCallerLedgerNotify(() => false, (...a) => { calls.push(a); }, ledger);
    await ledger.update({ id: 'wtask-1', status: 'input_required', actor: { kind: 'system', workspaceId: 'ws-parent' }, expectedRev: 1, summary });
    expect(ledger.get('wtask-1')?.status).toBe('input_required');
    expect(calls).toEqual([]);
  });

  it('tells the idle flag of a worker waiting on a prompt: no Stop told the caller of that turn', async () => {
    const calls: unknown[][] = [];
    installFanoutCallerLedgerNotify(() => false, (...a) => { calls.push(a); }, ledger);
    await ledger.update({ id: 'wtask-1', status: 'input_required', actor: { kind: 'system', workspaceId: 'ws-parent' }, expectedRev: 1, summary: WORKER_PROMPT_SUMMARY });
    expect(calls).toEqual([['ws-parent', 'ws-task', 'wtask-1', 'ledger.input_required', 2]]);
  });
});

describe('installFanoutCallerLedgerNotify for a task another PC runs', () => {
  const SPAWN = 'sp-0f6c1d2e-3a4b-4c5d-8e9f-000000000001';
  let dir: string;
  let ledger: TaskLedger;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-caller-ledger-remote-'));
    ledger = new TaskLedger({ dir });
    const remote = { hostId: '0f1e2d3c-4b5a-4968-8776-655443322110', pc: 'box', spawnId: SPAWN, root: 'repo', state: 'started' as const, from: { paneId: 'pane-a' } };
    await ledger.register({ id: 'wtask-r1', taskWorkspaceId: `remote:${SPAWN}`, ownerWorkspaceId: 'ws-parent', title: 'remote', remote });
    await ledger.register({ id: 'wtask-r2', taskWorkspaceId: `remote:${SPAWN.replace(/1$/, '2')}`, ownerWorkspaceId: 'ws-parent', title: 'remote', remote: { ...remote, spawnId: SPAWN.replace(/1$/, '2') } });
    await ledger.register({ id: 'wtask-1', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-parent', title: 'lane' });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('tells its failure as wmux records it; not its report, and not a local system failure', async () => {
    const calls: unknown[][] = [];
    installFanoutCallerLedgerNotify(() => false, (...a) => { calls.push(a); }, ledger);
    const sys = { kind: 'system' as const, workspaceId: 'main' };
    await ledger.update({ id: 'wtask-r1', status: 'failed', actor: sys, expectedRev: 1, summary: 'the agent on box is gone' });
    await ledger.update({ id: 'wtask-r2', status: 'review_requested', actor: sys, expectedRev: 1 });
    await ledger.update({ id: 'wtask-1', status: 'failed', actor: sys, expectedRev: 1 });
    expect(calls).toEqual([['ws-parent', `remote:${SPAWN}`, 'wtask-r1', 'ledger.failed', 2]]);
  });

  it('does not tell a turn end of its agent (its reply reached the pane); tells a question on that PC\'s screen', async () => {
    const calls: unknown[][] = [];
    installFanoutCallerLedgerNotify(() => false, (...a) => { calls.push(a); }, ledger);
    const sys = { kind: 'system' as const, workspaceId: 'main' };
    const started = await ledger.updateRemote('wtask-r1', { a2aTaskId: 'rt-1' });
    await ledger.update({ id: 'wtask-r1', status: 'input_required', actor: sys, expectedRev: started!.rev, summary: remoteReplyWaitText(started!.remote!) });
    expect(ledger.get('wtask-r1')?.status).toBe('input_required');
    // As remoteFanout's waitFor does: the waiting record first, then the move.
    await ledger.updateRemote('wtask-r2', { waiting: { on: 'question', since: new Date().toISOString(), question: 'permission' } });
    await ledger.update({ id: 'wtask-r2', status: 'input_required', actor: sys, expectedRev: ledger.get('wtask-r2')!.rev, summary: 'a question' });
    expect(calls).toEqual([['ws-parent', `remote:${SPAWN.replace(/1$/, '2')}`, 'wtask-r2', 'ledger.input_required', ledger.get('wtask-r2')!.rev]]);
  });

  it('tells an agent there that stopped with no reply: nothing reached the pane', async () => {
    const calls: unknown[][] = [];
    installFanoutCallerLedgerNotify(() => false, (...a) => { calls.push(a); }, ledger);
    const started = await ledger.updateRemote('wtask-r1', { a2aTaskId: 'rt-1' });
    await ledger.update({ id: 'wtask-r1', status: 'input_required', actor: { kind: 'system', workspaceId: 'main' }, expectedRev: started!.rev, summary: 'the agent on box stopped without a reply; send it a follow-up on A2A task rt-1' });
    expect(calls).toEqual([['ws-parent', `remote:${SPAWN}`, 'wtask-r1', 'ledger.input_required', ledger.get('wtask-r1')!.rev]]);
  });

  it('does not tell a request refused while fanout_start ran (its row is still `sent`): that call\'s reply said so', async () => {
    const spawnId = SPAWN.replace(/1$/, '3');
    const remote = { hostId: '0f1e2d3c-4b5a-4968-8776-655443322110', pc: 'box', spawnId, root: 'repo', state: 'sent' as const, from: { paneId: 'pane-a' } };
    await ledger.register({ id: 'wtask-r3', taskWorkspaceId: `remote:${spawnId}`, ownerWorkspaceId: 'ws-parent', title: 'remote', remote });
    const calls: unknown[][] = [];
    installFanoutCallerLedgerNotify(() => false, (...a) => { calls.push(a); }, ledger);
    await ledger.update({ id: 'wtask-r3', status: 'failed', actor: { kind: 'system', workspaceId: 'main' }, expectedRev: 1, summary: 'refused' });
    expect(calls).toEqual([]);
  });
});

describe('the input_required kind (#1919)', () => {
  it('is a caller kind whose nudge line passes the shared validators', () => {
    expect(run(STAMPED, 'ledger.input_required').sent).toHaveLength(1);
    const line = buildFanoutCallerNudge([{ taskId: 'wtask-muyap1aa-evshoujp', kind: 'ledger.input_required' }]);
    expect(line).toBe('[wmux] fan-out task evshoujp needs input — channel_mission_list');
    expect(isFanoutCallerNudge(line)).toBe(true);
    expect(isCallerNudge(line)).toBe(true);
    // Ranked between a hard failure and a review request.
    expect(moreSevereKind('ledger.input_required', 'ledger.review_requested')).toBe('ledger.input_required');
    expect(moreSevereKind('ledger.input_required', 'ledger.failed')).toBe('ledger.failed');
  });
});

describe('installBotFanoutWake recovery at install (review fixes, PR #2164)', () => {
  let dir: string;
  let now = 10 * BOT_TASK_WAKE_RECOVER_MS;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-bot-wake-recover-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function botTask(ledger: TaskLedger, id: string, to: 'failed' | 'input_required' | 'working' | 'stopped'): Promise<void> {
    await ledger.register({ id, taskWorkspaceId: `${id}-ws`, ownerWorkspaceId: 'ws-1', title: id, dispatch: { origin: { kind: 'bot', botId: 'bot-0000000a' }, preset: 'default' } });
    if (to === 'working') return;
    const rev = ledger.get(id)?.rev ?? 0;
    const r = to === 'stopped'
      ? await ledger.update({ id, status: 'cancelled', actor: { kind: 'system', workspaceId: 'ws-daemon' }, expectedRev: rev, summary: 'stopped by owner' })
      : await ledger.update({ id, status: to, actor: { kind: 'worker', workspaceId: `${id}-ws` }, expectedRev: rev });
    if (!r.ok) throw new Error(r.message);
  }

  it('wakes the bot again for a recent move whose wake may have been lost, never for an old one, an open task or the owner\'s stop', async () => {
    const ledger = new TaskLedger({ dir, now: () => now });
    await botTask(ledger, 'wtask-old', 'failed');
    now += BOT_TASK_WAKE_RECOVER_MS + 1;
    await botTask(ledger, 'wtask-new', 'failed');
    await botTask(ledger, 'wtask-ask', 'input_required');
    await botTask(ledger, 'wtask-run', 'working');
    await botTask(ledger, 'wtask-stop', 'stopped');
    const enqueue = vi.fn();
    const off = installBotFanoutWake({ enqueue, now: () => now }, ledger);
    const ids = enqueue.mock.calls.map((c) => c[0].reason.factIds[0]).sort();
    expect(ids).toEqual([`task.failed:wtask-new@${ledger.get('wtask-new')?.rev}`, `task.input_required:wtask-ask@${ledger.get('wtask-ask')?.rev}`].sort());
    off();
  });
});

describe('installBotFanoutWake recovery and the queue (review fixes, second pass)', () => {
  it('never offers again a wake the queue already holds', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-bot-wake-known-'));
    try {
      const ledger = new TaskLedger({ dir });
      await ledger.register({ id: 'wtask-k', taskWorkspaceId: 'wtask-k-ws', ownerWorkspaceId: 'ws-1', title: 'k', dispatch: { origin: { kind: 'bot', botId: 'bot-0000000a' }, preset: 'default' } });
      const r = await ledger.update({ id: 'wtask-k', status: 'failed', actor: { kind: 'worker', workspaceId: 'wtask-k-ws' }, expectedRev: ledger.get('wtask-k')?.rev ?? 0 });
      if (!r.ok) throw new Error(r.message);
      const enqueue = vi.fn();
      const wakeKnown = vi.fn(() => true);
      installBotFanoutWake({ enqueue, wakeKnown }, ledger)();
      expect(wakeKnown).toHaveBeenCalledWith('bot-0000000a', `task.failed:wtask-k@${ledger.get('wtask-k')?.rev}`);
      expect(enqueue).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('bot worker accounting and owner wake isolation', () => {
  it('still wakes a failed worker’s owner when accounting throws; retry gets its own wake', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-bot-accounting-'));
    const ledger = new TaskLedger({ dir });
    const enqueue = vi.fn();
    const onWorkerEnded = vi.fn(() => { throw new Error('worker hours unavailable'); });
    const off = installBotFanoutWake({ enqueue, onWorkerEnded }, ledger);
    try {
      await ledger.register({ id: 'task-a', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-owner', title: 'retryable task', dispatch: { origin: { kind: 'bot', botId: 'bot-0000000a' }, preset: 'default' } });
      const update = async (status: string, kind: 'worker' | 'brain', workspaceId: string) => {
        const result = await ledger.update({ id: 'task-a', status, actor: { kind, workspaceId }, expectedRev: ledger.get('task-a')?.rev ?? 0 });
        expect(result.ok).toBe(true);
      };
      await update('failed', 'worker', 'ws-task');
      expect(enqueue).toHaveBeenCalledTimes(1);
      await update('working', 'brain', 'ws-owner');
      await update('failed', 'worker', 'ws-task');
      expect(onWorkerEnded).toHaveBeenCalledTimes(2);
      expect(enqueue.mock.calls.map(([input]) => input.reason.factIds)).toEqual([
        ['task.failed:task-a@2'], ['task.failed:task-a@4'],
      ]);
    } finally {
      off();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('notifyFanoutCaller — a nested task reaches its nearest live ancestor', () => {
  // root ← mid (asked from pane-r in ws-root) ← child (asked from pane-m in ws-mid)
  const PANE_R: FanoutOrigin = { kind: 'pane', paneId: 'pane-r', surfaceId: 'surf-r' };
  const PANE_M: FanoutOrigin = { kind: 'pane', paneId: 'pane-m' };
  const TREE: Record<string, { owner: string; origin?: FanoutOrigin }> = {
    'ws-mid': { owner: 'ws-root', origin: PANE_R },
    'ws-child': { owner: 'ws-mid', origin: PANE_M },
  };
  const nested = (open: string[] | null, stamps = TREE) => {
    const sent: FanoutCallerEvent[] = [];
    const ok = notifyFanoutCaller('ws-mid', 'ws-child', 'wtask-c', 'agent.stop', 4, {
      lineageOf: (ws) => stamps[ws],
      isWorkspaceOpen: (ws) => (open === null ? null : open.includes(ws)),
      nestedRouting: () => true,
      send: (ev) => { sent.push(ev); return true; },
    });
    return { ok, sent };
  };

  it('while fan-out tasks are held to one level, a nested task\'s events are not routed (as before)', () => {
    const sent: FanoutCallerEvent[] = [];
    const ok = notifyFanoutCaller('ws-mid', 'ws-child', 'wtask-c', 'agent.stop', 4, {
      lineageOf: (ws) => TREE[ws],
      isWorkspaceOpen: () => true,
      send: (ev) => { sent.push(ev); return true; },
    });
    expect(ok).toBe(false);
    expect(sent).toEqual([]);
  });

  it('the grandchild\'s turn end reaches the parent pane while the parent is open', () => {
    const { ok, sent } = nested(['ws-root', 'ws-mid']);
    expect(ok).toBe(true);
    expect(sent).toEqual([{ ownerWorkspaceId: 'ws-mid', taskWorkspaceId: 'ws-child', taskId: 'wtask-c', kind: 'agent.stop', seq: 4, origin: { paneId: 'pane-m' } }]);
  });

  it('with the parent closed, it reaches the pane in the root that started the parent', () => {
    const { ok, sent } = nested(['ws-root']);
    expect(ok).toBe(true);
    expect(sent).toEqual([{ ownerWorkspaceId: 'ws-root', taskWorkspaceId: 'ws-child', taskId: 'wtask-c', kind: 'agent.stop', seq: 4, origin: { paneId: 'pane-r', surfaceId: 'surf-r' } }]);
  });

  it('sends nothing when the open workspaces are unknown, the parent\'s origin is not a pane, or the chain loops', () => {
    expect(nested(null).sent).toEqual([]);
    expect(nested([], { ...TREE, 'ws-mid': { owner: 'ws-root', origin: { kind: 'gui' } } }).sent).toEqual([]);
    expect(nested([], { ...TREE, 'ws-mid': { owner: 'ws-child', origin: PANE_R } }).sent).toEqual([]);
  });

  it('stops at a workspace another PC started', () => {
    expect(nested([], { ...TREE, 'ws-mid': { owner: 'remote-spawn:0f6c1d2e-3a4b-4c5d-8e9f-000000000001' } }).sent).toEqual([]);
  });

  it('a task of a root owner is the same single notify as before, whatever is open', () => {
    const sent: FanoutCallerEvent[] = [];
    const isWorkspaceOpen = vi.fn(() => false);
    const ok = notifyFanoutCaller('ws-parent', 'ws-task', 'wtask-1', 'agent.stop', 7, {
      lineageOf: (ws) => STAMPED[ws as keyof typeof STAMPED],
      isWorkspaceOpen,
      send: (ev) => { sent.push(ev); return true; },
    });
    expect(ok).toBe(true);
    expect(sent).toEqual([{ ownerWorkspaceId: 'ws-parent', taskWorkspaceId: 'ws-task', taskId: 'wtask-1', kind: 'agent.stop', seq: 7, origin: { paneId: 'pane-a', surfaceId: 'surf-a' } }]);
    expect(isWorkspaceOpen).not.toHaveBeenCalled();
  });
});

describe('fanoutCallerTaskClosed — a nudge routed up a tree is still for an open task', () => {
  const row = (over: Record<string, unknown> = {}) => ({ ownerWorkspaceId: 'ws-mid', status: 'in_progress', ...over }) as never;
  it('open for its own owner, closed for anyone else at depth 1 (as before)', () => {
    expect(fanoutCallerTaskClosed(row(), 'ws-mid')).toBe(false);
    expect(fanoutCallerTaskClosed(row(), 'ws-root')).toBe(true);
    expect(fanoutCallerTaskClosed(undefined, 'ws-mid')).toBe(true);
    expect(fanoutCallerTaskClosed(row({ status: 'completed' }), 'ws-mid')).toBe(true);
    expect(fanoutCallerTaskClosed(row({ status: 'cancelled' }), 'ws-mid')).toBe(true);
  });
  it('open for a recorded ancestor of a nested task, the root a closed parent hands it to', () => {
    const nested = row({ dispatch: { ancestors: ['ws-root', 'ws-mid'] } });
    expect(fanoutCallerTaskClosed(nested, 'ws-root')).toBe(false);
    expect(fanoutCallerTaskClosed(nested, 'ws-other')).toBe(true);
    expect(fanoutCallerTaskClosed(row({ status: 'completed', dispatch: { ancestors: ['ws-root'] } }), 'ws-root')).toBe(true);
  });
});

describe('notifyOrphanedTasks (#3021)', () => {
  it('tells only the closed task\'s own open tasks, up to the nearest open workspace', () => {
    const sent: Array<{ ownerWorkspaceId: string; taskId: string; kind: string }> = [];
    // ws-root started A (ws-a, now closed); A started B (ws-b); B started C.
    const stamps: Record<string, { owner: string; origin: FanoutOrigin }> = {
      'ws-a': { owner: 'ws-root', origin: { kind: 'pane', paneId: 'p-root' } as FanoutOrigin },
      'ws-b': { owner: 'ws-a', origin: { kind: 'pane', paneId: 'p-a' } as FanoutOrigin },
      'ws-c': { owner: 'ws-b', origin: { kind: 'pane', paneId: 'p-b' } as FanoutOrigin },
    };
    const told = notifyOrphanedTasks('ws-a', [
      { task: { id: 'wtask-c' }, ownerWorkspaceId: 'ws-b', taskWorkspaceId: 'ws-c' },
      { task: { id: 'wtask-b' }, ownerWorkspaceId: 'ws-a', taskWorkspaceId: 'ws-b' },
    ], {
      send: (p) => { sent.push(p); return true; },
      lineageOf: (ws) => stamps[ws] as never,
      // The closed task's workspace still reads open while it goes.
      isWorkspaceOpen: () => true,
      nestedRouting: () => true,
    });
    expect(told).toBe(1);
    expect(sent).toEqual([expect.objectContaining({ ownerWorkspaceId: 'ws-root', taskId: 'wtask-b', kind: 'tree.orphaned' })]);
  });

  it('sends nothing before the deck host installed its sender', () => {
    expect(notifyOrphanedTasks('ws-a', [{ task: { id: 'wtask-b' }, ownerWorkspaceId: 'ws-a', taskWorkspaceId: 'ws-b' }])).toBe(0);
  });
});

