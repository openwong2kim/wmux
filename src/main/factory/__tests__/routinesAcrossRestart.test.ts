// The bots' routines across app restarts, with the modules in the order the
// built app registers them: main/index.ts imports handSend.rpc, and with it
// the routines module, before factory/modules.ts, so the routines start before
// the bots module has loaded the settings and the bots.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false, on: vi.fn() }, ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() }, BrowserWindow: class {} }));

import '../../pipe/handlers/handSend.rpc';
import '../../pipe/handlers/bot.rpc';
import { RpcRouter } from '../../pipe/RpcRouter';
import type { RoutinePauseReason } from '../../../shared/botRoutine';
import { registerFactoryRpc, registeredFactoryModules, type FactoryHostDeps } from '../factoryHost';
import { DEFAULT_FACTORY_SETTINGS } from '../../../shared/factorySettings';
import { BotStore, botsFilePath } from '../botStore';
import { factorySettingsPath } from '../factorySettings';
import { TICK_MIN_MS, getRoutineStore, routinesPath } from '../routines';
import { deliberateSleep } from '../../../test-utils/waitFor';

const HOUR = 3_600_000;
let dir = '';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-routines-restart-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const deps = (): FactoryHostDeps => ({
  getMainWindow: () => null, getDaemonClient: () => null, fanOutService: {} as FactoryHostDeps['fanOutService'],
  invokeRendererRpc: async () => undefined, resolvePtyWorkspace: async () => null, paneCwd: () => '', wmuxDir: () => dir,
});

const setEnabled = (enabled: boolean): void => {
  fs.mkdirSync(path.dirname(factorySettingsPath(dir)), { recursive: true });
  fs.writeFileSync(factorySettingsPath(dir), JSON.stringify({ ...DEFAULT_FACTORY_SETTINGS, enabled }));
};

/** One run of the app: start the modules, look, quit. */
async function launch(): Promise<Record<string, { state?: string; reason?: string; next?: number }>> {
  const host = registerFactoryRpc(new RpcRouter(), deps());
  await host.start();
  await deliberateSleep(TICK_MIN_MS + 50, 'the resume waits on the module\'s own timer, set before this one, and what must stay paused has nothing to wait for');
  const seen = Object.fromEntries((getRoutineStore()?.list() ?? []).map((r) => [r.title, { state: r.state, reason: r.paused?.reason, next: r.nextDueAt }]));
  const store = getRoutineStore();
  await host.dispose();
  await store?.flush();
  return seen;
}

it('a restart keeps a running routine running, brings back one an earlier restart left off, and no other', async () => {
  const order = registeredFactoryModules();
  expect(order.indexOf('routines')).toBeGreaterThanOrEqual(0);
  expect(order.indexOf('routines')).toBeLessThan(order.indexOf('bot-runtime'));

  const bots = new BotStore(botsFilePath(dir));
  bots.load();
  const made = bots.create({ workspaceId: 'ws-1', role: 'lead', name: 'Lead' });
  const offBot = bots.create({ workspaceId: 'ws-1', role: 'triage', name: 'Off' });
  if (!made.ok || !offBot.ok) throw new Error('create');
  bots.update(offBot.bot.id, { enabled: false });
  await bots.flush();
  const now = Date.now();
  const due = now + HOUR;
  const routine = (n: number, title: string, reason?: RoutinePauseReason, botId = made.bot.id) => ({
    id: `r-restart00${n}`, botId, workspaceId: 'ws-1', title, prompt: 'Look.', schedule: { kind: 'interval', everyMs: HOUR },
    createdAt: now - 9 * HOUR, updatedAt: now - 9 * HOUR,
    ...(reason ? { state: 'paused', paused: { reason, at: now - 9 * HOUR } } : { state: 'active', nextDueAt: due }),
  });
  fs.writeFileSync(routinesPath(dir), JSON.stringify({ version: 1, routines: [
    routine(1, 'running'), routine(2, 'left off', 'off'), routine(3, 'by the owner', 'owner'), routine(4, 'by a stop', 'stop'),
    routine(5, 'by a park', 'park'), routine(6, 'of a bot that is off', 'off', offBot.bot.id),
  ] }));

  setEnabled(true);
  const expected = (seen: Awaited<ReturnType<typeof launch>>) => {
    expect(Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, v.reason ?? v.state]))).toEqual({
      running: 'active', 'left off': 'active', 'by the owner': 'owner', 'by a stop': 'stop', 'by a park': 'park', 'of a bot that is off': 'off',
    });
    expect(seen.running.next).toBe(due);
    // Its next slot, not one of those it slept through.
    expect(seen['left off'].next).toBeGreaterThan(now);
  };
  expected(await launch());
  // The quit before it did not pause them either.
  expected(await launch());

  // The bots really off: paused, and back once they are on.
  setEnabled(false);
  expect((await launch()).running).toMatchObject({ state: 'paused', reason: 'off' });
  setEnabled(true);
  expect((await launch()).running).toMatchObject({ state: 'active' });
});
