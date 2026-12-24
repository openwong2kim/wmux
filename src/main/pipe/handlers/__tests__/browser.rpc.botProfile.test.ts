// A bot's browser worker acts only on tabs that run in its own bot's profile,
// and nobody's profile switch moves such a tab.

import { beforeEach, describe, expect, it, vi } from 'vitest';

// Which systems bots browse on: the same answer here on every one.
const pages = vi.hoisted(() => ({ supported: true }));
vi.mock('../../../../shared/botPages', async (original) => ({ ...await original<object>(), botPagesSupported: () => pages.supported }));

import type { BrowserWindow } from 'electron';
import { RpcRouter } from '../../RpcRouter';
import { MASKED_WORLD, personLeaves, personOpens, readsMasked, sleepingMarks } from '../../../browser-session/maskedReads';
import { setBotBrowserState } from '../../../browser-session/BotBrowserState';
import { registerBrowserRpc } from '../browser.rpc';
import { leadsToThisComputer, validateResolvedNavigationUrl } from '../../../security/navigationPolicy';
import { paneClaimOn } from './claimedCaller';
import { deliberateSleep } from '../../../../test-utils/waitFor';
import { browserWorkerAnswer } from '../../../browser-session/botBrowserAccess';
import { BROWSER_WORKER_REFUSED_RPC, BROWSER_WORKER_RPC } from '../../../../shared/botBrowser';

const { sessions, contents, sendToRendererMock } = vi.hoisted(() => {
  const made = new Map<string, unknown>();
  return {
    sessions: {
      from: (partition: string) => {
        if (!made.has(partition)) made.set(partition, { partition, on: vi.fn(), setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() });
        return made.get(partition);
      },
    },
    contents: new Map<number, { session: unknown; isDestroyed: () => boolean; once: () => void; debugger: { sendCommand: ReturnType<typeof vi.fn>; isAttached: () => boolean; on: () => void }; insertText: ReturnType<typeof vi.fn>; sendInputEvent: ReturnType<typeof vi.fn>; getURL: () => string; mainFrame: { framesInSubtree: Array<{ url: string }> } }>(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each case stubs its own argument shape
    sendToRendererMock: vi.fn(async (..._args: any[]): Promise<unknown> => ({ ok: true })),
  };
});
vi.mock('electron', () => ({
  app: { on: vi.fn(), isReady: () => false },
  session: { fromPartition: (p: string) => sessions.from(p) },
  webContents: { fromId: (id: number) => contents.get(id) },
}));
vi.mock('../../../security/navigationPolicy', () => ({ validateResolvedNavigationUrl: vi.fn(async () => ({ valid: true })), leadsToThisComputer: vi.fn(async (u: string) => /\/\/(localhost|127\.)/.test(u)) }));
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
let held: string[];
let router: RpcRouter;
let help: ReturnType<typeof registerBrowserRpc>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a partial manager
let cdp: any;

function tab(surfaceId: string, id: number, partition: string): Tab {
  contents.set(id, {
    session: sessions.from(partition), isDestroyed: () => false, once: () => undefined, getURL: () => `https://${surfaceId}.example`,
    // A page that takes no payment: one document, no card fields.
    mainFrame: { framesInSubtree: [{ url: `https://${surfaceId}.example/` }] },
    debugger: {
      sendCommand: vi.fn(async (method: string, p?: { expression?: string }) => (method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'top', loaderId: 'l', url: '' } } }
        : method === 'Page.createIsolatedWorld' ? { executionContextId: 7 } : { result: { value: p?.expression?.includes('isContentEditable') ? 'yes' : p?.expression?.includes('cardFieldsIn') ? { card: 'none', frames: [], ageMs: 9_000 } : surfaceId } })),
      isAttached: () => true,
      on: () => undefined,
    },
    insertText: vi.fn(async () => undefined),
    sendInputEvent: vi.fn(),
  });
  const botId = /(bot-[0-9a-f]{8})$/.exec(partition)?.[1];
  return { surfaceId, webContentsId: id, targetId: `t-${surfaceId}`, workspaceId: WS, ...(botId && { botId }) };
}

beforeEach(() => {
  contents.clear();
  sendToRendererMock.mockReset();
  sendToRendererMock.mockImplementation(async () => ({ ok: true }));
  backend = 'builtin';
  pages.supported = true;
  asleep = [];
  held = [];
  tabs = [tab('own', 1, own), tab('owners', 2, 'persist:wmux-default'), tab('others', 3, `persist:wmux-${OTHER}`)];
  const find = (surfaceId?: string) => (surfaceId ? tabs.find((t) => t.surfaceId === surfaceId) : tabs.filter((t) => !t.botId).pop()) ?? null;
  cdp = {
    getTarget: vi.fn(find),
    waitForTarget: vi.fn(async (id: string) => { const t = find(id); if (!t) throw new Error('timeout'); return t; }),
    isDiscarded: (id: string) => asleep.some((t) => t.surfaceId === id),
    ensureAwake: vi.fn(async (id?: string) => { const t = asleep.find((x) => x.surfaceId === id) ?? null; if (t) tabs.push(t); return t; }),
    botOfTab: (id: string) => [...tabs, ...asleep].find((t) => t.surfaceId === id)?.botId,
    workspaceOfTab: (id: string) => [...tabs, ...asleep].find((t) => t.surfaceId === id)?.workspaceId,
    sleepingBotTab: (botId: string) => asleep.filter((t) => t.botId === botId).pop()?.surfaceId,
    forget: vi.fn((id: string) => { asleep = asleep.filter((t) => t.surfaceId !== id); }),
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
  help = registerBrowserRpc(router, () => null as unknown as BrowserWindow, cdp as never, { get: () => backend } as never,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      refusal: (id: string) => (held.includes(id) ? new Error(`${id} is held`) : null),
      watch: () => () => null,
      get: (id: string) => ({ surfaceId: id, active: false, mode: held.includes(id) ? 'user' : 'agent' }),
      forget: vi.fn(),
      list: () => held.map((surfaceId) => ({ surfaceId, mode: 'user' })),
    } as never);
});

const send = (pty: string, method: string, params: Record<string, unknown> = {}) =>
  router.dispatch({ id: method, method: method as never, params: { workspaceId: WS, ...params }, clientName: 'claude-code', callerPtyId: pty, ...paneClaimOn(WS, pty) } as never, { externalWire: true });
const result = (res: unknown) => (res as { result: Record<string, unknown> }).result;
const error = (res: unknown) => (res as { error?: string }).error ?? '';

describe('a browser worker\'s tabs', () => {
  it('what the person types from their phone is masked and noted before it goes in; they still get their picture', async () => {
    const wc = contents.get(1)! as unknown as { on: unknown; mainFrame: { url: string }; insertText: ReturnType<typeof vi.fn> };
    wc.on = () => undefined;
    wc.mainFrame.url = 'https://own.example/';
    const order: string[] = [];
    setBotBrowserState(null, { person: (id) => order.push(`person in ${id}, masked ${readsMasked(wc as never)}`), left: () => undefined, password: () => undefined });
    wc.insertText.mockImplementation(async () => { order.push('typed'); });
    const phone = (method: string, params: object) => router.dispatch({ id: method, method: method as never, params: { workspaceId: WS, surfaceId: 'own', ...params } } as never, { operator: true, person: true } as never);
    try {
      expect(error(await phone('browser.type.cdp', { text: 'hunter2' }))).toBe('');
      expect(order).toEqual(['person in own, masked true', 'typed']);
      expect(error(await send(WORKER, 'browser.screenshot', { surfaceId: 'own' }))).toContain('BROWSER_NO_PICTURE');
      expect(error(await phone('browser.screenshot', { format: 'jpeg' }))).not.toContain('BROWSER_NO_PICTURE');
      // Their own tabs are no bot's.
      await phone('browser.type.cdp', { text: 'x', surfaceId: 'owners' });
      expect(order.filter((o) => o.startsWith('person'))).toHaveLength(1);
    } finally {
      setBotBrowserState(null);
    }
  });

  it('a worker that types a password itself signs the profile in', async () => {
    const wc = contents.get(1)!;
    const reply = wc.debugger.sendCommand.getMockImplementation() as (m: string, p?: { expression?: string }) => Promise<unknown>;
    wc.debugger.sendCommand.mockImplementation((async (m: string, p?: { expression?: string }) => (p?.expression?.includes('isContentEditable') ? { result: { value: 'password' } } : reply(m, p))) as never);
    const noted = vi.fn();
    setBotBrowserState(null, { person: vi.fn(), left: vi.fn(), password: noted });
    try {
      expect(error(await send(WORKER, 'browser.type.cdp', { text: 'pw', surfaceId: 'own' }))).toBe('');
      expect(noted).toHaveBeenCalledExactlyOnceWith('own');
      await send(OWNER, 'browser.type.cdp', { text: 'pw', surfaceId: 'owners' });
      expect(noted).toHaveBeenCalledTimes(1);
    } finally {
      setBotBrowserState(null);
    }
  });

  it('lists a sleeping tab a person had open without its query', async () => {
    sleepingMarks.set('own', { shown: false, now: true, carry: false, visited: new Set(['https://a.test/pay']) });
    sendToRendererMock.mockImplementation(async () => ({ ok: true, action: 'list', tabs: [{ surfaceId: 'own', url: 'https://a.test/pay?name=Jane', botId: BOT }] }));
    try {
      expect((result(await send(WORKER, 'browser.tabs', { action: 'list' })).tabs as Array<{ url: string }>)[0].url).toBe('https://a.test/pay');
    } finally {
      sleepingMarks.clear();
    }
  });

  it('reads a page a person had open in the masked world only, never the page\'s own', async () => {
    const wc = contents.get(1)! as unknown as { on: unknown; getURL: () => string; mainFrame: { url: string }; debugger: { sendCommand: ReturnType<typeof vi.fn> } };
    wc.on = () => undefined;
    wc.mainFrame.url = 'https://own.example/';
    const evaluations = () => wc.debugger.sendCommand.mock.calls.filter(([m, p]) => m === 'Runtime.evaluate' && (p as { expression: string }).expression === 'read()')
      .map(([, p]) => (p as { contextId?: number }).contextId);
    await send(WORKER, 'browser.evaluate', { expression: 'read()', surfaceId: 'own' });
    expect(evaluations()).toEqual([undefined]);
    personOpens(wc as never);
    personLeaves(wc as never);
    expect(error(await send(WORKER, 'browser.evaluate', { expression: 'read()', surfaceId: 'own' }))).toBe('');
    expect(evaluations()).toEqual([undefined, 7]);
    expect(wc.debugger.sendCommand).toHaveBeenCalledWith('Page.createIsolatedWorld', { frameId: 'top', worldName: MASKED_WORLD });
    // No picture, no address with what a form put in it, no question about a field.
    expect(error(await send(WORKER, 'browser.screenshot', { surfaceId: 'own' }))).toContain('BROWSER_NO_PICTURE');
    wc.getURL = () => 'https://own.example/find?name=Jane&x="1"';
    const reply = wc.debugger.sendCommand.getMockImplementation() as (m: string, p?: object) => Promise<unknown>;
    wc.debugger.sendCommand.mockImplementation(async (m: string, p?: { expression?: string }) => (p?.expression === 'read()' ? { result: { value: { url: wc.getURL(), text: `URL: ${wc.getURL()} end` } } } : reply(m, p)));
    expect(result(await send(WORKER, 'browser.evaluate', { expression: 'read()', surfaceId: 'own' })).value).toEqual({ url: 'https://own.example/find', text: 'URL: https://own.example/find end' });
    expect(error(await send(WORKER, 'browser.click.cdp', { selector: '#band option:checked', surfaceId: 'own' }))).toContain('BROWSER_FIELD_MASKED');
    expect(error(await send(WORKER, 'browser.drag.cdp', { sourceSelector: '#a', targetSelector: 'input[/**/value^=h]', surfaceId: 'own' }))).toContain('BROWSER_FIELD_MASKED');
    // A world that cannot be made is an error, not a look at the page itself.
    wc.debugger.sendCommand.mockImplementation(async (m: string) => {
      if (m === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top', loaderId: 'l2', url: '' } } };
      if (m === 'Page.createIsolatedWorld') throw new Error('gone');
      return { result: { value: 'typed' } };
    });
    expect(error(await send(WORKER, 'browser.evaluate', { expression: 'read()', surfaceId: 'own' }))).toContain('BROWSER_PAGE_BUSY');
    expect(evaluations()).toEqual([undefined, 7, 7]);
  });

  it('lists where a person is in the tab they have, not with what', async () => {
    sendToRendererMock.mockImplementation(async () => ({ ok: true, action: 'list', tabs: [{ surfaceId: 'own', url: 'https://a.test/pay?card=4242#x', botId: BOT }] }));
    const url = async () => (result(await send(WORKER, 'browser.tabs', { action: 'list' })).tabs as Array<{ url: string }>)[0].url;
    expect(await url()).toBe('https://a.test/pay?card=4242#x');
    held = ['own'];
    expect(await url()).toBe('https://a.test/pay');
  });

  it('opens, reads and wakes nothing on a system bots do not browse on yet', async () => {
    pages.supported = false;
    for (const [method, params] of [['browser.open', { url: 'https://example.com/' }], ['browser.evaluate', { expression: '1' }], ['browser.tabs', { action: 'list' }]] as const) {
      expect(JSON.stringify(await send(WORKER, method, params)), method).toContain('only on macOS for now');
    }
    expect(sendToRendererMock).not.toHaveBeenCalled();
    expect(cdp.ensureAwake).not.toHaveBeenCalled();
  });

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

  describe('on a page that takes a payment', () => {
    const cardFields = (id: number, found: string) => contents.get(id)!.debugger.sendCommand.mockImplementation(async (method: string, p?: { expression?: string }) => (
      method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'top', loaderId: 'l', url: '' } } }
        : method === 'Page.createIsolatedWorld' ? { executionContextId: 7 }
          : { result: { value: p?.expression?.includes('isContentEditable') ? 'yes' : p?.expression?.includes('cardFieldsIn') ? { card: found, frames: [], ageMs: 9_000 } : 'the page' } }));
    const INPUTS: Array<[string, Record<string, unknown>]> = [
      ['browser.click.cdp', { selector: '#pay' }], ['browser.type.cdp', { text: '\n' }], ['browser.press.cdp', { key: 'Enter' }],
      ['browser.hover.cdp', { selector: '#pay' }], ['browser.drag.cdp', { source: '#a', target: '#b' }], ['browser.evaluate', { expression: '1', input: true }],
    ];
    const takesPayment = (yes: boolean) => {
      contents.get(1)!.mainFrame.framesInSubtree = [{ url: 'https://own.example/' }, ...(yes ? [{ url: 'https://checkout.stripe.com/c/pay/1' }] : [])];
    };
    // Pointer input is a debugger command; text and keys are given to the page itself.
    const sentInput = () => { const c = contents.get(1)!; return [...c.debugger.sendCommand.mock.calls.filter(([m]) => String(m).startsWith('Input.')), ...c.insertText.mock.calls, ...c.sendInputEvent.mock.calls]; };

    it('gets no input through, one card is opened, and it waits on that card', async () => {
      takesPayment(true);
      for (const [method, params] of INPUTS) expect(error(await send(WORKER, method, { ...params, surfaceId: 'own' })), method).toContain('BROWSER_PAYMENT_PAGE');
      expect(sentInput()).toEqual([]);
      // While the owner fills the form it does not look at the tab.
      for (const method of ['browser.screenshot', 'browser.evaluate', 'browser.frames.read']) {
        expect(error(await send(WORKER, method, { expression: '1', frames: [], seed: 1, surfaceId: 'own' })), method).toContain('BROWSER_PAYMENT_PAGE');
      }
      const asked = result(await send(WORKER, 'browser.help.request', { prompt: 'please pay', surfaceId: 'own' }));
      expect(result(await send(WORKER, 'browser.help.request', { prompt: 'again', surfaceId: 'own' })).requestId).toBe(asked.requestId);
      // Only the owner ends it.
      expect(result(await send(WORKER, 'browser.help.cancel', { requestId: asked.requestId })).state).toBe('pending');
      await help.resolveFromRenderer(asked.requestId as string, 'continued');
      takesPayment(false);
      expect(result(await send(WORKER, 'browser.help.status', { requestId: asked.requestId })).state).toBe('continued');
      expect(error(await send(WORKER, 'browser.type.cdp', { text: 'thanks', surfaceId: 'own' }))).toBe('');
      expect(sentInput()).toEqual([['thanks']]);
    });

    it('prepares no yes for what the page asks; a no it may', async () => {
      const armed = vi.fn();
      Object.assign(cdp, { armDialog: armed });
      takesPayment(true);
      expect(error(await send(WORKER, 'browser.dialog.arm', { accept: false, surfaceId: 'own' }))).toBe('');
      expect(error(await send(WORKER, 'browser.dialog.arm', { accept: true, surfaceId: 'own' }))).toContain('BROWSER_PAYMENT_PAGE');
      expect(armed.mock.calls).toEqual([['own', false, undefined]]);
      takesPayment(false);
      await help.resolveFromRenderer(help.listPending()[0].requestId, 'continued');
      expect(error(await send(WORKER, 'browser.dialog.arm', { accept: true, surfaceId: 'own' }))).toBe('');
      expect(armed).toHaveBeenLastCalledWith('own', true, undefined);
    });

    it('looks at it as at any page until it tries to act there; another agent is not asked at all', async () => {
      takesPayment(true);
      expect(result(await send(WORKER, 'browser.evaluate', { expression: '1', surfaceId: 'own' }))).toMatchObject({ value: 'own' });
      contents.get(2)!.mainFrame.framesInSubtree = [{ url: 'https://checkout.stripe.com/c/pay/1' }];
      expect(error(await send(OWNER, 'browser.type.cdp', { text: 'x', surfaceId: 'owners' }))).toBe('');
    });

    it('never sees a filled card field, whether or not anyone is asked; empty ones it may read, not photograph', async () => {
      cardFields(1, 'filled');
      for (const method of ['browser.screenshot', 'browser.evaluate', 'browser.frames.read']) {
        expect(error(await send(WORKER, method, { expression: '1', frames: [], seed: 1, surfaceId: 'own' })), method).toContain('card field of this page is filled in');
      }
      expect(help.listPending()).toEqual([]);
      cardFields(1, 'empty');
      expect(result(await send(WORKER, 'browser.evaluate', { expression: '1', surfaceId: 'own' }))).toMatchObject({ value: 'the page' });
      expect(error(await send(WORKER, 'browser.screenshot', { surfaceId: 'own' }))).toContain('no picture');
      cardFields(2, 'filled');
      expect(result(await send(OWNER, 'browser.evaluate', { expression: '1', surfaceId: 'owners' }))).toMatchObject({ value: 'the page' });
    });

    it('while the owner pays, the worker neither leaves, closes nor opens over that page', async () => {
      takesPayment(true);
      await send(WORKER, 'browser.type.cdp', { text: 'x', surfaceId: 'own' });
      sendToRendererMock.mockClear();
      sendToRendererMock.mockImplementation(async (_w: unknown, m: string, p?: { action?: string }) => (m === 'browser.tabs' && p?.action === 'list' ? { ok: true, action: 'list', tabs: [{ surfaceId: 'own', url: 'u', botId: BOT }] } : { ok: true }));
      const calls: Array<[string, Record<string, unknown>]> = [
        ['browser.navigate', { url: 'https://a.example', surfaceId: 'own' }], ['browser.goBack', { surfaceId: 'own' }], ['browser.close', { surfaceId: 'own' }], ['browser.close', {}],
        ['browser.tabs', { action: 'close', surfaceId: 'own' }], ['browser.open', { url: 'https://a.example', openerKey: 'k' }], ['browser.open', { url: 'https://a.example' }],
      ];
      for (const [method, params] of calls) expect(JSON.stringify(await send(WORKER, method, params)), `${method} ${JSON.stringify(params)}`).toContain('BROWSER_PAYMENT_PAGE');
      expect(sendToRendererMock.mock.calls.filter(([, m, p]) => !(m === 'browser.tabs' && p.action === 'list') && m !== 'surface.focus')).toEqual([]);
      await help.resolveFromRenderer(help.listPending()[0].requestId, 'continued');
      expect(error(await send(WORKER, 'browser.goBack', { surfaceId: 'own' }))).not.toContain('BROWSER_PAYMENT_PAGE');
    });

    // What each look at the page finds, in turn (the last one stays).
    const looks = (...found: Array<{ card: string; ageMs: number }>) => contents.get(1)!.debugger.sendCommand.mockImplementation(async (method: string, p?: { expression?: string }) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top', loaderId: 'l', url: '' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
      if (p?.expression?.includes('cardFieldsIn')) return { result: { value: { frames: [], ...(found.length > 1 ? found.shift() : found[0]) } } };
      return { result: { value: p?.expression?.includes('elementFromPoint') ? true : { x: 5, y: 5 } } };
    });

    it('input waits until a page has been there a moment, and finds a form added meanwhile', async () => {
      vi.useFakeTimers();
      try {
        looks({ card: 'none', ageMs: 500 }, { card: 'empty', ageMs: 4_001 });
        const late = send(WORKER, 'browser.type.cdp', { text: 'x', surfaceId: 'own' });
        await vi.advanceTimersByTimeAsync(3_400);
        expect(help.listPending()).toEqual([]);
        await vi.advanceTimersByTimeAsync(200);
        expect(error(await late)).toContain('BROWSER_PAYMENT_PAGE');
        expect(sentInput()).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a form added while the pointer was on its way is found before the press', async () => {
      looks({ card: 'none', ageMs: 9_000 }, { card: 'empty', ageMs: 9_000 });
      expect(error(await send(WORKER, 'browser.click.cdp', { selector: '#pay', surfaceId: 'own' }))).toContain('BROWSER_PAYMENT_PAGE');
      expect(sentInput().some(([, p]) => (p as unknown as { type: string }).type === 'mousePressed')).toBe(false);
      looks({ card: 'none', ageMs: 9_000 });
      await help.resolveFromRenderer(help.listPending()[0].requestId, 'continued');
      expect(error(await send(WORKER, 'browser.click.cdp', { selector: '#ok', surfaceId: 'own' }))).toBe('');
      expect(sentInput().some(([, p]) => (p as unknown as { type: string }).type === 'mousePressed')).toBe(true);
    });

    it('a page that came up while the pointer was on its way is not pressed, and not waited for', async () => {
      looks({ card: 'none', ageMs: 9_000 }, { card: 'none', ageMs: 3_900 });
      expect(error(await send(WORKER, 'browser.click.cdp', { selector: '#go', surfaceId: 'own' }))).toContain('BROWSER_PAGE_BUSY');
      expect(sentInput().some(([, p]) => (p as unknown as { type: string }).type === 'mousePressed')).toBe(false);
    });

    it('a target a banner moved while the page was looked at again is not pressed', async () => {
      let hits = 0;
      const run = async (stillThere: boolean) => {
        hits = 0;
        looks({ card: 'none', ageMs: 9_000 });
        const answer = contents.get(1)!.debugger.sendCommand.getMockImplementation() as unknown as (method: string, p?: { expression?: string }) => Promise<unknown>;
        contents.get(1)!.debugger.sendCommand.mockImplementation(async (method: string, p?: { expression?: string }) => (
          p?.expression?.includes('const hit = document.elementFromPoint(') ? { result: { value: ++hits === 1 || stillThere } } : answer(method, p)));
        return error(await send(WORKER, 'browser.click.cdp', { selector: '#go', surfaceId: 'own' }));
      };
      expect(await run(false)).toContain('the target moved');
      expect(sentInput().some(([, p]) => (p as unknown as { type: string }).type === 'mousePressed')).toBe(false);
      expect(await run(true)).toBe('');
    });

    it('sends no input once the call is too old, whatever it waited for; a slow address check is cut off', async () => {
      vi.useFakeTimers();
      try {
        looks({ card: 'none', ageMs: 9_000 });
        // The address answers, but only after the caller gave up.
        vi.mocked(validateResolvedNavigationUrl).mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ valid: true } as never), 30_000)));
        contents.get(1)!.getURL = () => 'https://slow.example/';
        let answer: unknown;
        void send(WORKER, 'browser.type.cdp', { text: 'x', surfaceId: 'own' }).then((r) => { answer = r; });
        await vi.advanceTimersByTimeAsync(6_100);
        expect(error(answer as never)).toContain('BROWSER_PAGE_BUSY');
        await vi.advanceTimersByTimeAsync(40_000);
        expect(sentInput()).toEqual([]);
        // The page answers the last look late: past the deadline nothing goes in.
        vi.mocked(validateResolvedNavigationUrl).mockImplementation(async () => ({ valid: true }) as never);
        contents.get(1)!.getURL = () => 'https://own.example/';
        const quick = contents.get(1)!.debugger.sendCommand.getMockImplementation() as unknown as (method: string, p?: { expression?: string }) => Promise<unknown>;
        let hits = 0;
        contents.get(1)!.debugger.sendCommand.mockImplementation(async (method: string, p?: { expression?: string }) => {
          if (p?.expression?.includes('const hit = document.elementFromPoint(') && ++hits === 2) await deliberateSleep(9_000, 'a page that answers late (fake timers)');
          return quick(method, p);
        });
        const late = send(WORKER, 'browser.click.cdp', { selector: '#go', surfaceId: 'own' });
        await vi.advanceTimersByTimeAsync(12_000);
        expect(error(await late)).toContain('BROWSER_PAGE_BUSY');
        expect(sentInput().some(([, p]) => (p as unknown as { type: string }).type === 'mousePressed')).toBe(false);
      } finally {
        vi.mocked(validateResolvedNavigationUrl).mockImplementation(async () => ({ valid: true }) as never);
        vi.useRealTimers();
      }
    });

    it('a page that keeps changing is answered before the caller gives up, and gets no input afterwards', async () => {
      vi.useFakeTimers();
      try {
        looks({ card: 'none', ageMs: 100 });
        let answer: unknown;
        void send(WORKER, 'browser.type.cdp', { text: 'x', surfaceId: 'own' }).then((r) => { answer = r; });
        await vi.advanceTimersByTimeAsync(6_100);
        expect(error(answer as never)).toContain('BROWSER_PAGE_BUSY');
        await vi.advanceTimersByTimeAsync(20_000);
        expect(sentInput()).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reads the address again after the wait: a page that led elsewhere meanwhile gets nothing', async () => {
      vi.useFakeTimers();
      vi.mocked(validateResolvedNavigationUrl).mockImplementation(async (url) => (String(url).startsWith('http://10.') ? { valid: false, reason: 'private address' } : { valid: true }) as never);
      try {
        looks({ card: 'none', ageMs: 500 }, { card: 'none', ageMs: 4_100 });
        const typed = send(WORKER, 'browser.type.cdp', { text: 'x', surfaceId: 'own' });
        await vi.advanceTimersByTimeAsync(1_000);
        contents.get(1)!.getURL = () => 'http://10.0.0.7/admin';
        await vi.advanceTimersByTimeAsync(3_000);
        expect(error(await typed)).toContain('BROWSER_ADDRESS_REFUSED');
        expect(sentInput()).toEqual([]);
      } finally {
        vi.mocked(validateResolvedNavigationUrl).mockImplementation(async () => ({ valid: true }) as never);
        vi.useRealTimers();
      }
    });

    it('a page that does not answer gets no input either', async () => {
      contents.get(1)!.debugger.sendCommand.mockImplementation(async () => { throw new Error('gone'); });
      expect(error(await send(WORKER, 'browser.type.cdp', { text: 'x', surfaceId: 'own' }))).toContain('BROWSER_PAGE_BUSY');
    });
  });

  it('does not open over a tab the owner has taken', async () => {
    held = ['own'];
    sendToRendererMock.mockImplementation(async (_w: unknown, m: string) => (m === 'browser.tabs' ? { ok: true, action: 'list', tabs: [{ surfaceId: 'own', url: 'u', botId: BOT }] } : { ok: true }));
    for (const params of [{ openerKey: 'k' }, {}]) expect(error(await send(WORKER, 'browser.open', { url: 'https://a.example', ...params }))).toContain('own is held');
    expect(sendToRendererMock.mock.calls.every(([, m]) => m === 'browser.tabs')).toBe(true);
  });

  it('opens and acts on no page of this computer, and says who does; another caller still may', async () => {
    sendToRendererMock.mockImplementation(async (_w: unknown, m: string) => (m === 'browser.tabs' ? { ok: true, action: 'list', tabs: [] } : { ok: true, surfaceId: 'own' }));
    for (const [method, params] of [['browser.open', {}], ['browser.navigate', { surfaceId: 'own' }], ['browser.tabs', { action: 'new' }]] as const) {
      expect(JSON.stringify(await send(WORKER, method, { ...params, url: 'http://localhost:3000/' })), method).toContain('An ordinary worker does that');
    }
    expect(sendToRendererMock.mock.calls.filter(([, m]) => m === 'browser.open' || m === 'browser.navigate')).toEqual([]);
    contents.get(1)!.getURL = () => 'http://127.0.0.1:8080/';
    expect(error(await send(WORKER, 'browser.screenshot', { surfaceId: 'own' }))).toContain('this computer');
    vi.mocked(leadsToThisComputer).mockClear();
    await send(OWNER, 'browser.navigate', { url: 'http://localhost:3000/', surfaceId: 'owners' });
    expect(leadsToThisComputer).not.toHaveBeenCalled();
  });

  it('neither acts nor looks where a link led to an address it may not open; it may leave', async () => {
    contents.get(1)!.getURL = () => 'http://10.0.0.7/admin';
    vi.mocked(validateResolvedNavigationUrl).mockImplementation(async (url) => (String(url).startsWith('http://10.') ? { valid: false, reason: 'private address' } : { valid: true }) as never);
    try {
      for (const [method, params] of [['browser.evaluate', { expression: '1' }], ['browser.screenshot', {}], ['browser.type.cdp', { text: 'x' }]] as const) {
        expect(error(await send(WORKER, method, { ...params, surfaceId: 'own' })), method).toContain('BROWSER_ADDRESS_REFUSED');
      }
      expect(error(await send(WORKER, 'browser.goBack', { surfaceId: 'own' }))).not.toContain('BROWSER_ADDRESS_REFUSED');
    } finally {
      vi.mocked(validateResolvedNavigationUrl).mockImplementation(async () => ({ valid: true }) as never);
    }
  });

  it('every method it has either needs no tab, or never lands on another one', async () => {
    tabs = tabs.filter((t) => t.surfaceId !== 'own');
    const noTab = ['browser.open', 'browser.tabs', 'browser.surface.adopt', 'browser.navigationPolicy.get', 'browser.cdp.info', 'browser.lease.renew', 'browser.lease.release', 'browser.help.status', 'browser.help.cancel'];
    for (const method of BROWSER_WORKER_RPC) {
      if (noTab.includes(method)) continue;
      const res = await send(WORKER, method, { expression: '1', url: 'https://example.com', selector: '#a', key: 'a', text: 'a' });
      if (method === 'browser.lease.acquire') expect(result(res)).toEqual({ token: null });
      else if (method === 'browser.lifecycle.get') expect(result(res)).toEqual({ entries: [] });
      else expect(error(res), method).toContain('BROWSER_NO_TARGET');
    }
    for (const id of [2, 3]) expect(contents.get(id)?.debugger.sendCommand).not.toHaveBeenCalled();
  });

  it('does not wait for a sleeping tab that was closed', async () => {
    tabs = tabs.filter((t) => t.surfaceId !== 'own');
    asleep = [tab('own-asleep', 11, own), tab('own-closed', 12, own)];
    sendToRendererMock.mockImplementation(async (_w: unknown, method: string) => (method === 'surface.list' ? [{ id: 'own-asleep' }] : { ok: true }));
    expect(result(await send(WORKER, 'browser.evaluate', { expression: '1' }))).toMatchObject({ value: 'own-asleep' });
    expect(cdp.ensureAwake.mock.calls.map((c: unknown[]) => c[0])).toEqual(['own-asleep']);
    asleep = [tab('own-closed', 12, own)];
    expect(error(await send(WORKER, 'browser.evaluate', { expression: '1', surfaceId: 'own-closed' }))).toContain('closed or still loading');
    expect(cdp.ensureAwake).toHaveBeenCalledTimes(1);
    // The bot's tab in another task's workspace is left as it is.
    asleep = [{ ...tab('own-elsewhere', 13, own), workspaceId: 'ws-2' }];
    cdp.forget.mockClear();
    expect(error(await send(WORKER, 'browser.evaluate', { expression: '1', surfaceId: 'own-elsewhere' }))).toContain('BROWSER_NOT_OWNED');
    expect(cdp.forget).not.toHaveBeenCalled();
  });
});

describe('a bot\'s tab, for everyone else', () => {
  const operator = (method: string, params: Record<string, unknown>) =>
    router.dispatch({ id: method, method: method as never, params: { workspaceId: WS, ...params } } as never, { operator: true });

  it('is refused to another agent in every method that names it, awake or asleep', async () => {
    asleep = [tab('own-asleep', 11, own)];
    // Named by no tab: a token, or a setting.
    const methods = [...BROWSER_WORKER_RPC, ...BROWSER_WORKER_REFUSED_RPC].filter((m) => m !== 'browser.tabs');
    for (const surfaceId of ['own', 'own-asleep']) {
      for (const method of methods) {
        const res = await send(OWNER, method, { surfaceId, expression: '1', url: 'https://example.com', action: 'get' });
        // One main does not register here answers as an unknown method.
        if (error(res).includes('Unknown method')) continue;
        expect(error(res), `${method} ${surfaceId}`).toContain('BROWSER_NOT_OWNED');
      }
      for (const action of ['select', 'close']) {
        expect(result(await send(OWNER, 'browser.tabs', { action, surfaceId }))).toMatchObject({ ok: false, error: { code: 'BROWSER_TABS_SCOPE_REFUSED' } });
      }
    }
    expect(sendToRendererMock).not.toHaveBeenCalled();
    expect(cdp.ensureAwake).not.toHaveBeenCalled();
  });

  it('gives no target for a tab found to be a bot\'s only once it loaded', async () => {
    const late = tab('late', 21, own);
    cdp.waitForTarget = vi.fn(async () => { tabs.push(late); return late; });
    expect(result(await send(OWNER, 'browser.cdp.target', { surfaceId: 'late' }))).toEqual({ error: 'timeout waiting for webview CDP target' });
    tabs = tabs.filter((t) => t !== late);
    expect(result(await operator('browser.cdp.target', { surfaceId: 'late' }))).toMatchObject({ surfaceId: 'late' });
  });

  it('is not in another agent\'s list; the owner sees and reaches it', async () => {
    sendToRendererMock.mockImplementation(async (_w: unknown, _m: string, p: { action?: string }) =>
      (p.action === 'list' ? { ok: true, action: 'list', tabs: [{ surfaceId: 'owners', url: '' }, { surfaceId: 'own', url: '', botId: BOT }] } : { ok: true, action: p.action, tab: { surfaceId: 'own', url: '' } }));
    const ids = (res: unknown) => (result(res).tabs as Array<{ surfaceId: string }>).map((t) => t.surfaceId);
    expect(ids(await send(OWNER, 'browser.tabs', { action: 'list' }))).toEqual(['owners']);
    expect(ids(await operator('browser.tabs', { action: 'list' }))).toEqual(['owners', 'own']);
    expect(result(await operator('browser.evaluate', { surfaceId: 'own', expression: '1' }))).toMatchObject({ value: 'own' });
    await operator('browser.tabs', { action: 'select', surfaceId: 'own' });
    expect(sendToRendererMock.mock.calls.at(-1)?.[2]).toMatchObject({ action: 'select', botTabs: 'any' });
  });

  it('is told to the window as out of reach while main does not know it yet', async () => {
    await send(OWNER, 'browser.close', { surfaceId: 'loading' });
    expect(sendToRendererMock.mock.calls.at(-1)?.slice(1)).toEqual(['browser.close', { surfaceId: 'loading', workspaceId: WS }]);
    await send(WORKER, 'browser.close', { surfaceId: 'own' });
    expect(sendToRendererMock.mock.calls.at(-1)?.[2]).toMatchObject({ surfaceId: 'own', botTabs: BOT });
    sendToRendererMock.mockImplementation(async () => ({ ok: true, action: 'list', tabs: [{ surfaceId: 'loading', url: '', botId: BOT }, { surfaceId: 'fresh', url: '' }] }));
    expect(error(await send(OWNER, 'browser.surface.adopt', { surfaceId: 'loading', openerKey: 'k' }))).toContain('BROWSER_NOT_OWNED');
    expect(result(await send(OWNER, 'browser.surface.adopt', { surfaceId: 'fresh', openerKey: 'k' }))).toEqual({ ok: true, owner: 'mine' });
  });

  it('is not navigated when it finishes loading while the address is checked', async () => {
    const late = tab('late', 21, own);
    vi.mocked(validateResolvedNavigationUrl).mockImplementationOnce(async () => { tabs.push(late); return { valid: true } as never; });
    expect(error(await send(OWNER, 'browser.navigate', { surfaceId: 'late', url: 'https://example.com' }))).toContain('BROWSER_NOT_OWNED');
    expect(contents.get(21)?.debugger.sendCommand).not.toHaveBeenCalled();
  });

  it('taken over by the owner, does not stop another agent closing its own unnamed one', async () => {
    held = ['own'];
    sendToRendererMock.mockImplementation(async (_w: unknown, method: string) => (method === 'surface.list' ? [{ id: 'own', surfaceType: 'browser' }, { id: 'owners', surfaceType: 'browser' }] : { ok: true }));
    expect(result(await send(OWNER, 'browser.close'))).toMatchObject({ ok: true });
    held = ['owners'];
    expect(error(await send(OWNER, 'browser.close'))).toContain('held');
  });
});
