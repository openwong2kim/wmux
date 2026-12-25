import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import type { BrowserWindow } from 'electron';
import { RpcRouter } from '../../RpcRouter';
import { registerBrowserRpc } from '../browser.rpc';
import {
  EXTERNAL_BACKEND_UNSUPPORTED_CODE,
  EXTERNAL_BACKEND_UNSUPPORTED_MESSAGE,
} from '../../../../shared/browserBackend';
import type { BrowserBackendStore } from '../../../browser-session/BrowserBackendStore';
import { claimOn, dispatchAsClaimedCaller, paneClaimOn } from './claimedCaller';
import { closeRelayClients, setRelayAdmission } from '../../../browser-session/ChromeLauncher';
import { wireRelayClientTriggers } from '../../../browser-session/relayClientTriggers';
import { WorkspaceMirror } from '../../../workspace/WorkspaceMirror';
import { FIRST_PARTY_CLIENT_NAMES } from '../../../mcp/firstParty';

/**
 * #517 backend fork — external mode contract.
 *
 * External mode is fire-and-forget: open/navigate/tabs-new delegate to
 * shell.openExternal, everything else fails closed with the shared contract
 * error. Builtin default must stay byte-identical (regression gate).
 */

const { validateResolvedNavigationUrlMock } = vi.hoisted(() => ({
  validateResolvedNavigationUrlMock: vi.fn(),
}));
const { sendToRendererMock } = vi.hoisted(() => ({
  sendToRendererMock: vi.fn(),
}));
const { openExternalMock } = vi.hoisted(() => ({
  openExternalMock: vi.fn(),
}));

// browser.navigate resolves on the guest's commit event (#756), so the fake
// guest must accept listeners. Auto-fire `did-navigate` on subscribe: these
// tests care about WHICH transport ran, not about commit timing (that is
// covered in browser.rpc.navigate756.test.ts).
const mockWebContents = {
  isDestroyed: vi.fn(() => false),
  loadURL: vi.fn(),
  on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
    if (event === 'did-navigate') setTimeout(() => fn(), 0);
  }),
  off: vi.fn(),
  debugger: {
    sendCommand: vi.fn(async () => ({})),
    isAttached: vi.fn(() => true),
    attach: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
};

vi.mock('electron', () => ({
  webContents: { fromId: vi.fn(() => mockWebContents) },
  shell: { openExternal: openExternalMock },
}));

vi.mock('../../../security/navigationPolicy', () => ({
  validateResolvedNavigationUrl: validateResolvedNavigationUrlMock,
}));

vi.mock('../_bridge', () => ({
  sendToRenderer: sendToRendererMock,
}));

type Backend = 'builtin' | 'external' | 'chrome';

interface Harness {
  router: RpcRouter;
  cdp: {
    botOfTab: () => undefined,
    getTarget: ReturnType<typeof vi.fn>;
    ensureAwake: ReturnType<typeof vi.fn>;
    listTargets: ReturnType<typeof vi.fn>;
  };
  setBackend: (b: Backend) => void;
}

const TARGET = {
  surfaceId: 'surface-1',
  webContentsId: 42,
  targetId: 'target-1',
  workspaceId: 'ws-1',
};

function register(opts: { backend?: Backend; hasTarget?: boolean; withStore?: boolean; launcher?: unknown } = {}): Harness {
  let backend: Backend = opts.backend ?? 'builtin';
  const hasTarget = opts.hasTarget ?? false;
  const router = dispatchAsClaimedCaller(new RpcRouter());
  const cdp = {
    botOfTab: () => undefined,
    getTarget: vi.fn(() => (hasTarget ? TARGET : null)),
    listTargets: vi.fn(() => (hasTarget ? [TARGET] : [])),
    getCdpPort: vi.fn(() => 18800),
    waitForTarget: vi.fn(),
    ensureAwake: vi.fn(async () => null),
    setCaptureCleanup: vi.fn(),
    setCaptureAttach: vi.fn(),
    isDiscarded: vi.fn(() => false),
    withAutomationLease: vi.fn(async (_s: string, fn: () => Promise<unknown>) => fn()),
    acquireRpcLease: vi.fn(() => 'lease-1'),
    renewRpcLease: vi.fn(() => true),
    releaseRpcLease: vi.fn(() => true),
  };
  const store = { get: () => backend, set: (b: Backend) => { backend = b; } };
  registerBrowserRpc(
    router,
    () => null as unknown as BrowserWindow,
    cdp as never,
    (opts.withStore === false ? undefined : store) as unknown as BrowserBackendStore,
    undefined,
    undefined,
    opts.launcher as never,
  );
  return { router, cdp, setBackend: (b) => { backend = b; } };
}

async function dispatch(router: RpcRouter, method: string, params: Record<string, unknown> = {}) {
  const response = await router.dispatch({ id: '1', method, params } as never);
  if (response.ok) return { result: (response as { result?: unknown }).result };
  return { error: { message: String((response as { error?: unknown }).error ?? '') } };
}

beforeEach(() => {
  vi.clearAllMocks();
  validateResolvedNavigationUrlMock.mockResolvedValue({ valid: true });
  sendToRendererMock.mockResolvedValue({ ok: true });
  openExternalMock.mockResolvedValue(undefined);
});

describe('browser backend fork (#517)', () => {
  describe('regression: builtin default', () => {
    it('browser.open with no store behaves exactly as before (renderer send, no openExternal)', async () => {
      const { router } = register({ withStore: false });
      const res = await dispatch(router, 'browser.open', { url: 'https://example.com', workspaceId: 'ws-1' });
      expect((res as { result?: unknown }).result).toEqual({ ok: true });
      expect(sendToRendererMock).toHaveBeenCalledWith(expect.anything(), 'browser.open', expect.objectContaining({ url: 'https://example.com' }));
      expect(openExternalMock).not.toHaveBeenCalled();
    });

    it('browser.open with store at builtin is identical to no-store behavior', async () => {
      const { router } = register({ backend: 'builtin' });
      await dispatch(router, 'browser.open', { url: 'https://example.com', workspaceId: 'ws-1' });
      expect(sendToRendererMock).toHaveBeenCalledTimes(1);
      expect(openExternalMock).not.toHaveBeenCalled();
    });
  });

  describe('external open', () => {
    it('delegates to shell.openExternal, returns fire-and-forget result, no renderer send', async () => {
      const { router } = register({ backend: 'external' });
      const res = await dispatch(router, 'browser.open', { url: 'https://example.com', workspaceId: 'ws-1' });
      expect((res as { result?: unknown }).result).toEqual({ backend: 'external', opened: true, url: 'https://example.com' });
      expect(openExternalMock).toHaveBeenCalledWith('https://example.com');
      expect(sendToRendererMock).not.toHaveBeenCalled();
    });

    it('rejects a URL the navigation policy blocks, without calling openExternal', async () => {
      validateResolvedNavigationUrlMock.mockResolvedValue({ valid: false, reason: 'blocked scheme' });
      const { router } = register({ backend: 'external' });
      const res = await dispatch(router, 'browser.open', { url: 'file:///etc/passwd', workspaceId: 'ws-1' });
      expect((res as { error?: { message?: string } }).error?.message).toContain('blocked scheme');
      expect(openExternalMock).not.toHaveBeenCalled();
    });

    it('propagates shell.openExternal failure as an error', async () => {
      openExternalMock.mockRejectedValue(new Error('no handler'));
      const { router } = register({ backend: 'external' });
      const res = await dispatch(router, 'browser.open', { url: 'https://example.com', workspaceId: 'ws-1' });
      expect((res as { error?: { message?: string } }).error?.message).toContain('no handler');
    });

    it('open without a url fails with a dedicated argument error, not the contract error (GLM P3)', async () => {
      const { router } = register({ backend: 'external' });
      const res = await dispatch(router, 'browser.open', { workspaceId: 'ws-1' });
      const message = (res as { error?: { message?: string } }).error?.message ?? '';
      expect(message).toContain('a url is required');
      expect(message).not.toContain(EXTERNAL_BACKEND_UNSUPPORTED_CODE);
      expect(openExternalMock).not.toHaveBeenCalled();
    });
  });

  describe('external navigate', () => {
    it('with no builtin surface delegates like open', async () => {
      const { router } = register({ backend: 'external', hasTarget: false });
      const res = await dispatch(router, 'browser.navigate', { url: 'https://example.com' });
      expect((res as { result?: unknown }).result).toEqual({ backend: 'external', opened: true, url: 'https://example.com' });
      expect(openExternalMock).toHaveBeenCalledWith('https://example.com');
    });

    it('with a live builtin surface (manual pane) navigates it normally — mixed mode', async () => {
      const { router } = register({ backend: 'external', hasTarget: true });
      const res = await dispatch(router, 'browser.navigate', { url: 'https://example.com', surfaceId: 'surface-1' });
      expect((res as { result?: { ok?: boolean } }).result?.ok).toBe(true);
      expect(mockWebContents.loadURL).toHaveBeenCalledWith('https://example.com');
      expect(openExternalMock).not.toHaveBeenCalled();
    });
  });

  describe('external tabs', () => {
    it('tabs new delegates like open and returns a BrowserTabsResult-shaped envelope (codex P1)', async () => {
      const { router } = register({ backend: 'external' });
      const res = await dispatch(router, 'browser.tabs', { action: 'new', url: 'https://example.com', workspaceId: 'ws-1' });
      expect((res as { result?: unknown }).result).toEqual({
        ok: true, action: 'new', backend: 'external', opened: true, url: 'https://example.com',
      });
      expect(sendToRendererMock).not.toHaveBeenCalled();
    });

    it('tabs new OS-launch failure reports BROWSER_TAB_CREATE_FAILED, not URL_BLOCKED', async () => {
      openExternalMock.mockRejectedValue(new Error('no handler'));
      const { router } = register({ backend: 'external' });
      const res = await dispatch(router, 'browser.tabs', { action: 'new', url: 'https://example.com', workspaceId: 'ws-1' });
      const result = (res as { result?: { ok?: boolean; error?: { code?: string } } }).result;
      expect(result?.ok).toBe(false);
      expect(result?.error?.code).toBe('BROWSER_TAB_CREATE_FAILED');
    });

    it('tabs new without url is an explicit invalid-argument error', async () => {
      const { router } = register({ backend: 'external' });
      const res = await dispatch(router, 'browser.tabs', { action: 'new', workspaceId: 'ws-1' });
      const result = (res as { result?: { ok?: boolean; error?: { code?: string } } }).result;
      expect(result?.ok).toBe(false);
      expect(result?.error?.code).toBe('BROWSER_TABS_INVALID_ARGUMENT');
    });

    it('tabs list still goes to the renderer (builtin surfaces only)', async () => {
      const { router } = register({ backend: 'external' });
      await dispatch(router, 'browser.tabs', { action: 'list', workspaceId: 'ws-1' });
      expect(sendToRendererMock).toHaveBeenCalledWith(expect.anything(), 'browser.tabs', expect.objectContaining({ action: 'list' }));
    });
  });

  describe('deep automation fails closed', () => {
    it('leased handler with no resolvable target returns the shared contract error, not a generic miss', async () => {
      const { router } = register({ backend: 'external', hasTarget: false });
      const res = await dispatch(router, 'browser.goBack', {});
      expect((res as { error?: { message?: string } }).error?.message).toBe(EXTERNAL_BACKEND_UNSUPPORTED_MESSAGE);
    });

    it('leased handler with an EXPLICIT surfaceId on a live builtin target still works — mixed mode', async () => {
      const { router } = register({ backend: 'external', hasTarget: true });
      const res = await dispatch(router, 'browser.goBack', { surfaceId: 'surface-1' });
      expect((res as { error?: unknown }).error).toBeUndefined();
    });

    it('NEVER resolves the default target without a surfaceId — another workspace pane must not be automated (codex P1)', async () => {
      const { router, cdp } = register({ backend: 'external', hasTarget: true });
      const res = await dispatch(router, 'browser.goBack', {});
      expect((res as { error?: { message?: string } }).error?.message).toBe(EXTERNAL_BACKEND_UNSUPPORTED_MESSAGE);
      expect(cdp.ensureAwake).not.toHaveBeenCalled();
    });

    it('navigate without a surfaceId delegates externally even when some builtin pane exists (codex P1)', async () => {
      const { router } = register({ backend: 'external', hasTarget: true });
      const res = await dispatch(router, 'browser.navigate', { url: 'https://example.com' });
      expect((res as { result?: unknown }).result).toEqual({ backend: 'external', opened: true, url: 'https://example.com' });
      expect(mockWebContents.loadURL).not.toHaveBeenCalled();
    });

    it('lease.acquire without a surfaceId returns no token instead of leasing a foreign pane', async () => {
      const { router } = register({ backend: 'external', hasTarget: true });
      const res = await dispatch(router, 'browser.lease.acquire', {});
      expect((res as { result?: { token?: unknown } }).result?.token).toBeNull();
    });

    it('builtin backend keeps the generic error path (regression)', async () => {
      const { router } = register({ backend: 'builtin', hasTarget: false });
      const res = await dispatch(router, 'browser.goBack', {});
      // The point of this regression test is that builtin does NOT get the
      // external-backend contract error; the no-target wording became a
      // matchable cause in #756.
      expect((res as { error?: { message?: string } }).error?.message).toContain('BROWSER_NO_TARGET');
      expect((res as { error?: { message?: string } }).error?.message).not.toContain(EXTERNAL_BACKEND_UNSUPPORTED_CODE);
    });
  });

  describe('cdp.info workspaceBackend', () => {
    it.each(['builtin', 'external'] as const)('reports %s', async (backend) => {
      const { router } = register({ backend, hasTarget: backend === 'builtin' });
      const res = await dispatch(router, 'browser.cdp.info', { workspaceId: 'ws-1' });
      const result = (res as { result?: { workspaceBackend?: string } }).result;
      expect(result?.workspaceBackend).toBe(backend);
    });

    it('does not wait for builtin target registration in external mode', async () => {
      vi.useFakeTimers();
      try {
        const { router, cdp } = register({ backend: 'external', hasTarget: false });
        const responsePromise = dispatch(router, 'browser.cdp.info', { workspaceId: 'ws-1' });

        await vi.advanceTimersByTimeAsync(0);

        expect(vi.getTimerCount()).toBe(0);
        expect(cdp.listTargets).toHaveBeenCalledTimes(1);
        await expect(responsePromise).resolves.toMatchObject({
          result: {
            workspaceBackend: 'external',
            targetsScoped: true,
            targets: [],
          },
        });
      } finally {
        await vi.runOnlyPendingTimersAsync();
        vi.useRealTimers();
      }
    });

    it('reports the backend as it stands after the grace period, not before it', async () => {
      // Settings writes the backend over IPC on the same event loop, so it can
      // land mid-wait. Reporting the entry value would tell the caller
      // 'builtin' + zero targets — a generic target-miss it would retry — when
      // the honest answer is now the external-backend contract error.
      vi.useFakeTimers();
      try {
        const { router, setBackend } = register({ backend: 'builtin', hasTarget: false });
        const responsePromise = dispatch(router, 'browser.cdp.info', { workspaceId: 'ws-1' });

        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(1); // the entry value chose to wait
        setBackend('external');
        await vi.advanceTimersByTimeAsync(1500);

        await expect(responsePromise).resolves.toMatchObject({
          result: {
            workspaceBackend: 'external',
            targetsScoped: true,
            targets: [],
          },
        });
      } finally {
        await vi.runOnlyPendingTimersAsync();
        vi.useRealTimers();
      }
    });
  });
});


// ── Phase 2: 'chrome' backend ──────────────────────────────────────────────

// The two ids are deliberately DIFFERENT here: surfaceId is the stable wmux
// handle agents hold, targetId the CDP target it currently maps to. Anything
// that conflates them shows up as a failure rather than passing by accident.
function makeFakeLauncher() {
  const tabs = new Map<string, { targetId: string; url: string; workspaceId?: string; title: string }>();
  let nextId = 1;
  const visible = (workspaceId?: string) =>
    [...tabs.entries()]
      .filter(([, t]) => workspaceId === undefined || t.workspaceId === undefined || t.workspaceId === workspaceId)
      .map(([surfaceId, t]) => ({
        surfaceId,
        targetId: t.targetId,
        workspaceId: t.workspaceId,
        url: t.url,
        title: t.title,
      }));
  return {
    tabs,
    ensureRunning: vi.fn(async () => 18901),
    endpoint: vi.fn(async () => ({ cdpPort: 18901 })),
    cdpInfoTargets: vi.fn(async (workspaceId?: string) => visible(workspaceId)),
    openTab: vi.fn(async (url: string, workspaceId?: string) => {
      const n = nextId++;
      const surfaceId = `sfc-${n}`;
      const targetId = `tgt-${n}`;
      tabs.set(surfaceId, { targetId, url, workspaceId, title: '' });
      return { surfaceId, targetId, url };
    }),
    listTargets: vi.fn(async (workspaceId?: string) => visible(workspaceId)),
    closeSurface: vi.fn(async (surfaceId: string) => tabs.delete(surfaceId)),
    hasSurface: vi.fn((surfaceId: string) => tabs.has(surfaceId)),
    dispose: vi.fn(),
    isRunning: vi.fn(() => true),
  };
}

function makeFakeRegistry(perWorkspace?: Record<string, ReturnType<typeof makeFakeLauncher>>) {
  const fallback = makeFakeLauncher();
  const all = [fallback, ...Object.values(perWorkspace ?? {})];
  return {
    fallback,
    // One profile per bound workspace, named after it; everyone else 'default'.
    profileFor: vi.fn((ws?: string) => (ws && perWorkspace?.[ws] ? ws : 'default')),
    hasPaneBindings: vi.fn(() => false),
    isPaneBound: vi.fn(() => false),
    forProfile: vi.fn((profile: string) => perWorkspace?.[profile] || fallback),
    ownerOfSurface: vi.fn((surfaceId: string) => {
      for (const client of all) {
        const record = client.tabs.get(surfaceId);
        const profile = Object.entries(perWorkspace ?? {}).find(([, c]) => c === client)?.[0] ?? 'default';
        if (record) return { workspaceId: record.workspaceId, profile, client };
      }
      return null;
    }),
    statusForProfile: vi.fn(
      (): { profile: string; running: boolean; cdpPort: number | null; liveAttach?: boolean } => ({
        profile: 'default',
        running: true,
        cdpPort: 52931,
      }),
    ),
    disposeAll: vi.fn(),
  };
}

describe('chrome backend', () => {
  it('browser.open opens a tracked Chrome tab and returns a stable surfaceId, not the CDP targetId', async () => {
    const registry = makeFakeRegistry();
    const { router } = register({ backend: 'chrome', launcher: registry });
    const { result } = await dispatch(router, 'browser.open', { url: 'https://a.test/', workspaceId: 'ws-1' });
    expect(result).toMatchObject({ ok: true, backend: 'chrome', surfaceId: 'sfc-1', url: 'https://a.test/' });
    expect(registry.profileFor).toHaveBeenCalledWith('ws-1');
    expect(registry.fallback.openTab).toHaveBeenCalledWith('https://a.test/', 'ws-1');
    expect(sendToRendererMock).not.toHaveBeenCalled();
    expect(openExternalMock).not.toHaveBeenCalled();
  });

  it('browser.cdp.info reports the chrome endpoint with workspace-scoped registry targets and no shellUrl', async () => {
    const registry = makeFakeRegistry();
    const { router } = register({ backend: 'chrome', launcher: registry });
    await dispatch(router, 'browser.open', { url: 'https://a.test/', workspaceId: 'ws-1' });
    await dispatch(router, 'browser.open', { url: 'https://b.test/', workspaceId: 'ws-2' });

    const { result } = await dispatch(router, 'browser.cdp.info', { workspaceId: 'ws-1' });
    const info = result as { workspaceBackend: string; shellUrl?: string; targets: Array<{ surfaceId: string; targetId: string; workspaceId?: string }> };
    expect(info.workspaceBackend).toBe('chrome');
    expect(info.shellUrl).toBeUndefined();
    // The engine matches the registry on surfaceId, then dials CDP with
    // targetId - cdp.info must carry BOTH, and they are not the same value.
    expect(info.targets).toEqual([{ surfaceId: 'sfc-1', targetId: 'tgt-1', workspaceId: 'ws-1' }]);
  });

  it('a leased RPC-fallback handler with no builtin target throws the chrome contract error', async () => {
    const registry = makeFakeRegistry();
    const { router } = register({ backend: 'chrome', launcher: registry });
    const { error } = await dispatch(router, 'browser.screenshot', {});
    expect(error?.message).toContain('CHROME_BACKEND_RPC_UNSUPPORTED');
  });

  it('browser.lifecycle.get returns empty entries instead of the contract error', async () => {
    const registry = makeFakeRegistry();
    const { router } = register({ backend: 'chrome', launcher: registry });
    const { result } = await dispatch(router, 'browser.lifecycle.get', {});
    expect(result).toEqual({ entries: [] });
  });

  it('browser.tabs list/close operate on the workspace-scoped registry', async () => {
    const registry = makeFakeRegistry();
    const { router } = register({ backend: 'chrome', launcher: registry });
    await dispatch(router, 'browser.open', { url: 'https://a.test/', workspaceId: 'ws-1' });

    const list = (await dispatch(router, 'browser.tabs', { action: 'list', workspaceId: 'ws-1' })).result as {
      ok: boolean; tabs: Array<{ surfaceId: string; paneId: string }>;
    };
    expect(list.ok).toBe(true);
    expect(list.tabs.map((t) => t.surfaceId)).toEqual(['sfc-1']);
    expect(list.tabs.map((t) => t.paneId)).toEqual(['chrome:sfc-1']);

    const closed = (await dispatch(router, 'browser.tabs', { action: 'close', surfaceId: 'sfc-1', workspaceId: 'ws-1' })).result as { ok: boolean };
    expect(closed.ok).toBe(true);
    expect(registry.fallback.closeSurface).toHaveBeenCalledWith('sfc-1');
  });

  it('two bound workspaces resolve to different launchers (ports + tab isolation) (Phase 2.5)', async () => {
    const wsA = makeFakeLauncher();
    const wsB = makeFakeLauncher();
    wsA.ensureRunning.mockResolvedValue(18901);
    wsB.ensureRunning.mockResolvedValue(18906);
    const registry = makeFakeRegistry({ 'ws-a': wsA, 'ws-b': wsB });
    const { router } = register({ backend: 'chrome', launcher: registry });

    await dispatch(router, 'browser.open', { url: 'https://a.test/', workspaceId: 'ws-a' });
    await dispatch(router, 'browser.open', { url: 'https://b.test/', workspaceId: 'ws-b' });
    expect(wsA.openTab).toHaveBeenCalledWith('https://a.test/', 'ws-a');
    expect(wsB.openTab).toHaveBeenCalledWith('https://b.test/', 'ws-b');

    // Tab isolation: ws-a's list never sees ws-b's tab (separate instance).
    const listA = (await dispatch(router, 'browser.tabs', { action: 'list', workspaceId: 'ws-a' })).result as {
      tabs: Array<{ url: string }>;
    };
    expect(listA.tabs.map((t) => t.url)).toEqual(['https://a.test/']);

    // cdp.info reports each workspace's own endpoint. (No RpcContext in this
    // harness → attach info undisclosed; assert via the endpoint() calls.)
    await dispatch(router, 'browser.cdp.info', { workspaceId: 'ws-a' });
    await dispatch(router, 'browser.cdp.info', { workspaceId: 'ws-b' });
    expect(wsA.endpoint).toHaveBeenCalled();
    expect(wsB.endpoint).toHaveBeenCalled();
  });

  it('live attach: cdp.info reports wsEndpoint with no targets; tabs list exposes all live tabs (Phase 3)', async () => {
    const live = {
      endpoint: vi.fn(async () => ({ wsEndpoint: 'ws://127.0.0.1:9333/devtools/browser/abc' })),
      cdpInfoTargets: vi.fn(async () => []),
      // Live keeps surfaceId identical to targetId - see LiveChromeClient.
      openTab: vi.fn(async (url: string) => ({ surfaceId: 'lt-1', targetId: 'lt-1', url })),
      listTargets: vi.fn(async () => [
        { surfaceId: 'lt-1', targetId: 'lt-1', url: 'https://a.test/', title: 'A' },
        { surfaceId: 'lt-2', targetId: 'lt-2', url: 'https://b.test/', title: 'B' },
      ]),
      closeSurface: vi.fn(async () => true),
      selectSurface: vi.fn(async () => true),
      hasSurface: vi.fn(() => true),
      dispose: vi.fn(),
    };
    const registry = {
      profileFor: vi.fn(() => 'live'),
      hasPaneBindings: vi.fn(() => false),
      isPaneBound: vi.fn(() => false),
      forProfile: vi.fn(() => live),
      ownerOfSurface: vi.fn(() => null),
      disposeAll: vi.fn(),
    };
    const { router } = register({ backend: 'chrome', launcher: registry });

    // cdp.info: safe default — no targets, backend marker present. (No
    // RpcContext in this harness → wsEndpoint undisclosed, like cdpPort.)
    const info = (await dispatch(router, 'browser.cdp.info', { workspaceId: 'ws-1' })).result as {
      workspaceBackend: string; targets: unknown[]; cdpPort?: number; wsEndpoint?: string;
    };
    expect(info.workspaceBackend).toBe('chrome');
    expect(info.targets).toEqual([]);
    expect(info.cdpPort).toBeUndefined();

    // Full exposure: all live tabs listed; select drives real focus.
    const list = (await dispatch(router, 'browser.tabs', { action: 'list', workspaceId: 'ws-1' })).result as {
      tabs: Array<{ surfaceId: string }>;
    };
    expect(list.tabs.map((t) => t.surfaceId)).toEqual(['lt-1', 'lt-2']);
    const sel = (await dispatch(router, 'browser.tabs', { action: 'select', surfaceId: 'lt-2', workspaceId: 'ws-1' })).result as { ok: boolean };
    expect(sel.ok).toBe(true);
    expect(live.selectSurface).toHaveBeenCalledWith('lt-2');
    expect(sel).not.toHaveProperty('note');

    // While agents' tabs stay behind the user's windows, every answer says so.
    Object.assign(live, { keepsBehind: () => true });
    for (const [method, params] of [
      ['browser.tabs', { action: 'select', surfaceId: 'lt-2' }],
      ['browser.tabs', { action: 'new', url: 'https://c.test/' }],
      ['browser.open', { url: 'https://d.test/' }],
    ] as const) {
      const { result } = await dispatch(router, method, { ...params, workspaceId: 'ws-1' });
      expect(result).toMatchObject({ ok: true, note: expect.stringContaining('The user does not see this') });
    }
  });

  it('chrome mode without a wired launcher fails with a clear message', async () => {
    const { router } = register({ backend: 'chrome' });
    const { error } = await dispatch(router, 'browser.open', { url: 'https://a.test/', workspaceId: 'ws-1' });
    expect(error?.message).toContain('no Chrome launcher is wired');
  });
});

// ── browser.close on the 'chrome' backend ──────────────────────────────────
//
// Chrome tabs live outside the renderer, so the pre-existing bridge send was a
// silent no-op for them: browser_close reported success and closed nothing.
// The chrome branch closes the tab itself, and scopes the close to the caller.
describe('chrome backend browser.close', () => {
  it('closes the named surface and never touches the renderer', async () => {
    const registry = makeFakeRegistry();
    const { router } = register({ backend: 'chrome', launcher: registry });
    await dispatch(router, 'browser.open', { url: 'https://a.test/', workspaceId: 'ws-1' });

    const { result } = await dispatch(router, 'browser.close', { surfaceId: 'sfc-1', workspaceId: 'ws-1' });
    expect(result).toEqual({ ok: true, backend: 'chrome', closed: true, surfaceId: 'sfc-1' });
    expect(registry.fallback.closeSurface).toHaveBeenCalledWith('sfc-1');
    // The renderer knows nothing about Chrome tabs — sending there is what
    // made the old behavior a silent no-op.
    expect(sendToRendererMock).not.toHaveBeenCalled();
  });

  it('without a surfaceId closes the workspace most recently opened tab', async () => {
    const registry = makeFakeRegistry();
    const { router } = register({ backend: 'chrome', launcher: registry });
    await dispatch(router, 'browser.open', { url: 'https://a.test/', workspaceId: 'ws-1' });
    await dispatch(router, 'browser.open', { url: 'https://b.test/', workspaceId: 'ws-1' });

    const { result } = await dispatch(router, 'browser.close', { workspaceId: 'ws-1' });
    expect(result).toMatchObject({ ok: true, closed: true, surfaceId: 'sfc-2' });
    expect(registry.fallback.closeSurface).toHaveBeenCalledWith('sfc-2');
    expect(registry.fallback.tabs.has('sfc-1')).toBe(true); // the older tab stays
  });

  it('a transitional raw CDP targetId still resolves to its surface', async () => {
    const registry = makeFakeRegistry();
    const { router } = register({ backend: 'chrome', launcher: registry });
    await dispatch(router, 'browser.open', { url: 'https://a.test/', workspaceId: 'ws-1' });

    const { result } = await dispatch(router, 'browser.close', { surfaceId: 'tgt-1', workspaceId: 'ws-1' });
    expect(result).toMatchObject({ ok: true, closed: true, surfaceId: 'sfc-1' });
  });

  it('refuses to close a surface owned by another workspace (cross-workspace teardown)', async () => {
    const wsA = makeFakeLauncher();
    const wsB = makeFakeLauncher();
    const registry = makeFakeRegistry({ 'ws-a': wsA, 'ws-b': wsB });
    const { router } = register({ backend: 'chrome', launcher: registry });
    await dispatch(router, 'browser.open', { url: 'https://b.test/', workspaceId: 'ws-b' });

    const { error } = await dispatch(router, 'browser.close', { surfaceId: 'sfc-1', workspaceId: 'ws-a' });
    expect(error?.message).toContain('no wmux-opened Chrome tab');
    expect(wsB.closeSurface).not.toHaveBeenCalled();
    expect(wsB.tabs.has('sfc-1')).toBe(true);
  });

  it('refuses a cross-workspace close inside ONE launcher (same profile, two workspaces)', async () => {
    // The sharper case: both workspaces are bound to the same profile, so
    // they resolve to the SAME launcher. Nothing about the routing separates
    // them — only the scoped listTargets check does. Closing by surfaceId
    // straight through the launcher would hand workspace A workspace B's tab.
    const registry = makeFakeRegistry();
    const { router } = register({ backend: 'chrome', launcher: registry });
    await dispatch(router, 'browser.open', { url: 'https://a.test/', workspaceId: 'ws-1' });
    await dispatch(router, 'browser.open', { url: 'https://b.test/', workspaceId: 'ws-2' });

    const { error } = await dispatch(router, 'browser.close', { surfaceId: 'sfc-2', workspaceId: 'ws-1' });
    expect(error?.message).toContain('no wmux-opened Chrome tab');
    expect(registry.fallback.closeSurface).not.toHaveBeenCalled();
    expect(registry.fallback.tabs.has('sfc-2')).toBe(true);

    // ...and the owner still closes its own tab.
    const { result } = await dispatch(router, 'browser.close', { surfaceId: 'sfc-2', workspaceId: 'ws-2' });
    expect(result).toMatchObject({ ok: true, closed: true, surfaceId: 'sfc-2' });
  });

  it('refuses a cross-workspace close addressed by the transitional raw targetId', async () => {
    const registry = makeFakeRegistry();
    const { router } = register({ backend: 'chrome', launcher: registry });
    await dispatch(router, 'browser.open', { url: 'https://b.test/', workspaceId: 'ws-2' });

    const { error } = await dispatch(router, 'browser.close', { surfaceId: 'tgt-1', workspaceId: 'ws-1' });
    expect(error?.message).toContain('no wmux-opened Chrome tab');
    expect(registry.fallback.closeSurface).not.toHaveBeenCalled();
  });

  it('closes a surface the caller workspace owns under a different profile launcher', async () => {
    // The workspace rebound to another profile after opening the tab: the
    // caller resolves to a launcher that never saw it, and the registry
    // fallback finds the real owner — allowed only because the record's
    // workspace matches the caller's scope.
    const owner = makeFakeLauncher();
    const registry = makeFakeRegistry({ 'ws-owner': owner });
    await owner.openTab('https://a.test/', 'ws-caller');
    const { router } = register({ backend: 'chrome', launcher: registry });

    const { result } = await dispatch(router, 'browser.close', { surfaceId: 'sfc-1', workspaceId: 'ws-caller' });
    expect(result).toMatchObject({ ok: true, closed: true, surfaceId: 'sfc-1' });
    expect(owner.closeSurface).toHaveBeenCalledWith('sfc-1');
  });

  it('with nothing open reports an explicit error instead of a silent success', async () => {
    const registry = makeFakeRegistry();
    const { router } = register({ backend: 'chrome', launcher: registry });
    const { error } = await dispatch(router, 'browser.close', { workspaceId: 'ws-1' });
    expect(error?.message).toContain('no open wmux Chrome tab');
    expect(sendToRendererMock).not.toHaveBeenCalled();
  });

  it('builtin backend still forwards browser.close to the renderer (regression)', async () => {
    const { router } = register({ backend: 'builtin' });
    await dispatch(router, 'browser.close', { surfaceId: 'surface-9', workspaceId: 'ws-1' });
    expect(sendToRendererMock).toHaveBeenCalledWith(
      expect.anything(),
      'browser.close',
      expect.objectContaining({ surfaceId: 'surface-9', workspaceId: 'ws-1' }),
    );
  });
});

describe('browser.cdp.info for a Chrome on the debugging pipe (relay)', () => {
  const grant = { endpoint: 'ws+unix:///tmp/wmux-cdp-abc123/r.sock:/devtools/browser/relay', headers: { Authorization: 'Bearer t' } };
  function pipedRegistry(endpoint: { piped?: true; cdpPort?: number } = { piped: true }) {
    const launcher = {
      endpoint: vi.fn(async () => endpoint),
      relayGrant: vi.fn(async () => grant),
      cdpInfoTargets: vi.fn(async () => []),
      dispose: vi.fn(),
    };
    const registry = {
      profileFor: vi.fn(() => 'work'),
      hasPaneBindings: vi.fn(() => false),
      isPaneBound: vi.fn(() => false),
      forProfile: vi.fn(() => launcher),
      ownerOfSurface: vi.fn(() => null),
      disposeAll: vi.fn(),
    };
    return { launcher, registry };
  }
  const ask = (router: RpcRouter, params: Record<string, unknown>, disclosed: boolean) => router.dispatch({
    id: '1', method: 'browser.cdp.info', params, ...(disclosed && { clientName: [...FIRST_PARTY_CLIENT_NAMES][0] }), ...claimOn('ws-1'),
  } as never, { externalWire: true }).then((r) => (r as { result?: Record<string, unknown> }).result ?? {});

  it('mints a relay token only for a caller that may attach and asks for one, for a Chrome on the pipe', async () => {
    const { launcher, registry } = pipedRegistry();
    const { router } = register({ backend: 'chrome', launcher: registry });

    const asked = await ask(router, { workspaceId: 'ws-1', relay: true }, true);
    expect(asked.relay).toEqual(grant);
    expect(asked.piped).toBe(true);
    expect(launcher.relayGrant).toHaveBeenCalledTimes(1);
    expect(launcher.relayGrant).toHaveBeenCalledWith({ workspaceId: 'ws-1', profile: 'work', lane: 'engine' });
    // A Chrome on the pipe has no port and no ws endpoint to hand out.
    expect(asked.cdpPort).toBeUndefined();
    expect(asked.wsEndpoint).toBeUndefined();

    const notAsked = await ask(router, { workspaceId: 'ws-1' }, true);
    const undisclosed = await ask(router, { workspaceId: 'ws-1', relay: true }, false);
    expect(notAsked.piped).toBe(true);
    expect(undisclosed.piped).toBeUndefined();
    for (const answer of [notAsked, undisclosed]) {
      expect(answer.relay).toBeUndefined();
      expect(answer.workspaceBackend).toBe('chrome');
    }
    expect(launcher.relayGrant).toHaveBeenCalledTimes(1);
  });

  it('takes the relay identity from the authenticated caller, never from params', async () => {
    const { launcher, registry } = pipedRegistry();
    const { router } = register({ backend: 'chrome', launcher: registry });
    const params = { workspaceId: 'ws-1', relay: true, ptyId: 'pty-other', lane: 'pane-script', everyTarget: true, protectedEpoch: 7, profile: 'other' };

    // A first-party wire caller holding a pane claim: the engine lane, on the claim's pane.
    await router.dispatch({
      id: '1', method: 'browser.cdp.info', params, clientName: [...FIRST_PARTY_CLIENT_NAMES][0], ...paneClaimOn('ws-1', 'pty-own'),
    } as never, { externalWire: true });
    expect(launcher.relayGrant).toHaveBeenLastCalledWith({ workspaceId: 'ws-1', profile: 'work', ptyId: 'pty-own', lane: 'engine' });

    // One holding a workspace claim only: no pane at all.
    await ask(router, params, true);
    expect(launcher.relayGrant).toHaveBeenLastCalledWith({ workspaceId: 'ws-1', profile: 'work', lane: 'engine' });

    // The operator: its own lane, and still no pane from params.
    await router.dispatch({ id: '1', method: 'browser.cdp.info', params } as never, { operator: true });
    expect(launcher.relayGrant).toHaveBeenCalledTimes(3);
    const operator = (launcher.relayGrant.mock.calls[2] as unknown[])[0] as Record<string, unknown>;
    expect(operator).toMatchObject({ profile: 'work', lane: 'operator', everyTarget: true });
    expect(operator).not.toHaveProperty('ptyId');
    expect(operator).not.toHaveProperty('protectedEpoch');
  });

  it('hands out no relay token when a sweep that takes its caller runs while it is made', async () => {
    const { launcher, registry } = pipedRegistry();
    const { router } = register({ backend: 'chrome', launcher: registry });
    // The caller's workspace closes while the token is being made.
    launcher.relayGrant.mockImplementationOnce(async () => {
      closeRelayClients((id) => id.workspaceId === 'ws-1', 'workspace closed');
      return grant;
    });
    const response = await router.dispatch({
      id: '1', method: 'browser.cdp.info', params: { workspaceId: 'ws-1', relay: true }, clientName: [...FIRST_PARTY_CLIENT_NAMES][0], ...claimOn('ws-1'),
    } as never, { externalWire: true });
    expect(response.ok).toBe(false);
    expect(String((response as { error?: unknown }).error)).toContain('changed while the relay token was made');
    // A sweep of another workspace leaves the grant alone.
    launcher.relayGrant.mockImplementationOnce(async () => {
      closeRelayClients((id) => id.workspaceId === 'ws-2', 'workspace closed');
      return grant;
    });
    expect((await ask(router, { workspaceId: 'ws-1', relay: true }, true)).relay).toEqual(grant);
  });

  it('mints no relay token for a workspace that has closed, even on a claim still bound to it, nor before any workspace list', async () => {
    const { launcher, registry } = pipedRegistry();
    const { router } = register({ backend: 'chrome', launcher: registry });
    const mirror = new WorkspaceMirror();
    const triggers = wireRelayClientTriggers({
      closeClients: closeRelayClients,
      policy: { onChange: () => () => undefined, epoch: () => 0, profileDecision: () => ({ kind: 'legacy' as const }) },
      paneBindings: () => ({}),
      mirror,
      surfaceWorkspace: () => undefined,
      onPaneClaimChange: () => () => undefined,
    });
    setRelayAdmission((identity) => triggers.admit(identity));
    try {
      // Claims minted now stay bound through the closes below (their reconcile grace).
      const onOne = claimOn('ws-1');
      const onTwo = claimOn('ws-2');
      const relayFor = (claim: { workspaceToken: string }, workspaceId: string) => router.dispatch({
        id: '1', method: 'browser.cdp.info', params: { workspaceId, relay: true }, clientName: [...FIRST_PARTY_CLIENT_NAMES][0], ...claim,
      } as never, { externalWire: true }) as Promise<{ ok: boolean; result?: Record<string, unknown>; error?: unknown }>;

      const early = await relayFor(onOne, 'ws-1');
      expect(early.ok).toBe(false);
      expect(String(early.error)).toContain('no relay token: the open workspaces are not known yet');

      mirror.setSnapshot({ ts: 0, entries: [{ id: 'ws-1', name: 'one' }, { id: 'ws-2', name: 'two' }], fleets: [] });
      mirror.setSnapshot({ ts: 0, entries: [{ id: 'ws-2', name: 'two' }], fleets: [] });
      const closed = await relayFor(onOne, 'ws-1');
      expect(closed.ok).toBe(false);
      expect(String(closed.error)).toContain('no relay token: its workspace has closed');
      expect((await relayFor(onTwo, 'ws-2')).result?.relay).toEqual(grant);

      // The operator acting outside any workspace still gets its grant.
      const operator = await router.dispatch({ id: '1', method: 'browser.cdp.info', params: { relay: true } } as never, { operator: true }) as { result?: Record<string, unknown> };
      expect(operator.result?.relay).toEqual(grant);
      expect(launcher.relayGrant).toHaveBeenCalledTimes(2);
      expect(launcher.relayGrant).toHaveBeenLastCalledWith(expect.not.objectContaining({ workspaceId: expect.anything() }));
    } finally {
      setRelayAdmission(null);
      triggers.dispose();
    }
  });

  it('a Chrome on a port keeps its cdpPort and mints nothing, asked or not', async () => {
    const { launcher, registry } = pipedRegistry({ cdpPort: 52931 });
    const { router } = register({ backend: 'chrome', launcher: registry });
    const answer = await ask(router, { workspaceId: 'ws-1', relay: true }, true);
    expect(answer.cdpPort).toBe(52931);
    expect(answer.relay).toBeUndefined();
    expect(answer.piped).toBeUndefined();
    expect(launcher.relayGrant).not.toHaveBeenCalled();
  });
});

describe('browser.session.status backend reporting', () => {
  it('shows the Chrome port only to a caller browser.cdp.info would show it to', async () => {
    const { router } = register({ backend: 'chrome', launcher: makeFakeRegistry() });
    const params = { workspaceId: 'ws-1' };
    const wire = await router.dispatch({
      id: '1', method: 'browser.session.status', params, clientName: [...FIRST_PARTY_CLIENT_NAMES][0], ...claimOn('ws-1'),
    } as never, { externalWire: true });
    expect((wire as { result?: unknown }).result).toMatchObject({ port: 52931 });
    const unnamed = await router.dispatch({
      id: '2', method: 'browser.session.status', params, ...claimOn('ws-1'),
    } as never, { externalWire: true });
    expect((unnamed as { result?: unknown }).result).toMatchObject({ port: null });
  });

  it('reports chrome facts (backend, bound profile, running) without touching the Electron session fields', async () => {
    const registry = makeFakeRegistry();
    const { router } = register({ backend: 'chrome', launcher: registry });
    const { result } = await dispatch(router, 'browser.session.status', { workspaceId: 'ws-1' });
    expect(result).toMatchObject({
      backend: 'chrome',
      profile: 'default',
      running: true,
      partition: null,
      persistent: null,
    });
    // A status probe must be a pure read: no launcher lookup that could spawn.
    expect(registry.forProfile).not.toHaveBeenCalled();
    expect(registry.statusForProfile).toHaveBeenCalledWith('default');
  });

  it('keeps the builtin shape and adds the backend field', async () => {
    const registry = makeFakeRegistry();
    const { router } = register({ backend: 'builtin', launcher: registry });
    const { result } = await dispatch(router, 'browser.session.status', {});
    expect(result).toMatchObject({ backend: 'builtin', profile: expect.any(String) });
    expect((result as Record<string, unknown>)['partition']).toBeTruthy();
    expect(registry.statusForProfile).not.toHaveBeenCalled();
  });

  it('propagates liveAttach from the registry so running:false reads as chrome://inspect, not start', async () => {
    const registry = makeFakeRegistry();
    registry.statusForProfile.mockReturnValue({
      profile: 'live',
      running: false,
      cdpPort: null,
      liveAttach: true,
    });
    const { router } = register({ backend: 'chrome', launcher: registry });
    const { result } = await dispatch(router, 'browser.session.status', { workspaceId: 'ws-1' });
    expect(result).toMatchObject({
      backend: 'chrome',
      profile: 'live',
      running: false,
      liveAttach: true,
    });
  });

  it('omits liveAttach for a dedicated profile (field is live-only)', async () => {
    const registry = makeFakeRegistry(); // default status: dedicated, no liveAttach
    const { router } = register({ backend: 'chrome', launcher: registry });
    const { result } = await dispatch(router, 'browser.session.status', { workspaceId: 'ws-1' });
    expect('liveAttach' in (result as object)).toBe(false);
  });
});

/**
 * browser.session.start honesty — the builtin backend runs the RPC partition
 * dance; chrome/external must NOT, and must not return a success shape the
 * agent misreads as "a session started" (dogfood: a live-bound workspace got a
 * usable-looking builtin session that nothing consumed).
 */
describe('browser.session.start backend honesty', () => {
  it('builtin: still starts the RPC session (partition dance + applyProfile)', async () => {
    const { router } = register({ backend: 'builtin' });
    const { result } = await dispatch(router, 'browser.session.start', {});
    expect(result).toMatchObject({ partition: 'persist:wmux-default' });
    expect(sendToRendererMock).toHaveBeenCalledWith(
      expect.any(Function),
      'browser.session.applyProfile',
      { partition: 'persist:wmux-default' },
    );
  });

  it('external: started:false, actionable reason, no renderer/partition/port mutation', async () => {
    const { router } = register({ backend: 'external' });
    const { result } = await dispatch(router, 'browser.session.start', {});
    const r = result as Record<string, unknown>;
    expect(r).toMatchObject({ backend: 'external', started: false });
    expect(String(r['reason'])).toContain('OS browser');
    expect(r['partition']).toBeUndefined();
    expect(r['port']).toBeUndefined();
    expect(sendToRendererMock).not.toHaveBeenCalled();
  });

  it('chrome + live reachable: started:false, remoteDebugging:true, attach-on-drive reason', async () => {
    const prev = process.env.WMUX_LIVE_CHROME_DIR;
    const dir = mkdtempSync(join(tmpdir(), 'wmux-start-live-'));
    // A real listener on the port the file names → genuinely reachable.
    const server = createServer();
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    writeFileSync(join(dir, 'DevToolsActivePort'), `${port}\n/devtools/browser/abc\n`);
    process.env.WMUX_LIVE_CHROME_DIR = dir;
    try {
      const { router } = register({ backend: 'chrome' });
      const { result } = await dispatch(router, 'browser.session.start', {});
      const r = result as Record<string, unknown>;
      expect(r).toMatchObject({ backend: 'chrome', started: false, remoteDebugging: true });
      const reason = String(r['reason']);
      // Neutral, two-audience framing: global start can't know the binding, so
      // it addresses BOTH the live and the dedicated reader, never asserting one.
      expect(reason).toContain('bound to Live Chrome');
      expect(reason).toContain('reachable, so the first browser tool call will try to attach');
      // Reachable is a TCP probe — "something is listening", nothing more. It
      // used to promise the attach, which sent the user off to wait on a hang
      // instead of to the prompt that was actually blocking them.
      expect(reason).toContain('click Allow');
      expect(reason).not.toContain('attaches when you first drive');
      expect(reason).toContain('Otherwise the dedicated Chrome launches on demand');
      expect(sendToRendererMock).not.toHaveBeenCalled();
    } finally {
      if (server.listening) await new Promise<void>((res) => server.close(() => res()));
      rmSync(dir, { recursive: true, force: true });
      if (prev === undefined) delete process.env.WMUX_LIVE_CHROME_DIR;
      else process.env.WMUX_LIVE_CHROME_DIR = prev;
    }
  });

  it('chrome + live STALE file (parseable, dead port): started:false, remoteDebugging:false — the live-measurement regression', async () => {
    const prev = process.env.WMUX_LIVE_CHROME_DIR;
    const dir = mkdtempSync(join(tmpdir(), 'wmux-start-stale-'));
    // Reserve a real port, then close it so nothing listens: a force-killed
    // Chrome's leftover DevToolsActivePort. The file PARSES; the port is DEAD.
    const server = createServer();
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    await new Promise<void>((res) => server.close(() => res()));
    writeFileSync(join(dir, 'DevToolsActivePort'), `${port}\n/devtools/browser/abc\n`);
    process.env.WMUX_LIVE_CHROME_DIR = dir;
    try {
      const { router } = register({ backend: 'chrome' });
      const { result } = await dispatch(router, 'browser.session.start', {});
      const r = result as Record<string, unknown>;
      expect(r).toMatchObject({ backend: 'chrome', started: false, remoteDebugging: false });
      const reason = String(r['reason']);
      expect(reason).toContain('bound to Live Chrome');
      expect(reason).toContain('not reachable');
      expect(reason).toContain('chrome://inspect');
      expect(reason).toContain('Otherwise the dedicated Chrome launches on demand');
      expect(sendToRendererMock).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (prev === undefined) delete process.env.WMUX_LIVE_CHROME_DIR;
      else process.env.WMUX_LIVE_CHROME_DIR = prev;
    }
  });

  it('chrome + live unreachable: started:false, remoteDebugging:false, dedicated + enable-remote-debugging hint', async () => {
    const prev = process.env.WMUX_LIVE_CHROME_DIR;
    const dir = mkdtempSync(join(tmpdir(), 'wmux-start-nolive-')); // empty: no DevToolsActivePort
    process.env.WMUX_LIVE_CHROME_DIR = dir;
    try {
      const { router } = register({ backend: 'chrome' });
      const { result } = await dispatch(router, 'browser.session.start', {});
      const r = result as Record<string, unknown>;
      expect(r).toMatchObject({ backend: 'chrome', started: false, remoteDebugging: false });
      const reason = String(r['reason']);
      expect(reason).toContain('not reachable');
      expect(reason).toContain('chrome://inspect');
      expect(reason).toContain('Otherwise the dedicated Chrome launches on demand');
      expect(sendToRendererMock).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (prev === undefined) delete process.env.WMUX_LIVE_CHROME_DIR;
      else process.env.WMUX_LIVE_CHROME_DIR = prev;
    }
  });
});

/**
 * browser.session.stop honesty — symmetric with start: only builtin has an RPC
 * session to stop; chrome/external must NOT silently reset the active profile or
 * send a renderer applyProfile to tear down a session that never existed.
 */
describe('browser.session.stop backend honesty', () => {
  it('builtin: stops the RPC session (applyProfile back to default)', async () => {
    const { router } = register({ backend: 'builtin' });
    const { result } = await dispatch(router, 'browser.session.stop', {});
    expect(result).toMatchObject({ stopped: true });
    expect(sendToRendererMock).toHaveBeenCalledWith(
      expect.any(Function),
      'browser.session.applyProfile',
      { partition: 'persist:wmux-default' },
    );
  });

  it('external: stopped:false, no active-profile/renderer mutation', async () => {
    const { router } = register({ backend: 'external' });
    const { result } = await dispatch(router, 'browser.session.stop', {});
    expect(result).toMatchObject({ backend: 'external', stopped: false });
    expect(String((result as Record<string, unknown>)['reason'])).toContain('no RPC session to stop');
    expect(sendToRendererMock).not.toHaveBeenCalled();
  });

  it('chrome: stopped:false, no active-profile/renderer mutation', async () => {
    const { router } = register({ backend: 'chrome' });
    const { result } = await dispatch(router, 'browser.session.stop', {});
    expect(result).toMatchObject({ backend: 'chrome', stopped: false });
    expect(String((result as Record<string, unknown>)['reason'])).toContain('no RPC session to stop');
    expect(sendToRendererMock).not.toHaveBeenCalled();
  });
});
