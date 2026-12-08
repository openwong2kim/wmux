import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { RpcRouter } from '../../RpcRouter';
import { registerBrowserRpc } from '../browser.rpc';
import { surfaceOpeners } from '../../../browser-session/SurfaceOpeners';
import type { BrowserBackendStore } from '../../../browser-session/BrowserBackendStore';
import { claimOn, paneClaimOn } from './claimedCaller';

/**
 * #3123 — `browser.open` tells the renderer which terminal asked
 * (`sourcePtyId`), so a browser tab opened in that terminal's pane keeps it in
 * the split's terminal column. Only a pane main attested counts (a pane
 * claim's ptyId, callerPaneOf): a field in the request never does, or any
 * caller could choose which terminal the person sees.
 */

const { sendToRendererMock } = vi.hoisted(() => ({ sendToRendererMock: vi.fn() }));
vi.mock('../_bridge', () => ({ sendToRenderer: sendToRendererMock }));
vi.mock('electron', () => ({
  webContents: { fromId: vi.fn(() => null) },
  shell: { openExternal: vi.fn() },
}));
vi.mock('../../../security/navigationPolicy', () => ({
  validateResolvedNavigationUrl: vi.fn(async () => ({ valid: true })),
}));

function register(): RpcRouter {
  const router = new RpcRouter();
  const cdp = {
    getTarget: vi.fn(() => null),
    listTargets: vi.fn(() => []),
    getCdpPort: vi.fn(() => 18800),
    waitForTarget: vi.fn(),
    ensureAwake: vi.fn(async () => null),
    setCaptureCleanup: vi.fn(),
    setCaptureAttach: vi.fn(),
    acquireRpcLease: vi.fn(() => 'lease-1'),
    renewRpcLease: vi.fn(() => true),
    releaseRpcLease: vi.fn(() => true),
  };
  registerBrowserRpc(
    router,
    () => null as unknown as BrowserWindow,
    cdp as never,
    { get: () => 'builtin', set: () => undefined } as unknown as BrowserBackendStore,
  );
  return router;
}

/** The params main sent the renderer for its browser.open. */
const openParams = () => sendToRendererMock.mock.calls.find((call) => call[1] === 'browser.open')?.[2] as Record<string, unknown> | undefined;

beforeEach(() => {
  sendToRendererMock.mockReset();
  sendToRendererMock.mockImplementation(async (_w: unknown, method: string) =>
    (method === 'browser.open' ? { ok: true, surfaceId: 'surf-1', url: 'https://example.test/' } : {}));
  surfaceOpeners.clear();
});

describe('browser.open names the asking terminal only as main attested it (#3123)', () => {
  it('a pane claim: its ptyId is the source', async () => {
    const router = register();
    await router.dispatch({ id: '1', method: 'browser.open', params: { workspaceId: 'ws-1', url: 'https://example.test/' }, ...paneClaimOn('ws-1', 'pty-agent') } as never);
    expect(openParams()?.sourcePtyId).toBe('pty-agent');
  });

  it('a request that names a source, or a workspace-only claim with an unverified callerPtyId: no source', async () => {
    const router = register();
    await router.dispatch({
      id: '1', method: 'browser.open', callerPtyId: 'pty-claimed',
      params: { workspaceId: 'ws-1', url: 'https://example.test/', sourcePtyId: 'pty-chosen' },
      ...claimOn('ws-1'),
    } as never);
    expect(openParams()).toBeDefined();
    expect(openParams()).not.toHaveProperty('sourcePtyId');
  });
});
