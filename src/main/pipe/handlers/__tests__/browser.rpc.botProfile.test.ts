// A bot's browser worker acts only on tabs that run in its own bot's profile,
// and nobody's profile switch moves such a tab.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { RpcRouter } from '../../RpcRouter';
import { registerBrowserRpc } from '../browser.rpc';
import { paneClaimOn } from './claimedCaller';
import { browserWorkerAnswer } from '../../../browser-session/botBrowserAccess';

const { sessions, contents, sendToRendererMock } = vi.hoisted(() => {
  const made = new Map<string, unknown>();
  return {
    sessions: {
      from: (partition: string) => {
        if (!made.has(partition)) made.set(partition, { partition, on: vi.fn(), setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() });
        return made.get(partition);
      },
    },
    contents: new Map<number, { session: unknown; isDestroyed: () => boolean; debugger: { sendCommand: ReturnType<typeof vi.fn>; isAttached: () => boolean }; getURL: () => string }>(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each case stubs its own argument shape
    sendToRendererMock: vi.fn(async (..._args: any[]): Promise<unknown> => ({ ok: true })),
  };
});
vi.mock('electron', () => ({
  app: { on: vi.fn(), isReady: () => false },
  session: { fromPartition: (p: string) => sessions.from(p) },
  webContents: { fromId: (id: number) => contents.get(id) },
}));
vi.mock('../../../security/navigationPolicy', () => ({ validateResolvedNavigationUrl: vi.fn(async () => ({ valid: true })) }));
vi.mock('../_bridge', () => ({ sendToRenderer: sendToRendererMock }));

const BOT = 'bot-0000beef';
const OTHER = 'bot-0000cafe';
const WS = 'ws-task';
const WORKER = 'pty-worker';
const OWNER = 'pty-owner';
const own = `persist:wmux-${BOT}`;

interface Tab { surfaceId: string; webContentsId: number; targetId: string; workspaceId: string; botId?: string }
let tabs: Tab[];
let asleep: Tab[];
let backend: string;
let router: RpcRouter;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a partial manager
let cdp: any;

function tab(surfaceId: string, id: number, partition: string): Tab {
  contents.set(id, {
    session: sessions.from(partition), isDestroyed: () => false, getURL: () => `https://${surfaceId}.example`,
    debugger: { sendCommand: vi.fn(async () => ({ result: { value: surfaceId } })), isAttached: () => true },
  });
  const botId = /(bot-[0-9a-f]{8})$/.exec(partition)?.[1];
  return { surfaceId, webContentsId: id, targetId: `t-${surfaceId}`, workspaceId: WS, ...(botId && { botId }) };
}

beforeEach(() => {
  contents.clear();
  sendToRendererMock.mockReset();
  sendToRendererMock.mockImplementation(async () => ({ ok: true }));
  backend = 'builtin';
  asleep = [];
  tabs = [tab('own', 1, own), tab('owners', 2, 'persist:wmux-default'), tab('others', 3, `persist:wmux-${OTHER}`)];
  const find = (surfaceId?: string) => (surfaceId ? tabs.find((t) => t.surfaceId === surfaceId) : tabs[tabs.length - 1]) ?? null;
  cdp = {
    getTarget: vi.fn(find),
    waitForTarget: vi.fn(async (id: string) => { const t = find(id); if (!t) throw new Error('timeout'); return t; }),
    isDiscarded: (id: string) => asleep.some((t) => t.surfaceId === id),
    ensureAwake: vi.fn(async (id?: string) => { const t = asleep.find((x) => x.surfaceId === id) ?? null; if (t) tabs.push(t); return t; }),
    botOfTab: (id: string) => [...tabs, ...asleep].find((t) => t.surfaceId === id)?.botId,
    sleepingBotTab: (botId: string) => asleep.filter((t) => t.botId === botId).pop()?.surfaceId,
    listTargets: () => tabs,
    getCdpPort: () => 18800,
    setCaptureCleanup: vi.fn(),
    setCaptureAttach: vi.fn(),
    withAutomationLease: async (_s: string, fn: () => Promise<unknown>) => fn(),
    acquireRpcLease: (id: string) => `lease-${id}`,
  };
  router = new RpcRouter();
  router.setBrowserWorkerCheck((call) => browserWorkerAnswer(call, {
    taskOf: (p) => (p === WORKER ? 'wtask-1' : undefined),
    row: () => ({ taskWorkspaceId: WS, status: 'working', dispatch: { origin: { kind: 'bot', botId: BOT }, preset: 'browser' } }),
    bot: () => ({ browser: { enabled: true, source: 'bot' } }),
  }));
  registerBrowserRpc(router, () => null as unknown as BrowserWindow, cdp as never, { get: () => backend } as never);
});

const send = (pty: string, method: string, params: Record<string, unknown> = {}) =>
  router.dispatch({ id: method, method: method as never, params: { workspaceId: WS, ...params }, clientName: 'claude-code', callerPtyId: pty, ...paneClaimOn(WS, pty) } as never, { externalWire: true });
const result = (res: unknown) => (res as { result: Record<string, unknown> }).result;
const error = (res: unknown) => (res as { error?: string }).error ?? '';

describe('a browser worker\'s tabs', () => {
  it('acts on its own bot\'s tab, named or not, and on no other', async () => {
    expect(result(await send(WORKER, 'browser.evaluate', { expression: '1', surfaceId: 'own' }))).toMatchObject({ value: 'own' });
    expect(result(await send(WORKER, 'browser.evaluate', { expression: '1' }))).toMatchObject({ value: 'own' });
    for (const surfaceId of ['owners', 'others']) {
      for (const method of ['browser.evaluate', 'browser.screenshot', 'browser.close', 'browser.lease.acquire', 'browser.surface.adopt']) {
        expect(error(await send(WORKER, method, { expression: '1', surfaceId })), `${method} ${surfaceId}`).toContain('BROWSER_NOT_OWNED');
      }
      // The browser_tabs tool reads its refusals from the result.
      expect(result(await send(WORKER, 'browser.tabs', { action: 'close', surfaceId }))).toMatchObject({ ok: false, error: { code: 'BROWSER_TABS_SCOPE_REFUSED', message: expect.stringContaining('BROWSER_NOT_OWNED') } });
    }
    expect(sendToRendererMock).not.toHaveBeenCalled();
  });

  it('says a tab that is closed or still loading is just that', async () => {
    expect(error(await send(WORKER, 'browser.evaluate', { expression: '1', surfaceId: 'nowhere' }))).toContain('closed or still loading');
  });

  it('wakes its own sleeping tab, named or not, and leaves another\'s asleep', async () => {
    asleep = [tab('own-asleep', 11, own), tab('owners-asleep', 12, 'persist:wmux-default')];
    expect(result(await send(WORKER, 'browser.evaluate', { expression: '1', surfaceId: 'own-asleep' }))).toMatchObject({ value: 'own-asleep' });
    expect(error(await send(WORKER, 'browser.evaluate', { expression: '1', surfaceId: 'owners-asleep' }))).toContain('BROWSER_NOT_OWNED');
    expect(cdp.ensureAwake.mock.calls.map((c: unknown[]) => c[0])).toEqual(['own-asleep']);
    tabs = tabs.filter((t) => t.botId !== BOT);
    asleep = [tab('own-asleep', 11, own)];
    expect(result(await send(WORKER, 'browser.evaluate', { expression: '1' }))).toMatchObject({ value: 'own-asleep' });
  });

  it('still hears that its tab closed, without a wait', async () => {
    await send(WORKER, 'browser.evaluate', { expression: '1', surfaceId: 'own' });
    tabs = tabs.filter((t) => t.surfaceId !== 'own');
    for (const surfaceId of ['own', 'nowhere']) expect(result(await send(WORKER, 'browser.lifecycle.get', { surfaceId }))).toEqual({ entries: [] });
    expect(cdp.waitForTarget).not.toHaveBeenCalled();
  });

  it('asks about policy without touching a tab, and cannot paste', async () => {
    expect(result(await send(WORKER, 'browser.lease.acquire', { authorize: true }))).toMatchObject({ token: null, policy: { protected: false } });
    for (const key of ['Control+V', 'Meta+v', 'ControlOrMeta+Shift+V', 'Shift+Insert']) {
      expect(error(await send(WORKER, 'browser.press.cdp', { key, surfaceId: 'own' })), key).toContain('pasting');
    }
    for (const key of ['v', 'Enter', 'Control+A', 'Insert']) expect(error(await send(WORKER, 'browser.press.cdp', { key, surfaceId: 'own' })), key).not.toContain('pasting');
  });

  it('with no tab of its own yet, never falls back to another one', async () => {
    tabs = tabs.filter((t) => t.surfaceId !== 'own');
    expect(error(await send(WORKER, 'browser.evaluate', { expression: '1' }))).toContain('BROWSER_NO_TARGET');
    expect(result(await send(WORKER, 'browser.lease.acquire'))).toEqual({ token: null });
    expect(result(await send(WORKER, 'browser.lifecycle.get'))).toEqual({ entries: [] });
  });

  it('opens and lists in its own profile only, and gets no connection to attach with', async () => {
    sendToRendererMock.mockImplementation(async (_w: unknown, method: string, p: { action?: string }) =>
      (method === 'browser.tabs' && p.action === 'list'
        ? { ok: true, action: 'list', tabs: [{ surfaceId: 'owners', url: '' }, { surfaceId: 'own', url: '', botId: BOT }, { surfaceId: 'others', url: '', botId: OTHER }] }
        : { ok: true, action: 'new', surfaceId: 'own', tab: { surfaceId: 'own', url: '' } }));
    await send(WORKER, 'browser.open', { url: 'https://example.com' });
    await send(WORKER, 'browser.tabs', { action: 'new' });
    const partitions = sendToRendererMock.mock.calls.map((c) => c[2]).filter((p) => p.partition).map((p) => p.partition);
    expect(partitions).toEqual([own, own]);
    expect((result(await send(WORKER, 'browser.tabs', { action: 'list' })).tabs as Array<{ surfaceId: string }>).map((t) => t.surfaceId)).toEqual(['own']);
    expect(error(await send(WORKER, 'browser.open', { private: true }))).toContain('private tabs');
    const info = result(await send(WORKER, 'browser.cdp.info'));
    expect(info).not.toHaveProperty('cdpPort');
    expect(info).not.toHaveProperty('shellUrl');
    expect((info.targets as Array<{ surfaceId: string }>).map((t) => t.surfaceId)).toEqual(['own']);
  });

  it('is refused with the reason when the app browses with another browser', async () => {
    for (const other of ['chrome', 'external']) {
      backend = other;
      expect(error(await send(WORKER, 'browser.open', { url: 'https://example.com' }))).toContain('only in the built-in browser');
    }
  });

  it('leaves another agent\'s calls as they were, a bot\'s tab not reused', async () => {
    expect(result(await send(OWNER, 'browser.evaluate', { expression: '1', surfaceId: 'owners' }))).toMatchObject({ value: 'owners' });
    // A bot's tab is not offered to it, so a call that names no tab never lands there.
    expect((result(await send(OWNER, 'browser.cdp.info')).targets as Array<{ surfaceId: string }>).map((t) => t.surfaceId)).toEqual(['owners']);
    // The only normal tab is another agent's: a new one opens, the bot's is left alone.
    await send('pty-other-agent', 'browser.surface.adopt', { surfaceId: 'owners', openerKey: 'k-other' });
    sendToRendererMock.mockImplementation(async (_w: unknown, method: string, p: { action?: string }) =>
      (method === 'browser.tabs' && p.action === 'list'
        ? { ok: true, action: 'list', tabs: [{ surfaceId: 'owners', url: '' }, { surfaceId: 'own', url: '', botId: BOT }] }
        : { ok: true, action: 'new', tab: { surfaceId: 'new', url: '' } }));
    expect(result(await send(OWNER, 'browser.open', { url: 'https://example.com', openerKey: 'k-owner' }))).toMatchObject({ surfaceId: 'new' });
    expect(sendToRendererMock.mock.calls.pop()).toMatchObject([expect.anything(), 'browser.tabs', { action: 'new', partition: 'persist:wmux-default' }]);
  });
});
