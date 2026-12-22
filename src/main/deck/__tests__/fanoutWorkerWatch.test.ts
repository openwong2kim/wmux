import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskLedger } from '../../../daemon/ledger/TaskLedger';
import {
  installFanoutWorkerWatch,
  WORKER_CONTINUED_SUMMARY,
  WORKER_EXIT_SUMMARY,
  WORKER_IDLE_SUMMARY,
  WORKER_PROMPT_SUMMARY,
  WORKER_PTY_ENDED_SUMMARY,
  workerSignedOutSummary,
  workerUsageLimitSummary,
  type FanoutWorkerWatch,
  type FanoutWorkerWatchPorts,
} from '../fanoutWorkerWatch';
import { installFanoutCallerLedgerNotify, notifyFanoutCaller, type FanoutCallerEvent } from '../fanoutCallerNotify';
import { deliberateSleep } from '../../../test-utils/waitFor';

const IDLE_MS = 15 * 60_000;

let dir: string;
let clock: number;
let ledger: TaskLedger;
let daemon: EventEmitter;
let running: Set<string>;
let watch: FanoutWorkerWatch | null;

function start(overrides: Partial<FanoutWorkerWatchPorts> = {}): FanoutWorkerWatch {
  watch = installFanoutWorkerWatch({
    getDaemonClient: () => daemon,
    resolveWorkspace: async (ptyId) => ({ 'pty-w1': 'ws-task1', 'pty-w2': 'ws-task2', 'pty-x': 'ws-task1' })[ptyId] ?? null,
    workspacePtyIds: (ws) => ({ 'ws-task1': ['pty-w1'], 'ws-task2': ['pty-w2'] })[ws] ?? null,
    isRunning: (ptyId) => running.has(ptyId),
    hasBrain: () => false,
    ledger,
    now: () => clock,
    exitGraceMs: 0,
    diedGraceMs: 0,
    ...overrides,
  });
  return watch;
}

async function register(id: string, taskWs: string): Promise<void> {
  await ledger.register({ id, taskWorkspaceId: taskWs, ownerWorkspaceId: 'ws-parent', title: id });
}

/** Let the exit path (0 ms grace) run to its ledger write. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  await ledger.flush();
}

/** A custom agent's reported turn end (`source:'program'`). Its `agent` is
 *  null and counts every read: a consumer must decide without it. */
type ProgramStop = { kind: 'agent.stop'; source: 'program'; customAgent: string; decision: 'emit'; agent: null };
function programStop<T extends object>(base: T): { ev: T & ProgramStop; agentReads: () => number } {
  let reads = 0;
  const ev = { ...base, kind: 'agent.stop', source: 'program', customAgent: 'Tern', decision: 'emit' } as unknown as T & ProgramStop;
  Object.defineProperty(ev, 'agent', { enumerable: true, get: () => { reads += 1; return null; } });
  return { ev, agentReads: () => reads };
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-fww-'));
  clock = 1_000_000;
  ledger = new TaskLedger({ dir, now: () => clock });
  daemon = new EventEmitter();
  running = new Set();
  watch = null;
  await register('wtask-1', 'ws-task1');
  await register('wtask-2', 'ws-task2');
});

afterEach(() => {
  watch?.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('fan-out worker watch — exits', () => {
  it('an agent exit of a working worker moves its row to input_required once', async () => {
    start();
    daemon.emit('session:agentProcessExit', { sessionId: 'pty-w1' });
    await settle();
    const e = ledger.get('wtask-1')!;
    expect(e.status).toBe('input_required');
    expect(e.summary).toBe(WORKER_EXIT_SUMMARY);
    expect(e.updatedBy.kind).toBe('system');
    expect(ledger.get('wtask-2')!.status).toBe('working');
  });

  it('never wakes twice for the same task, even after it goes back to working', async () => {
    start();
    daemon.emit('session:agentProcessExit', { sessionId: 'pty-w1' });
    daemon.emit('session:died', { sessionId: 'pty-w1' });
    await settle();
    const e = ledger.get('wtask-1')!;
    expect(e.rev).toBe(2);
    await ledger.update({ id: 'wtask-1', status: 'working', actor: { kind: 'worker', workspaceId: 'ws-task1' }, expectedRev: e.rev });
    daemon.emit('session:died', { sessionId: 'pty-w1' });
    await settle();
    expect(ledger.get('wtask-1')!.status).toBe('working');
  });

  it('a PTY end flags with its own summary', async () => {
    start();
    daemon.emit('session:died', { sessionId: 'pty-w2' });
    await settle();
    expect(ledger.get('wtask-2')!.summary).toBe(WORKER_PTY_ENDED_SUMMARY);
  });

  it('an exit after the row left working (review_requested, completed) changes nothing', async () => {
    start();
    await ledger.update({ id: 'wtask-1', status: 'review_requested', actor: { kind: 'worker', workspaceId: 'ws-task1' }, expectedRev: 1 });
    daemon.emit('session:agentProcessExit', { sessionId: 'pty-w1' });
    await settle();
    expect(ledger.get('wtask-1')!.status).toBe('review_requested');
    expect(ledger.get('wtask-1')!.rev).toBe(2);
    await ledger.closeTask('wtask-2');
    daemon.emit('session:died', { sessionId: 'pty-w2' });
    await settle();
    expect(ledger.get('wtask-2')!.status).toBe('cancelled');
    expect(ledger.get('wtask-2')!.rev).toBe(2);
  });

  it('ignores an unknown PTY and a PTY that is not the worker pane', async () => {
    start();
    daemon.emit('session:agentProcessExit', { sessionId: 'pty-nobody' });
    // pty-x lives in ws-task1 but is not its only terminal and never ended a turn there.
    daemon.emit('session:died', { sessionId: 'pty-x' });
    await settle();
    expect(ledger.get('wtask-1')!.status).toBe('working');
  });

  it('a row that moved during the grace (rev conflict) is skipped', async () => {
    let release!: () => void;
    const gate = new Promise<boolean | undefined>((r) => { release = () => r(undefined); });
    start({ agentRunning: () => gate });
    daemon.emit('session:agentProcessExit', { sessionId: 'pty-w1' });
    await settle();
    // The worker writes its own row while the exit is being confirmed.
    await ledger.update({ id: 'wtask-1', status: 'input_required', actor: { kind: 'worker', workspaceId: 'ws-task1' }, expectedRev: 1 });
    await ledger.update({ id: 'wtask-1', status: 'working', actor: { kind: 'worker', workspaceId: 'ws-task1' }, expectedRev: 2 });
    release();
    await settle();
    const e = ledger.get('wtask-1')!;
    expect(e.status).toBe('working');
    expect(e.rev).toBe(3);
  });

  it('an agent that is running again after the grace is not an exit', async () => {
    start({ agentRunning: async () => true });
    daemon.emit('session:agentProcessExit', { sessionId: 'pty-w1' });
    await settle();
    expect(ledger.get('wtask-1')!.status).toBe('working');
  });

  it('never for an owner with a brain', async () => {
    start({ hasBrain: () => true });
    daemon.emit('session:agentProcessExit', { sessionId: 'pty-w1' });
    await settle();
    expect(ledger.get('wtask-1')!.status).toBe('working');
  });

  it('a PTY that a supervised restart brings back within the grace is not an end', async () => {
    start({ diedGraceMs: 30 });
    daemon.emit('session:died', { sessionId: 'pty-w1' });
    daemon.emit('session:restarted', { sessionId: 'pty-w1' });
    await deliberateSleep(60, 'negative: a restart inside the 30ms grace is not an end');
    await settle();
    expect(ledger.get('wtask-1')!.status).toBe('working');
    // Not restarted: the end counts.
    daemon.emit('session:died', { sessionId: 'pty-w1' });
    await vi.waitFor(() => expect(ledger.get('wtask-1')!.summary).toBe(WORKER_PTY_ENDED_SUMMARY), { timeout: 5_000 });
  });

  it('an agent exit whose pane starts a running turn during the grace is not an exit', async () => {
    let release!: () => void;
    const gate = new Promise<boolean | undefined>((r) => { release = () => r(undefined); });
    start({ agentRunning: () => gate });
    daemon.emit('session:agentProcessExit', { sessionId: 'pty-w1' });
    await settle();
    running.add('pty-w1'); // a relaunched agent took a turn
    release();
    await settle();
    expect(ledger.get('wtask-1')!.status).toBe('working');
  });

  it('a running status left over from the killed turn does not hide the exit', async () => {
    running.add('pty-w1');
    start();
    daemon.emit('session:agentProcessExit', { sessionId: 'pty-w1' });
    await settle();
    expect(ledger.get('wtask-1')!.summary).toBe(WORKER_EXIT_SUMMARY);
  });

  it('a worker pane moved to another workspace no longer speaks for its task', async () => {
    let owner = 'ws-task1';
    start({ resolveWorkspace: async () => owner });
    watch!.noteLifecycle({ workspaceId: 'ws-task1', ptyId: 'pty-w1', kind: 'agent.stop', source: 'hook' });
    owner = 'ws-elsewhere';
    daemon.emit('session:died', { sessionId: 'pty-w1' });
    await settle();
    expect(ledger.get('wtask-1')!.status).toBe('working');
  });

  it('follows a daemon client that connects later, and detaches on dispose', async () => {
    let client: EventEmitter | null = null;
    const w = start({ getDaemonClient: () => client });
    client = daemon;
    await w.tick();
    expect(daemon.listenerCount('session:died')).toBe(1);
    w.dispose();
    watch = null;
    expect(daemon.listenerCount('session:died')).toBe(0);
    expect(daemon.listenerCount('session:agentProcessExit')).toBe(0);
  });
});

describe('fan-out worker watch — idle', () => {
  const stop = (ptyId = 'pty-w1', workspaceId = 'ws-task1') =>
    watch!.noteLifecycle({ workspaceId, ptyId, kind: 'agent.stop', source: 'hook' });

  it('a worker whose pane waits on a prompt (a later turn stopped there, no Stop) is flagged as such', async () => {
    start({ isAwaitingInput: (ptyId) => ptyId === 'pty-w1' });
    stop();
    // As the real host reads it: the later turn's running claim is not settled by the prompt.
    running.add('pty-w1');
    clock += IDLE_MS;
    await watch!.tick();
    expect(ledger.get('wtask-1')).toMatchObject({ status: 'input_required', summary: WORKER_PROMPT_SUMMARY });
  });

  it('fires once at the threshold and not again on later ticks', async () => {
    start();
    stop();
    clock += IDLE_MS - 1;
    await watch!.tick();
    expect(ledger.get('wtask-1')!.status).toBe('working');
    clock += 1;
    await watch!.tick();
    const e = ledger.get('wtask-1')!;
    expect(e.status).toBe('input_required');
    expect(e.summary).toBe(WORKER_IDLE_SUMMARY);
    // Back to working, idle again: the idle wake was already spent for this task.
    await ledger.update({ id: 'wtask-1', status: 'working', actor: { kind: 'worker', workspaceId: 'ws-task1' }, expectedRev: e.rev });
    stop();
    clock += IDLE_MS * 3;
    await watch!.tick();
    await watch!.tick();
    expect(ledger.get('wtask-1')!.status).toBe('working');
  });

  it('a new turn end restarts the clock; a running turn is never flagged', async () => {
    start();
    stop();
    clock += IDLE_MS - 60_000;
    stop();
    clock += 60_000;
    await watch!.tick();
    expect(ledger.get('wtask-1')!.status).toBe('working');
    running.add('pty-w1');
    clock += IDLE_MS;
    await watch!.tick();
    expect(ledger.get('wtask-1')!.status).toBe('working');
    running.delete('pty-w1');
    await watch!.tick();
    expect(ledger.get('wtask-1')!.status).toBe('input_required');
  });

  it('a row that moved after the last turn end counts from the move', async () => {
    start();
    stop();
    clock += IDLE_MS - 60_000;
    await ledger.update({ id: 'wtask-1', status: 'input_required', actor: { kind: 'worker', workspaceId: 'ws-task1' }, expectedRev: 1 });
    await ledger.update({ id: 'wtask-1', status: 'working', actor: { kind: 'worker', workspaceId: 'ws-task1' }, expectedRev: 2 });
    clock += 60_000;
    await watch!.tick();
    expect(ledger.get('wtask-1')!.status).toBe('working');
    clock += IDLE_MS;
    await watch!.tick();
    expect(ledger.get('wtask-1')!.status).toBe('input_required');
  });

  it('a custom agent turn end (source program) binds the worker and starts the clock without reading agent', async () => {
    start();
    const { ev, agentReads } = programStop({ workspaceId: 'ws-task1', ptyId: 'pty-w1' });
    watch!.noteLifecycle(ev);
    clock += IDLE_MS;
    await watch!.tick();
    expect(ledger.get('wtask-1')).toMatchObject({ status: 'input_required', summary: WORKER_IDLE_SUMMARY });
    expect(agentReads()).toBe(0);
  });

  it('a shell command end or a finished row starts no clock', async () => {
    start();
    watch!.noteLifecycle({ workspaceId: 'ws-task1', ptyId: 'pty-w1', kind: 'agent.stop', source: 'osc133' });
    await ledger.update({ id: 'wtask-2', status: 'review_requested', actor: { kind: 'worker', workspaceId: 'ws-task2' }, expectedRev: 1 });
    stop('pty-w2', 'ws-task2');
    clock += IDLE_MS * 2;
    await watch!.tick();
    expect(ledger.get('wtask-1')!.status).toBe('working');
    expect(ledger.get('wtask-2')!.status).toBe('review_requested');
  });

  it('a second agent pane in the task workspace never takes the worker binding over', async () => {
    start({ workspacePtyIds: () => ['pty-w1', 'pty-x'] });
    stop('pty-w1');
    watch!.noteLifecycle({ workspaceId: 'ws-task1', ptyId: 'pty-x', kind: 'agent.stop', source: 'hook' });
    daemon.emit('session:died', { sessionId: 'pty-x' });
    await settle();
    expect(ledger.get('wtask-1')!.status).toBe('working');
    // The worker is busy while the other pane idles: no idle wake either.
    running.add('pty-x');
    clock += IDLE_MS;
    await watch!.tick();
    expect(ledger.get('wtask-1')!.status).toBe('working');
  });

  it('a pane seen ending a turn counts as the worker even beside other terminals', async () => {
    start({ workspacePtyIds: () => ['pty-x', 'pty-w1'] });
    watch!.noteLifecycle({ workspaceId: 'ws-task1', ptyId: 'pty-x', kind: 'agent.stop', source: 'hook' });
    daemon.emit('session:died', { sessionId: 'pty-w1' });
    await settle();
    expect(ledger.get('wtask-1')!.status).toBe('working');
    daemon.emit('session:died', { sessionId: 'pty-x' });
    await settle();
    expect(ledger.get('wtask-1')!.status).toBe('input_required');
  });
});

describe('fan-out worker watch — a stop with a known reason', () => {
  const SIGNED_OUT = workerSignedOutSummary('claude');
  const authLost = (ptyId = 'pty-w1', over: Record<string, unknown> = {}) =>
    daemon.emit('agent:authLost', { sessionId: ptyId, lost: { agent: 'claude', configDir: null, origin: 'turn', at: clock, ...over } });
  const lifecycle = (kind: string, ptyId = 'pty-w1') =>
    watch!.noteLifecycle({ workspaceId: 'ws-task1', ptyId, kind, source: 'hook' });

  it('names a signed-out agent at once, while the pane still reads as running', async () => {
    start();
    running.add('pty-w1');
    authLost();
    lifecycle('agent.stop_failure');
    await settle();
    expect(ledger.get('wtask-1')).toMatchObject({ status: 'input_required', summary: 'worker stopped: Claude Code is signed out', rev: 2 });
    expect(ledger.get('wtask-2')!.status).toBe('working');
  });

  it('binds the worker by its first turn end when the workspace has other terminals', async () => {
    start({ workspacePtyIds: () => ['pty-w1', 'pty-x'] });
    authLost();
    await settle();
    expect(ledger.get('wtask-1')!.status).toBe('working');
    lifecycle('agent.stop_failure');
    await settle();
    expect(ledger.get('wtask-1')!.summary).toBe(SIGNED_OUT);
  });

  it('waits for another turn running in the task workspace, then flags on a tick', async () => {
    start({ workspacePtyIds: () => ['pty-w1', 'pty-x'] });
    running.add('pty-x');
    authLost();
    lifecycle('agent.stop_failure');
    await settle();
    expect(ledger.get('wtask-1')!.status).toBe('working');
    running.delete('pty-x');
    await watch!.tick();
    expect(ledger.get('wtask-1')!.summary).toBe(SIGNED_OUT);
  });

  it('does not flag when another pane starts while the write waits', async () => {
    start({ workspacePtyIds: () => ['pty-w1', 'pty-x'] });
    lifecycle('agent.stop');
    const update = ledger.update.bind(ledger);
    vi.spyOn(ledger, 'update').mockImplementationOnce((input, guard) => {
      running.add('pty-x');
      return update(input, guard);
    });
    authLost();
    await settle();
    expect(ledger.get('wtask-1')!.status).toBe('working');
    running.delete('pty-x');
    await watch!.tick();
    expect(ledger.get('wtask-1')!.summary).toBe(SIGNED_OUT);
  });

  it('flags once per task, and only for a failed turn of an owner without a brain', async () => {
    start();
    authLost('pty-w1', { origin: 'start' });
    await settle();
    expect(ledger.get('wtask-1')!.status).toBe('working');
    authLost();
    await settle();
    await ledger.update({ id: 'wtask-1', status: 'working', actor: { kind: 'worker', workspaceId: 'ws-task1' }, expectedRev: 2 });
    clock += 1000;
    authLost();
    lifecycle('agent.stop_failure');
    await settle();
    expect(ledger.get('wtask-1')).toMatchObject({ status: 'working', rev: 3 });
    // Still said when the idle flag comes due.
    clock += IDLE_MS;
    await watch!.tick();
    expect(ledger.get('wtask-1')!.summary).toBe(SIGNED_OUT);
    watch!.dispose();
    start({ hasBrain: () => true });
    authLost('pty-w2');
    await settle();
    expect(ledger.get('wtask-2')!.status).toBe('working');
  });

  it('a turn that ends normally, or the account working again, drops the reason', async () => {
    const pane2 = { workspaceId: 'ws-task2', ptyId: 'pty-w2', source: 'hook' };
    start({ workspacePtyIds: () => ['pty-w1', 'pty-w2', 'pty-x'] });
    running.add('pty-x');
    authLost('pty-w1');
    lifecycle('agent.stop_failure');
    lifecycle('agent.stop');
    authLost('pty-w2');
    watch!.noteLifecycle({ ...pane2, kind: 'agent.stop_failure' });
    daemon.emit('agent:authLost', { sessionId: '', works: { agent: 'claude', configDir: null } });
    running.delete('pty-x');
    await watch!.tick();
    expect(ledger.get('wtask-1')!.status).toBe('working');
    expect(ledger.get('wtask-2')!.status).toBe('working');
    clock += IDLE_MS;
    await watch!.tick();
    expect(ledger.get('wtask-1')!.summary).toBe(WORKER_IDLE_SUMMARY);
  });

  it('goes back to working when the worker ends a turn again, and names a second loss', async () => {
    start();
    authLost();
    lifecycle('agent.stop_failure');
    await settle();
    clock += 60_000;
    lifecycle('agent.stop');
    await settle();
    expect(ledger.get('wtask-1')).toMatchObject({ status: 'working', summary: WORKER_CONTINUED_SUMMARY, rev: 3 });
    clock += 1_000;
    authLost();
    await settle();
    expect(ledger.get('wtask-1')).toMatchObject({ status: 'input_required', summary: SIGNED_OUT, rev: 4 });
  });

  it('goes back to working as the model answers, not for a prompt, a late hook, a subagent or a running status', async () => {
    let limited = true;
    const limit = { ptyId: 'pty-w1', provider: 'claude' as const, detectedAt: clock, source: 'hook' as const };
    start({ usageLimit: () => (limited ? limit : undefined) });
    lifecycle('agent.stop_failure');
    await settle();
    const hook = async (kind: string, ts: number, payload = {}): Promise<void> => {
      daemon.emit('session:agent', { sessionId: 'pty-w1', event: { hookKind: kind, signal: { kind, ts, payload } } });
      await settle();
    };
    running.add('pty-w1'); // someone types a draft there
    limited = false;
    const flaggedAt = clock;
    clock += 60_000;
    await watch!.tick();
    await hook('agent.activity', flaggedAt - 1);
    await hook('agent.activity', clock, { agent_id: 'sub-1' });
    await hook('agent.user_prompt_submit', clock);
    expect(ledger.get('wtask-1')).toMatchObject({ summary: workerUsageLimitSummary('claude'), rev: 2 });
    await hook('agent.tool_started', clock);
    expect(ledger.get('wtask-1')).toMatchObject({ status: 'working', summary: WORKER_CONTINUED_SUMMARY });
  });

  it('stays flagged when the pane now belongs to another workspace, or loses its sign-in again as the row is written', async () => {
    let owner = 'ws-task1';
    start({ resolveWorkspace: async () => owner });
    authLost();
    lifecycle('agent.stop_failure');
    await settle();
    clock += 60_000;
    const answer = async (): Promise<void> => {
      daemon.emit('session:agent', { sessionId: 'pty-w1', event: { signal: { kind: 'agent.activity', ts: clock, payload: {} } } });
      await settle();
    };
    owner = 'ws-task2';
    await answer();
    expect(ledger.get('wtask-1')).toMatchObject({ status: 'input_required', rev: 2 });
    owner = 'ws-task1';
    const update = ledger.update.bind(ledger);
    vi.spyOn(ledger, 'update').mockImplementationOnce((input, guard) => { authLost(); return update(input, guard); });
    await answer();
    expect(ledger.get('wtask-1')).toMatchObject({ status: 'input_required', rev: 2 });
    await answer();
    expect(ledger.get('wtask-1')).toMatchObject({ status: 'working', summary: WORKER_CONTINUED_SUMMARY });
  });

  it('leaves a row someone else moved, or an idle flag, alone', async () => {
    start();
    authLost();
    lifecycle('agent.stop_failure');
    await settle();
    await ledger.update({ id: 'wtask-1', status: 'working', actor: { kind: 'worker', workspaceId: 'ws-task1' }, expectedRev: 2 });
    await ledger.update({ id: 'wtask-1', status: 'input_required', actor: { kind: 'worker', workspaceId: 'ws-task1' }, expectedRev: 3 });
    clock += 60_000;
    lifecycle('agent.stop');
    await settle();
    expect(ledger.get('wtask-1')).toMatchObject({ status: 'input_required', rev: 4 });
  });

  it('names a usage limit while its hold lasts', async () => {
    const limit = { ptyId: 'pty-w1', provider: 'claude' as const, detectedAt: clock, source: 'hook' as const };
    start({ usageLimit: (ptyId) => (ptyId === 'pty-w1' ? limit : undefined) });
    lifecycle('agent.stop_failure');
    await settle();
    expect(ledger.get('wtask-1')!.summary).toBe(workerUsageLimitSummary('claude'));
  });
});

describe('fan-out worker watch → caller notify (integration)', () => {
  it('a killed worker agent sends exactly one ledger.input_required pointer to the caller pane', async () => {
    const sent: FanoutCallerEvent[] = [];
    const origin = { kind: 'pane' as const, paneId: 'pane-a', surfaceId: 'surf-a', label: 'w1 · caller' };
    const lineage: Record<string, { owner: string; origin?: typeof origin }> = {
      'ws-task1': { owner: 'ws-parent', origin },
      'ws-task2': { owner: 'ws-parent', origin },
    };
    const notify = vi.fn((owner: string, taskWs: string, taskId: string, kind: string, seq: number) => {
      notifyFanoutCaller(owner, taskWs, taskId, kind, seq, {
        lineageOf: (ws) => lineage[ws],
        send: (ev) => {
          sent.push(ev);
          return true;
        },
      });
    });
    const off = installFanoutCallerLedgerNotify(() => false, notify, ledger);
    try {
      start();
      daemon.emit('session:agentProcessExit', { sessionId: 'pty-w1' });
      // The shell then ends too: still one wake for this task.
      daemon.emit('session:died', { sessionId: 'pty-w1' });
      await settle();
      daemon.emit('session:agentProcessExit', { sessionId: 'pty-w1' });
      await settle();
      expect(sent).toEqual([
        {
          ownerWorkspaceId: 'ws-parent',
          taskWorkspaceId: 'ws-task1',
          taskId: 'wtask-1',
          kind: 'ledger.input_required',
          seq: 2,
          origin: { paneId: 'pane-a', surfaceId: 'surf-a' },
        },
      ]);
    } finally {
      off();
    }
  });
});
