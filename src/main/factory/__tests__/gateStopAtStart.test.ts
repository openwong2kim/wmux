// The work-items module itself finishes what a quit left between a stopped
// task and its work item (gateStop.ts settleGateStops): its own start, on the
// live ports, with the ledger and the items on real files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TaskLedger } from '../../../daemon/ledger/TaskLedger';
import { setTaskLedgerForTests } from '../../deck/taskLedgerHost';
import { BotWorkItemStore, botAdd, botLink, getBotWorkItemStore } from '../botWorkItems';
import type { FactoryHostDeps, FactoryRpcModule } from '../factoryHost';
import { setHandoffRouter, type HandoffRouter } from '../handoffRouter';

const registered = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../factoryHost', async (original) => ({
  ...(await original<typeof import('../factoryHost')>()),
  registerFactoryRpcModule: (name: string, register: unknown) => { registered.set(name, register); },
}));
await import('../botWorkItemsModule');

const BOT = 'bot-0000000a';
const system = { kind: 'system' as const, workspaceId: 'ws-daemon' };
let dir = '';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-stop-start-')); });
afterEach(() => {
  setTaskLedgerForTests(null);
  setHandoffRouter(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

it('a stopped task\'s item waits on the open question once the module has started', async () => {
  const ledger = new TaskLedger({ dir: path.join(dir, 'ledger') });
  setTaskLedgerForTests(ledger);
  await ledger.register({ id: 'wtask-a1', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-1', title: 'T', dispatch: { origin: { kind: 'bot', botId: BOT, tainted: false, guest: false }, preset: 'default' } });
  await ledger.recordGate('wtask-a1', { exitCode: 1, tail: 'x', at: 1, command: 'npm test', headSha: 'a'.repeat(40) }, system);
  expect(await ledger.changeSameFailure('wtask-a1', (f) => ({ ...f, times: 2, stopped: true, askId: 'h-1' }))).toBe(true);
  const before = new BotWorkItemStore(dir);
  await before.mutate(BOT, 'bot', (f, at) => botAdd(f, { title: 'README work' }, 'working', at));
  await before.mutate(BOT, 'bot', (f, at) => botLink(f, 1, { kind: 'task', id: 'wtask-a1' }, at));
  setHandoffRouter({ get: () => ({ id: 'h-1', status: 'delivered' }), askedAbout: () => [] } as unknown as HandoffRouter);

  const register = registered.get('work-items') as FactoryRpcModule;
  const handle = register({ register: () => undefined, onBotRefused: () => () => undefined }, { wmuxDir: () => dir } as unknown as FactoryHostDeps);
  if (!handle) throw new Error('no handle');
  await handle.start?.();
  try {
    expect(getBotWorkItemStore()?.read(BOT)?.items[0]).toMatchObject({ status: 'needs_you', links: [{ kind: 'task', id: 'wtask-a1' }, { kind: 'ask', id: 'h-1' }] });
  } finally {
    handle.stop?.();
    await handle.dispose?.();
  }
});
