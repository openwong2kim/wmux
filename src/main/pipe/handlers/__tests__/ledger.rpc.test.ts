import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskLedger } from '../../../../daemon/ledger/TaskLedger';
import { registerLedgerRpc } from '../ledger.rpc';
import type { RpcContext } from '../../../../shared/rpc';
import { conversationFolders, noteConversationSaved, setConversationMarkSaver, __resetConversationMarksForTesting, conversationMarks, setSignedInStaysOut, startConversation } from '../../../factory/conversationMarks';

type Handler = (params: Record<string, unknown>, ctx?: RpcContext) => Promise<unknown>;

let dir: string;
let ledger: TaskLedger;
let handlers: Map<string, Handler>;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-ledger-rpc-'));
  ledger = new TaskLedger({ dir });
  await ledger.register({ id: 'wtask-1', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-brain', title: 'lane' });
  await ledger.register({ id: 'wtask-9', taskWorkspaceId: 'ws-task-9', ownerWorkspaceId: 'ws-stranger', title: 'other' });
  handlers = new Map();
  const router = { register: (m: string, h: Handler) => handlers.set(m, h) };
  registerLedgerRpc(router as never, () => null, {
    getLedger: () => ledger,
    resolveCallerWorkspace: async (pty) => (pty === 'pty-task' ? 'ws-task' : null),
  });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const call = (m: string, p: Record<string, unknown>, ctx?: RpcContext) => handlers.get(m)!(p, ctx);
const brainCtx = { commanderWorkspace: 'ws-brain' } as RpcContext;

describe('ledger.list', () => {
  it('a commander lists only the tasks its workspace owns', async () => {
    const res = (await call('ledger.list', {}, brainCtx)) as { ok: boolean; actor: unknown; entries: { id: string }[] };
    expect(res.ok).toBe(true);
    expect(res.actor).toEqual({ kind: 'brain', workspaceId: 'ws-brain' });
    expect(res.entries.map((e) => e.id)).toEqual(['wtask-1']);
  });

  it('a worker lists its own task by resolved senderPtyId; an unresolvable caller is refused', async () => {
    const res = (await call('ledger.list', { senderPtyId: 'pty-task' })) as { entries: { id: string }[] };
    expect(res.entries.map((e) => e.id)).toEqual(['wtask-1']);
    const denied = (await call('ledger.list', { senderPtyId: 'pty-nope' })) as { ok: boolean; error: { code: string } };
    expect(denied.ok).toBe(false);
    expect(denied.error.code).toBe('NOT_AUTHORIZED');
  });
});

describe('ledger.update', () => {
  it('a worker that leaves the task out reports on the open task of its own workspace', async () => {
    const ok = (await call('ledger.update', { senderPtyId: 'pty-task', status: 'review_requested', expectedRev: 1, summary: 'done' })) as { ok: boolean; entry: { id: string; status: string } };
    expect(ok.ok).toBe(true);
    expect(ok.entry).toMatchObject({ id: 'wtask-1', status: 'review_requested' });
  });

  it('a worker with no open task of its own, or the brain without a task id, is refused; a wrong id names the worker\'s own task', async () => {
    const wrong = (await call('ledger.update', { senderPtyId: 'pty-task', taskId: 'wtask-guess', status: 'review_requested', expectedRev: 1 })) as { error: { code: string; message: string } };
    expect(wrong.error.code).toBe('NOT_FOUND');
    expect(wrong.error.message).toContain('your task is wtask-1 at rev 1');
    await call('ledger.update', { senderPtyId: 'pty-task', taskId: 'wtask-1', status: 'failed', expectedRev: 1 });
    const none = (await call('ledger.update', { senderPtyId: 'pty-task', status: 'review_requested', expectedRev: 2 })) as { ok: boolean; error: { code: string } };
    expect(none.error.code).toBe('NOT_FOUND');
    const brain = (await call('ledger.update', { status: 'failed', expectedRev: 1 }, brainCtx)) as { error: { code: string } };
    expect(brain.error.code).toBe('INVALID_ARGUMENT');
  });

  it('a worker hands its task to review with the rev it read; a stale rev is refused', async () => {
    const ok = (await call('ledger.update', { senderPtyId: 'pty-task', taskId: 'wtask-1', status: 'review_requested', expectedRev: 1, summary: 'gate green' })) as { ok: boolean; entry: { status: string; rev: number } };
    expect(ok.ok).toBe(true);
    expect(ok.entry.status).toBe('review_requested');
    expect(ok.entry.rev).toBe(2);
    const stale = (await call('ledger.update', { senderPtyId: 'pty-task', taskId: 'wtask-1', status: 'working', expectedRev: 1 })) as { ok: boolean; error: { code: string } };
    expect(stale.ok).toBe(false);
    expect(stale.error.code).toBe('STALE_REV');
  });

  it('a worker cannot complete or touch a stranger task; the brain completes only after the gate runner recorded a pass', async () => {
    const notMine = (await call('ledger.update', { senderPtyId: 'pty-task', taskId: 'wtask-9', status: 'failed', expectedRev: 1 })) as { error: { code: string } };
    expect(notMine.error.code).toBe('NOT_AUTHORIZED');
    await call('ledger.update', { senderPtyId: 'pty-task', taskId: 'wtask-1', status: 'review_requested', expectedRev: 1 });
    const selfCertify = (await call('ledger.update', { senderPtyId: 'pty-task', taskId: 'wtask-1', status: 'completed', expectedRev: 2 })) as { error: { code: string } };
    expect(selfCertify.error.code).toBe('NOT_AUTHORIZED');
    const noGate = (await call('ledger.update', { taskId: 'wtask-1', status: 'completed', expectedRev: 2 }, brainCtx)) as { error: { code: string } };
    expect(noGate.error.code).toBe('GATE_REQUIRED');
    // A caller-supplied gate is refused outright — for the brain AND the worker.
    const wireGate = (await call('ledger.update', { taskId: 'wtask-1', status: 'completed', expectedRev: 2, gate: { exitCode: 0, tail: 'ok', at: 1, command: 'npm test' } }, brainCtx)) as { error: { code: string } };
    expect(wireGate.error.code).toBe('INVALID_ARGUMENT');
    const workerGate = (await call('ledger.update', { senderPtyId: 'pty-task', taskId: 'wtask-1', status: 'working', expectedRev: 2, gate: { exitCode: 0 } })) as { error: { code: string } };
    expect(workerGate.error.code).toBe('INVALID_ARGUMENT');
    expect(ledger.get('wtask-1')?.gate).toBeUndefined();
    await ledger.recordGate('wtask-1', { exitCode: 0, tail: 'ok', at: 1, command: 'npm test' });
    const done = (await call('ledger.update', { taskId: 'wtask-1', status: 'completed', expectedRev: 3 }, brainCtx)) as { ok: boolean; entry: { status: string } };
    expect(done.ok).toBe(true);
    expect(done.entry.status).toBe('completed');
  });

  it('clamps summary and reason bytes on the wire path', async () => {
    const res = (await call('ledger.update', { senderPtyId: 'pty-task', taskId: 'wtask-1', status: 'input_required', expectedRev: 1, summary: 'x'.repeat(10_000) })) as { ok: boolean; entry: { summary: string } };
    expect(res.ok).toBe(true);
    expect(Buffer.byteLength(res.entry.summary)).toBe(2048);
  });

  it('a bot that gets a signed-in task\'s row back is marked, on success, a stale rev and an illegal move; another task\'s row marks nothing', async () => {
    const own = new Map<string, Handler>();
    registerLedgerRpc({ register: (m: string, h: Handler) => own.set(m, h) } as never, () => null, { getLedger: () => ledger, resolveCallerWorkspace: async () => null, guestWake: () => false });
    const ctx = { commanderWorkspace: 'ws-brain', bot: { workspaceId: 'ws-brain', botId: 'bot-0000000a', role: 'lead' } } as RpcContext;
    const add = (id: string, gateway: boolean) => ledger.register({ id, taskWorkspaceId: `ws-${id}`, ownerWorkspaceId: 'ws-brain', title: id, dispatch: { origin: { kind: 'bot', botId: 'bot-0000000a' }, ...(gateway ? { connectors: ['mail'], gatewayConnectors: ['mail'] } : {}) } });
    await add('wtask-plain', false);
    await add('wtask-mail', true);
    await add('wtask-unread', true);
    await add('wtask-unwanted', true);
    for (const id of ['wtask-plain', 'wtask-mail']) await ledger.update({ id, status: 'input_required', actor: { kind: 'worker', workspaceId: `ws-${id}` }, expectedRev: 1, summary: 'Which invoice?' });
    const marksAfter = async (params: Record<string, unknown>) => {
      startConversation('bot-0000000a', { tainted: false, signedIn: false }, { fresh: true });
      const res = (await (own.get('ledger.update') as Handler)(params, ctx)) as { ok: boolean; entry?: unknown };
      expect(res.entry).toBeDefined();
      return [res.ok, conversationMarks('bot-0000000a')?.signedIn];
    };
    try {
      expect(await marksAfter({ taskId: 'wtask-plain', status: 'cancelled', expectedRev: 2 })).toEqual([true, false]);
      // The row says which bot made the write (fanoutCallerNotify.ts reads it).
      expect(ledger.get('wtask-plain')?.updatedBy).toEqual({ kind: 'brain', workspaceId: 'ws-brain', botId: 'bot-0000000a' });
      // Started from a conversation that read connected folders: noted.
      setConversationMarkSaver(async () => undefined);
      await ledger.register({ id: 'wtask-docs', taskWorkspaceId: 'ws-wtask-docs', ownerWorkspaceId: 'ws-brain', title: 'd', dispatch: { origin: { kind: 'bot', botId: 'bot-0000000a' }, readFolders: ['/docs'] } });
      await marksAfter({ taskId: 'wtask-docs', status: 'cancelled', expectedRev: 1 });
      expect(conversationFolders('bot-0000000a')).toEqual(['/docs']);
      // Its own words from a folder: the row says so, and no caller is told where the folders are.
      startConversation('bot-0000000a', { tainted: false, signedIn: false }, { fresh: true });
      await noteConversationSaved('bot-0000000a', ['connectedRead'], ['/taxes']);
      await ledger.register({ id: 'wtask-own', taskWorkspaceId: 'ws-wtask-own', ownerWorkspaceId: 'ws-brain', title: 'o', dispatch: { origin: { kind: 'bot', botId: 'bot-0000000a' } } });
      const said = await (own.get('ledger.update') as Handler)({ taskId: 'wtask-own', status: 'cancelled', expectedRev: 1, summary: 'It owes 82,000' }, ctx);
      expect(said).toMatchObject({ ok: true, entry: { status: 'cancelled', summary: 'It owes 82,000' } });
      expect(JSON.stringify(said)).not.toContain('/taxes');
      expect(ledger.get('wtask-own')?.dispatch?.readFolders).toEqual(['/taxes']);
      setConversationMarkSaver(null);
      // One that may hold something from a signed-in app writes no words there, but takes the status alone, and writes on the signed-in task itself.
      for (const id of ['wtask-may', 'wtask-may-mail']) await add(id, id === 'wtask-may-mail');
      startConversation('bot-0000000a', { tainted: false, signedIn: false }, { fresh: true, maybeSignedIn: true });
      const may = async (params: Record<string, unknown>) => (await (own.get('ledger.update') as Handler)({ status: 'cancelled', expectedRev: 1, ...params }, ctx)) as { ok: boolean };
      for (const words of [{ summary: 'Acme owes 82,000' }, { reason: 'Acme owes 82,000' }, { evidence: { items: [{ kind: 'inspection', summary: 'Acme', status: 'verified' }] } }]) {
        expect(await may({ taskId: 'wtask-may', ...words })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/this conversation may hold data from a signed-in task, .*Nothing of this update was written, the status included; to set the status, send it alone$/) } });
      }
      expect(ledger.get('wtask-may')?.rev).toBe(1);
      expect(await may({ taskId: 'wtask-may' })).toMatchObject({ ok: true });
      expect(await may({ taskId: 'wtask-may-mail', summary: 'Sent' })).toMatchObject({ ok: true });
      // Nothing reported yet: nothing to read.
      expect(await marksAfter({ taskId: 'wtask-unread', status: 'cancelled', expectedRev: 1 })).toEqual([true, false]);
      // Nor when the only words are the bot's own; refused, the row still has the worker's.
      expect(await marksAfter({ taskId: 'wtask-unwanted', status: 'cancelled', expectedRev: 1, summary: 'No longer needed' })).toEqual([true, false]);
      expect(await marksAfter({ taskId: 'wtask-mail', status: 'cancelled', expectedRev: 7, summary: 'No longer needed' })).toEqual([false, true]);
      expect(await marksAfter({ taskId: 'wtask-mail', status: 'cancelled', expectedRev: 7 })).toEqual([false, true]);
      expect(await marksAfter({ taskId: 'wtask-mail', status: 'cancelled', expectedRev: 2 })).toEqual([true, true]);
      expect(await marksAfter({ taskId: 'wtask-mail', status: 'working', expectedRev: 3 })).toEqual([false, true]);
      // A bot that goes to the web by itself gets the row without the worker's words, and no mark.
      setSignedInStaysOut(() => true);
      const mail = { taskId: 'wtask-mail', status: 'working', expectedRev: 3 };
      expect(await marksAfter(mail)).toEqual([false, false]);
      const res = (await (own.get('ledger.update') as Handler)(mail, ctx)) as { entry: Record<string, unknown> };
      expect(res.entry).toMatchObject({ id: 'wtask-mail', status: 'cancelled' });
      expect(JSON.stringify(res)).not.toContain('Which invoice?');
    } finally {
      __resetConversationMarksForTesting();
    }
  });

  it('validates the wire shape', async () => {
    const noStatus = (await call('ledger.update', { taskId: 'wtask-1', status: 'done', expectedRev: 1 }, brainCtx)) as { error: { code: string } };
    expect(noStatus.error.code).toBe('INVALID_ARGUMENT');
    const noRev = (await call('ledger.update', { taskId: 'wtask-1', status: 'failed' }, brainCtx)) as { error: { code: string } };
    expect(noRev.error.code).toBe('INVALID_ARGUMENT');
  });
});

describe('depth 1 unchanged (#3021 PR1): ledger rights read no lineage', () => {
  let rights: Map<string, Handler>;
  const callAs = (m: string, p: Record<string, unknown>) => (rights.get(m) as Handler)(p);
  beforeEach(async () => {
    // A task of the root (as main writes it at depth 1: no tree fields) and a
    // task of that task, whose dispatch names the root among its ancestors.
    await ledger.register({ id: 'wtask-d1', taskWorkspaceId: 'ws-d1', ownerWorkspaceId: 'ws-root', title: 'child', dispatch: { origin: { kind: 'pane' } } });
    await ledger.register({
      id: 'wtask-d2', taskWorkspaceId: 'ws-d2', ownerWorkspaceId: 'ws-d1', title: 'grandchild',
      dispatch: { origin: { kind: 'pane' }, root: 'ws-root', ancestors: ['ws-d1', 'ws-root'], depth: 2 },
    });
    rights = new Map();
    const router = { register: (m: string, h: Handler) => rights.set(m, h) };
    const PTY: Record<string, string> = { 'pty-root': 'ws-root', 'pty-d1': 'ws-d1' };
    registerLedgerRpc(router as never, () => null, { getLedger: () => ledger, resolveCallerWorkspace: async (pty) => PTY[pty] ?? null });
  });

  it('a root pane worker lists only the rows it owns, not a grandchild that names it as an ancestor', async () => {
    const res = (await callAs('ledger.list', { senderPtyId: 'pty-root' })) as { actor: unknown; entries: { id: string }[] };
    expect(res.actor).toEqual({ kind: 'worker', workspaceId: 'ws-root' });
    expect(res.entries.map((e) => e.id)).toEqual(['wtask-d1']);
  });

  it('a task lists its own row and the rows it owns', async () => {
    const res = (await callAs('ledger.list', { senderPtyId: 'pty-d1' })) as { entries: { id: string }[] };
    expect(res.entries.map((e) => e.id)).toEqual(['wtask-d1', 'wtask-d2']);
  });

  it('a root pane worker cannot set its child\'s or grandchild\'s row; a task sets only its own', async () => {
    const child = (await callAs('ledger.update', { senderPtyId: 'pty-root', taskId: 'wtask-d1', status: 'failed', expectedRev: 1 })) as { ok: boolean; error: { code: string } };
    expect(child.error.code).toBe('NOT_AUTHORIZED');
    const grand = (await callAs('ledger.update', { senderPtyId: 'pty-root', taskId: 'wtask-d2', status: 'failed', expectedRev: 1 })) as { ok: boolean; error: { code: string } };
    expect(grand.error.code).toBe('NOT_AUTHORIZED');
    const ofChild = (await callAs('ledger.update', { senderPtyId: 'pty-d1', taskId: 'wtask-d2', status: 'failed', expectedRev: 1 })) as { ok: boolean; error: { code: string } };
    expect(ofChild.error.code).toBe('NOT_AUTHORIZED');
    const own = (await callAs('ledger.update', { senderPtyId: 'pty-d1', taskId: 'wtask-d1', status: 'review_requested', expectedRev: 1 })) as { ok: boolean };
    expect(own.ok).toBe(true);
  });
});
