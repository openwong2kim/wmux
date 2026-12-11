// The held-delivery RPCs: the app's main process only, params checked, and the
// list paged under the control-line budget.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { registerHeldDeliveryRpc } from '../heldDeliveryRpc';
import { HeldDeliveryStore } from '../heldDeliveryStore';
import { A2A_HELD_RPC, HELD_LIST_PAGE_MAX_CHARS, PENDING_TEXT_MAX, type HeldDeliveryListResult } from '../../../shared/heldDelivery';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-held-rpc-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

type Handler = (params: Record<string, unknown>, ctx: { clientId: string }) => Promise<unknown>;

function setup(opts: { failWrite?: () => boolean } = {}) {
  const store = new HeldDeliveryStore({
    dir,
    runId: 'run-1',
    taskState: () => 'open',
    session: (ptyId) => ({ incarnationId: `inc-${ptyId}` }),
    agentStamp: () => ({ pid: 10, startedAt: 1 }),
    write: () => {
      if (opts.failWrite?.()) throw new Error('disk full');
    },
  });
  const handlers = new Map<string, Handler>();
  registerHeldDeliveryRpc({ onRpc: (method, handler) => handlers.set(method, handler), isFirstParty: (id) => id === 'main' }, store);
  const call = (method: string, params: Record<string, unknown> = {}, clientId = 'main') => {
    const handler = handlers.get(method);
    if (!handler) throw new Error(`no handler for ${method}`);
    return handler(params, { clientId });
  };
  const rec = (id: string, ptyId = 'p1', text = `text ${id}`) => ({
    id, taskId: 't1', ptyId, text, agent: null, opts: {}, agentName: 'Claude Code', incarnationId: `inc-${ptyId}`, sessionStartAt: null, storedAt: Date.now(), reason: 'gate_unavailable',
  });
  return { store, call, rec };
}

describe('held delivery RPCs', () => {
  it('refuse any caller but the app, and change nothing for it', async () => {
    const { store, call, rec } = setup();
    for (const [method, params] of [
      [A2A_HELD_RPC.put, rec('h1')],
      [A2A_HELD_RPC.attempt, { id: 'h1' }],
      [A2A_HELD_RPC.settle, { id: 'h1', reason: 'x' }],
      [A2A_HELD_RPC.remove, { id: 'h1' }],
      [A2A_HELD_RPC.list, {}],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop -- one at a time
      expect(await call(method, { ...params }, 'cli')).toEqual({ ok: false, reason: 'not-allowed', error: `${method}: answered for the app only` });
    }
    expect(store.size).toBe(0);
  });

  it('check their params', async () => {
    const { call, rec } = setup();
    expect(await call(A2A_HELD_RPC.put, { ...rec('h1'), text: '' })).toMatchObject({ ok: false, reason: 'bad-request' });
    expect(await call(A2A_HELD_RPC.put, { ...rec('h1'), opts: { keepContext: 'always' } })).toMatchObject({ ok: false, reason: 'bad-request' });
    expect(await call(A2A_HELD_RPC.put, { ...rec('h1'), storedAt: 'now' })).toMatchObject({ ok: false, reason: 'bad-request' });
    expect(await call(A2A_HELD_RPC.put, rec('h1', 'p1', 'x'.repeat(PENDING_TEXT_MAX + 1)))).toEqual({ ok: false, reason: 'too-large' });
    expect(await call(A2A_HELD_RPC.attempt, {})).toMatchObject({ ok: false, reason: 'bad-request' });
    expect(await call(A2A_HELD_RPC.settle, { id: 'h1' })).toMatchObject({ ok: false, reason: 'bad-request' });
    expect(await call(A2A_HELD_RPC.remove, { id: 'h1', taskId: 't1' })).toMatchObject({ ok: false, reason: 'bad-request' });
    expect(await call(A2A_HELD_RPC.list, { cursor: -1 })).toMatchObject({ ok: false, reason: 'bad-request' });
    expect(await call(A2A_HELD_RPC.put, rec('h1'))).toEqual({ ok: true });
    expect(await call(A2A_HELD_RPC.attempt, { id: 'h1' })).toEqual({ ok: true });
    expect(await call(A2A_HELD_RPC.remove, { taskId: 't1' })).toEqual({ ok: true, removed: 1 });
  });

  it('page the list under the control-line budget, every copy listed once', async () => {
    const { call, rec } = setup();
    // Text that escapes to six characters a unit in JSON, at the longest kept.
    const wide = '\u0001'.repeat(PENDING_TEXT_MAX);
    for (let i = 0; i < 8; i++) {
      // eslint-disable-next-line no-await-in-loop -- one at a time
      expect(await call(A2A_HELD_RPC.put, rec(`h${i}`, `p${i}`, wide))).toEqual({ ok: true });
    }
    const seen: string[] = [];
    let cursor: number | undefined = 0;
    let pages = 0;
    while (cursor !== undefined) {
      // eslint-disable-next-line no-await-in-loop -- pages in order
      const page = (await call(A2A_HELD_RPC.list, { cursor })) as HeldDeliveryListResult;
      expect(JSON.stringify(page).length).toBeLessThan(HELD_LIST_PAGE_MAX_CHARS + 1_024);
      seen.push(...page.entries.map((e) => e.id));
      cursor = page.next;
      pages++;
    }
    expect(pages).toBeGreaterThan(1);
    expect(seen).toEqual(['h0', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7']);
  });

  it('a remove that could not be written answers unavailable, never ok', async () => {
    let fail = false;
    const { call, rec } = setup({ failWrite: () => fail });
    expect(await call(A2A_HELD_RPC.put, { ...rec('h1'), attemptedAt: 5 })).toEqual({ ok: true });
    fail = true;
    expect(await call(A2A_HELD_RPC.remove, { id: 'h1' })).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(await call(A2A_HELD_RPC.put, { ...rec('h2'), attemptedAt: 'soon' })).toMatchObject({ ok: false, reason: 'bad-request' });
  });
});
