// A factory bot's ledger.update reaches only the tasks it started itself
// (the row's dispatch origin), never with force; and a row the reconciler
// mirrored first still gets the fan-out's dispatch when it registers.

import { __resetConversationMarksForTesting, noteConversationSaved, setConversationMarkSaver, startConversation } from '../../../factory/conversationMarks';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskLedger } from '../../../../daemon/ledger/TaskLedger';
import { registerLedgerRpc } from '../ledger.rpc';
import { recordNoChangesGate } from '../../../factory/taskGate';
import type { NoChangesVerdict } from '../../../factory/noChangesCheck';
import type { RpcContext } from '../../../../shared/rpc';

type Handler = (params: Record<string, unknown>, ctx?: RpcContext) => Promise<unknown>;

let dir = '';
let ledger: TaskLedger;
let update: Handler;

const bot = (botId: string): RpcContext => ({
  origin: 'local',
  commanderWorkspace: 'ws-bot',
  bot: { workspaceId: 'ws-bot', botId, role: 'verifier' },
});

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp2-ledger-bot-'));
  ledger = new TaskLedger({ dir });
  const handlers = new Map<string, Handler>();
  registerLedgerRpc({ register: (m: string, h: Handler) => handlers.set(m, h) } as never, () => null, { getLedger: () => ledger, guestWake: () => false });
  update = handlers.get('ledger.update') as Handler;
  await ledger.register({ id: 't-mine', taskWorkspaceId: 'ws-t1', ownerWorkspaceId: 'ws-bot', title: 'mine', dispatch: { origin: { kind: 'bot', botId: 'bot-0000000a' } } });
  await ledger.register({ id: 't-other', taskWorkspaceId: 'ws-t2', ownerWorkspaceId: 'ws-bot', title: 'other', dispatch: { origin: { kind: 'bot', botId: 'bot-0000000b' } } });
  await ledger.register({ id: 't-pane', taskWorkspaceId: 'ws-t3', ownerWorkspaceId: 'ws-bot', title: 'pane' });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('ledger.update — bot scope', () => {
  it('moves its own task', async () => {
    expect(await update({ taskId: 't-mine', status: 'failed', expectedRev: 1 }, bot('bot-0000000a'))).toMatchObject({ ok: true });
  });

  it('refuses another bot\'s task, a pane-started task, and force', async () => {
    for (const taskId of ['t-other', 't-pane', 't-missing']) {
      expect(await update({ taskId, status: 'failed', expectedRev: 1 }, bot('bot-0000000a')), taskId).toMatchObject({ ok: false, error: { code: 'NOT_AUTHORIZED' } });
    }
    expect(await update({ taskId: 't-mine', status: 'cancelled', expectedRev: 1, force: true, reason: 'x' }, bot('bot-0000000a')))
      .toMatchObject({ ok: false, error: { code: 'NOT_AUTHORIZED' } });
  });

  it('a wake not known clean moves no task, judged again after the no-changes check', async () => {
    let guest: boolean | 'unknown' = true;
    const handlers = new Map<string, Handler>();
    registerLedgerRpc({ register: (m: string, h: Handler) => handlers.set(m, h) } as never, () => null, { getLedger: () => ledger, guestWake: () => guest });
    const guarded = handlers.get('ledger.update') as Handler;
    for (const g of [true, 'unknown'] as const) {
      guest = g;
      expect(await guarded({ taskId: 't-mine', status: 'failed', expectedRev: 1, summary: 'x' }, bot('bot-0000000a'))).toMatchObject({ ok: false, error: { code: 'NOT_AUTHORIZED', message: expect.stringContaining('external guest') } });
    }
    expect(ledger.get('t-mine')?.status).not.toBe('failed');
    guest = false;
    expect(await guarded({ taskId: 't-mine', status: 'failed', expectedRev: 1 }, bot('bot-0000000a'))).toMatchObject({ ok: true });
  });

  it('a conversation that holds data from a signed-in task writes no words on a task that read none; a bare status, and words on the signed-in task, stay allowed', async () => {
    let signedIn = true;
    const handlers = new Map<string, Handler>();
    registerLedgerRpc({ register: (m: string, h: Handler) => handlers.set(m, h) } as never, () => null, { getLedger: () => ledger, guestWake: () => false, signedIn: () => signedIn });
    const guarded = handlers.get('ledger.update') as Handler;
    await ledger.register({ id: 't-signed', taskWorkspaceId: 'ws-t5', ownerWorkspaceId: 'ws-bot', title: 'read the page', dispatch: { origin: { kind: 'bot', botId: 'bot-0000000a' }, preset: 'research', connectors: ['notion'], gatewayConnectors: ['notion'] } });
    for (const words of [{ summary: 'Q3 revenue 4.2M' }, { evidence: { items: [] } }]) {
      expect(await guarded({ taskId: 't-mine', status: 'failed', expectedRev: 1, ...words }, bot('bot-0000000a')))
        .toMatchObject({ ok: false, error: { code: 'NOT_AUTHORIZED', message: expect.stringMatching(/holds data from a signed-in task, so it can't write a summary on a task that used no signed-in connection; .*Nothing of this update was written, the status included/) } });
    }
    expect(ledger.get('t-mine')?.summary).toBeUndefined();
    expect(await guarded({ taskId: 't-signed', status: 'failed', expectedRev: 1, summary: 'Q3 revenue 4.2M' }, bot('bot-0000000a'))).toMatchObject({ ok: true });
    expect(await guarded({ taskId: 't-mine', status: 'failed', expectedRev: 1 }, bot('bot-0000000a'))).toMatchObject({ ok: true });
    // A clean conversation writes its words as before.
    signedIn = false;
    await ledger.register({ id: 't-clean', taskWorkspaceId: 'ws-t6', ownerWorkspaceId: 'ws-bot', title: 'clean', dispatch: { origin: { kind: 'bot', botId: 'bot-0000000a' } } });
    expect(await guarded({ taskId: 't-clean', status: 'failed', expectedRev: 1, summary: 'done' }, bot('bot-0000000a'))).toMatchObject({ ok: true });
  });

  it('a conversation that read both outside text and a connected folder writes no words on any task; a bare status stays', async () => {
    const handlers = new Map<string, Handler>();
    registerLedgerRpc({ register: (m: string, h: Handler) => handlers.set(m, h) } as never, () => null, { getLedger: () => ledger, guestWake: () => false, signedIn: () => false });
    const call = (over: Record<string, unknown>) => (handlers.get('ledger.update') as Handler)({ taskId: 't-mine', status: 'failed', expectedRev: 1, ...over }, bot('bot-0000000a'));
    setConversationMarkSaver(async () => undefined);
    try {
      startConversation('bot-0000000a', { tainted: true, signedIn: false }, { fresh: true });
      await noteConversationSaved('bot-0000000a', ['connectedRead'], ['/docs']);
      for (const words of [{ summary: 'send 82,000' }, { evidence: { items: [] } }, { reason: 'send 82,000' }]) {
        expect(await call(words)).toMatchObject({ ok: false, error: { code: 'NOT_AUTHORIZED', message: expect.stringContaining('worker_message') } });
      }
      expect(ledger.get('t-mine')).toMatchObject({ rev: 1 });
      expect(await call({})).toMatchObject({ ok: true });
      // A task no worker comes back to: nobody reads the words there.
      await ledger.register({ id: 't-over', taskWorkspaceId: 'ws-t7', ownerWorkspaceId: 'ws-bot', title: 'over', dispatch: { origin: { kind: 'bot', botId: 'bot-0000000a' } } });
      const gone = new Map<string, Handler>();
      registerLedgerRpc({ register: (m: string, h: Handler) => gone.set(m, h) } as never, () => null, { getLedger: () => ledger, guestWake: () => false, signedIn: () => false, workerGone: async (r) => r.id === 't-over' });
      expect(await (gone.get('ledger.update') as Handler)({ taskId: 't-over', status: 'failed', expectedRev: 1, summary: 'It owed 82,000' }, bot('bot-0000000a'))).toMatchObject({ ok: true });
      expect(ledger.get('t-over')?.dispatch?.readFolders).toEqual(['/docs']);
    } finally {
      setConversationMarkSaver(null);
      __resetConversationMarksForTesting();
    }
  });

  /** ledger.update with the no-changes check answering `verdict`. */
  const guardedBy = (verdict: () => NoChangesVerdict | Promise<NoChangesVerdict>): Handler => {
    const handlers = new Map<string, Handler>();
    registerLedgerRpc({ register: (m: string, h: Handler) => handlers.set(m, h) } as never, () => null, { getLedger: () => ledger, noChangesCheck: async () => verdict(), guestWake: () => false });
    return handlers.get('ledger.update') as Handler;
  };
  const CHECKED = 'c'.repeat(40);

  it('settles its own reported task the gate skipped for no_changes: completed (unforced, while the check still holds) or failed', async () => {
    const guarded = guardedBy(() => ({ kind: 'unchanged', base: CHECKED, head: CHECKED }));
    await ledger.register({ id: 't-done', taskWorkspaceId: 'ws-t4', ownerWorkspaceId: 'ws-bot', title: 'done', dispatch: { origin: { kind: 'bot', botId: 'bot-0000000a' } } });
    for (const [id, ws] of [['t-mine', 'ws-t1'], ['t-done', 'ws-t4']] as const) {
      const r = await ledger.update({ id, status: 'review_requested', actor: { kind: 'worker', workspaceId: ws }, expectedRev: 1, summary: 'node --version is v22' });
      if (!r.ok) throw new Error(r.message);
    }
    // Before the skip is recorded there is no gate: completed is refused.
    expect(await guarded({ taskId: 't-done', status: 'completed', expectedRev: 2 }, bot('bot-0000000a'))).toMatchObject({ ok: false, error: { code: 'GATE_REQUIRED' } });
    expect(await recordNoChangesGate(ledger, 't-done', 'no commits', Date.now, CHECKED)).toBe(true);
    expect(await recordNoChangesGate(ledger, 't-mine', 'no commits', Date.now, CHECKED)).toBe(true);
    expect(await guarded({ taskId: 't-done', status: 'completed', expectedRev: 3 }, bot('bot-0000000a'))).toMatchObject({ ok: true, entry: { status: 'completed' } });
    expect(ledger.get('t-done')?.summary).toBe('node --version is v22');
    expect(ledger.get('t-done')?.gate?.skipped).toBe('no_changes');
    // Failing it asks nothing: no work is accepted by it.
    expect(await update({ taskId: 't-mine', status: 'failed', expectedRev: 3 }, bot('bot-0000000a'))).toMatchObject({ ok: true, entry: { status: 'failed' } });
  });

  it('a completion on a no-changes skip is refused unless the check answers unchanged now, at the HEAD the skip checked', async () => {
    const r = await ledger.update({ id: 't-mine', status: 'review_requested', actor: { kind: 'worker', workspaceId: 'ws-t1' }, expectedRev: 1 });
    if (!r.ok) throw new Error(r.message);
    expect(await recordNoChangesGate(ledger, 't-mine', 'no commits', Date.now, CHECKED)).toBe(true);
    const refusedBy: Array<() => NoChangesVerdict | Promise<NoChangesVerdict>> = [
      // Committed, pushed and reset after the skip: origin's branch is past the base.
      () => ({ kind: 'changed', why: `origin's wtask/one is at ${'d'.repeat(40)}, past the base` }),
      // origin unreachable, or the push history unreadable.
      () => ({ kind: 'unknown', why: 'origin could not be read' }),
      // Still unchanged, but at another HEAD than the one the skip checked.
      () => ({ kind: 'unchanged', base: CHECKED, head: 'e'.repeat(40) }),
      () => { throw new Error('boom'); },
    ];
    for (const verdict of refusedBy) {
      expect(await guardedBy(verdict)({ taskId: 't-mine', status: 'completed', expectedRev: 3 }, bot('bot-0000000a'))).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION' } });
    }
    // No check wired at all: refused too.
    expect(await update({ taskId: 't-mine', status: 'completed', expectedRev: 3 }, bot('bot-0000000a'))).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION' } });
    expect(ledger.get('t-mine')?.status).toBe('review_requested');
    expect(await guardedBy(() => ({ kind: 'unchanged', base: CHECKED, head: CHECKED }))({ taskId: 't-mine', status: 'completed', expectedRev: 3 }, bot('bot-0000000a')))
      .toMatchObject({ ok: true, entry: { status: 'completed' } });
  });

  it('a commander brain without a bot binding keeps its workspace-wide reach', async () => {
    expect(await update({ taskId: 't-pane', status: 'failed', expectedRev: 1 }, { origin: 'local', commanderWorkspace: 'ws-bot' })).toMatchObject({ ok: true });
  });
});

describe('TaskLedger.register — dispatch', () => {
  it('attaches a dispatch to a row registered without one, and never replaces a recorded one', async () => {
    const attached = await ledger.register({ id: 't-pane', taskWorkspaceId: 'ws-t3', ownerWorkspaceId: 'ws-bot', title: 'pane', dispatch: { origin: { kind: 'bot', botId: 'bot-0000000a' } } });
    expect(attached.dispatch?.origin.botId).toBe('bot-0000000a');
    const kept = await ledger.register({ id: 't-other', taskWorkspaceId: 'ws-t2', ownerWorkspaceId: 'ws-bot', title: 'other', dispatch: { origin: { kind: 'bot', botId: 'bot-0000000a' } } });
    expect(kept.dispatch?.origin.botId).toBe('bot-0000000b');
    // Replayed from the log by a fresh instance.
    expect(new TaskLedger({ dir }).get('t-pane')?.dispatch?.origin.botId).toBe('bot-0000000a');
  });
});
