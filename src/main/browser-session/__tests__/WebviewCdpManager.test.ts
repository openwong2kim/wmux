import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { webContents } from 'electron';
import { WebviewCdpManager } from '../WebviewCdpManager';
import { botOfContents } from '../botBrowserSession';

vi.mock('../botBrowserSession', () => ({ botOfContents: vi.fn(() => undefined) }));

const answerCommands = async (method: string): Promise<unknown> =>
  method === 'Target.getTargetInfo' ? { targetInfo: { targetId: 'target-abc' } } : {};
const mockDebugger = { on: vi.fn(), attach: vi.fn(), detach: vi.fn(), sendCommand: vi.fn(answerCommands) };
const mockWebContents = {
  debugger: mockDebugger,
  isDestroyed: vi.fn(() => false),
  on: vi.fn(),
  getURL: vi.fn(() => 'https://example.com'),
  getTitle: vi.fn(() => 'Example Page'),
  loadURL: vi.fn(),
  setBackgroundThrottling: vi.fn(),
};

vi.mock('electron', () => ({
  webContents: {
    fromId: vi.fn(() => mockWebContents),
  },
}));

describe('WebviewCdpManager', () => {
  let manager: WebviewCdpManager;

  beforeEach(() => {
    vi.clearAllMocks();
    manager = new WebviewCdpManager(18800);
  });

  it('registers the real target id whether or not a port is up', async () => {
    manager = new WebviewCdpManager(0);
    manager.setCdpFailureReason('ownership verification pending');
    await manager.register('surface-1', 42);
    expect(manager.getCdpPort()).toBe(0);
    expect(manager.getCdpFailureReason()).toContain('pending');
    expect(manager.getTarget('surface-1')?.targetId).toBe('target-abc');
    expect(mockWebContents.setBackgroundThrottling).toHaveBeenCalledWith(false);
    manager.setCdpPort(18800);
    expect(manager.getCdpPort()).toBe(18800);
    expect(manager.getCdpFailureReason()).toBe('');
  });

  it('register attaches the debugger, keeps it attached and stores the session', async () => {
    await manager.register('surface-1', 42);
    expect(mockDebugger.attach).toHaveBeenCalledWith('1.3');
    expect(mockDebugger.detach).not.toHaveBeenCalled();
    expect(manager.getTarget('surface-1')?.targetId).toBe('target-abc');
  });

  it('a tab of a bot\'s own profile is never the default tab, awake or asleep', async () => {
    const botPage = { ...mockWebContents, session: 'bot-session' };
    vi.mocked(botOfContents).mockImplementation((wc) => ((wc as unknown) === botPage ? 'bot-0000beef' : undefined));
    vi.mocked(webContents.fromId).mockImplementation((id) => (id === 7 ? botPage : mockWebContents) as never);
    await manager.register('bots', 7, 'ws-1');
    expect(manager.getTarget(undefined, 'ws-1')).toBeNull();
    expect(manager.getTarget('bots', 'ws-1')?.botId).toBe('bot-0000beef');
    await manager.register('normal', 42, 'ws-1');
    expect(manager.getTarget(undefined, 'ws-1')?.surfaceId).toBe('normal');

    manager.unregister('normal');
    manager.setDiscardHooks({ onDiscard: () => undefined, onWake: () => undefined });
    vi.useFakeTimers();
    try {
      manager.setLightweightMode(true);
      manager.setDiscardMode(true);
      manager.setVisibility('bots', false);
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    } finally {
      vi.useRealTimers();
    }
    expect(manager.isDiscarded('bots')).toBe(true);
    expect([manager.botOfTab('bots'), manager.sleepingBotTab('bot-0000beef', 'ws-1'), manager.sleepingBotTab('bot-0000beef', 'ws-2')]).toEqual(['bot-0000beef', 'bots', undefined]);
    expect(await manager.ensureAwake(undefined, 'ws-1')).toBeNull();
    manager.forget('bots');
    expect([manager.isDiscarded('bots'), manager.sleepingBotTab('bot-0000beef', 'ws-1'), manager.botOfTab('bots'), manager.workspaceOfTab('bots')]).toEqual([false, undefined, 'bot-0000beef', 'ws-1']);
    vi.mocked(webContents.fromId).mockImplementation(() => mockWebContents as never);
  });

  describe('page dialogs', () => {
    const dialogEvent = async (method: string, params: Record<string, unknown>) => {
      const listener = mockDebugger.on.mock.calls.find(([name]) => name === 'message')?.[1] as
        (event: unknown, method: string, params: Record<string, unknown>) => void;
      listener({}, method, params);
      // The answer waits briefly, for a Playwright page to answer first.
      await vi.advanceTimersByTimeAsync(600);
    };
    const answered = () => mockDebugger.sendCommand.mock.calls.filter(([m]) => m === 'Page.handleJavaScriptDialog');

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('enables the Page domain itself and keeps one listener across re-registration', async () => {
      await manager.register('surface-1', 42);
      manager.unregister('surface-1');
      await manager.register('surface-1', 42);
      expect(mockDebugger.sendCommand).toHaveBeenCalledWith('Page.enable');
      expect(mockDebugger.on.mock.calls.filter(([name]) => name === 'message')).toHaveLength(1);
    });

    it("leaves a person's dialog alone when no lease is held", async () => {
      await manager.register('surface-1', 42);
      await dialogEvent('Page.javascriptDialogOpening', { type: 'confirm', message: 'sure?' });
      expect(answered()).toEqual([]);
    });

    it('dismisses while a lease is held, and reports it through the sink', async () => {
      const sink = vi.fn();
      manager.setDialogNoteSink(sink);
      await manager.register('surface-1', 42);
      const gen = manager.acquireAutomationLease('surface-1');
      await dialogEvent('Page.javascriptDialogOpening', { type: 'alert', message: 'hi' });
      expect(answered()).toEqual([['Page.handleJavaScriptDialog', { accept: false }]]);
      expect(sink).toHaveBeenCalledWith(42, expect.objectContaining({ type: 'alert', message: 'hi', answer: 'dismissed' }));
      manager.releaseAutomationLease('surface-1', gen);
    });

    it('answers a dialog already open when a lease starts', async () => {
      await manager.register('surface-1', 42);
      await dialogEvent('Page.javascriptDialogOpening', { type: 'alert', message: 'timer' });
      expect(answered()).toEqual([]);
      const gen = manager.acquireAutomationLease('surface-1');
      expect(answered()).toHaveLength(1);
      manager.releaseAutomationLease('surface-1', gen);
    });

    it('uses an armed answer only during an input dispatch', async () => {
      await manager.register('surface-1', 42);
      const gen = manager.acquireAutomationLease('surface-1');
      manager.armDialog('surface-1', true, 'typed');
      const end = manager.beginDialogDispatch('surface-1');
      await dialogEvent('Page.javascriptDialogOpening', { type: 'confirm', message: 'ok?' });
      end();
      expect(answered()).toEqual([['Page.handleJavaScriptDialog', { accept: true, promptText: 'typed' }]]);
      manager.releaseAutomationLease('surface-1', gen);
    });
  });

  it("lets a person or agent leave a page whose beforeunload objects, with one listener per guest", async () => {
    await manager.register('surface-1', 42);
    await manager.register('surface-1', 42);
    const listeners = mockWebContents.on.mock.calls.filter(([name]) => name === 'will-prevent-unload');
    expect(listeners).toHaveLength(1);
    const preventDefault = vi.fn();
    (listeners[0][1] as (event: { preventDefault(): void }) => void)({ preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
  });

  it('keeps a wc- id when the target lookup fails', async () => {
    mockDebugger.sendCommand.mockImplementation(async (method: string) => {
      if (method === 'Target.getTargetInfo') throw new Error('gone');
      return {};
    });
    try {
      await manager.register('surface-1', 42);
      expect(manager.getTarget('surface-1')?.targetId).toBe('wc-42');
    } finally {
      mockDebugger.sendCommand.mockImplementation(answerCommands);
    }
  });

  it('starts console/network capture as soon as a guest registers (#1081)', async () => {
    const attached: number[] = [];
    manager.setCaptureAttach((wcId) => attached.push(wcId));

    await manager.register('surface-1', 42);

    // BrowserPanel registers on did-attach, before the page loads — this is
    // the earliest point at which anything the page logs can be heard.
    expect(attached).toEqual([42]);
  });

  it('a failing capture attach does not take down the registration', async () => {
    manager.setCaptureAttach(() => {
      throw new Error('capture unavailable');
    });

    await manager.register('surface-1', 42);

    expect(manager.getTarget('surface-1')).not.toBeNull();
  });
  it('register enables focus emulation and disables background throttling (#353)', async () => {
    await manager.register('surface-1', 42);
    // Background surfaces (display:none guest) must behave focused for input/a11y.
    expect(mockDebugger.sendCommand).toHaveBeenCalledWith('Emulation.setFocusEmulationEnabled', {
      enabled: true,
    });
    // And keep running full-speed so background screenshots / evaluate don't stall.
    expect(mockWebContents.setBackgroundThrottling).toHaveBeenCalledWith(false);
  });

  it('unregister detaches debugger and removes session', async () => {
    await manager.register('surface-1', 42);
    manager.unregister('surface-1');
    expect(mockDebugger.detach).toHaveBeenCalled();
    expect(manager.getTarget('surface-1')).toBeNull();
  });

  it('getTarget without surfaceId returns first available', async () => {
    await manager.register('surface-1', 42);
    const target = manager.getTarget();
    expect(target).not.toBeNull();
  });

  it('listTargets returns all sessions', async () => {
    await manager.register('s1', 42);
    const list = manager.listTargets();
    expect(list).toHaveLength(1);
    expect(list[0].surfaceId).toBe('s1');
  });

  it('stores the owning workspaceId reported at register time (#554)', async () => {
    await manager.register('s1', 42, 'ws-A');
    expect(manager.getTarget('s1')?.workspaceId).toBe('ws-A');
    expect(manager.listTargets()[0].workspaceId).toBe('ws-A');
  });

  it('preserves the workspaceId across a same-guest re-register that omits it (#554)', async () => {
    // BrowserPanel re-calls register() on every dom-ready; a call that happens
    // to omit the id must never blank out a surface's known owner.
    await manager.register('s1', 42, 'ws-A');
    await manager.register('s1', 42);
    expect(manager.getTarget('s1')?.workspaceId).toBe('ws-A');
  });

  it('waitForTarget resolves when target is already registered', async () => {
    await manager.register('surface-1', 42);
    const target = await manager.waitForTarget('surface-1', 1000);
    expect(target.targetId).toBe('target-abc');
  });

  it('waitForTarget resolves when target registers later', async () => {
    const promise = manager.waitForTarget('surface-2', 3000);
    setTimeout(() => manager.register('surface-2', 99), 50);
    const target = await promise;
    expect(target).not.toBeNull();
  });

  it('waitForTarget rejects on timeout', async () => {
    await expect(manager.waitForTarget('nonexistent', 100)).rejects.toThrow('timeout');
  });
});

// ── #695 workspace-scoped target selection ───────────────────────────────────
// The default lookup used to answer "the first session in the process", which
// is whichever workspace happened to open a browser first. A caller that can
// prove its own workspace now gets only what it can be shown to own.
describe('WebviewCdpManager workspace scoping (#695)', () => {
  let manager: WebviewCdpManager;

  beforeEach(() => {
    vi.clearAllMocks();
    manager = new WebviewCdpManager(18800);
  });

  it('the default lookup stops depending on who registered first', async () => {
    await manager.register('b-surface', 41, 'ws-B');
    await manager.register('a-surface', 42, 'ws-A');

    // Unscoped: unchanged, still the first session in the process.
    expect(manager.getTarget()?.surfaceId).toBe('b-surface');
    // Scoped: registration order no longer decides whose page you get.
    expect(manager.getTarget(undefined, 'ws-A')?.surfaceId).toBe('a-surface');
    expect(manager.getTarget(undefined, 'ws-B')?.surfaceId).toBe('b-surface');
  });

  it('refuses a named surface belonging to another workspace', async () => {
    await manager.register('b-surface', 41, 'ws-B');
    // Naming it exactly is not authority to reach it.
    expect(manager.getTarget('b-surface')?.surfaceId).toBe('b-surface');
    expect(manager.getTarget('b-surface', 'ws-A')).toBeNull();
  });

  it('gives a scoped caller that owns nothing null, never a stranger"s target', async () => {
    await manager.register('b-surface', 41, 'ws-B');
    expect(manager.getTarget(undefined, 'ws-A')).toBeNull();
  });

  it('a scoped wait is not settled by a foreign registration, and is by an owned one', async () => {
    // Post-checking an unscoped wait would leak by latency: a live foreign
    // surface answers instantly while a missing one costs the whole timeout.
    // The scoped waiter stays parked instead, so both look identical — and a
    // parked waiter must survive to be satisfied by a registration it owns.
    const scoped = manager.waitForTarget('shared-id', 2000, 'ws-A');
    await manager.register('shared-id', 41, 'ws-B');

    let settled = false;
    void scoped.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    await manager.register('shared-id', 42, 'ws-A');
    await expect(scoped).resolves.toMatchObject({ surfaceId: 'shared-id', workspaceId: 'ws-A' });
  });

  it('refuses an untagged target to a scoped caller but still serves an unscoped one', async () => {
    // Ownership is never inferred from being the only candidate — same rule
    // browser.cdp.info applies to the target list (#591).
    await manager.register('legacy', 42);
    expect(manager.getTarget('legacy')).not.toBeNull();
    expect(manager.getTarget(undefined)).not.toBeNull();
    expect(manager.getTarget('legacy', 'ws-A')).toBeNull();
    expect(manager.getTarget(undefined, 'ws-A')).toBeNull();
  });
});

// ── #517 lightweight mode ────────────────────────────────────────────────────

describe('WebviewCdpManager lightweight mode (#517)', () => {
  let manager: WebviewCdpManager;

  const lastThrottle = (): boolean | undefined => {
    const calls = mockWebContents.setBackgroundThrottling.mock.calls;
    return calls.length ? calls[calls.length - 1][0] : undefined;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    manager = new WebviewCdpManager(18800);
  });

  it('lightweight OFF: hidden guest is never throttled', async () => {
    await manager.register('s1', 42);
    manager.setVisibility('s1', false);
    expect(lastThrottle()).toBe(false);
  });

  it('throttle drives the CDP CPU-throttling lever (primary) alongside background throttling', async () => {
    await manager.register('s1', 42);
    manager.setLightweightMode(true);
    manager.setVisibility('s1', false);
    // Dogfood 2026-07-21: a CSS-hidden guest stays page-visible, so
    // setBackgroundThrottling alone is inert — the CPU rate override is the
    // lever that actually reclaims CPU.
    expect(mockDebugger.sendCommand).toHaveBeenCalledWith(
      'Emulation.setCPUThrottlingRate', { rate: 20 },
    );
    manager.setVisibility('s1', true);
    expect(mockDebugger.sendCommand).toHaveBeenCalledWith(
      'Emulation.setCPUThrottlingRate', { rate: 1 },
    );
  });

  it('lightweight ON: hidden guest is throttled, visible guest is not', async () => {
    await manager.register('s1', 42);
    manager.setLightweightMode(true);
    manager.setVisibility('s1', false);
    expect(lastThrottle()).toBe(true);
    manager.setVisibility('s1', true);
    expect(lastThrottle()).toBe(false);
  });

  it('toggling lightweight recomputes ALL registered guests immediately', async () => {
    await manager.register('s1', 42);
    manager.setVisibility('s1', false);
    expect(lastThrottle()).toBe(false); // mode still off
    manager.setLightweightMode(true);
    expect(lastThrottle()).toBe(true);
    manager.setLightweightMode(false);
    expect(lastThrottle()).toBe(false);
  });

  it('visibility signal arriving BEFORE register applies after the registration grace', async () => {
    vi.useFakeTimers();
    try {
      manager.setLightweightMode(true);
      manager.setVisibility('s1', false);
      await manager.register('s1', 42);
      // Fresh-registration grace (codex P2): a just-registered hidden guest is
      // NOT throttled immediately — an unleased first op may be attaching.
      expect(lastThrottle()).toBe(false);
      vi.advanceTimersByTime(5_100);
      expect(lastThrottle()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('CRITICAL (#353 regression): hidden guest with a held lease stays unthrottled', async () => {
    await manager.register('s1', 42);
    manager.setLightweightMode(true);
    manager.setVisibility('s1', false);
    expect(lastThrottle()).toBe(true);
    manager.acquireAutomationLease('s1');
    expect(lastThrottle()).toBe(false);
    // Second concurrent op: still unthrottled after one release (ref-count).
    manager.acquireAutomationLease('s1');
    manager.releaseAutomationLease('s1');
    expect(lastThrottle()).toBe(false);
  });

  it('idle grace: after final release the guest stays unthrottled until grace elapses', async () => {
    vi.useFakeTimers();
    try {
      await manager.register('s1', 42);
      manager.setLightweightMode(true);
      manager.setVisibility('s1', false);
      manager.acquireAutomationLease('s1');
      manager.releaseAutomationLease('s1');
      expect(lastThrottle()).toBe(false); // in grace window
      vi.advanceTimersByTime(5_100);
      expect(lastThrottle()).toBe(true); // re-throttled after grace
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-acquire during grace cancels the pending re-throttle', async () => {
    vi.useFakeTimers();
    try {
      await manager.register('s1', 42);
      manager.setLightweightMode(true);
      manager.setVisibility('s1', false);
      manager.acquireAutomationLease('s1');
      manager.releaseAutomationLease('s1');
      manager.acquireAutomationLease('s1'); // back-to-back op
      vi.advanceTimersByTime(10_000);
      expect(lastThrottle()).toBe(false); // lease held — no flap
    } finally {
      vi.useRealTimers();
    }
  });

  it('withAutomationLease releases on throw', async () => {
    vi.useFakeTimers();
    try {
      await manager.register('s1', 42);
      manager.setLightweightMode(true);
      manager.setVisibility('s1', false);
      await expect(
        manager.withAutomationLease('s1', async () => { throw new Error('boom'); }),
      ).rejects.toThrow('boom');
      vi.advanceTimersByTime(5_100);
      expect(lastThrottle()).toBe(true); // lease released → grace → throttled
    } finally {
      vi.useRealTimers();
    }
  });

  it('fresh-registration grace: an acquired lease during grace takes over cleanly', async () => {
    vi.useFakeTimers();
    try {
      manager.setLightweightMode(true);
      manager.setVisibility('s1', false);
      await manager.register('s1', 42); // auto-opened hidden guest — grace armed
      expect(lastThrottle()).toBe(false);
      vi.advanceTimersByTime(2_000);
      const gen = manager.acquireAutomationLease('s1'); // late-acquire loop lands
      vi.advanceTimersByTime(10_000);
      expect(lastThrottle()).toBe(false); // leased — grace expiry is irrelevant
      manager.releaseAutomationLease('s1', gen);
      vi.advanceTimersByTime(5_100);
      expect(lastThrottle()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('op-lease failsafe: a hung op cannot pin the lease forever', async () => {
    vi.useFakeTimers();
    try {
      await manager.register('s1', 42);
      manager.setLightweightMode(true);
      manager.setVisibility('s1', false);
      // fn hangs forever (dogfood repro: Page.captureScreenshot on a
      // display:none guest never resolves).
      void manager.withAutomationLease('s1', () => new Promise<never>(() => undefined));
      expect(lastThrottle()).toBe(false); // leased
      vi.advanceTimersByTime(60_100 + 5_100); // failsafe + idle grace
      expect(lastThrottle()).toBe(true); // force-released → re-throttled
    } finally {
      vi.useRealTimers();
    }
  });

  it('RPC lease: acquire/release round-trip and TTL auto-expiry', async () => {
    vi.useFakeTimers();
    try {
      await manager.register('s1', 42);
      manager.setLightweightMode(true);
      manager.setVisibility('s1', false);
      const token = manager.acquireRpcLease('s1');
      expect(lastThrottle()).toBe(false);
      // TTL expiry (30s) auto-releases, then idle grace (5s) re-throttles.
      vi.advanceTimersByTime(30_100 + 5_100);
      expect(lastThrottle()).toBe(true);
      // Token already expired — release is a no-op returning false.
      expect(manager.releaseRpcLease(token)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('RPC lease renew extends the TTL', async () => {
    vi.useFakeTimers();
    try {
      await manager.register('s1', 42);
      manager.setLightweightMode(true);
      manager.setVisibility('s1', false);
      const token = manager.acquireRpcLease('s1');
      vi.advanceTimersByTime(20_000);
      expect(manager.renewRpcLease(token)).toBe(true);
      vi.advanceTimersByTime(20_000); // 40s total, but renewed at 20s
      expect(lastThrottle()).toBe(false);
      expect(manager.releaseRpcLease(token)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('unregister clears leases and idle timers for the surface', async () => {
    vi.useFakeTimers();
    try {
      await manager.register('s1', 42);
      manager.setLightweightMode(true);
      manager.acquireAutomationLease('s1');
      manager.unregister('s1');
      // Re-register: previous lease must not linger (visible defaults kept).
      manager.setVisibility('s1', false);
      await manager.register('s1', 42);
      vi.advanceTimersByTime(5_100); // past the fresh-registration grace
      expect(lastThrottle()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stale release across unregister/re-register cannot strip a fresh op\'s lease', async () => {
    await manager.register('s1', 42);
    manager.setLightweightMode(true);
    manager.setVisibility('s1', false);
    const staleGen = manager.acquireAutomationLease('s1'); // op A
    manager.unregister('s1'); // zeroes leases, bumps generation
    await manager.register('s1', 43);
    manager.acquireAutomationLease('s1'); // op B on the replacement guest
    expect(lastThrottle()).toBe(false);
    // Op A's late release must be a no-op — B still holds its lease.
    manager.releaseAutomationLease('s1', staleGen);
    expect(lastThrottle()).toBe(false);
  });

  it('same-guest re-registration (hidden navigation) preserves an in-flight lease', async () => {
    await manager.register('s1', 42);
    manager.setLightweightMode(true);
    manager.setVisibility('s1', false);
    const gen = manager.acquireAutomationLease('s1'); // op in flight
    expect(lastThrottle()).toBe(false);
    // dom-ready re-register for the SAME webContents (page navigated/reloaded)
    await manager.register('s1', 42);
    expect(lastThrottle()).toBe(false); // lease survived — no mid-op throttle
    manager.releaseAutomationLease('s1', gen); // generation unchanged
    expect(lastThrottle()).toBe(false); // idle grace
  });

  it('stale destroyed callback does not unregister a replacement guest', async () => {
    await manager.register('s1', 42);
    // Grab the destroyed handler registered by the FIRST guest.
    const destroyedHandler = mockWebContents.on.mock.calls.find(
      (c: unknown[]) => c[0] === 'destroyed',
    )?.[1] as () => void;
    // Replacement guest re-registers under the same surfaceId with a new wcId.
    await manager.register('s1', 43);
    destroyedHandler(); // stale guest (wcId 42) fires destroyed
    expect(manager.getTarget('s1')).not.toBeNull(); // replacement survives
  });
});

// ── #517 slice C — discard (memory relief) ──────────────────────────────────

describe('WebviewCdpManager discard mode (#517 slice C)', () => {
  let manager: WebviewCdpManager;
  const DWELL = 5 * 60_000;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    (mockWebContents as any).isCurrentlyAudible = vi.fn(() => false);
    manager = new WebviewCdpManager(18800);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const enterEligible = async (surfaceId = 's1', wcId = 42) => {
    await manager.register(surfaceId, wcId);
    manager.setLightweightMode(true);
    manager.setDiscardMode(true);
    manager.setVisibility(surfaceId, false);
  };

  it('discards a guest after the dwell period and signals the renderer', async () => {
    const onDiscard = vi.fn((sid: string) => manager.unregister(sid));
    manager.setDiscardHooks({ onDiscard });
    await enterEligible();
    expect(onDiscard).not.toHaveBeenCalled();
    vi.advanceTimersByTime(DWELL);
    expect(onDiscard).toHaveBeenCalledWith('s1');
    expect(manager.isDiscarded('s1')).toBe(true);
    expect(manager.getTarget('s1')).toBeNull();
  });

  it('becoming visible before the dwell elapses cancels the discard', async () => {
    const onDiscard = vi.fn();
    manager.setDiscardHooks({ onDiscard });
    await enterEligible();
    vi.advanceTimersByTime(DWELL - 1000);
    manager.setVisibility('s1', true);
    vi.advanceTimersByTime(DWELL * 2);
    expect(onDiscard).not.toHaveBeenCalled();
    expect(manager.isDiscarded('s1')).toBe(false);
  });

  it('an automation lease before the dwell elapses cancels the discard', async () => {
    const onDiscard = vi.fn();
    manager.setDiscardHooks({ onDiscard });
    await enterEligible();
    vi.advanceTimersByTime(DWELL - 1000);
    manager.acquireAutomationLease('s1');
    vi.advanceTimersByTime(DWELL * 2);
    expect(onDiscard).not.toHaveBeenCalled();
  });

  it('an audible guest is never discarded (dwell re-arms instead)', async () => {
    const onDiscard = vi.fn();
    manager.setDiscardHooks({ onDiscard });
    (mockWebContents as any).isCurrentlyAudible.mockReturnValue(true);
    await enterEligible();
    vi.advanceTimersByTime(DWELL);
    expect(onDiscard).not.toHaveBeenCalled();
    expect(manager.isDiscarded('s1')).toBe(false);
    // Audio stops — the re-armed dwell fires on its next tick.
    (mockWebContents as any).isCurrentlyAudible.mockReturnValue(false);
    vi.advanceTimersByTime(DWELL);
    expect(onDiscard).toHaveBeenCalledWith('s1');
  });

  it('discard mode OFF never discards even when lightweight is on', async () => {
    const onDiscard = vi.fn();
    manager.setDiscardHooks({ onDiscard });
    await manager.register('s1', 42);
    manager.setLightweightMode(true);
    manager.setVisibility('s1', false);
    vi.advanceTimersByTime(DWELL * 3);
    expect(onDiscard).not.toHaveBeenCalled();
  });

  it('a tab noted asleep is a sleeping tab of its bot, and is woken for a call that already waits for it', async () => {
    const onWake = vi.fn((sid: string) => { void manager.register(sid, 43, 'ws-1'); });
    manager.setDiscardHooks({ onWake });
    manager.noteAsleep('b1', 'bot-0000beef', 'ws-1');
    expect([manager.isDiscarded('b1'), manager.sleepingBotTab('bot-0000beef', 'ws-1'), manager.botOfTab('b1')]).toEqual([true, 'b1', 'bot-0000beef']);
    expect(onWake).not.toHaveBeenCalled();
    // The window answers "opened" before it tells main of the tab.
    const waiting = manager.waitForTarget('b2', 3_000, 'ws-1');
    manager.noteAsleep('b2', 'bot-0000beef', 'ws-1');
    await vi.advanceTimersByTimeAsync(100);
    expect((await waiting).surfaceId).toBe('b2');
    expect(onWake).toHaveBeenCalledExactlyOnceWith('b2');
  });

  it('a bot tab whose page is still on its way out sleeps, and wakes with a new page', async () => {
    manager.noteAsleep('b1', 'bot-0000beef', 'ws-1');
    await manager.register('b1', 42, 'ws-1');
    expect(manager.isDiscarded('b1')).toBe(false);
    manager.setDiscardHooks({ onWake: (sid) => { void manager.register(sid, 43, 'ws-1'); } });
    manager.noteAsleep('b1', 'bot-0000beef', 'ws-1');
    expect([manager.isDiscarded('b1'), manager.getTarget('b1', 'ws-1')]).toEqual([true, null]);
    const awake = manager.ensureAwake('b1', 'ws-1');
    await vi.advanceTimersByTimeAsync(100);
    expect((await awake)?.webContentsId).toBe(43);
  });

  it('tells what a bot page asked before it was given out, once it is', async () => {
    const told = vi.fn();
    manager.setDialogNoteSink(told);
    manager.noteAsleep('b1', 'bot-0000beef', 'ws-1');
    manager.noteRefused('b1', 'sign-in question', 'example.com');
    expect(told).not.toHaveBeenCalled();
    await manager.register('b1', 42, 'ws-1');
    expect(told).toHaveBeenCalledExactlyOnceWith(42, expect.objectContaining({ type: 'sign-in question' }));
  });

  it('ensureAwake wakes a discarded guest and resolves once it re-registers', async () => {
    const onDiscard = vi.fn((sid: string) => manager.unregister(sid));
    // Renderer remounts on wake → dom-ready re-registers the surface.
    const onWake = vi.fn((sid: string) => { void manager.register(sid, 43); });
    manager.setDiscardHooks({ onDiscard, onWake });
    await enterEligible();
    vi.advanceTimersByTime(DWELL);
    expect(manager.isDiscarded('s1')).toBe(true);

    const awake = manager.ensureAwake('s1');
    // Let the mocked register()'s async steps settle — but do NOT run
    // all timers: the re-registered guest is still invisible, so a fresh dwell
    // timer arms immediately and running it would legitimately re-discard.
    await vi.advanceTimersByTimeAsync(100);
    const target = await awake;
    expect(onWake).toHaveBeenCalledWith('s1');
    expect(target).not.toBeNull();
    expect(manager.isDiscarded('s1')).toBe(false);
  });

  it('ensureAwake will not wake another workspace"s discarded surface (#695)', async () => {
    // Waking is not a read. It remounts somebody else's guest and reloads
    // their page, so an unscoped wake is an action taken inside a workspace
    // the caller does not own — worth more than the disclosure beside it.
    const onDiscard = vi.fn((sid: string) => manager.unregister(sid));
    const onWake = vi.fn((sid: string) => { void manager.register(sid, 43, 'ws-B'); });
    manager.setDiscardHooks({ onDiscard, onWake });
    await manager.register('b-surface', 42, 'ws-B');
    manager.setLightweightMode(true);
    manager.setDiscardMode(true);
    manager.setVisibility('b-surface', false);
    vi.advanceTimersByTime(DWELL);
    expect(manager.isDiscarded('b-surface')).toBe(true);

    // The default scan finds nothing to wake for ws-A...
    expect(await manager.ensureAwake(undefined, 'ws-A')).toBeNull();
    // ...and naming the surface outright does not get past it either.
    expect(await manager.ensureAwake('b-surface', 'ws-A')).toBeNull();
    expect(onWake).not.toHaveBeenCalled();
    expect(manager.isDiscarded('b-surface')).toBe(true);

    // Its own workspace still wakes it — the scope refuses strangers, not owners.
    const awake = manager.ensureAwake('b-surface', 'ws-B');
    await vi.advanceTimersByTimeAsync(100);
    expect(await awake).not.toBeNull();
    expect(onWake).toHaveBeenCalledWith('b-surface');
  });

  it('ensureAwake re-checks ownership after the wake, not only before it (#695)', async () => {
    // Ownership is read off the pre-wake guest state, but the surface
    // re-registers in between — here by a legacy path reporting no workspace
    // at all. Returning that would hand a scoped caller an untagged target
    // every later getTarget() refuses: authorized once, unusable after.
    const onDiscard = vi.fn((sid: string) => manager.unregister(sid));
    const onWake = vi.fn((sid: string) => { void manager.register(sid, 43); });
    manager.setDiscardHooks({ onDiscard, onWake });
    await manager.register('b-surface', 42, 'ws-B');
    manager.setLightweightMode(true);
    manager.setDiscardMode(true);
    manager.setVisibility('b-surface', false);
    vi.advanceTimersByTime(DWELL);
    expect(manager.isDiscarded('b-surface')).toBe(true);

    const awake = manager.ensureAwake('b-surface', 'ws-B');
    await vi.advanceTimersByTimeAsync(100);
    expect(await awake).toBeNull();
    // The wake itself still happened — this is a refusal to hand back an
    // unproven target, not a refusal to remount.
    expect(onWake).toHaveBeenCalledWith('b-surface');
  });

  it('a scoped caller joining an in-flight wake applies its own check to the result (#695)', async () => {
    // Concurrent wakes share one promise. Ownership was proven against the
    // pre-wake guest state, but what actually re-registers can be something
    // else — here the legacy path that reports no workspace at all. The check
    // therefore belongs to whoever receives the result, not to whoever started
    // the wake, and nothing else in the suite covers that branch.
    const onDiscard = vi.fn((sid: string) => manager.unregister(sid));
    const onWake = vi.fn((sid: string) => { void manager.register(sid, 43); });
    manager.setDiscardHooks({ onDiscard, onWake });
    await manager.register('a-surface', 42, 'ws-A');
    manager.setLightweightMode(true);
    manager.setDiscardMode(true);
    manager.setVisibility('a-surface', false);
    vi.advanceTimersByTime(DWELL);
    expect(manager.isDiscarded('a-surface')).toBe(true);

    // An unscoped caller starts the wake; the owner joins that same one.
    const starter = manager.ensureAwake('a-surface');
    const joiner = manager.ensureAwake('a-surface', 'ws-A');
    await vi.advanceTimersByTimeAsync(100);

    // One wake, two receivers, two different answers.
    expect(onWake).toHaveBeenCalledTimes(1);
    expect(await starter).not.toBeNull();
    expect(await joiner).toBeNull();
  });

  it('ensureAwake returns null for a surface that is neither registered nor discarded', async () => {
    const onWake = vi.fn();
    manager.setDiscardHooks({ onWake });
    expect(await manager.ensureAwake('ghost')).toBeNull();
    expect(onWake).not.toHaveBeenCalled();
  });

  it('re-registration after a discard clears the discarded flag', async () => {
    const onDiscard = vi.fn((sid: string) => manager.unregister(sid));
    manager.setDiscardHooks({ onDiscard });
    await enterEligible();
    vi.advanceTimersByTime(DWELL);
    expect(manager.isDiscarded('s1')).toBe(true);
    await manager.register('s1', 44);
    expect(manager.isDiscarded('s1')).toBe(false);
  });
});

// ── #517 slice C — review-team fixes ────────────────────────────────────────

describe('WebviewCdpManager discard fixes (3-way review)', () => {
  let manager: WebviewCdpManager;
  const DWELL = 5 * 60_000;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    (mockWebContents as any).isCurrentlyAudible = vi.fn(() => false);
    manager = new WebviewCdpManager(18800);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const discardOne = async (surfaceId = 's1', wcId = 42) => {
    await manager.register(surfaceId, wcId);
    manager.setLightweightMode(true);
    manager.setDiscardMode(true);
    manager.setVisibility(surfaceId, false);
    vi.advanceTimersByTime(DWELL);
  };

  it('fireDiscard retires the session BEFORE signalling the renderer (doomed-guest race)', async () => {
    let targetAtSignal: unknown = 'unset';
    manager.setDiscardHooks({
      onDiscard: () => { targetAtSignal = manager.getTarget('s1'); },
    });
    await discardOne();
    // Automation racing the renderer unmount must already see no target —
    // otherwise it leases a guest the queued unmount destroys mid-op.
    expect(targetAtSignal).toBeNull();
    expect(manager.isDiscarded('s1')).toBe(true);
  });

  it('concurrent ensureAwake calls share a single wake signal', async () => {
    const onWake = vi.fn((sid: string) => { void manager.register(sid, 43); });
    manager.setDiscardHooks({ onWake });
    await discardOne();
    const [a, b] = [manager.ensureAwake('s1'), manager.ensureAwake('s1')];
    await vi.advanceTimersByTimeAsync(100);
    expect(await a).not.toBeNull();
    expect(await b).not.toBeNull();
    expect(onWake).toHaveBeenCalledTimes(1);
  });

  it('ensureAwake without surfaceId wakes a discarded surface (codex P1)', async () => {
    const onWake = vi.fn((sid: string) => { void manager.register(sid, 43); });
    manager.setDiscardHooks({ onWake });
    await discardOne();
    const awake = manager.ensureAwake();
    await vi.advanceTimersByTimeAsync(100);
    expect((await awake)?.surfaceId).toBe('s1');
    expect(onWake).toHaveBeenCalledWith('s1');
  });

  it('turning discard mode off restores already-discarded panes', async () => {
    const onWake = vi.fn();
    manager.setDiscardHooks({ onWake });
    await discardOne();
    expect(manager.isDiscarded('s1')).toBe(true);
    manager.setDiscardMode(false);
    expect(onWake).toHaveBeenCalledWith('s1');
  });
});

describe('WebviewCdpManager register resilience (live dogfood)', () => {
  let manager: WebviewCdpManager;

  beforeEach(() => {
    vi.clearAllMocks();
    manager = new WebviewCdpManager(18800);
  });

  it('registers even when the debugger is already attached', async () => {
    // Electron throws "Debugger is already attached to the target"; an
    // exact-case guard missed it and aborted registration, which left a woken
    // (remounted) guest permanently unregistered — automation then failed with
    // "no webview target" until the pane was clicked.
    mockDebugger.attach.mockImplementationOnce(() => {
      throw new TypeError('Debugger is already attached to the target');
    });
    await manager.register('s1', 42);
    expect(manager.getTarget('s1')).not.toBeNull();
  });

  it('still aborts registration on a genuine attach failure', async () => {
    mockDebugger.attach.mockImplementationOnce(() => {
      throw new Error('Cannot attach: target crashed');
    });
    await manager.register('s1', 42);
    expect(manager.getTarget('s1')).toBeNull();
  });
});

describe('WebviewCdpManager restore-on-disable dedup (CodeRabbit, PR #530)', () => {
  let manager: WebviewCdpManager;
  const DWELL = 5 * 60_000;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    (mockWebContents as any).isCurrentlyAudible = vi.fn(() => false);
    manager = new WebviewCdpManager(18800);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not re-signal a surface that ensureAwake is already waking', async () => {
    const onWake = vi.fn(); // never registers → the wake stays in flight
    manager.setDiscardHooks({ onDiscard: (sid) => manager.unregister(sid), onWake });
    await manager.register('s1', 42);
    manager.setLightweightMode(true);
    manager.setDiscardMode(true);
    manager.setVisibility('s1', false);
    vi.advanceTimersByTime(DWELL);
    expect(manager.isDiscarded('s1')).toBe(true);

    const pending = manager.ensureAwake('s1'); // wake in flight
    await Promise.resolve();
    expect(onWake).toHaveBeenCalledTimes(1);

    manager.setDiscardMode(false); // must NOT emit a second wake
    expect(onWake).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(20_000); // let the in-flight wake time out
    await pending;
  });
});
