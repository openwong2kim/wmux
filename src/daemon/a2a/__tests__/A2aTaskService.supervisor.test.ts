// #3068: the task supervisor on the daemon's task log. The grant held here
// can only refuse: a cancel or a query goes through only when main's stamp
// names the workspace and epoch held, checked inside the task lock.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { AppendOnlyLog } from '../../eventlog/AppendOnlyLog';
import { A2aTaskService } from '../A2aTaskService';
import { DaemonSupervisorGrant, registerSupervisorGrantRpc } from '../supervisorGrant';
import { supervisorCancel, supervisorQuery } from '../supervisorTaskRpc';
import { parsePublicCreateTask } from '../publicCreateParams';
import { COMPANY_BRIEF_KIND } from '../../../shared/company';
import { remoteWorkspaceId } from '../../../shared/a2aRemoteDelivery';
import { A2A_SUPERVISOR_RPC, TASK_SUPERVISOR_REVOKED, type TaskSupervisorGrant } from '../../../shared/a2aTaskSupervisor';
import type { Task } from '../../../shared/types';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-a2a-supervisor-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const REVOKED = `a2a.task.cancel: ${TASK_SUPERVISOR_REVOKED}`;

function setup(initial: TaskSupervisorGrant = { workspaceId: 'ws-sup', epoch: 7 }) {
  const log = new AppendOnlyLog({ dir, fsync: () => undefined });
  log.open();
  const holder = new DaemonSupervisorGrant();
  holder.set(initial);
  const svc = new A2aTaskService({ log, origin: { machineId: 'm1', daemonEpoch: 1 }, supervisorGrant: () => holder.get() });
  return { log, svc, holder };
}

async function create(svc: A2aTaskService, id: string, from: string, to: string, extra: Partial<Parameters<A2aTaskService['createTask']>[0]> = {}): Promise<void> {
  const r = await svc.createTask({ id, title: `title ${id}`, from: { workspaceId: from, name: from, paneId: `${from}-p` }, to: { workspaceId: to, name: to, paneId: `${to}-p` }, ...extra });
  expect(r.ok).toBe(true);
}

const brief = { kind: 'message' as const, messageId: 'm-brief', role: 'user' as const, parts: [{ kind: 'data' as const, data: { kind: COMPANY_BRIEF_KIND } }] };
const cancels = (log: AppendOnlyLog) => log.readAllRecords().filter((r) => (r.payload as { kind?: string }).kind === 'task.cancel');
const asSupervisor = (taskId: string, grantEpoch = 7, extra: Record<string, unknown> = {}) => ({
  taskId, callerWorkspaceId: 'ws-sup', callerPaneId: 'sup-p', supervisor: { reason: 'stale work', grantEpoch, ...extra },
});

describe('A2aTaskService supervisor cancel', () => {
  it('cancels another workspace pair\'s task, records actedBy and the supervisor pane, and leaves sender and receiver as they were', async () => {
    const { log, svc } = setup();
    await create(svc, 't1', 'ws-a', 'ws-b');
    const committed: string[] = [];
    const res = await svc.cancelTask({ ...asSupervisor('t1'), supervisor: { reason: 'stale work', grantEpoch: 7, onCommitted: (t: Task) => committed.push(t.id) } });
    expect(res.ok).toBe(true);
    const task = svc.getTask('t1') as Task;
    expect(task.status).toMatchObject({ state: 'canceled', actedBy: { workspaceId: 'ws-sup', reason: 'stale work' } });
    expect(task.metadata.from.workspaceId).toBe('ws-a');
    expect(task.metadata.to.workspaceId).toBe('ws-b');
    expect(committed).toEqual(['t1']);
    const [rec] = cancels(log);
    expect(rec.payload).toMatchObject({ supervisor: { workspaceId: 'ws-sup', paneId: 'sup-p', reason: 'stale work', grantEpoch: 7 } });
    expect(rec.authContext).toMatchObject({ verifiedWorkspaceId: 'ws-sup', principalId: 'pane:ws-sup/sup-p' });
  });

  it('actedBy survives a restart (restoreFromLog)', async () => {
    const { svc } = setup();
    await create(svc, 't1', 'ws-a', 'ws-b');
    expect((await svc.cancelTask(asSupervisor('t1'))).ok).toBe(true);
    const log2 = new AppendOnlyLog({ dir, fsync: () => undefined });
    log2.open();
    const restored = new A2aTaskService({ log: log2, origin: { machineId: 'm1', daemonEpoch: 1 } });
    restored.restoreFromLog();
    expect(restored.getTask('t1')?.status.actedBy).toEqual({ workspaceId: 'ws-sup', reason: 'stale work' });
  });

  it('no grant, a grant for another workspace, a revoked grant or a stale epoch is refused with nothing written', async () => {
    const { log, svc, holder } = setup(null);
    await create(svc, 't1', 'ws-a', 'ws-b');
    expect(await svc.cancelTask(asSupervisor('t1'))).toEqual({ ok: false, error: REVOKED });
    holder.set({ workspaceId: 'ws-other', epoch: 7 });
    expect(await svc.cancelTask(asSupervisor('t1'))).toEqual({ ok: false, error: REVOKED });
    holder.set({ workspaceId: 'ws-sup', epoch: 8 });
    // Main still stamps the old epoch 7 after a revoke and a new grant.
    expect(await svc.cancelTask(asSupervisor('t1', 7))).toEqual({ ok: false, error: REVOKED });
    holder.set(null);
    expect(await svc.cancelTask(asSupervisor('t1', 8))).toEqual({ ok: false, error: REVOKED });
    expect(cancels(log)).toHaveLength(0);
    expect(svc.getTask('t1')?.status.state).toBe('submitted');
  });

  it('remote and company tasks are refused inside the lock, before the idempotency and ended-task checks', async () => {
    const { log, svc } = setup();
    await create(svc, 't-remote', 'ws-a', remoteWorkspaceId('link1'));
    await create(svc, 't-co', 'ws-a', 'ws-b', { history: [brief] });
    // Ended already: still refused, so the refusal comes before the ended-task no-op.
    expect((await svc.cancelTask({ taskId: 't-co', callerWorkspaceId: 'ws-a', trustedLane: true })).ok).toBe(true);
    expect(await svc.cancelTask(asSupervisor('t-remote'))).toEqual({ ok: false, error: 'a2a.task.cancel: a task shared with another PC is not canceled by the task supervisor' });
    expect(await svc.cancelTask(asSupervisor('t-co'))).toEqual({ ok: false, error: 'a2a.task.cancel: a company task is not canceled by the task supervisor' });
    expect(cancels(log).filter((r) => (r.payload as { supervisor?: unknown }).supervisor)).toHaveLength(0);
  });

  it('not found is reported as not found', async () => {
    const { svc } = setup();
    expect(await svc.cancelTask(asSupervisor('t-none'))).toEqual({ ok: false, error: 'a2a.task.cancel: task not found: t-none' });
  });

  it('a dry run and an already-ended task write nothing and report no commit', async () => {
    const { log, svc } = setup();
    await create(svc, 't1', 'ws-a', 'ws-b');
    await create(svc, 't-done', 'ws-a', 'ws-b');
    expect((await svc.cancelTask({ taskId: 't-done', callerWorkspaceId: 'ws-a' })).ok).toBe(true);
    const before = cancels(log).length;
    const committed: string[] = [];
    const onCommitted = (t: Task) => committed.push(t.id);
    expect(await svc.cancelTask({ ...asSupervisor('t1'), dryRun: true, supervisor: { reason: 'r', grantEpoch: 7, onCommitted } })).toMatchObject({ ok: true, dryRun: true });
    expect(await svc.cancelTask({ ...asSupervisor('t-done'), supervisor: { reason: 'r', grantEpoch: 7, onCommitted } })).toMatchObject({ ok: true });
    expect(committed).toEqual([]);
    expect(cancels(log)).toHaveLength(before);
    expect(svc.getTask('t1')?.status.state).toBe('submitted');
  });
});

describe('A2aTaskService supervisor query', () => {
  it('rows carry only the allowed fields, never a message, and the named workspaces only', async () => {
    const { svc } = setup();
    const said = { kind: 'message' as const, messageId: 'm1', role: 'user' as const, parts: [{ kind: 'text' as const, text: 'private reply text' }] };
    await create(svc, 't-ab', 'ws-a', 'ws-b', { history: [said] });
    await create(svc, 't-cd', 'ws-c', 'ws-d');
    await create(svc, 't-co', 'ws-a', 'ws-c', { history: [brief] });
    const res = svc.querySupervisorTasks({ callerWorkspaceId: 'ws-sup', grantEpoch: 7, workspaceIds: ['ws-a'] });
    if (!res.ok) throw new Error(res.error);
    expect(res.rows.map((r) => r.id).sort()).toEqual(['t-ab', 't-co']);
    expect(JSON.stringify(res.rows)).not.toContain('private reply text');
    const row = res.rows.find((r) => r.id === 't-ab');
    expect(Object.keys(row ?? {}).sort()).toMatchInlineSnapshot(`
      [
        "createdAt",
        "flags",
        "from",
        "id",
        "state",
        "title",
        "to",
        "updatedAt",
      ]
    `);
    expect(row?.from).toEqual({ workspaceId: 'ws-a', paneId: 'ws-a-p' });
    expect(res.rows.find((r) => r.id === 't-co')?.flags).toEqual({ company: true });
  });

  it('a stale epoch is refused', () => {
    const { svc } = setup({ workspaceId: 'ws-sup', epoch: 9 });
    expect(svc.querySupervisorTasks({ callerWorkspaceId: 'ws-sup', grantEpoch: 7 })).toEqual({ ok: false, error: `a2a.task.query: ${TASK_SUPERVISOR_REVOKED}` });
  });
});

describe('supervisorTaskRpc (the daemon pipe side)', () => {
  const wire = (taskId: string, extra: Record<string, unknown> = {}) => ({
    asSupervisor: true, taskId, workspaceId: 'ws-sup', callerPaneId: 'sup-p', grantEpoch: 7, reason: 'stale work', rpcId: 'rpc-1', ...extra,
  });

  it('is answered for the app\'s connection only, and needs a stamp and a reason', async () => {
    const { svc } = setup();
    await create(svc, 't1', 'ws-a', 'ws-b');
    const sent: unknown[] = [];
    const deps = (firstParty: boolean) => ({ service: svc, firstParty, sendToCaller: (e: unknown) => { sent.push(e); } });
    expect(await supervisorCancel(wire('t1'), deps(false))).toMatchObject({ ok: false, error: expect.stringMatching(/answered for the app only/) });
    expect(supervisorQuery({ asSupervisor: true, workspaceId: 'ws-sup', callerPaneId: 'sup-p', grantEpoch: 7 }, deps(false))).toMatchObject({ ok: false });
    expect(await supervisorCancel(wire('t1', { grantEpoch: undefined }), deps(true))).toMatchObject({ ok: false, error: expect.stringMatching(/grantEpoch is required/) });
    expect(await supervisorCancel(wire('t1', { reason: '  ' }), deps(true))).toMatchObject({ ok: false, error: expect.stringMatching(/reason/) });
    expect(svc.getTask('t1')?.status.state).toBe('submitted');
    expect(await supervisorCancel(wire('t1'), deps(true))).toMatchObject({ ok: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'a2a.supervisor.committed', sessionId: '', data: { rpcId: 'rpc-1', taskId: 't1', workspaceId: 'ws-b', task: { id: 't1', status: { state: 'canceled' } } } });
  });

  it('a stale or revoked stamp from main is refused, even after another client set the daemon copy', async () => {
    const { svc, holder } = setup(null);
    await create(svc, 't1', 'ws-a', 'ws-b');
    // A client that identified as the app: the set itself is accepted.
    let setRpc: ((p: Record<string, unknown>, ctx: { clientId: string }) => Promise<unknown>) | undefined;
    registerSupervisorGrantRpc({ onRpc: (m, h) => { if (m === A2A_SUPERVISOR_RPC.set) setRpc = h as typeof setRpc; }, isFirstParty: () => true }, holder);
    expect(await setRpc?.({ grant: { workspaceId: 'ws-sup', epoch: 99 } }, { clientId: 'c-other' })).toEqual({ ok: true });
    const deps = { service: svc, firstParty: true, sendToCaller: () => undefined };
    // Main's grant is epoch 7 (or none): its stamp is not the one set here.
    expect(await supervisorCancel(wire('t1'), deps)).toEqual({ ok: false, error: REVOKED });
    expect(await supervisorCancel(wire('t1', { grantEpoch: undefined }), deps)).toMatchObject({ ok: false });
    expect(svc.getTask('t1')?.status.state).toBe('submitted');
  });

  it('the daemon check only refuses stale stamps: a client classified as the app that sets the copy and sends the same epoch passes it', async () => {
    // A known limit: authority is decided in main; at the daemon the token is the boundary.
    const { svc, holder } = setup(null);
    await create(svc, 't1', 'ws-a', 'ws-b');
    holder.set({ workspaceId: 'ws-sup', epoch: 99 });
    expect(await supervisorCancel(wire('t1', { grantEpoch: 99 }), { service: svc, firstParty: true, sendToCaller: () => undefined })).toMatchObject({ ok: true });
  });
});

describe('review fixes', () => {
  it('a revoked grant is reported before a missing task, so a bulk cancel stops on it', async () => {
    const { svc } = setup({ workspaceId: 'ws-sup', epoch: 8 });
    expect(await svc.cancelTask(asSupervisor('t-none', 7))).toEqual({ ok: false, error: REVOKED });
  });

  it('a title taken from the message is left out of supervisor rows; a title the sender named is kept', async () => {
    const { svc } = setup();
    const said = { kind: 'message' as const, messageId: 'm1', role: 'user' as const, parts: [{ kind: 'text' as const, text: 'private message start' }] };
    await create(svc, 't-derived', 'ws-a', 'ws-b', { title: 'private message start', history: [said] });
    await create(svc, 't-named', 'ws-a', 'ws-b', { title: 'Release notes', titleExplicit: true });
    const res = svc.querySupervisorTasks({ callerWorkspaceId: 'ws-sup', grantEpoch: 7 });
    if (!res.ok) throw new Error(res.error);
    expect(JSON.stringify(res.rows)).not.toContain('private message start');
    expect(res.rows.find((r) => r.id === 't-named')?.title).toBe('Release notes');
    expect(res.rows.find((r) => r.id === 't-derived')?.title).toBe('');
  });

  it('titleExplicit is taken from the app\'s connection only', () => {
    const base = { title: 't', from: { workspaceId: 'a' }, to: { workspaceId: 'b' }, titleExplicit: true };
    expect(parsePublicCreateTask(base, { firstParty: true })).toMatchObject({ ok: true, input: { titleExplicit: true } });
    const other = parsePublicCreateTask(base, { firstParty: false });
    expect(other.ok && 'titleExplicit' in other.input).toBe(false);
  });
});
