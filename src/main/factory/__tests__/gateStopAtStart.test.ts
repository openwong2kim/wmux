// The modules themselves finish what a quit left between a stopped task and its
// work item (gateStop.ts settleGateStops): their own starts, on the live ports,
// with every store on real files. In the app the work items start before the
// handoffs (main/index.ts reaches them first, through ipc/registerHandlers.ts);
// modules.ts alone starts them after.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TaskLedger } from '../../../daemon/ledger/TaskLedger';
import { raiseThreadDecisionIfFree } from '../../deck/deckDecisionStore';
import { setTaskLedgerForTests } from '../../deck/taskLedgerHost';
import { createHandoffModule } from '../../pipe/handlers/handoff.rpc';
import { BotWorkItemStore, botAdd, botLink, getBotWorkItemStore } from '../botWorkItems';
import type { FactoryHostDeps, FactoryRpcModule } from '../factoryHost';
import { HANDOFFS_FILENAME, getHandoffRouter, setHandoffRouter } from '../handoffRouter';
import type { FactoryRoomPorts } from '../roomWriter';
import '../botWorkItemsModule';

const registered = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../factoryHost', async (original) => ({
  ...(await original<typeof import('../factoryHost')>()),
  registerFactoryRpcModule: (name: string, register: unknown) => { registered.set(name, register); },
}));

const BOT = 'bot-0000000a';
const system = { kind: 'system' as const, workspaceId: 'ws-daemon' };
let dir = '';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-stop-start-')); });
afterEach(() => {
  setTaskLedgerForTests(null);
  setHandoffRouter(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

it.each([['work items', 'handoffs'], ['handoffs', 'work items']])('a stopped task\'s item waits on the open question once both have started: %s, then %s', async (first) => {
  const ledger = new TaskLedger({ dir: path.join(dir, 'ledger') });
  setTaskLedgerForTests(ledger);
  await ledger.register({ id: 'wtask-a1', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-1', title: 'T', dispatch: { origin: { kind: 'bot', botId: BOT, tainted: false, guest: false }, preset: 'default' } });
  await ledger.recordGate('wtask-a1', { exitCode: 1, tail: 'x', at: 1, command: 'npm test', headSha: 'a'.repeat(40) }, system);
  expect(await ledger.changeSameFailure('wtask-a1', (f) => ({ ...f, times: 2, stopped: true, askId: 'h-1' }))).toBe(true);
  const before = new BotWorkItemStore(dir);
  await before.mutate(BOT, 'bot', (f, at) => botAdd(f, { title: 'README work' }, 'working', at));
  await before.mutate(BOT, 'bot', (f, at) => botLink(f, 1, { kind: 'task', id: 'wtask-a1' }, at));
  const from = { kind: 'bot', workspaceId: 'ws-1', botId: BOT };
  fs.mkdirSync(path.join(dir, 'factory'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'factory', HANDOFFS_FILENAME), `${JSON.stringify({
    version: 1, id: 'h-1', runId: 'run-a', threadId: 'task:wtask-a1', depth: 0, hopsInRun: 1, from, to: { kind: 'human' }, kind: 'ask_person', taskStop: true,
    attribution: { originator: from, chain: [] }, landing: 'room+phone', payload: { title: 'Q?', body: '', refs: { taskId: 'wtask-a1' } }, status: 'delivered', createdAt: Date.now(), updatedAt: Date.now(),
  })}\n`);
  await raiseThreadDecisionIfFree('ws-1', 'task:wtask-a1', { question: 'Q?', origin: 'ask_person', handoffId: 'h-1' }, dir);

  const register = registered.get('work-items') as FactoryRpcModule;
  const workItems = register({ register: () => undefined, onBotRefused: () => () => undefined }, { wmuxDir: () => dir } as unknown as FactoryHostDeps);
  if (!workItems) throw new Error('no handle');
  const handoffs = createHandoffModule({ wmuxDir: () => dir }, () => ({ bots: { listEnabled: () => [], get: () => null }, wakes: { enqueue: () => null } } as unknown as Partial<FactoryRoomPorts>));
  const order = first === 'handoffs' ? [handoffs, workItems] : [workItems, handoffs];
  try {
    for (const m of order) await m.start?.();
    expect(getHandoffRouter()?.get('h-1')?.status).toBe('delivered');
    expect(getBotWorkItemStore()?.read(BOT)?.items[0]).toMatchObject({ status: 'needs_you', links: [{ kind: 'task', id: 'wtask-a1' }, { kind: 'ask', id: 'h-1' }] });
  } finally {
    for (const m of order) { m.stop?.(); await m.dispose?.(); }
  }
});
