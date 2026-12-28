import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { RpcRouter } from '../../RpcRouter';
import { registerBrowserRpc, untilAborted } from '../browser.rpc';
import { dispatchAsClaimedCaller } from './claimedCaller';
import { BrowserAgentControl } from '../../../browser-session/BrowserAgentControl';

const mockWebContents = {
  isDestroyed: vi.fn(() => false),
  on: vi.fn(),
  getURL: vi.fn(() => 'https://example.com'),
  debugger: { sendCommand: vi.fn(async () => ({ result: { value: 2 } })), isAttached: vi.fn(() => true) },
};

vi.mock('electron', () => ({
  webContents: { fromId: vi.fn(() => mockWebContents) },
}));
vi.mock('../../../security/navigationPolicy', () => ({
  validateResolvedNavigationUrl: vi.fn(async () => ({ valid: true })),
}));
const { sendToRendererMock } = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each case stubs its own argument shape
  sendToRendererMock: vi.fn(async (..._args: any[]): Promise<unknown> => ({ ok: true })),
}));
vi.mock('../_bridge', () => ({
  sendToRenderer: sendToRendererMock,
}));

const SURFACE = {
  surfaceId: 'tab-1', webContentsId: 42,
  targetId: 'target-1', workspaceId: 'ws-a',
};

function setup() {
  const revoked = new Map<string, Error>();
  let registered = true;
  const cdp = {
    botOfTab: () => undefined,
    getTarget: vi.fn((surfaceId?: string) => (registered && (!surfaceId || surfaceId === SURFACE.surfaceId) ? SURFACE : null)),
    waitForTarget: vi.fn(async () => SURFACE),
    ensureAwake: vi.fn(async () => null),
    listTargets: vi.fn(() => [SURFACE]),
    getCdpPort: vi.fn(() => 18800),
    setCaptureCleanup: vi.fn(),
    setCaptureAttach: vi.fn(),
    withAutomationLease: vi.fn(async (_s: string, fn: () => Promise<unknown>) => fn()),
    acquireRpcLease: vi.fn((sid: string) => `lease-for-${sid}`),
    renewRpcLease: vi.fn((token: string) => !revoked.has(token)),
    releaseRpcLease: vi.fn(() => true),
    rpcLeaseRevocation: vi.fn((token: string) => revoked.get(token)),
    watchRpcLease: vi.fn(async () => undefined),
    isDiscarded: vi.fn(() => false),
  };
  const control = new BrowserAgentControl({
    emit: () => undefined,
    cancelInFlight: (_surfaceId, error) => revoked.set('lease-held', error),
  });
  const router = dispatchAsClaimedCaller(new RpcRouter());
  registerBrowserRpc(
    router,
    () => null as unknown as BrowserWindow,
    cdp as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    control,
  );
  const cleanup = cdp.setCaptureCleanup.mock.calls[0]?.[0] as ((wcId: number) => void) | undefined;
  return { router, cdp, control, cleanup, unregister: () => { registered = false; } };
}

const acquire = (router: RpcRouter, authorize: boolean) =>
  router.dispatch({
    id: 'a',
    method: 'browser.lease.acquire',
    params: { surfaceId: SURFACE.surfaceId, workspaceId: 'ws-a', ...(authorize && { authorize: true }) },
  });

describe('browser RPC — the user paused or took over the tab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it('refuses the MCP lane\'s lease while paused, with the stable code, and leases again after Resume', async () => {
    const { router, cdp, control } = setup();
    control.apply(SURFACE.surfaceId, 'stop');

    for (const authorize of [true, false]) {
      const res = await acquire(router, authorize);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain('BROWSER_AGENT_PAUSED: the user paused agent control of this tab');
    }
    expect(cdp.acquireRpcLease).not.toHaveBeenCalled();

    control.apply(SURFACE.surfaceId, 'resume');
    const res = await acquire(router, true);
    expect(res.ok).toBe(true);
    expect(cdp.acquireRpcLease).toHaveBeenCalledWith(SURFACE.surfaceId, { download: false, step: false });
  });

  it('refuses main\'s own leased browser calls while the user has the tab, before the page is touched', async () => {
    const { router, cdp, control } = setup();
    control.apply(SURFACE.surfaceId, 'takeOver');

    const res = await router.dispatch({
      id: 'e',
      method: 'browser.evaluate',
      params: { expression: '1+1', surfaceId: SURFACE.surfaceId, workspaceId: 'ws-a' },
    });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('BROWSER_USER_IN_CONTROL');
    expect(cdp.withAutomationLease).not.toHaveBeenCalled();
    expect(mockWebContents.debugger.sendCommand).not.toHaveBeenCalled();

    // A frame read or a frame click is held the same way.
    for (const [method, extra] of [
      ['browser.evaluate', { expression: '1+1', frameId: 'F1', loaderId: 'L1' }],
      ['browser.click.cdp', { selector: '[data-wmux-ref="3"]', frameId: 'F1', loaderId: 'L1' }],
      ['browser.frames.tree', {}],
      ['browser.frames.read', { frames: [{ frameId: 'F1', loaderId: 'L1' }], seed: 1 }],
    ] as const) {
      const held = await router.dispatch({
        id: `e-${method}`,
        method,
        params: { ...extra, surfaceId: SURFACE.surfaceId, workspaceId: 'ws-a' },
      });
      expect(held.ok, method).toBe(false);
      if (!held.ok) expect(held.error).toContain('BROWSER_USER_IN_CONTROL');
    }
    expect(mockWebContents.debugger.sendCommand).not.toHaveBeenCalled();

    control.apply(SURFACE.surfaceId, 'handBack');
    const after = await router.dispatch({
      id: 'e2',
      method: 'browser.evaluate',
      params: { expression: '1+1', surfaceId: SURFACE.surfaceId, workspaceId: 'ws-a' },
    });
    expect(after.ok).toBe(true);
  });

  it('refuses an upload into a tab the user paused, before any path check or page command', async () => {
    const { router, cdp, control } = setup();
    control.apply(SURFACE.surfaceId, 'stop');

    const res = await router.dispatch({
      id: 'u',
      method: 'browser.upload.cdp',
      params: { files: ['/tmp/x'], surfaceId: SURFACE.surfaceId, workspaceId: 'ws-a' },
    });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('BROWSER_AGENT_PAUSED');
    expect(cdp.withAutomationLease).not.toHaveBeenCalled();
    expect(mockWebContents.debugger.sendCommand).not.toHaveBeenCalled();
  });

  it('a renew of a lease the user ended fails with the reason, so the op in flight stops', async () => {
    const { router, control } = setup();
    control.apply(SURFACE.surfaceId, 'stop');

    const res = await router.dispatch({ id: 'r', method: 'browser.lease.renew', params: { token: 'lease-held' } });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/BROWSER_AGENT_PAUSED: the user stopped this action/);
  });

  it('a renew with waitMs parks on the lease and says it did', async () => {
    const { router, cdp } = setup();
    const res = await router.dispatch({ id: 'w', method: 'browser.lease.renew', params: { token: 'lease-x', waitMs: 60_000 } });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.result).toEqual({ ok: true, watched: true });
    // Capped well inside the lease TTL.
    expect(cdp.watchRpcLease).toHaveBeenCalledWith('lease-x', 8_000);

    const plain = await router.dispatch({ id: 'p', method: 'browser.lease.renew', params: { token: 'lease-x' } });
    if (plain.ok) expect(plain.result).toEqual({ ok: true });
  });

  it('refuses to close a taken-over tab, by name or as the workspace\'s browser tab', async () => {
    const { router, control } = setup();
    control.apply(SURFACE.surfaceId, 'takeOver');

    for (const params of [
      { surfaceId: SURFACE.surfaceId, workspaceId: 'ws-a' },
      { workspaceId: 'ws-a' },
    ]) {
      const res = await router.dispatch({ id: 'c', method: 'browser.close', params });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain('browser.close: BROWSER_USER_IN_CONTROL');
    }
    const tabs = await router.dispatch({
      id: 't', method: 'browser.tabs', params: { action: 'close', surfaceId: SURFACE.surfaceId, workspaceId: 'ws-a' },
    });
    // A tabs error the tool shows as is, not a throw it would relabel.
    expect(tabs.ok).toBe(true);
    if (tabs.ok) {
      expect(tabs.result).toMatchObject({ ok: false, error: { code: 'BROWSER_TABS_SCOPE_REFUSED' } });
      expect(JSON.stringify(tabs.result)).toContain('browser_tabs close: BROWSER_USER_IN_CONTROL');
    }
    expect(sendToRendererMock).not.toHaveBeenCalled();

    control.apply(SURFACE.surfaceId, 'handBack');
    const after = await router.dispatch({ id: 'c2', method: 'browser.close', params: { surfaceId: SURFACE.surfaceId, workspaceId: 'ws-a' } });
    expect(after.ok).toBe(true);
    expect(sendToRendererMock).toHaveBeenCalledWith(expect.anything(), 'browser.close', expect.objectContaining({ surfaceId: SURFACE.surfaceId }));
  });

  it('does not hand out the CDP target of a paused tab, named or by default', async () => {
    const { router, control } = setup();
    control.apply(SURFACE.surfaceId, 'stop');
    for (const params of [{ surfaceId: SURFACE.surfaceId, workspaceId: 'ws-a' }, { workspaceId: 'ws-a' }]) {
      const res = await router.dispatch({ id: 'g', method: 'browser.cdp.target', params });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain('browser.cdp.target: BROWSER_AGENT_PAUSED');
    }
    control.apply(SURFACE.surfaceId, 'resume');
    const res = await router.dispatch({ id: 'g2', method: 'browser.cdp.target', params: { surfaceId: SURFACE.surfaceId, workspaceId: 'ws-a' } });
    if (res.ok) expect(res.result).toEqual({ targetId: SURFACE.targetId, surfaceId: SURFACE.surfaceId });
    else throw new Error(res.error);
  });

  it('refuses a named paused tab before waking it, so a discarded tab is not reloaded', async () => {
    const { router, cdp, control, unregister } = setup();
    unregister(); // discarded: no live target until a wake
    control.apply(SURFACE.surfaceId, 'stop');
    const res = await acquire(router, true);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('BROWSER_AGENT_PAUSED');
    expect(cdp.ensureAwake).not.toHaveBeenCalled();
  });

  it('a parked renew whose caller hung up ends without a final renew', async () => {
    const { router, cdp } = setup();
    let release!: () => void;
    cdp.watchRpcLease.mockImplementation(() => new Promise<undefined>((r) => { release = () => r(undefined); }));
    const hangUp = new AbortController();
    const pending = router.dispatch(
      { id: 'w2', method: 'browser.lease.renew', params: { token: 'lease-x', waitMs: 8_000 } },
      { operator: true, signal: hangUp.signal },
    );
    await vi.waitFor(() => expect(cdp.watchRpcLease).toHaveBeenCalled(), { timeout: 5_000 });
    hangUp.abort();
    await pending;
    release();
    // Only the renewal that started the park: the lease lapses at its TTL.
    expect(cdp.renewRpcLease).toHaveBeenCalledTimes(1);
  });

  it('forgets a tab\'s hold once its guest is gone for good, but not on a remount', async () => {
    vi.useFakeTimers();
    const { control, cleanup, unregister, cdp } = setup();
    control.apply(SURFACE.surfaceId, 'takeOver');
    // A remount: the guest goes and comes back within the grace.
    cleanup?.(SURFACE.webContentsId);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(control.get(SURFACE.surfaceId).mode).toBe('user');

    // A discard keeps it: the tab is asleep, not closed.
    cdp.isDiscarded.mockReturnValueOnce(true);
    cleanup?.(SURFACE.webContentsId);
    unregister();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(control.get(SURFACE.surfaceId).mode).toBe('user');
  });

  it('a closed tab\'s hold is dropped after the grace', async () => {
    vi.useFakeTimers();
    const { control, cleanup, unregister } = setup();
    control.apply(SURFACE.surfaceId, 'takeOver');
    cleanup?.(SURFACE.webContentsId);
    unregister();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(control.get(SURFACE.surfaceId).mode).toBe('agent');
  });

  it('an unnamed close refuses a held tab that is discarded (no live target), found through the renderer', async () => {
    const { router, control, cdp } = setup();
    cdp.listTargets.mockReturnValue([]); // the held tab sleeps: no CDP target
    control.apply('sleeping-tab', 'takeOver');
    sendToRendererMock.mockImplementation(async (_w: unknown, method: string) =>
      method === 'surface.list' ? [{ id: 'sleeping-tab', paneId: 'p1', surfaceType: 'browser' }] : { ok: true });

    const res = await router.dispatch({ id: 'c', method: 'browser.close', params: { workspaceId: 'ws-a' } });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('browser.close: BROWSER_USER_IN_CONTROL');
    expect(sendToRendererMock).toHaveBeenCalledWith(expect.anything(), 'surface.list', { workspaceId: 'ws-a', includeStashed: true });
    expect(sendToRendererMock).not.toHaveBeenCalledWith(expect.anything(), 'browser.close', expect.anything());
  });
});

describe('an action the user stops while it runs', () => {
  const TAB = { surfaceId: SURFACE.surfaceId, workspaceId: 'ws-a' };
  const ENDS = ['mouseReleased', 'keyUp', 'touchEnd', 'touchCancel'];

  /** Runs one action, the user acting during its `at`-th step on the page. */
  async function run(method: string, params: Record<string, unknown>, at: number, user: (control: BrowserAgentControl) => void) {
    const { router, control } = setup();
    Object.assign(mockWebContents, { once: vi.fn(), off: vi.fn(), removeListener: vi.fn(), getUserAgent: () => 'UA', setUserAgent: vi.fn(), getZoomFactor: () => 1 });
    mockWebContents.debugger.sendCommand.mockImplementation(async () => ({ result: { value: 2 } }));
    Object.assign(mockWebContents.debugger, { on: vi.fn() });
    await router.dispatch({ id: 'r', method: 'browser.emulate', params: { ...TAB, deviceReset: true } });
    if (params['touch']) {
      const preset = await router.dispatch({ id: 'p', method: 'browser.emulate', params: { ...TAB, deviceMetrics: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, hasTouch: true } } });
      expect(preset.ok, JSON.stringify(preset)).toBe(true);
    }
    const inputs: string[] = [];
    let step = 0;
    let stoppedAt = Infinity;
    const next = (input?: string) => {
      if (input) inputs.push(input);
      if (step++ === at) { stoppedAt = inputs.length; user(control); }
    };
    const answer = (js: string): unknown => {
      if (js.includes('const selectors = [')) return { from: { x: 10, y: 10 }, to: { x: 200, y: 200 } };
      if (js.includes('isContentEditable')) return 'yes';
      if (js.includes("'paint'")) return false;
      return true;
    };
    mockWebContents.debugger.sendCommand.mockImplementation((async (name: string, p: Record<string, unknown> = {}) => {
      next(name.startsWith('Input.') ? String(p['type'] ?? name) : undefined);
      if (name === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top', loaderId: 'l', url: '' } } };
      if (name === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      const js = String(p['expression'] ?? '');
      return js.includes("'IFRAME'") ? { result: {} } : { result: { value: answer(js) } };
    }) as never);
    Object.assign(mockWebContents, {
      insertText: vi.fn(async () => { next('text'); }),
      sendInputEvent: vi.fn((e: { type: string }) => { inputs.push(e.type); }),
      setIgnoreMenuShortcuts: vi.fn(),
      loadURL: vi.fn(async () => { next('load'); }),
    });
    const { touch: _touch, ...sent } = params;
    const res = await router.dispatch({ id: 'x', method: method as never, params: { ...TAB, ...sent } });
    return { res, inputs, steps: step, after: inputs.slice(stoppedAt) };
  }

  it.each([
    ['browser.click.cdp', { x: 300, y: 200 }, 'mousePressed'],
    ['browser.click.cdp', { x: 300, y: 200, clickCount: 2 }, 'mousePressed'],
    ['browser.click.cdp', { x: 300, y: 200, touch: true }, 'touchStart'],
    ['browser.drag.cdp', { sourceSelector: '#a', targetSelector: '#b' }, 'mousePressed'],
    ['browser.drag.cdp', { sourceSelector: '#a', targetSelector: '#b', touch: true }, 'touchStart'],
    ['browser.type.cdp', { text: 'x' }, 'text'],
    ['browser.press.cdp', { key: 'a' }, 'keyDown'],
  ] as Array<[string, Record<string, unknown>, string]>)('%s %o: starts nothing more, whenever that is, and leaves nothing pressed', async (method, params, starts) => {
    const whole = await run(method, params, -1, () => undefined);
    expect(whole.res.ok, JSON.stringify(whole.res)).toBe(true);
    expect(whole.inputs).toContain(starts);
    for (const user of [
      (c: BrowserAgentControl) => { c.apply(TAB.surfaceId, 'takeOver'); },
      // Handed back at once: the action was stopped all the same.
      (c: BrowserAgentControl) => { c.apply(TAB.surfaceId, 'stop'); c.apply(TAB.surfaceId, 'resume'); },
    ]) {
      for (let at = 0; at < whole.steps; at++) {
        const { res, inputs, after } = await run(method, params, at, user);
        // The one move a stopped drag still makes is back to where it began, right before the release.
        const undo = method === 'browser.drag.cdp' && after.join() === 'mouseMoved,mouseReleased';
        expect(undo ? [] : after.filter((type) => !ENDS.includes(type)), `step ${at}: ${inputs.join(' ')}`).toEqual([]);
        // A finger that is down is taken off, and the caller told: no tap, no drop.
        if (params['touch'] && after.length > 0) expect([after, res.ok], `step ${at}: ${inputs.join(' ')}`).toEqual([['touchCancel'], false]);
        const count = (type: string) => inputs.filter((i) => i === type).length;
        expect(count('mousePressed') - count('mouseReleased'), `step ${at}: ${inputs.join(' ')}`).toBe(0);
        expect(count('touchStart') - count('touchEnd') - count('touchCancel'), `step ${at}: ${inputs.join(' ')}`).toBe(0);
        expect(count('keyDown') - count('keyUp')).toBe(0);
        if (!inputs.includes(starts)) {
          expect(res.ok, `step ${at}`).toBe(false);
          if (!res.ok) expect(res.error).toMatch(/BROWSER_(?:USER_IN_CONTROL|AGENT_PAUSED): .*Part of/);
        }
      }
    }
  });

  it('takes a stopped drag back to where it was picked up and lets go there, without a click', async () => {
    const drag = { sourceSelector: '#a', targetSelector: '#b' };
    const whole = await run('browser.drag.cdp', drag, -1, () => undefined);
    const last = whole.steps - 2; // the last move, before the drop
    await run('browser.drag.cdp', drag, last, (c) => { c.apply(TAB.surfaceId, 'takeOver'); });
    const calls = mockWebContents.debugger.sendCommand.mock.calls as unknown as Array<[string, Record<string, unknown>]>;
    expect(calls.slice(-4).map(([m, p]) => (m === 'Runtime.evaluate' ? String(p['expression']).slice(0, 30) : `${String(p['type'])} ${String(p['x'])},${String(p['y'])}`))).toEqual([
      "void addEventListener('click',", 'mouseMoved 10,10', 'mouseReleased 10,10', "removeEventListener('click', w",
    ]);
    // Each has a guard of its own, or one of two at once would stay in the page.
    const guard = () => /window\.__wmuxNoClick\d+/.exec(String((mockWebContents.debugger.sendCommand.mock.calls as unknown as Array<[string, Record<string, unknown>]>).slice(-1)[0][1]['expression']))?.[0];
    const first = guard();
    expect(first).toBeDefined();
    await run('browser.drag.cdp', drag, last, (c) => { c.apply(TAB.surfaceId, 'takeOver'); });
    expect(guard()).not.toBe(first);
  });

  it('a named tab taken over and handed back while it wakes: the action does not start', async () => {
    const { router, control, cdp, unregister } = setup();
    unregister(); // discarded
    cdp.ensureAwake.mockImplementation((async () => {
      control.apply(TAB.surfaceId, 'takeOver');
      control.apply(TAB.surfaceId, 'handBack');
      cdp.getTarget.mockReturnValue(SURFACE);
      return SURFACE;
    }) as never);
    mockWebContents.debugger.sendCommand.mockClear();
    const res = await router.dispatch({ id: 'w', method: 'browser.click.cdp', params: { ...TAB, x: 1, y: 1 } });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('BROWSER_USER_IN_CONTROL');
    expect(mockWebContents.debugger.sendCommand).not.toHaveBeenCalled();
  });

  it('navigates the tab the call came in for, or none: never one that is the default only by then', async () => {
    const { router, cdp } = setup();
    const other = { ...SURFACE, surfaceId: 'tab-2' };
    let gone = false;
    cdp.getTarget.mockImplementation(((id?: string) => (id ? (id === SURFACE.surfaceId && !gone ? SURFACE : null) : gone ? other : SURFACE)) as never);
    const loadURL = vi.fn(async () => undefined);
    Object.assign(mockWebContents, { loadURL, once: vi.fn(), on: vi.fn(), off: vi.fn(), removeListener: vi.fn() });
    sendToRendererMock.mockClear();
    // The first tab closes while the address is looked at.
    cdp.withAutomationLease.mockImplementation(async (_s: string, fn: () => Promise<unknown>) => { gone = true; return fn(); });
    const res = await router.dispatch({ id: 'n', method: 'browser.navigate', params: { workspaceId: 'ws-a', url: 'https://93.184.216.34/' } });
    expect(res.ok, JSON.stringify(res)).toBe(false);
    expect(loadURL).not.toHaveBeenCalled();
    expect(sendToRendererMock).not.toHaveBeenCalledWith(expect.anything(), 'browser.navigate', expect.anything());
  });

  it('leaves a script that failed alone once the user has stopped the action', async () => {
    const { router, control } = setup();
    const executeJavaScript = vi.fn(async () => 1);
    Object.assign(mockWebContents, { executeJavaScript });
    mockWebContents.debugger.sendCommand.mockImplementation((async () => { control.apply(TAB.surfaceId, 'takeOver'); throw new Error('Inspected target navigated'); }) as never);
    const res = await router.dispatch({ id: 'e', method: 'browser.evaluate', params: { ...TAB, expression: 'send()' } });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('BROWSER_USER_IN_CONTROL');
    expect(executeJavaScript).not.toHaveBeenCalled();
  });

  it('does not reload the page for a device reset the user stopped', async () => {
    const reload = vi.fn();
    Object.assign(mockWebContents, { reload });
    const whole = await run('browser.emulate', { deviceReset: true, touch: true }, -1, () => undefined);
    expect([whole.res.ok, reload.mock.calls.length > 0]).toEqual([true, true]);
    reload.mockClear();
    const { res } = await run('browser.emulate', { deviceReset: true, touch: true }, 0, (c) => { reload.mockClear(); c.apply(TAB.surfaceId, 'takeOver'); });
    expect(res.ok).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it('holds agents back, not the person: their phone still taps, types and opens pages in a tab they took over', async () => {
    const { router, control } = setup();
    const sent: string[] = [];
    Object.assign(mockWebContents, { insertText: vi.fn(async () => { sent.push('text'); }), loadURL: vi.fn(async () => { sent.push('load'); }), once: vi.fn(), off: vi.fn(), removeListener: vi.fn() });
    Object.assign(mockWebContents.debugger, { on: vi.fn() });
    mockWebContents.debugger.sendCommand.mockImplementation((async (name: string, p: Record<string, unknown> = {}) => {
      if (p['type'] === 'mousePressed') { sent.push('press'); control.apply(TAB.surfaceId, 'stop'); } // also during a tap
      if (name === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top', loaderId: 'l', url: '' } } };
      if (name === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      return String(p['expression']).includes("'IFRAME'") ? { result: {} } : { result: { value: 'yes' } };
    }) as never);
    control.apply(TAB.surfaceId, 'takeOver');
    const calls = [['browser.click.cdp', { x: 5, y: 5 }], ['browser.type.cdp', { text: 'x' }], ['browser.navigate', { url: 'https://example.com/' }]] as const;
    for (const [method, params] of calls) {
      const res = await router.dispatch({ id: 'p', method, params: { ...TAB, ...params } }, { operator: true, person: true });
      expect(res.ok, `${method} ${JSON.stringify(res)}`).toBe(true);
    }
    expect(sent).toEqual(['press', 'text', 'load']);
    // Any other call of the app's own, and every agent's, is held.
    for (const [method, params] of calls) expect((await router.dispatch({ id: 'o', method, params: { ...TAB, ...params } }, { operator: true })).ok, method).toBe(false);
  });

  it('does not start a load again that the user stopped', async () => {
    const { router, control } = setup();
    const loadURL = vi.fn(async () => { control.apply(TAB.surfaceId, 'takeOver'); throw Object.assign(new Error('ERR_ABORTED (-3)'), { code: 'ERR_ABORTED' }); });
    Object.assign(mockWebContents, { loadURL, once: vi.fn(), off: vi.fn(), removeListener: vi.fn() });
    const res = await router.dispatch({ id: 'n', method: 'browser.navigate', params: { ...TAB, url: 'https://example.com/' } });
    expect(loadURL).toHaveBeenCalledOnce();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('BROWSER_USER_IN_CONTROL');
    expect(sendToRendererMock).not.toHaveBeenCalledWith(expect.anything(), 'browser.navigate', expect.anything());
  });

  it('a tab that registers and is taken over during the address check is not navigated', async () => {
    const { validateResolvedNavigationUrl } = await import('../../../security/navigationPolicy');
    const { router, control, cdp } = setup();
    const loadURL = vi.fn(async () => undefined);
    Object.assign(mockWebContents, { loadURL });
    cdp.getTarget.mockReturnValue(null);
    vi.mocked(validateResolvedNavigationUrl).mockImplementationOnce(async () => {
      cdp.getTarget.mockReturnValue(SURFACE);
      control.apply(TAB.surfaceId, 'takeOver');
      return { valid: true } as never;
    });
    const res = await router.dispatch({ id: 'n', method: 'browser.navigate', params: { ...TAB, url: 'https://example.com/' } });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('BROWSER_USER_IN_CONTROL');
    expect(loadURL).not.toHaveBeenCalled();
  });

  it('loads no page over the one the user took', async () => {
    const { validateResolvedNavigationUrl } = await import('../../../security/navigationPolicy');
    const { router, control } = setup();
    Object.assign(mockWebContents, { loadURL: vi.fn(async () => undefined) });
    vi.mocked(validateResolvedNavigationUrl).mockImplementationOnce(async () => { control.apply(TAB.surfaceId, 'takeOver'); return { valid: true } as never; });
    const res = await router.dispatch({ id: 'n', method: 'browser.navigate', params: { ...TAB, url: 'https://example.com/' } });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('BROWSER_USER_IN_CONTROL');
    expect((mockWebContents as unknown as { loadURL: ReturnType<typeof vi.fn> }).loadURL).not.toHaveBeenCalled();
    expect(sendToRendererMock).not.toHaveBeenCalledWith(expect.anything(), 'browser.navigate', expect.anything());
  });
});

describe('untilAborted', () => {
  it('removes its abort listener whichever side wins', async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    await untilAborted(Promise.resolve(), controller.signal);
    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);

    const parked = untilAborted(new Promise(() => undefined), controller.signal);
    controller.abort();
    await parked;
    expect(remove).toHaveBeenCalledTimes(2);
    expect(remove.mock.calls[1][1]).toBe(add.mock.calls[1][1]);
  });
});

