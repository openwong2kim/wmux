// #3068: a2a.task.query and a2a.task.cancel as the task supervisor, from
// main's handler through to the daemon's real task log and grant copy.
// Main decides who the supervisor is (a verified pane, main's own grant) and
// stamps the epoch; the daemon's copy can only refuse.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import type { RpcRouter } from '../../RpcRouter';
import type { RpcContext } from '../../../../shared/rpc';
import type { ClaudeWorker } from '../../../a2a/ClaudeWorker';
import type { DaemonClient } from '../../../DaemonClient';
import { registerA2aRpc } from '../a2a.rpc';
import { a2aSupervisorCaller } from '../a2aCaller';
import type { McpParentClass } from '../../../../mcp/codexThreadIdentity';
import { setPaneOfPeer } from '../peerPidShadow';
import { AppendOnlyLog } from '../../../../daemon/eventlog/AppendOnlyLog';
import { A2aTaskService } from '../../../../daemon/a2a/A2aTaskService';
import { DaemonSupervisorGrant, registerSupervisorGrantRpc } from '../../../../daemon/a2a/supervisorGrant';
import { supervisorCancel, supervisorQuery } from '../../../../daemon/a2a/supervisorTaskRpc';
import { TASK_SUPERVISOR_RECORD_QUEUE_MAX, TaskSupervisorRecords, type TaskSupervisorRecord } from '../../../a2a/taskSupervisorRecord';
import { COMPANY_BRIEF_KIND } from '../../../../shared/company';
import { remoteWorkspaceId } from '../../../../shared/a2aRemoteDelivery';
import { A2A_SUPERVISOR_RPC, TASK_SUPERVISOR_REVOKED, type TaskSupervisorGrant } from '../../../../shared/a2aTaskSupervisor';

const { sendToRendererMock } = vi.hoisted(() => ({ sendToRendererMock: vi.fn() }));
vi.mock('../_bridge', () => ({ sendToRenderer: sendToRendererMock }));
vi.mock('../../../../shared/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../shared/constants')>()),
  getPidMapDir: () => '/tmp/wmux-test-pidmap',
}));

const NAMES: Record<string, string> = { 'ws-sup': 'Planner', 'ws-a': 'Build', 'ws-b': 'Docs', 'ws-c': 'Web', 'ws-d': 'Ops' };
const REVOKED = `a2a.task.cancel: ${TASK_SUPERVISOR_REVOKED}`;
const win = () => ({}) as BrowserWindow;
/** The supervisor's pane, as a claim main bound. */
const supCtx: RpcContext = { origin: 'local', peerPid: 4242, callerPtyId: 'pty-ws-sup', workspaceClaim: { kind: 'bound', workspaceId: 'ws-sup', ptyId: 'pty-ws-sup' } };

/** The class main reads for a connection's peer pid; tests set one per pid. */
let peerClassOf: (pid: number) => McpParentClass = () => 'other';
const other = async (): Promise<McpParentClass> => 'other';
let dir: string;
let svc: A2aTaskService;
let holder: DaemonSupervisorGrant;
let mainGrant: TaskSupervisorGrant;
let records: TaskSupervisorRecords;
let delivered: TaskSupervisorRecord[];
let daemonUp: boolean;
let daemonCalls: Array<{ method: string; params: Record<string, unknown> }>;
let onWorkerCancel: (taskId: string) => void;
/** Runs before the daemon answers a supervisor cancel. */
let beforeSupervisorCancel: (taskId: string) => Promise<void>;
/** A supervisor cancel the daemon commits but whose answer never reaches main (a timeout). */
let answerLost: (taskId: string) => boolean;

const daemon = {
  rpc: vi.fn(async (method: string, params: Record<string, unknown>) => {
    daemonCalls.push({ method, params });
    if (params.asSupervisor === true) {
      if (method === 'a2a.task.query') return supervisorQuery(params, { service: svc, firstParty: true });
      if (method === 'a2a.task.cancel') {
        await beforeSupervisorCancel(params.taskId as string);
        const res = await supervisorCancel(params, { service: svc, firstParty: true, sendToCaller: daemonEvent });
        if (answerLost(params.taskId as string)) throw new Error('timed out');
        return res;
      }
    }
    const ws = params.workspaceId as string;
    if (method === 'a2a.task.query') return { ok: true, workspaceId: ws, tasks: svc.queryTasks(ws) };
    if (method === 'a2a.task.cancel') {
      return svc.cancelTask({ taskId: params.taskId as string, callerWorkspaceId: ws, ...(params.dryRun === true ? { dryRun: true } : {}) });
    }
    return { ok: true };
  }),
} as unknown as DaemonClient;

const worker = { execute: vi.fn(), cancel: vi.fn((id: string) => onWorkerCancel(id)), isFull: false, stop: vi.fn() };
type Handler = (params: Record<string, unknown>, ctx?: RpcContext) => Promise<unknown>;
const handlers = new Map<string, Handler>();
/** main/index.ts: each daemon event goes to the records and to the a2a handlers. */
const daemonEvent = (e: { type: string; sessionId: string; data: unknown }): void => {
  records.noteEvent(e);
  a2aRpc.onSupervisorEvent(e);
};
const a2aRpc = registerA2aRpc(
  { register: (method: string, fn: Handler) => handlers.set(method, fn) } as unknown as RpcRouter,
  win,
  worker as unknown as ClaudeWorker,
  {
    getDaemonClient: () => (daemonUp ? daemon : null),
    // The supervisor path itself fails closed on Windows (its own test below), so the rest runs as macOS does.
    taskSupervisor: { grant: () => mainGrant, records: () => records, workspaceName: (id) => NAMES[id], platform: 'darwin' },
    classifyCodexCaller: async (pid) => peerClassOf(pid),
  },
);
const call = (method: string, params: Record<string, unknown>, ctx: RpcContext = supCtx) => (handlers.get(method) as Handler)(params, ctx);
const cancel = (params: Record<string, unknown>, ctx?: RpcContext) => call('a2a.task.cancel', params, ctx);
const query = (params: Record<string, unknown>, ctx?: RpcContext) => call('a2a.task.query', params, ctx);
const supervisorCancels = () => daemonCalls.filter((c) => c.method === 'a2a.task.cancel' && c.params.asSupervisor === true);
const rendererCancels = () => sendToRendererMock.mock.calls.filter(([, m]) => m === 'a2a.task.cancel');

async function create(id: string, from: string, to: string, extra: Partial<Parameters<A2aTaskService['createTask']>[0]> = {}): Promise<void> {
  const r = await svc.createTask({ id, title: `title ${id}`, from: { workspaceId: from, name: from }, to: { workspaceId: to, name: to }, ...extra });
  expect(r.ok).toBe(true);
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-a2a-sup-rpc-'));
  const log = new AppendOnlyLog({ dir, fsync: () => undefined });
  log.open();
  holder = new DaemonSupervisorGrant();
  mainGrant = { workspaceId: 'ws-sup', epoch: 7 };
  holder.set(mainGrant);
  svc = new A2aTaskService({ log, origin: { machineId: 'm1', daemonEpoch: 1 }, supervisorGrant: () => holder.get() });
  delivered = [];
  records = new TaskSupervisorRecords({ deliver: (r) => { delivered.push(r); }, workspaceName: (id) => NAMES[id] });
  daemonUp = true;
  peerClassOf = () => 'other';
  daemonCalls = [];
  onWorkerCancel = () => undefined;
  beforeSupervisorCancel = async () => undefined;
  answerLost = () => false;
  worker.cancel.mockClear();
  sendToRendererMock.mockReset();
  sendToRendererMock.mockImplementation(async (_win: unknown, method: string, params: Record<string, unknown>) => {
    if (method === 'pane.list') return [{ id: `${String(params.workspaceId)}-p`, surfacePtyIds: [`pty-${String(params.workspaceId)}`] }];
    if (method === 'input.findOwnerWorkspace') return { workspaceId: String(params.ptyId).replace(/^pty-/, '') };
    return { ok: true, taskId: params.taskId };
  });
  await create('t-ab', 'ws-a', 'ws-b', { history: [{ kind: 'message', messageId: 'm1', role: 'user', parts: [{ kind: 'text', text: 'private reply text' }] }] });
  await create('t-cd', 'ws-c', 'ws-d');
  await create('t-ca', 'ws-c', 'ws-a');
  await create('t-sup', 'ws-sup', 'ws-a');
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('supervisor query', () => {
  it('rows carry only the allowed fields, named from main, with no message text and no renderer read', async () => {
    const res = await query({ asSupervisor: true }) as { tasks: Array<Record<string, unknown>> };
    expect(res.tasks.map((t) => t.id).sort()).toEqual(['t-ab', 't-ca', 't-cd', 't-sup']);
    expect(JSON.stringify(res)).not.toContain('private reply text');
    const row = res.tasks.find((t) => t.id === 't-ab');
    expect(Object.keys(row ?? {}).sort()).toEqual(['createdAt', 'flags', 'from', 'id', 'state', 'title', 'to', 'updatedAt']);
    expect(row?.from).toEqual({ workspaceId: 'ws-a', workspaceName: 'Build' });
    expect(sendToRendererMock.mock.calls.some(([, m]) => m === 'a2a.task.query')).toBe(false);
  });

  it('workspace_ids narrows the rows; task_id is not taken', async () => {
    const res = await query({ asSupervisor: true, workspaceIds: ['ws-d'] }) as { tasks: Array<{ id: string }> };
    expect(res.tasks.map((t) => t.id)).toEqual(['t-cd']);
    expect(await query({ asSupervisor: true, taskId: 't-ab' })).toMatchObject({ error: expect.stringMatching(/rows only/) });
  });
});

describe('supervisor cancel', () => {
  it('a single cancel in another workspace pair records actedBy, keeps sender and receiver, stops the worker, and makes one record', async () => {
    const res = await cancel({ asSupervisor: true, taskId: 't-ab', reason: 'superseded by #12' });
    expect(res).toEqual({ ok: true, taskId: 't-ab', state: 'canceled' });
    const task = svc.getTask('t-ab');
    expect(task?.status.actedBy).toEqual({ workspaceId: 'ws-sup', reason: 'superseded by #12' });
    expect([task?.metadata.from.workspaceId, task?.metadata.to.workspaceId]).toEqual(['ws-a', 'ws-b']);
    expect(worker.cancel).toHaveBeenCalledWith('t-ab');
    expect(supervisorCancels()[0].params).toMatchObject({ workspaceId: 'ws-sup', callerPaneId: 'ws-sup-p', grantEpoch: 7 });
    expect(rendererCancels()[0][2]).toMatchObject({ daemonCommitted: true, workspaceId: 'ws-sup' });
    expect(delivered.map((r) => r.text)).toEqual(['Planner canceled 1 task (Docs 1): "superseded by #12"']);
  });

  it('the task\'s own parties, sender and receiver, see who canceled it, with the reason kept apart as untrusted words', async () => {
    await cancel({ asSupervisor: true, taskId: 't-ab', reason: 'superseded' });
    // t-ab was sent by ws-a to ws-b; each reads it through its own (not the supervisor's) a2a.task.query.
    for (const ws of ['ws-a', 'ws-b']) {
      const res = await query({ workspaceId: ws, view: 'page' }, { origin: 'local', callerPtyId: `pty-${ws}`, workspaceClaim: { kind: 'bound', workspaceId: ws, ptyId: `pty-${ws}` } }) as { tasks: Array<Record<string, unknown>> };
      expect(res.tasks.find((t) => t.id === 't-ab'), ws).toMatchObject({ state: 'canceled', actedBy: { workspaceId: 'ws-sup' }, untrusted: { supervisorReason: 'superseded' } });
    }
  });

  it('a bulk cancel across named workspaces makes exactly one record, and refuses ids outside them', async () => {
    const res = await cancel({ asSupervisor: true, taskIds: ['t-ab', 't-ca', 't-cd'], workspaceIds: ['ws-a'], reason: 'sprint closed' });
    expect(res).toMatchObject({
      ok: true,
      canceled: ['t-ab', 't-ca'],
      refused: [{ taskId: 't-cd', error: 'a2a.task.cancel: task t-cd is not in the named workspaces' }],
      byWorkspace: [{ workspaceId: 'ws-b', workspaceName: 'Docs', count: 1 }, { workspaceId: 'ws-a', workspaceName: 'Build', count: 1 }],
    });
    expect(svc.getTask('t-cd')?.status.state).toBe('submitted');
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ count: 2, text: 'Planner canceled 2 tasks (Docs 1, Build 1): "sprint closed"' });
  });

  it('a bulk call must name workspace_ids or all_workspaces, and needs a reason', async () => {
    expect(await cancel({ asSupervisor: true, state: 'submitted', olderThanDays: 0, reason: 'r' })).toMatchObject({ error: expect.stringMatching(/workspace_ids or all_workspaces/) });
    expect(await cancel({ asSupervisor: true, taskId: 't-ab' })).toMatchObject({ error: expect.stringMatching(/reason/) });
    expect(supervisorCancels()).toHaveLength(0);
    const res = await cancel({ asSupervisor: true, state: 'submitted', olderThanDays: 0, allWorkspaces: true, reason: 'r' }) as { canceled: string[] };
    expect(res.canceled.sort()).toEqual(['t-ab', 't-ca', 't-cd', 't-sup']);
    expect(delivered).toHaveLength(1);
  });

  it('a dry run and already-ended tasks make no record', async () => {
    await svc.cancelTask({ taskId: 't-cd', callerWorkspaceId: 'ws-c' });
    expect(await cancel({ asSupervisor: true, taskIds: ['t-ab', 't-ca'], workspaceIds: ['ws-a'], dryRun: true, reason: 'r' })).toMatchObject({ ok: true, wouldCancel: ['t-ab', 't-ca'] });
    expect(await cancel({ asSupervisor: true, taskId: 't-cd', reason: 'r' })).toEqual({ ok: true, taskId: 't-cd', state: 'canceled' });
    expect(delivered).toHaveLength(0);
    expect(svc.getTask('t-ab')?.status.state).toBe('submitted');
  });

  it('a grant change mid-bulk stops the rest, which are reported as refused, and the record lists what was committed', async () => {
    // The first commit stops its worker; the person then picks again (the daemon now holds a newer epoch).
    onWorkerCancel = () => { holder.set({ workspaceId: 'ws-sup', epoch: 8 }); };
    const res = await cancel({ asSupervisor: true, taskIds: ['t-ab', 't-ca', 't-cd'], allWorkspaces: true, reason: 'r' });
    expect(res).toMatchObject({
      ok: true,
      canceled: ['t-ab'],
      refused: [{ taskId: 't-ca', error: REVOKED }, { taskId: 't-cd', error: REVOKED }],
    });
    expect(supervisorCancels()).toHaveLength(2);
    expect(svc.getTask('t-cd')?.status.state).toBe('submitted');
    expect(delivered).toHaveLength(1);
    expect(delivered[0].count).toBe(1);
  });

  it('main\'s own revoke mid-bulk stops the rest without asking the daemon', async () => {
    onWorkerCancel = () => { mainGrant = null; };
    const res = await cancel({ asSupervisor: true, taskIds: ['t-ab', 't-ca'], allWorkspaces: true, reason: 'r' });
    expect(res).toMatchObject({ canceled: ['t-ab'], refused: [{ taskId: 't-ca', error: REVOKED }] });
    expect(supervisorCancels()).toHaveLength(1);
  });

  it('remote and company tasks are refused by the daemon, and the batch goes on', async () => {
    await create('t-remote', 'ws-a', remoteWorkspaceId('link1'));
    await create('t-co', 'ws-a', 'ws-b', { history: [{ kind: 'message', messageId: 'b', role: 'user', parts: [{ kind: 'data', data: { kind: COMPANY_BRIEF_KIND } }] }] });
    const res = await cancel({ asSupervisor: true, taskIds: ['t-remote', 't-co', 't-ab'], workspaceIds: ['ws-a'], reason: 'r' });
    expect(res).toMatchObject({
      canceled: ['t-ab'],
      refused: [
        { taskId: 't-remote', error: 'a2a.task.cancel: a task shared with another PC is not canceled by the task supervisor' },
        { taskId: 't-co', error: 'a2a.task.cancel: a company task is not canceled by the task supervisor' },
      ],
    });
  });

  it('not found passes through, and a daemon that is down is a final error; neither reaches the renderer', async () => {
    expect(await cancel({ asSupervisor: true, taskId: 't-none', reason: 'r' })).toEqual({ error: 'a2a.task.cancel: task not found: t-none' });
    daemonUp = false;
    expect(await cancel({ asSupervisor: true, taskId: 't-ab', reason: 'r' })).toEqual({ error: 'a2a.task.cancel: the task log is unavailable' });
    expect(rendererCancels()).toHaveLength(0);
  });
});

describe('who may act as the supervisor', () => {
  it('no grant, a grant for another workspace, or a stale epoch is refused', async () => {
    mainGrant = null;
    expect(await cancel({ asSupervisor: true, taskId: 't-ab', reason: 'r' })).toMatchObject({ error: expect.stringMatching(/not the task supervisor/) });
    mainGrant = { workspaceId: 'ws-a', epoch: 7 };
    expect(await query({ asSupervisor: true })).toMatchObject({ error: expect.stringMatching(/not the task supervisor/) });
    expect(supervisorCancels()).toHaveLength(0);
    // Revoked and granted again: the daemon holds the new epoch, main still stamps the old one.
    mainGrant = { workspaceId: 'ws-sup', epoch: 7 };
    holder.set({ workspaceId: 'ws-sup', epoch: 8 });
    expect(await cancel({ asSupervisor: true, taskId: 't-ab', reason: 'r' })).toEqual({ error: REVOKED });
    expect(svc.getTask('t-ab')?.status.state).toBe('submitted');
  });

  it('a client that sets the daemon copy directly gains nothing without main\'s grant', async () => {
    let setRpc: ((p: Record<string, unknown>, ctx: { clientId: string }) => Promise<unknown>) | undefined;
    registerSupervisorGrantRpc({ onRpc: (m, h) => { if (m === A2A_SUPERVISOR_RPC.set) setRpc = h as typeof setRpc; }, isFirstParty: () => true }, holder);
    // Main holds no grant; another client that identified as the app sets one in the daemon.
    mainGrant = null;
    expect(await setRpc?.({ grant: { workspaceId: 'ws-sup', epoch: 99 } }, { clientId: 'c-other' })).toEqual({ ok: true });
    expect(await cancel({ asSupervisor: true, taskId: 't-ab', reason: 'r' })).toMatchObject({ error: expect.stringMatching(/not the task supervisor/) });
    expect(supervisorCancels()).toHaveLength(0);
    // Main holds epoch 7; the daemon copy says 99: main's stamp does not match it.
    mainGrant = { workspaceId: 'ws-sup', epoch: 7 };
    expect(await cancel({ asSupervisor: true, taskId: 't-ab', reason: 'r' })).toEqual({ error: REVOKED });
    expect(svc.getTask('t-ab')?.status.state).toBe('submitted');
  });

  it('an ordinary call from the granted workspace still reaches only its own tasks', async () => {
    const ctx: RpcContext = { origin: 'local' };
    expect(await cancel({ workspaceId: 'ws-sup', senderPtyId: 'pty-ws-sup', taskId: 't-ab' }, ctx)).toEqual({ error: 'a2a.task.cancel: caller ws-sup is not sender or receiver' });
    const bulk = await cancel({ workspaceId: 'ws-sup', senderPtyId: 'pty-ws-sup', taskIds: ['t-ab', 't-sup'] }, ctx);
    expect(bulk).toMatchObject({ canceled: ['t-sup'], refused: [{ taskId: 't-ab' }] });
    expect(svc.getTask('t-ab')?.status.state).toBe('submitted');
    expect(svc.getTask('t-sup')?.status.actedBy).toBeUndefined();
    expect(delivered).toHaveLength(0);
  });

  it('a senderPtyId that differs from the calling pane is refused', async () => {
    expect(await cancel({ asSupervisor: true, taskId: 't-ab', reason: 'r', senderPtyId: 'pty-ws-a' })).toMatchObject({ error: expect.stringMatching(/senderPtyId does not match/) });
    expect(supervisorCancels()).toHaveLength(0);
  });

  it('an advisory pane id alone fails closed; a peer-pid-verified pane is taken', async () => {
    const advisory: RpcContext = { origin: 'local', peerPid: 4243, callerPtyId: 'pty-ws-sup' };
    expect(await cancel({ asSupervisor: true, taskId: 't-ab', reason: 'r', senderPtyId: 'pty-ws-sup' }, advisory)).toMatchObject({ error: expect.stringMatching(/could not trace this process/) });
    expect(supervisorCancels()).toHaveLength(0);
    try {
      setPaneOfPeer(async () => ({ workspaceId: 'ws-sup', ptyId: 'pty-ws-sup' }));
      expect(await cancel({ asSupervisor: true, taskId: 't-ab', reason: 'r' }, advisory)).toMatchObject({ ok: true });
    } finally {
      setPaneOfPeer(null);
    }
  });

  it('the operator lane, main itself, plugin hosts, bots, commander tokens, fenced workers, stale claims and non-local callers are refused even with a verified pane', async () => {
    const peer = vi.fn(async () => ({ workspaceId: 'ws-sup', ptyId: 'pty-ws-sup' }));
    const lanes: Array<Partial<RpcContext>> = [
      { operator: true }, { firstParty: true }, { hostedWorkspace: 'ws-sup' }, { bot: {} as RpcContext['bot'] },
      { commanderWorkspace: 'ws-sup' }, { fencedWorker: true }, { origin: 'remote' },
    ];
    for (const lane of lanes) {
      const res = await a2aSupervisorCaller('m', {}, { ...supCtx, ...lane } as RpcContext, { paneOfPeer: peer, peerClass: other, platform: 'darwin' });
      expect(res).toEqual({ ok: false, error: 'm: as the task supervisor, only an agent pane may call' });
    }
    expect(await a2aSupervisorCaller('m', {}, { origin: 'local', workspaceClaim: { kind: 'stale' } }, { paneOfPeer: peer, peerClass: other, platform: 'darwin' }))
      .toEqual({ ok: false, error: 'm: as the task supervisor, the workspace you claimed is gone' });
    expect(peer).not.toHaveBeenCalled();
  });

  it('Windows fails closed, a bound claim included (its pid is taken as sent there)', async () => {
    const peer = vi.fn(async () => ({ workspaceId: 'ws-sup', ptyId: 'pty-ws-sup' }));
    for (const ctx of [{ origin: 'local' } as RpcContext, supCtx]) {
      expect(await a2aSupervisorCaller('m', {}, ctx, { paneOfPeer: peer, peerClass: other, platform: 'win32' })).toMatchObject({ ok: false, error: expect.stringMatching(/not available on Windows/) });
    }
    expect(peer).not.toHaveBeenCalled();
  });

  it('other methods do not take as_supervisor', async () => {
    expect(await call('a2a.task.update', { asSupervisor: true, taskId: 't-ab', status: 'failed' })).toMatchObject({ error: expect.stringMatching(/only a2a.task.query and a2a.task.cancel/) });
  });
});

describe('the Inbox record queue', () => {
  it('a record survives a renderer that does not take it, and is sent once it does', async () => {
    let fails = 2;
    const got: string[] = [];
    const q = new TaskSupervisorRecords({
      deliver: (r) => { if (fails-- > 0) throw new Error('renderer timed out'); got.push(r.text); },
      wait: async () => undefined,
    });
    q.begin('rpc-1', { supervisorWorkspaceId: 'ws-sup', reason: 'r' });
    q.noteEvent({ type: 'a2a.supervisor.committed', data: { rpcId: 'rpc-1', taskId: 't1', workspaceId: 'ws-b' } });
    q.noteEvent({ type: 'a2a.supervisor.committed', data: { rpcId: 'rpc-1', taskId: 't1', workspaceId: 'ws-b' } });
    q.end('rpc-1');
    await q.drain();
    await vi.waitFor(() => expect(got).toEqual(['ws-sup canceled 1 task (ws-b 1): "r"']), { timeout: 5_000 });
    expect(q.pending()).toHaveLength(0);
    // A commit after its call ended is not counted.
    q.noteEvent({ type: 'a2a.supervisor.committed', data: { rpcId: 'rpc-1', taskId: 't2', workspaceId: 'ws-b' } });
    expect(q.end('rpc-1')).toBeNull();
  });
});

describe('review fixes', () => {
  it('a single cancel holds to the workspaces it names', async () => {
    expect(await cancel({ asSupervisor: true, taskId: 't-ab', workspaceIds: ['ws-d'], reason: 'r' })).toEqual({ error: 'a2a.task.cancel: task t-ab is not in the named workspaces' });
    expect(svc.getTask('t-ab')?.status.state).toBe('submitted');
    expect(await cancel({ asSupervisor: true, taskId: 't-ab', workspaceIds: ['ws-a'], reason: 'r' })).toMatchObject({ ok: true });
  });

  it('a supervisor scope without as_supervisor is refused, not read as the caller\'s own workspace', async () => {
    const own: RpcContext = { origin: 'local' };
    expect(await cancel({ workspaceId: 'ws-sup', senderPtyId: 'pty-ws-sup', taskId: 't-sup', workspaceIds: ['ws-a'] }, own)).toMatchObject({ error: expect.stringMatching(/go with asSupervisor/) });
    expect(await cancel({ workspaceId: 'ws-sup', senderPtyId: 'pty-ws-sup', taskIds: ['t-sup'], allWorkspaces: true }, own)).toMatchObject({ error: expect.stringMatching(/go with asSupervisor/) });
    expect(svc.getTask('t-sup')?.status.state).toBe('submitted');
    const mcpSrc = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'mcp', 'index.ts'), 'utf8');
    expect(mcpSrc).toMatch(/if \(\(workspace_ids !== undefined \|\| all_workspaces !== undefined\) && as_supervisor !== true\)/);
    expect(mcpSrc).toMatch(/if \(workspace_ids !== undefined && as_supervisor !== true\)/);
  });

  it('as_supervisor is refused from a shared Codex app-server session, a bound pane claim included', async () => {
    peerClassOf = (pid) => (pid === 4242 ? 'shared-server' : 'other');
    expect(await cancel({ asSupervisor: true, taskId: 't-ab', reason: 'r' })).toMatchObject({ error: expect.stringMatching(/not available from a shared Codex app-server session/) });
    expect(await query({ asSupervisor: true })).toMatchObject({ error: expect.stringMatching(/not available from a shared Codex app-server session/) });
    peerClassOf = () => 'other';
    // A thread or caller pid param marks a shared-server session, whatever the peer is.
    expect(await cancel({ asSupervisor: true, taskId: 't-ab', reason: 'r', codexThreadId: 'th-1' })).toMatchObject({ error: expect.stringMatching(/shared Codex app-server/) });
    expect(await query({ asSupervisor: true, codexCallerPid: 4242 })).toMatchObject({ error: expect.stringMatching(/shared Codex app-server/) });
    // A peer that can't be told, or no peer pid at all, is refused too.
    peerClassOf = () => 'unknown';
    expect(await query({ asSupervisor: true })).toMatchObject({ error: expect.stringMatching(/could not check which process is calling/) });
    peerClassOf = () => 'other';
    const { peerPid: _omit, ...noPeer } = supCtx;
    expect(await query({ asSupervisor: true }, noPeer)).toMatchObject({ error: expect.stringMatching(/could not read which process is calling/) });
    expect(supervisorCancels()).toHaveLength(0);
    expect(svc.getTask('t-ab')?.status.state).toBe('submitted');
    expect(await cancel({ asSupervisor: true, taskId: 't-ab', reason: 'r' })).toMatchObject({ ok: true });
  });

  it('a browser-only claim is refused even when the peer walk finds a pane', async () => {
    const peer = vi.fn(async () => ({ workspaceId: 'ws-sup', ptyId: 'pty-ws-sup' }));
    const ctx: RpcContext = { origin: 'local', workspaceClaim: { kind: 'bound', workspaceId: 'ws-sup', browserOnly: true } };
    expect(await a2aSupervisorCaller('m', {}, ctx, { paneOfPeer: peer, peerClass: other, platform: 'darwin' })).toEqual({ ok: false, error: 'm: as the task supervisor, a browser-only claim may not call' });
    expect(peer).not.toHaveBeenCalled();
  });

  it('a grant revoked while main reads the pane tree is not sent to the daemon', async () => {
    sendToRendererMock.mockImplementation(async (_win: unknown, method: string, params: Record<string, unknown>) => {
      if (method === 'pane.list') {
        mainGrant = null;
        return [{ id: `${String(params.workspaceId)}-p`, surfacePtyIds: [`pty-${String(params.workspaceId)}`] }];
      }
      return { ok: true };
    });
    expect(await cancel({ asSupervisor: true, taskId: 't-ab', reason: 'r' })).toEqual({ error: REVOKED });
    mainGrant = { workspaceId: 'ws-sup', epoch: 7 };
    expect(await query({ asSupervisor: true })).toEqual({ error: `a2a.task.query: ${TASK_SUPERVISOR_REVOKED}` });
    expect(daemonCalls.filter((c) => c.params.asSupervisor === true)).toHaveLength(0);
    expect(svc.getTask('t-ab')?.status.state).toBe('submitted');
  });

  it('a task that ended before its turn in a bulk cancel is reported unchanged, not canceled', async () => {
    beforeSupervisorCancel = async (taskId) => {
      if (taskId !== 't-ca') return;
      await svc.transition({ taskId, to: 'working', callerWorkspaceId: 'ws-a' });
      await svc.transition({ taskId, to: 'failed', callerWorkspaceId: 'ws-a', evidence: { summary: 'gave up' } });
    };
    const res = await cancel({ asSupervisor: true, taskIds: ['t-ab', 't-ca'], allWorkspaces: true, reason: 'r' });
    expect(res).toMatchObject({ canceled: ['t-ab'], unchanged: [{ taskId: 't-ca', state: 'failed' }], refused: [] });
    expect(delivered[0].count).toBe(1);
  });

  it('a commit whose answer is lost still stops the worker, updates the cache and makes a record', async () => {
    answerLost = (taskId) => taskId === 't-ab';
    expect(await cancel({ asSupervisor: true, taskId: 't-ab', reason: 'r' })).toMatchObject({ error: expect.stringMatching(/did not answer/) });
    await vi.waitFor(() => expect(rendererCancels()).toHaveLength(1), { timeout: 5_000 });
    expect(worker.cancel).toHaveBeenCalledWith('t-ab');
    expect(rendererCancels()[0][2]).toMatchObject({ taskId: 't-ab', daemonCommitted: true, workspaceId: 'ws-sup' });
    expect(delivered).toHaveLength(1);
  });

  it('a commit that arrives after its call ended makes a record of its own', () => {
    const q = new TaskSupervisorRecords({ deliver: (r) => { delivered.push(r); } });
    q.begin('rpc-late', { supervisorWorkspaceId: 'ws-sup', reason: 'r' });
    expect(q.end('rpc-late')).toBeNull();
    q.noteEvent({ type: 'a2a.supervisor.committed', data: { rpcId: 'rpc-late', taskId: 't9', workspaceId: 'ws-b' } });
    expect(delivered.map((r) => r.text)).toEqual(['ws-sup canceled 1 task (ws-b 1): "r"']);
  });

  it('a full queue dropping its oldest record during a delivery loses no other record', async () => {
    const got: string[] = [];
    let release: () => void = () => undefined;
    let first = true;
    const q = new TaskSupervisorRecords({
      deliver: async (r) => {
        if (first) { first = false; await new Promise<void>((resolve) => { release = resolve; }); }
        got.push(r.rpcId);
      },
    });
    const one = (id: string) => {
      q.begin(id, { supervisorWorkspaceId: 'ws-sup', reason: 'r' });
      q.noteEvent({ type: 'a2a.supervisor.committed', data: { rpcId: id, taskId: `t-${id}`, workspaceId: 'ws-b' } });
      q.end(id);
    };
    one('r0');
    for (let i = 1; i <= TASK_SUPERVISOR_RECORD_QUEUE_MAX; i++) one(`r${i}`);
    release();
    await vi.waitFor(() => expect(q.pending()).toHaveLength(0), { timeout: 5_000 });
    expect(got).toContain('r1');
    expect(got).toHaveLength(TASK_SUPERVISOR_RECORD_QUEUE_MAX + 1);
  });

  it('an untitled task\'s message text never reaches supervisor rows', async () => {
    await create('t-untitled', 'ws-a', 'ws-b', { title: 'private reply text', history: [{ kind: 'message', messageId: 'm2', role: 'user', parts: [{ kind: 'text', text: 'private reply text' }] }] });
    const res = await query({ asSupervisor: true });
    expect(JSON.stringify(res)).not.toContain('private reply text');
  });
});
