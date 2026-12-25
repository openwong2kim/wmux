// @wmux-lane unit — process.platform is stubbed (win32 or darwin) for the early-stop rule; nothing here reaches the OS.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * Regression tests for the CDP session lifecycle in PlaywrightEngine.
 *
 * Background: The engine opens browser-level CDP sessions for Target discovery
 * (auto-attach, Target.getTargets, Target.attachToTarget). Each session lives
 * inside Playwright's internal connection map until detach() is called. Prior
 * to this test, four session-creation sites in the engine never detached,
 * which accumulated across every browser MCP call and leaked memory even at
 * idle (the sessions stayed subscribed to Target domain events).
 *
 * These tests exercise the connect/disconnect contract — the hottest leak
 * path, triggered on every reconnect and on engine teardown.
 */

const mockSendRpc = vi.fn();
// NOTE: path is relative to THIS test file. PlaywrightEngine.ts lives one
// directory up and imports '../wmux-client' (= src/mcp/wmux-client), so from
// src/mcp/playwright/__tests__/ the same module is '../../wmux-client'. The
// previous '../wmux-client' resolved to a non-existent module and silently
// failed to mock sendRpc — only unnoticed because earlier tests never drove a
// code path that called it.
vi.mock('../../wmux-client', () => ({
  sendRpc: (...args: unknown[]) => mockSendRpc(...args),
}));

const mockConnectOverCDP = vi.fn();
// B0: the engine loads playwright through the lazyPlaywright seam (separate
// runtime chunk in the bundle), so the mock moves to that seam — a raw
// require() of playwright-core would bypass vi.mock entirely.
vi.mock('../lazyPlaywright', () => ({
  loadPlaywright: () => ({
    chromium: {
      connectOverCDP: (...args: unknown[]) => mockConnectOverCDP(...args),
    },
    // Mirror the seam's real surface: state.ts reads devices[name] for
    // emulation, and an absent key here would greenlight a broken path.
    devices: {},
  }),
}));

// The browser op's abort signal: none, unless a test runs inside one.
let mockOpSignal: AbortSignal | undefined;
vi.mock('../automationLease', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../automationLease')>()),
  currentBrowserOpSignal: () => mockOpSignal,
}));
/** Run `fn` as a browser op with `signal`, as the lease runner would. */
async function runWithBrowserOpSignal<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  mockOpSignal = signal;
  try {
    return await fn();
  } finally {
    mockOpSignal = undefined;
  }
}

// Import after mocks are declared.
import {
  PlaywrightEngine,
  isElectronShellUrl,
  WORKSPACE_SCOPE_UNRESOLVED_CODE,
} from '../PlaywrightEngine';
import {
  EXTERNAL_BACKEND_UNSUPPORTED_CODE,
  EXTERNAL_BACKEND_UNSUPPORTED_MESSAGE,
} from '../../../shared/browserBackend';
import { __resetSurfaceRoutingForTesting } from '../surfaceRouting';
import { claimNextDownload } from '../downloadGuard';
import { createConnectionScope, runInConnectionScope } from '../../connectionScope';
import { rememberProtection, resetProtectionMemoryForTests } from '../browserScope';
import { CHROME_START_RPC_TIMEOUT_MS } from '../../../shared/chromeStart';
import { RELAY_PROOF_METHOD, relayProof } from '../../../shared/relayProof';
import { relayFullMessage } from '../../../shared/relayFull';
import { randomBytes } from 'node:crypto';

/*
 * Regression tests for app-shell URL detection.
 *
 * Background: getPage() picks the "first page whose URL is not the Electron
 * shell" as the page to drive. In packaged builds the main window is loaded
 * via loadFile() of the bundled renderer, producing a file:// URL ending in
 * `.../renderer/main_window/index.html`. The original isElectronShellUrl()
 * only excluded http://localhost, http://127.0.0.1, devtools://, chrome:// —
 * so the packaged file:// shell slipped through and was returned instead of
 * the real <webview> page. Dev builds (Vite dev server on http://localhost)
 * were unaffected, which is why the bug only reproduced in production.
 */
describe('isElectronShellUrl', () => {
  it('treats the dev-server shell origins as the shell', () => {
    expect(isElectronShellUrl('http://localhost:5173/')).toBe(true);
    expect(isElectronShellUrl('http://127.0.0.1:5173/index.html')).toBe(true);
    expect(isElectronShellUrl('devtools://devtools/bundled/inspector.html')).toBe(true);
    expect(isElectronShellUrl('chrome://gpu/')).toBe(true);
  });

  it('treats the packaged file:// renderer entry as the shell', () => {
    // Windows asar-packed path with a percent-encoded directory.
    expect(
      isElectronShellUrl(
        'file:///C:/Program%20Files/wmux/resources/app.asar/.vite/renderer/main_window/index.html',
      ),
    ).toBe(true);
    // POSIX asar-packed path.
    expect(
      isElectronShellUrl('file:///opt/wmux/resources/app.asar/.vite/renderer/main_window/index.html'),
    ).toBe(true);
    // Unpacked (asar disabled) packaged path.
    expect(
      isElectronShellUrl('file:///opt/wmux/resources/app/.vite/renderer/main_window/index.html'),
    ).toBe(true);
    // Tolerate a trailing query/hash appended by the renderer.
    expect(
      isElectronShellUrl('file:///x/.vite/renderer/main_window/index.html?foo=1#bar'),
    ).toBe(true);
    // Case-insensitive (Windows filesystems are case-insensitive).
    expect(
      isElectronShellUrl('file:///X/.vite/renderer/main_window/INDEX.HTML'),
    ).toBe(true);
  });

  it('does NOT misclassify a user project that merely ends in main_window/index.html', () => {
    // The key false-positive risk: a user opening their OWN project's
    // main_window/index.html as the page being browsed. Without the
    // `.vite/renderer/` qualifier this would be dropped as the app shell.
    expect(isElectronShellUrl('file:///C:/myproj/main_window/index.html')).toBe(false);
    expect(isElectronShellUrl('file:///home/user/app/src/main_window/index.html')).toBe(false);
    // Even a renderer/main_window/index.html without the `.vite` segment is a
    // user page, not wmux's build output.
    expect(isElectronShellUrl('file:///home/user/renderer/main_window/index.html')).toBe(false);
  });

  it('does NOT exclude other legitimate user-opened file:// pages', () => {
    expect(isElectronShellUrl('file:///home/user/report.html')).toBe(false);
    expect(isElectronShellUrl('file:///C:/docs/index.html')).toBe(false);
    expect(isElectronShellUrl('file:///some/other_window/index.html')).toBe(false);
    // A directory URL (trailing slash) is not the shell entry file.
    expect(isElectronShellUrl('file:///x/.vite/renderer/main_window/')).toBe(false);
  });

  it('does NOT exclude real remote page URLs', () => {
    // A remote page that coincidentally mirrors the shell path is still a page.
    expect(
      isElectronShellUrl('https://example.com/.vite/renderer/main_window/index.html'),
    ).toBe(false);
    expect(isElectronShellUrl('https://example.com/')).toBe(false);
    expect(isElectronShellUrl('about:blank')).toBe(false);
  });
});

interface FakeSession {
  send: ReturnType<typeof vi.fn>;
  detach: ReturnType<typeof vi.fn>;
}

function makeFakeSession(): FakeSession {
  return {
    send: vi.fn().mockResolvedValue({ targetInfos: [] }),
    detach: vi.fn().mockResolvedValue(undefined),
  };
}

function makeFakeBrowser(sessions: FakeSession[]) {
  return {
    isConnected: vi.fn().mockReturnValue(true),
    newBrowserCDPSession: vi.fn().mockImplementation(async () => {
      const s = makeFakeSession();
      sessions.push(s);
      return s;
    }),
    contexts: vi.fn().mockReturnValue([]),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

describe('PlaywrightEngine CDP session lifecycle', () => {
  beforeEach(() => {
    // Reset the singleton so each test gets a clean engine.
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    // The per-connection pin lives in the module fallback here (no broker
    // scope), so it would otherwise carry one case's surface into the next.
    __resetSurfaceRoutingForTesting();
    mockSendRpc.mockReset();
    mockConnectOverCDP.mockReset();
  });

  it('detaches the auto-attach session on disconnect', async () => {
    const sessions: FakeSession[] = [];
    const browser = makeFakeBrowser(sessions);
    mockConnectOverCDP.mockResolvedValue(browser);

    const engine = PlaywrightEngine.getInstance();
    await engine.connect(9222);

    // connect() creates exactly one browser-level session for setAutoAttach.
    expect(sessions).toHaveLength(1);
    expect(sessions[0].send).toHaveBeenCalledWith(
      'Target.setAutoAttach',
      expect.objectContaining({ autoAttach: true }),
    );
    // The session must survive until disconnect — detach has NOT been called yet.
    expect(sessions[0].detach).not.toHaveBeenCalled();

    await engine.disconnect();

    // After disconnect, the auto-attach session must be detached so it
    // doesn't remain pinned inside Playwright's internal session map.
    expect(sessions[0].detach).toHaveBeenCalledTimes(1);
  });

  it('attaches to a Chrome with no window through a blank tab, closed after the download deny', async () => {
    resetProtectionMemoryForTests();
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info'
        ? Promise.resolve({
            cdpPort: 9222, workspaceBackend: 'chrome', targets: [], profile: 'pane-a', protected: true, policyEpoch: 1,
          })
        : Promise.resolve({}),
    );
    const order: string[] = [];
    const sessions: FakeSession[] = [];
    const browser = makeFakeBrowser(sessions);
    browser.newBrowserCDPSession.mockImplementation(async () => {
      const s = makeFakeSession();
      s.send.mockImplementation(async (method: string) => {
        order.push(method);
        return { targetInfos: [] };
      });
      sessions.push(s);
      return s;
    });
    mockConnectOverCDP
      .mockRejectedValueOnce(new Error(
        'browserType.connectOverCDP: Protocol error (Browser.setDownloadBehavior): Browser context management is not supported.',
      ))
      .mockResolvedValueOnce(browser);
    const fetchMock = vi.fn(async (url: string) => {
      order.push(url);
      return { json: async () => (url.includes('/json/new') ? { id: 'BOOT' } : {}) };
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      await PlaywrightEngine.getInstance().ensureConnected('ws-a');

      expect(mockConnectOverCDP).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:9222/json/new?about:blank', { method: 'PUT' });
      // The deny needs the context the blank tab keeps alive, so it goes first.
      expect(order.indexOf('Browser.setDownloadBehavior')).toBeGreaterThanOrEqual(0);
      expect(order.indexOf('Browser.setDownloadBehavior'))
        .toBeLessThan(order.indexOf('http://127.0.0.1:9222/json/close/BOOT'));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('opens no tab in a live Chrome (ws endpoint) that refuses the attach', async () => {
    mockConnectOverCDP.mockRejectedValue(new Error('Browser context management is not supported.'));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      const engine = PlaywrightEngine.getInstance();
      await expect(engine.connect('ws://127.0.0.1:9222/devtools/browser/x')).rejects.toThrow(/context management/);
      expect(mockConnectOverCDP).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('detaches the prior auto-attach session when reconnecting to a new CDP port', async () => {
    const sessions: FakeSession[] = [];
    mockConnectOverCDP.mockImplementation(async () => makeFakeBrowser(sessions));

    const engine = PlaywrightEngine.getInstance();
    await engine.connect(9222);
    expect(sessions).toHaveLength(1);

    // Reconnect to a different port — connect() must call disconnect() first,
    // which must detach the prior auto-attach session before creating a new one.
    await engine.connect(9333);

    expect(sessions).toHaveLength(2);
    expect(sessions[0].detach).toHaveBeenCalledTimes(1);
    // The new session is still live.
    expect(sessions[1].detach).not.toHaveBeenCalled();
  });

  it('does not throw if the auto-attach session is already gone on disconnect', async () => {
    const sessions: FakeSession[] = [];
    const browser = makeFakeBrowser(sessions);
    mockConnectOverCDP.mockResolvedValue(browser);

    const engine = PlaywrightEngine.getInstance();
    await engine.connect(9222);

    // Simulate a session that errors on detach (e.g. the remote end already
    // closed). disconnect() must still complete successfully — best-effort.
    sessions[0].detach.mockRejectedValueOnce(new Error('Session closed'));

    await expect(engine.disconnect()).resolves.toBeUndefined();
    expect(sessions[0].detach).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['omitted', undefined],
    ['zero', 0],
    ['above the maximum TCP port', 65_536],
    ['fractional', 9222.5],
  ])('fails clearly without retrying when cdpPort is %s', async (_label, cdpPort) => {
    mockSendRpc.mockResolvedValue(
      cdpPort === undefined ? { targets: [] } : { cdpPort, targets: [] },
    );

    const engine = PlaywrightEngine.getInstance();

    await expect(engine.ensureConnected('ws-caller')).rejects.toThrow(
      'browser.cdp.info did not disclose a usable CDP endpoint to this caller',
    );
    expect(mockSendRpc).toHaveBeenCalledTimes(1);
    // About to connect, so it asks for a relay token too.
    expect(mockSendRpc).toHaveBeenCalledWith('browser.cdp.info', { workspaceId: 'ws-caller', relay: true });
    expect(mockConnectOverCDP).not.toHaveBeenCalled();
  });

  it('with the port turned off, a page lookup ends at once with the reason and still learns the in-app backend', async () => {
    mockSendRpc.mockImplementation((method: string) => Promise.resolve(method === 'browser.cdp.info'
      ? { portOff: 'CDP remote debugging is unavailable: turned off.', workspaceBackend: 'builtin', targetsScoped: true, targets: [{ surfaceId: 's1', targetId: 't1', workspaceId: 'ws-caller' }] }
      : {}));
    const engine = PlaywrightEngine.getInstance();
    const started = Date.now();
    await expect(engine.getPageForScope({ workspaceId: 'ws-caller', surfaceId: 's1' })).rejects.toThrow('CDP remote debugging is unavailable: turned off.');
    // One retry alone waits 800 ms.
    expect(Date.now() - started).toBeLessThan(700);
    expect(mockConnectOverCDP).not.toHaveBeenCalled();
    // What browser_dialog goes by to have main answer the tab's dialogs.
    expect(await engine.resolveWorkspaceBackend('ws-caller')).toBe('builtin');
    // The user switches the backend: nothing was connected, so nothing is remembered.
    mockSendRpc.mockResolvedValue({ workspaceBackend: 'chrome', targets: [] });
    expect(await engine.resolveWorkspaceBackend('ws-caller')).toBe('chrome');
  });

  it('protected: keeps the download-deny session attached for the connection, detached on disconnect', async () => {
    resetProtectionMemoryForTests();
    const sessions: FakeSession[] = [];
    mockConnectOverCDP.mockResolvedValue(makeFakeBrowser(sessions));
    mockSendRpc.mockResolvedValue({ cdpPort: 9222, targets: [], protected: true, policyEpoch: 3 });
    const engine = PlaywrightEngine.getInstance();
    await engine.ensureConnected('ws-prot');
    const deny = sessions.find((x) =>
      x.send.mock.calls.some((c) => c[0] === 'Browser.setDownloadBehavior' && (c[1] as { behavior?: string }).behavior === 'deny'));
    expect(deny).toBeDefined();
    expect(deny?.detach).not.toHaveBeenCalled(); // Chrome drops the setting when its session detaches
    resetProtectionMemoryForTests();
  });

  it('refuses when main reports protected but this operation was authorized unprotected', async () => {
    resetProtectionMemoryForTests();
    rememberProtection('ws-flip', false); // the last answer the lane holds
    mockConnectOverCDP.mockResolvedValue(makeFakeBrowser([]));
    mockSendRpc.mockResolvedValue({ cdpPort: 9222, targets: [], protected: true, policyEpoch: 1 });
    const engine = PlaywrightEngine.getInstance();
    await expect(engine.ensureConnected('ws-flip')).rejects.toThrow(/policy_denied/);
    expect(mockConnectOverCDP).not.toHaveBeenCalled();
    expect(mockSendRpc).toHaveBeenCalledTimes(1); // a refusal, not retried
    // The next operation is authorized against the new answer and proceeds.
    await expect(engine.ensureConnected('ws-flip')).resolves.toBeUndefined();
    resetProtectionMemoryForTests();
  });

  it('propagates unavailable attach info without entering a second page-discovery retry', async () => {
    const sessions: FakeSession[] = [];
    mockConnectOverCDP.mockResolvedValue(makeFakeBrowser(sessions));
    mockSendRpc
      .mockResolvedValueOnce({ cdpPort: 9222, targets: [] })
      .mockResolvedValueOnce({ targets: [] });

    const engine = PlaywrightEngine.getInstance();
    const internals = engine as unknown as {
      _getPageImpl(ctx: {
        key: string;
        surfaceId: string;
        callerHasNoSurface: boolean;
        workspaceId: string;
      }): Promise<unknown>;
      findViaTargetDomain(): Promise<unknown>;
      findViaJsonEndpoint(): Promise<unknown>;
    };
    vi.spyOn(internals, 'findViaTargetDomain').mockResolvedValue(null);
    vi.spyOn(internals, 'findViaJsonEndpoint').mockResolvedValue(null);

    await expect(internals._getPageImpl({
      key: 'ws:ws-caller:surf:surface-caller',
      surfaceId: 'surface-caller',
      callerHasNoSurface: false,
      workspaceId: 'ws-caller',
    })).rejects.toThrow(
      'browser.cdp.info did not disclose a usable CDP endpoint to this caller',
    );
    expect(mockSendRpc).toHaveBeenCalledTimes(2);
    expect(mockConnectOverCDP).toHaveBeenCalledTimes(1);
  });
});

/*
 * Tests for the runtime shell-URL hardening (Option B + reorder).
 *
 * The engine learns the app shell's real URL from the browser.cdp.info RPC
 * (`shellUrl`) and uses an exact-match against it to recognize the shell —
 * instead of guessing from build-path shape. The static isElectronShellUrl()
 * heuristic remains as a defense-in-depth fallback for when the runtime URL
 * isn't available yet. getPage() also tries positive targetId matching before
 * the negative "first non-shell page" filter so it never returns the shell.
 */

// Minimal access to the engine's private shell-URL surface for unit testing.
interface ShellUrlInternals {
  shellUrl: string | null;
  cacheShellUrl(info: { cdpPort: number; shellUrl?: string; targets: unknown[] }): void;
  isShellPage(url: string): boolean;
  matchPinnedPage(pages: FakePage[], targetId: string, url: string): Promise<FakePage | null>;
  getPage(surfaceId?: string, workspaceId?: string): Promise<FakePage | null>;
}
function priv(engine: PlaywrightEngine): ShellUrlInternals {
  return engine as unknown as ShellUrlInternals;
}

interface FakePage {
  url: ReturnType<typeof vi.fn>;
  context: ReturnType<typeof vi.fn>;
}

describe('PlaywrightEngine runtime shell-URL handling (B)', () => {
  beforeEach(() => {
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    // The per-connection pin lives in the module fallback here (no broker
    // scope), so it would otherwise carry one case's surface into the next.
    __resetSurfaceRoutingForTesting();
    mockSendRpc.mockReset();
    mockConnectOverCDP.mockReset();
  });

  it('caches shellUrl from cdp.info and exact-matches it as the shell', () => {
    const engine = PlaywrightEngine.getInstance();
    priv(engine).cacheShellUrl({ cdpPort: 1, shellUrl: 'https://app.internal/shell', targets: [] });

    expect(priv(engine).shellUrl).toBe('https://app.internal/shell');
    expect(priv(engine).isShellPage('https://app.internal/shell')).toBe(true);
    // A different page (the real webview) is NOT the shell.
    expect(priv(engine).isShellPage('https://example.com/page')).toBe(false);
  });

  it('ignores empty/missing shellUrl so a known-good value is not clobbered', () => {
    const engine = PlaywrightEngine.getInstance();
    const good = 'file:///real/.vite/renderer/main_window/index.html';
    priv(engine).cacheShellUrl({ cdpPort: 1, shellUrl: good, targets: [] });
    priv(engine).cacheShellUrl({ cdpPort: 1, targets: [] });            // missing
    priv(engine).cacheShellUrl({ cdpPort: 1, shellUrl: '', targets: [] }); // empty

    expect(priv(engine).shellUrl).toBe(good);
  });

  it('falls back to the static heuristic when no runtime shellUrl is known', () => {
    const engine = PlaywrightEngine.getInstance();
    expect(priv(engine).shellUrl).toBeNull();

    // Heuristic still catches the packaged + dev shell shapes...
    expect(priv(engine).isShellPage('file:///x/.vite/renderer/main_window/index.html')).toBe(true);
    expect(priv(engine).isShellPage('http://localhost:5173/')).toBe(true);
    // ...but does not over-exclude a user-opened file:// page.
    expect(priv(engine).isShellPage('file:///home/user/main_window/index.html')).toBe(false);
  });

  it('exact-match excludes only the shell, even for a dev-server shell URL', () => {
    const engine = PlaywrightEngine.getInstance();
    priv(engine).cacheShellUrl({ cdpPort: 1, shellUrl: 'http://localhost:5173/', targets: [] });

    expect(priv(engine).isShellPage('http://localhost:5173/')).toBe(true);
    // A real remote webview is reachable.
    expect(priv(engine).isShellPage('https://example.com/')).toBe(false);
  });

  it('requires targetId proof even when only one page has the pinned URL', async () => {
    let reportedTargetId = 'wc-foreign';
    const session = {
      send: vi.fn().mockImplementation((method: string) =>
        method === 'Target.getTargetInfo'
          ? Promise.resolve({ targetInfo: { targetId: reportedTargetId } })
          : Promise.resolve({}),
      ),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    const context = {
      newCDPSession: vi.fn().mockResolvedValue(session),
    };
    const onlySameUrlPage: FakePage = {
      url: vi.fn().mockReturnValue('https://same.example/'),
      context: vi.fn().mockReturnValue(context),
    };
    const engine = PlaywrightEngine.getInstance();

    await expect(priv(engine).matchPinnedPage(
      [onlySameUrlPage],
      'wc-owned',
      'https://same.example/',
    )).resolves.toBeNull();

    reportedTargetId = 'wc-owned';
    await expect(priv(engine).matchPinnedPage(
      [onlySameUrlPage],
      'wc-owned',
      'https://same.example/',
    )).resolves.toBe(onlySameUrlPage);
    expect(session.detach).toHaveBeenCalledTimes(2);
  });

  it('getPageForScope refuses a hand-built empty workspace before discovery', async () => {
    const engine = PlaywrightEngine.getInstance();

    await expect(engine.getPageForScope({
      workspaceId: '',
      surfaceId: 'surface-pinned',
    })).rejects.toThrow(WORKSPACE_SCOPE_UNRESOLVED_CODE);
    expect(mockSendRpc).not.toHaveBeenCalled();
  });

  it('clears the cached shellUrl on disconnect', async () => {
    const sessions: FakeSession[] = [];
    mockConnectOverCDP.mockResolvedValue(makeFakeBrowser(sessions));

    const engine = PlaywrightEngine.getInstance();
    await engine.connect(9222);
    priv(engine).cacheShellUrl({ cdpPort: 9222, shellUrl: 'file:///x/.vite/renderer/main_window/index.html', targets: [] });
    expect(priv(engine).shellUrl).not.toBeNull();

    await engine.disconnect();
    expect(priv(engine).shellUrl).toBeNull();
  });

  it('getPage returns the guest webview, not the exact-match app shell', async () => {
    const shellUrl = 'file:///app/.vite/renderer/main_window/index.html';

    const makePage = (u: string): FakePage => {
      const page: FakePage = {
        url: vi.fn().mockReturnValue(u),
        context: vi.fn(),
      };
      return page;
    };
    const shellPage = makePage(shellUrl);
    const webviewPage = makePage('https://example.com/');

    // The caller's own registered guest, as Target.getTargets sees it.
    const session = {
      send: vi.fn().mockImplementation((method: string) => {
        if (method === 'Target.getTargets') {
          return Promise.resolve({
            targetInfos: [
              { targetId: 'wc-1', type: 'page', title: '', url: 'https://example.com/', attached: true },
            ],
          });
        }
        if (method === 'Target.getTargetInfo') {
          return Promise.resolve({ targetInfo: { targetId: 'wc-1' } });
        }
        return Promise.resolve({});
      }),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    // A context whose pages() exposes both the shell and the webview.
    const ctx = {
      pages: vi.fn().mockReturnValue([shellPage, webviewPage]),
      newCDPSession: vi.fn().mockImplementation(async () => session),
    };
    shellPage.context.mockReturnValue(ctx);
    webviewPage.context.mockReturnValue(ctx);

    const browser = {
      isConnected: vi.fn().mockReturnValue(true),
      newBrowserCDPSession: vi.fn().mockImplementation(async () => session),
      contexts: vi.fn().mockReturnValue([ctx]),
      close: vi.fn().mockResolvedValue(undefined),
    };
    mockConnectOverCDP.mockResolvedValue(browser);

    // cdp.info advertises the shell URL alongside the caller's own guest, so
    // discovery must resolve the guest and never hand back the exact-match
    // shell page that shares the context.
    mockSendRpc.mockImplementation((method: string, params?: unknown) => {
      if (method === 'browser.cdp.info') {
        const ws = (params as { workspaceId?: string } | undefined)?.workspaceId;
        return Promise.resolve({
          cdpPort: 9222,
          shellUrl,
          ...(ws && { targetsScoped: true }),
          targets: [{ surfaceId: 'surf-A', targetId: 'wc-1', workspaceId: 'ws-A' }],
        });
      }
      return Promise.resolve({});
    });

    const engine = PlaywrightEngine.getInstance();
    (engine as unknown as { setWorkspaceIdResolver(r: () => Promise<string>): void })
      .setWorkspaceIdResolver(async () => 'ws-A');
    await engine.connect(9222);

    const page = await priv(engine).getPage();
    expect(page).toBe(webviewPage);
    // The shell URL was learned from cdp.info during discovery.
    expect(priv(engine).shellUrl).toBe(shellUrl);
  });

  it('strict surface targeting rejects a legacy main that returns a foreign or untagged explicit target', async () => {
    const shellUrl = 'file:///app/.vite/renderer/main_window/index.html';
    const otherGuest: FakePage = {
      url: vi.fn().mockReturnValue('https://other-guest.example/'),
      context: vi.fn(),
    };
    const ctx = {
      pages: vi.fn().mockReturnValue([otherGuest]),
      newCDPSession: vi.fn().mockImplementation(async () => makeFakeSession()),
    };
    otherGuest.context.mockReturnValue(ctx);
    const browser = {
      isConnected: vi.fn().mockReturnValue(true),
      newBrowserCDPSession: vi.fn().mockImplementation(async () => makeFakeSession()),
      contexts: vi.fn().mockReturnValue([ctx]),
      close: vi.fn().mockResolvedValue(undefined),
    };
    mockConnectOverCDP.mockResolvedValue(browser);
    // Simulate a legacy main that ignores the workspaceId filter and returns
    // the explicitly requested target from another workspace. The engine must
    // verify the ownership tag itself rather than trust the requested id.
    let targetWorkspaceId: string | undefined = 'ws-other';
    mockSendRpc.mockImplementation((method: string) => {
      if (method === 'browser.cdp.info') {
        return Promise.resolve({
          cdpPort: 9222,
          shellUrl,
          targets: [{
            surfaceId: 'surface-pinned',
            targetId: 'wc-foreign',
            ...(targetWorkspaceId && { workspaceId: targetWorkspaceId }),
          }],
        });
      }
      return Promise.resolve({});
    });

    const engine = PlaywrightEngine.getInstance();
    await engine.connect(9222);

    // The tool layer resolves identity before acquiring its lease and supplies
    // the exact same id to getPage (#695). No engine resolver is wired here:
    // this proves the pre-resolved identity is sufficient and is forwarded to
    // every discovery request for the explicit surface.
    const scope = { workspaceId: 'ws-caller', surfaceId: 'surface-pinned' };
    await expect(engine.getPageForScope(scope)).rejects.toThrow(
      /requested browser surface is not owned by the calling workspace/,
    );

    // An untagged legacy response is equally unprovable and must also refuse.
    targetWorkspaceId = undefined;
    await expect(engine.getPageForScope(scope)).rejects.toThrow(
      /does not tag the requested browser target with a workspace/,
    );

    const infoCalls = mockSendRpc.mock.calls.filter(([method]) => method === 'browser.cdp.info');
    expect(infoCalls.length).toBeGreaterThan(0);
    expect(infoCalls.every(([, params]) =>
      (params as { workspaceId?: string } | undefined)?.workspaceId === 'ws-caller'
    )).toBe(true);
  }, 20_000);
});

describe('PlaywrightEngine targets that give no page (in-app tabs on Windows)', () => {
  // The guest's target is listed, but Playwright never has a Page for it. As a
  // webview that existed when the engine connected, it is the shape logged for
  // every in-app tab on Windows, and the lookup stops after one attempt. The
  // memory tests use a page-type target, for which every attempt is made.
  const shellUrl = 'file:///app/.vite/renderer/main_window/index.html';
  /** The tab the caller's pane resolves to (what browser.cdp.info registers). */
  let targetId = 'wc-1';
  /** Every target the browser lists. */
  let listed: Set<string>;
  /** Target.getTargets calls left to answer with no targets (a target not up yet). */
  let hiddenListings = 0;
  let connects = 0;
  /** Whether the guest's target is there when the first connection lists targets. */
  let existedAtConnect = true;
  /** The guest target's CDP type. */
  let targetType = 'page';
  /** Target.getTargetInfo probes of Pages (matchPinnedPage). */
  let probes = 0;
  /** Probes of the guest Page left to fail (a Page mid-navigation). */
  let failGuestProbes = 0;
  /** The profile browser.cdp.info reports for the pane. */
  let profile = 'p1';
  /** A Page Playwright has for wc-1 (null: none, the Windows shape). */
  let guestPage: FakePage | null = null;

  function rig() {
    const shellPage: FakePage = { url: vi.fn().mockReturnValue(shellUrl), context: vi.fn() };
    const guestSession = {
      send: vi.fn().mockImplementation(() => {
        probes++;
        if (failGuestProbes > 0) {
          failGuestProbes--;
          return Promise.reject(new Error('Target closed (navigating)'));
        }
        return Promise.resolve({ targetInfo: { targetId: 'wc-1' } });
      }),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    // main's own debugger attaches every in-app guest, so attached is always true.
    const listing = (ids: Iterable<string>) => ({
      targetInfos: [...ids].map((id) => ({ targetId: id, type: targetType, title: '', url: 'http://127.0.0.1:1/', attached: true })),
    });
    const session = {
      send: vi.fn().mockImplementation((method: string) => {
        if (method === 'Target.getTargets') {
          listed.add(targetId);
          if (hiddenListings > 0) {
            hiddenListings--;
            return Promise.resolve({ targetInfos: [] });
          }
          return Promise.resolve(listing(listed));
        }
        if (method === 'Target.getTargetInfo') {
          probes++;
          return Promise.resolve({ targetInfo: { targetId: 'shell' } });
        }
        return Promise.resolve({});
      }),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    // The listing a new connection takes (connect): a guest made after the
    // first connection is missing from that one only.
    const browserSession = {
      send: vi.fn().mockImplementation((method: string) => {
        if (method !== 'Target.getTargets') return Promise.resolve({});
        const ids = new Set(listed);
        if (existedAtConnect || connects > 1) ids.add(targetId);
        else ids.delete(targetId);
        return Promise.resolve(listing(ids));
      }),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    const ctx = {
      pages: vi.fn().mockImplementation(() => {
        if (!guestPage) return [shellPage];
        guestPage.context.mockReturnValue(ctx);
        return [shellPage, guestPage];
      }),
      newCDPSession: vi.fn().mockImplementation(async (p?: FakePage) => (p && p === guestPage ? guestSession : session)),
      // The post-attach wait listens for new Pages; none arrive here.
      on: vi.fn(),
      off: vi.fn(),
    };
    shellPage.context.mockReturnValue(ctx);
    const browser = {
      isConnected: vi.fn().mockReturnValue(true),
      on: vi.fn(),
      off: vi.fn(),
      newBrowserCDPSession: vi.fn().mockImplementation(async () => browserSession),
      contexts: vi.fn().mockReturnValue([ctx]),
      close: vi.fn().mockResolvedValue(undefined),
    };
    mockConnectOverCDP.mockImplementation(async () => {
      connects++;
      return browser;
    });
    mockSendRpc.mockImplementation((method: string, params?: unknown) => {
      if (method === 'browser.cdp.info') {
        const ws = (params as { workspaceId?: string } | undefined)?.workspaceId;
        return Promise.resolve({
          cdpPort: 9222,
          shellUrl,
          profile,
          ...(ws && { targetsScoped: true }),
          targets: [{ surfaceId: 'surf-A', targetId, workspaceId: 'ws-A' }],
        });
      }
      return Promise.resolve({});
    });
  }

  /**
   * getPage with the clock run forward until it settles (its waits are timers).
   * `during` runs once, `atMs` into the lookup (inside attempt 1's wait).
   */
  async function lookup(
    engine: PlaywrightEngine,
    during?: { atMs: number; run: () => Promise<void> | void },
  ): Promise<{ page: FakePage | null; waitedMs: number; connects: number }> {
    const before = connects;
    let settled = false;
    let page: FakePage | null = null;
    const done = priv(engine).getPage().then((p) => { page = p; settled = true; });
    let waitedMs = 0;
    for (let i = 0; i < 200 && !settled; i++) {
      await vi.advanceTimersByTimeAsync(50);
      waitedMs += 50;
      if (during && waitedMs === during.atMs) await during.run();
    }
    await done;
    // Past the 10 s failure latch, so the next lookup reaches discovery again.
    await vi.advanceTimersByTimeAsync(11_000);
    return { page, waitedMs, connects: connects - before };
  }

  const remembered = (engine: PlaywrightEngine) =>
    [...(engine as unknown as { unpageableTargets: Map<string, unknown> }).unpageableTargets.keys()];

  beforeEach(() => {
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    __resetSurfaceRoutingForTesting();
    mockSendRpc.mockReset();
    mockConnectOverCDP.mockReset();
    targetId = 'wc-1';
    listed = new Set();
    hiddenListings = 0;
    connects = 0;
    existedAtConnect = true;
    targetType = 'page';
    probes = 0;
    failGuestProbes = 0;
    profile = 'p1';
    guestPage = null;
    vi.useFakeTimers();
    // No /json endpoint: findViaJsonEndpoint must not reach a real port 9222.
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('no /json here')));
    // The early stop for an already-attached webview is measured on Windows only.
    setPlatform('win32');
    rig();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setPlatform(realPlatform);
  });

  const realPlatform = process.platform;
  function setPlatform(platform: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  }

  async function engineFor(): Promise<PlaywrightEngine> {
    const engine = PlaywrightEngine.getInstance();
    (engine as unknown as { setWorkspaceIdResolver(r: () => Promise<string>): void })
      .setWorkspaceIdResolver(async () => 'ws-A');
    await engine.ensureConnected('ws-A');
    return engine;
  }

  it('the first lookup still makes every attempt; a later one on the same target makes none', async () => {
    const engine = await engineFor();
    const first = await lookup(engine);
    expect(first.page).toBeNull();
    expect(first.connects).toBe(2); // a reconnect after attempts 1 and 2
    expect(first.waitedMs).toBeGreaterThanOrEqual(2_000);

    // Past the old 10 s latch: before this change the whole retry loop ran again here.
    const second = await lookup(engine);
    expect(second.page).toBeNull(); // the RPC lane serves the call, as before
    expect(second.connects).toBe(0);
    expect(second.waitedMs).toBeLessThanOrEqual(50);
  });

  it('a new target is tried again', async () => {
    const engine = await engineFor();
    await lookup(engine);
    targetId = 'wc-2';
    const again = await lookup(engine);
    expect(again.page).toBeNull();
    expect(again.connects).toBe(2);
    expect(again.waitedMs).toBeGreaterThanOrEqual(2_000);
  });

  it('a new connection tries the same target again', async () => {
    const engine = await engineFor();
    await lookup(engine);
    await engine.disconnect();
    await engine.ensureConnected('ws-A');
    const again = await lookup(engine);
    expect(again.page).toBeNull();
    expect(again.connects).toBe(2);
    expect(again.waitedMs).toBeGreaterThanOrEqual(2_000);
  });

  it("another tab's first lookup, with its reconnects, keeps what was learned about the first tab", async () => {
    const engine = await engineFor();
    await lookup(engine); // wc-1 remembered
    targetId = 'wc-2';
    await lookup(engine); // the full loop for wc-2, reconnecting twice
    expect(remembered(engine).sort()).toEqual(['wc-1', 'wc-2']);
    targetId = 'wc-1';
    const back = await lookup(engine);
    expect(back.connects).toBe(0);
    expect(back.waitedMs).toBeLessThanOrEqual(50);
  });

  it('a target that was not up on every attempt is not remembered', async () => {
    const engine = await engineFor();
    hiddenListings = 1; // attempt 1 finds no target
    const first = await lookup(engine);
    expect(first.page).toBeNull();
    expect(remembered(engine)).toEqual([]);
    const second = await lookup(engine);
    expect(second.connects).toBe(2); // tried in full again, and remembered now
    expect(remembered(engine)).toEqual(['wc-1']);
  });

  it('a closed tab is forgotten', async () => {
    const engine = await engineFor();
    await lookup(engine);
    listed.delete('wc-1');
    targetId = 'wc-2';
    await lookup(engine);
    expect(remembered(engine)).toEqual(['wc-2']);
  });

  it('a Page Playwright makes later for a remembered target is used, and the target forgotten', async () => {
    const engine = await engineFor();
    await lookup(engine);
    guestPage = { url: vi.fn().mockReturnValue('http://127.0.0.1:1/'), context: vi.fn() };
    const later = await lookup(engine);
    expect(later.page).toBe(guestPage);
    expect(later.connects).toBe(0);
    expect(later.waitedMs).toBeLessThanOrEqual(50);
    expect(remembered(engine)).toEqual([]);
  });

  it('a disconnect during a lookup keeps its target from being remembered', async () => {
    const engine = await engineFor();
    const first = await lookup(engine, { atMs: 300, run: () => engine.disconnect() });
    expect(first.page).toBeNull();
    expect(remembered(engine)).toEqual([]);
  });

  it("a profile change met by the lookup's own reconnect drops what the old profile taught", async () => {
    const engine = await engineFor();
    await lookup(engine); // wc-1 learned under p1
    expect(remembered(engine)).toEqual(['wc-1']);
    targetId = 'wc-2';
    await lookup(engine, { atMs: 300, run: () => { profile = 'p2'; } });
    expect(remembered(engine)).toEqual(['wc-2']);
  });

  it('a webview that existed at connect and has no Page stops after one attempt and is remembered', async () => {
    targetType = 'webview';
    const engine = await engineFor();
    const first = await lookup(engine);
    expect(first.page).toBeNull();
    expect(first.connects).toBe(0); // no reconnect
    expect(first.waitedMs).toBeGreaterThanOrEqual(500); // the one post-attach wait
    expect(first.waitedMs).toBeLessThan(1_000); // ~2.5 s with every attempt
    expect(remembered(engine)).toEqual(['wc-1']);
    const second = await lookup(engine);
    expect(second.connects).toBe(0);
    expect(second.waitedMs).toBeLessThanOrEqual(50);
  });

  it('off Windows, a webview that existed at connect still gets every attempt, then is remembered', async () => {
    setPlatform('darwin');
    targetType = 'webview';
    const engine = await engineFor();
    const first = await lookup(engine);
    expect(first.page).toBeNull();
    expect(first.connects).toBe(2); // every reconnect, as before the early stop
    expect(remembered(engine)).toEqual(['wc-1']);
    const second = await lookup(engine);
    expect(second.connects).toBe(0);
  });

  it('a webview made after the connection gets a second attempt, then stops', async () => {
    targetType = 'webview';
    existedAtConnect = false;
    const engine = await engineFor();
    const first = await lookup(engine);
    expect(first.page).toBeNull();
    // Attempt 1 reconnects; on the new connection the webview existed already.
    expect(first.connects).toBe(1);
    expect(remembered(engine)).toEqual(['wc-1']);
  });

  it('a target of another type still gets every attempt', async () => {
    const engine = await engineFor();
    const first = await lookup(engine);
    expect(first.page).toBeNull();
    expect(first.connects).toBe(2);
    expect(remembered(engine)).toEqual(['wc-1']);
  });

  it('a webview that does have a Page is used and not remembered', async () => {
    targetType = 'webview';
    guestPage = { url: vi.fn().mockReturnValue('http://127.0.0.1:1/'), context: vi.fn() };
    const engine = await engineFor();
    const first = await lookup(engine);
    expect(first.page).toBe(guestPage);
    expect(remembered(engine)).toEqual([]);
  });

  it('the late-Page check probes a Page proven to be another target only once', async () => {
    targetType = 'webview';
    const engine = await engineFor();
    await lookup(engine);
    probes = 0;
    await lookup(engine); // the shell: proven another target
    expect(probes).toBe(1);
    probes = 0;
    await lookup(engine);
    expect(probes).toBe(0);
    guestPage = { url: vi.fn().mockReturnValue('http://127.0.0.1:1/'), context: vi.fn() };
    const late = await lookup(engine);
    expect(late.page).toBe(guestPage);
    expect(probes).toBe(1); // the new Page only
  });

  it('a failed reconnect between attempts forgets what was learned', async () => {
    const engine = await engineFor();
    await lookup(engine); // wc-1 learned
    expect(remembered(engine)).toEqual(['wc-1']);
    targetId = 'wc-2';
    let calls = 0;
    mockConnectOverCDP.mockImplementation(async () => {
      calls++;
      throw new Error('connect refused');
    });
    const done = priv(engine).getPage().catch(() => null);
    for (let i = 0; i < 400 && calls === 0; i++) await vi.advanceTimersByTimeAsync(50);
    for (let i = 0; i < 200; i++) await vi.advanceTimersByTimeAsync(50);
    await done;
    expect(calls).toBeGreaterThan(0);
    expect(remembered(engine)).toEqual([]);
  });
  it('the late-Page check for one target never hides a Page from another', async () => {
    targetType = 'webview';
    const engine = await engineFor();
    await lookup(engine); // wc-1 remembered
    targetId = 'wc-2';
    await lookup(engine); // wc-2 remembered
    expect(remembered(engine).sort()).toEqual(['wc-1', 'wc-2']);
    guestPage = { url: vi.fn().mockReturnValue('http://127.0.0.1:1/'), context: vi.fn() };
    const forTwo = await lookup(engine); // probes the new Page: it is wc-1's
    expect(forTwo.page).toBeNull();
    targetId = 'wc-1';
    const forOne = await lookup(engine);
    expect(forOne.page).toBe(guestPage);
  });

  it('a Page whose probe failed while the target was being remembered is probed again', async () => {
    targetType = 'webview';
    const engine = await engineFor();
    guestPage = { url: vi.fn().mockReturnValue('http://127.0.0.1:1/'), context: vi.fn() };
    failGuestProbes = 1000; // mid-navigation through every attempt
    expect((await lookup(engine)).page).toBeNull();
    expect(remembered(engine)).toEqual(['wc-1']);
    failGuestProbes = 0;
    expect((await lookup(engine)).page).toBe(guestPage);
  });

  it('a Page whose probe fails is probed again on the next lookup', async () => {
    targetType = 'webview';
    const engine = await engineFor();
    await lookup(engine);
    guestPage = { url: vi.fn().mockReturnValue('http://127.0.0.1:1/'), context: vi.fn() };
    failGuestProbes = 1; // mid-navigation
    const first = await lookup(engine);
    expect(first.page).toBeNull();
    const second = await lookup(engine);
    expect(second.page).toBe(guestPage);
  });
});

describe('PlaywrightEngine reuse of an attached page', () => {
  // A guest Playwright does give a Page for (a Chrome-backend tab, or an
  // in-app tab created while the engine is connected).
  const shellUrl = 'file:///app/.vite/renderer/main_window/index.html';
  const guestUrl = 'http://127.0.0.1:1/';
  let closed = false;
  /** Whether Playwright has the guest's Page yet. */
  let guestUp = true;
  let pageListeners: Array<() => void> = [];
  let dropListeners: Array<() => void> = [];
  /** Runs once while the shell page is being probed (a match in progress). */
  let duringShellProbe: (() => void) | null = null;
  let connected = true;
  let guestSessions = 0;
  let connects = 0;
  let shellPage: FakePage & { isClosed: ReturnType<typeof vi.fn> };
  let guestPage: FakePage & { isClosed: ReturnType<typeof vi.fn> };

  function rig() {
    shellPage = { url: vi.fn().mockReturnValue(shellUrl), context: vi.fn(), isClosed: vi.fn().mockReturnValue(false) };
    guestPage = { url: vi.fn().mockReturnValue(guestUrl), context: vi.fn(), isClosed: vi.fn(() => closed) };
    const browserSession = {
      send: vi.fn().mockImplementation((method: string) => Promise.resolve(
        method === 'Target.getTargets'
          ? { targetInfos: [{ targetId: 'wc-1', type: 'page', title: '', url: guestUrl, attached: true }] }
          : {},
      )),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    const pageSession = (targetId: string) => ({
      send: vi.fn().mockImplementation((method: string) => {
        if (method === 'Target.getTargets') return browserSession.send(method);
        if (targetId === 'shell') {
          // matchPinnedPage probing the shell: a match is in progress.
          const run = duringShellProbe;
          duringShellProbe = null;
          run?.();
        }
        return Promise.resolve({ targetInfo: { targetId } });
      }),
      detach: vi.fn().mockResolvedValue(undefined),
    });
    const ctx = {
      // Like Playwright: a closed Page is no longer listed.
      pages: vi.fn().mockImplementation(() => (guestUp && !closed ? [shellPage, guestPage] : [shellPage])),
      newCDPSession: vi.fn().mockImplementation(async (p: FakePage) => {
        if (p === guestPage) {
          guestSessions++;
          return pageSession('wc-1');
        }
        return pageSession('shell');
      }),
      on: vi.fn((event: string, fn: () => void) => { if (event === 'page') pageListeners.push(fn); }),
      off: vi.fn((event: string, fn: () => void) => { pageListeners = pageListeners.filter((l) => l !== fn); }),
    };
    shellPage.context.mockReturnValue(ctx);
    guestPage.context.mockReturnValue(ctx);
    const browser = {
      isConnected: vi.fn(() => connected),
      on: vi.fn((event: string, fn: () => void) => { if (event === 'disconnected') dropListeners.push(fn); }),
      off: vi.fn((event: string, fn: () => void) => { dropListeners = dropListeners.filter((l) => l !== fn); }),
      newBrowserCDPSession: vi.fn().mockImplementation(async () => browserSession),
      contexts: vi.fn().mockReturnValue([ctx]),
      close: vi.fn().mockResolvedValue(undefined),
    };
    mockConnectOverCDP.mockImplementation(async () => {
      connects++;
      return browser;
    });
    mockSendRpc.mockImplementation((method: string, params?: unknown) => {
      if (method === 'browser.cdp.info') {
        const ws = (params as { workspaceId?: string } | undefined)?.workspaceId;
        return Promise.resolve({
          cdpPort: 9222,
          shellUrl,
          ...(ws && { targetsScoped: true }),
          targets: [{ surfaceId: 'surf-A', targetId: 'wc-1', workspaceId: 'ws-A' }],
        });
      }
      return Promise.resolve({});
    });
  }

  /**
   * getPage with the clock run forward in 10 ms steps until it settles.
   * `during` runs once, `atMs` into the lookup.
   */
  async function lookup(
    engine: PlaywrightEngine,
    during?: { atMs: number; run: () => void },
  ): Promise<{ page: FakePage | null; waitedMs: number }> {
    let settled = false;
    let page: FakePage | null = null;
    const done = priv(engine).getPage().then((p) => { page = p; settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    let waitedMs = 0;
    for (let i = 0; i < 1000 && !settled; i++) {
      await vi.advanceTimersByTimeAsync(10);
      waitedMs += 10;
      if (during && waitedMs === during.atMs) during.run();
    }
    await done;
    return { page, waitedMs };
  }

  beforeEach(() => {
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    __resetSurfaceRoutingForTesting();
    mockSendRpc.mockReset();
    mockConnectOverCDP.mockReset();
    closed = false;
    guestUp = true;
    pageListeners = [];
    dropListeners = [];
    duringShellProbe = null;
    connected = true;
    guestSessions = 0;
    connects = 0;
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('no /json here')));
    rig();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function engineFor(): Promise<PlaywrightEngine> {
    const engine = PlaywrightEngine.getInstance();
    (engine as unknown as { setWorkspaceIdResolver(r: () => Promise<string>): void })
      .setWorkspaceIdResolver(async () => 'ws-A');
    await engine.ensureConnected('ws-A');
    return engine;
  }

  it('a Page that already exists is returned without the fixed post-attach wait', async () => {
    const engine = await engineFor();
    const first = await lookup(engine);
    expect(first.page).toBe(guestPage);
    expect(first.waitedMs).toBeLessThan(100); // was 500 ms
  });

  it('a later lookup on the same target reuses the Page without matching it again', async () => {
    const engine = await engineFor();
    await lookup(engine);
    const matched = guestSessions;
    const second = await lookup(engine);
    expect(second.page).toBe(guestPage);
    expect(guestSessions).toBe(matched);
    expect(second.waitedMs).toBeLessThan(100);
    expect(connects).toBe(1);
  });

  it('a Page that appears after the attach is returned when it appears, not after a fixed wait', async () => {
    const engine = await engineFor();
    guestUp = false;
    const first = await lookup(engine, {
      atMs: 200,
      run: () => {
        guestUp = true;
        for (const l of [...pageListeners]) l();
      },
    });
    expect(first.page).toBe(guestPage);
    expect(first.waitedMs).toBeGreaterThanOrEqual(200);
    expect(first.waitedMs).toBeLessThan(300);
    expect(pageListeners).toEqual([]); // every listener removed
  });

  it('with no Page, each wait is bounded and leaves no listener', async () => {
    const engine = await engineFor();
    guestUp = false;
    const first = await lookup(engine);
    expect(first.page).toBeNull();
    // 3 attempts × the 500 ms bound, plus the 2 × 500 ms reconnect pauses.
    expect(first.waitedMs).toBeGreaterThanOrEqual(2_400);
    expect(first.waitedMs).toBeLessThanOrEqual(2_700);
    expect(pageListeners).toEqual([]);
    expect(dropListeners).toEqual([]);
  });

  it('a closed Page is never handed out again', async () => {
    const engine = await engineFor();
    await lookup(engine);
    closed = true;
    const again = await lookup(engine);
    expect(again.page).toBeNull();
  });

  it('a Page that appears while a match is running is not missed', async () => {
    const engine = await engineFor();
    guestUp = false;
    duringShellProbe = () => {
      guestUp = true;
      for (const l of [...pageListeners]) l();
    };
    const first = await lookup(engine);
    expect(first.page).toBe(guestPage);
    expect(first.waitedMs).toBeLessThan(100);
  });

  it('the connection dropping ends the wait at once', async () => {
    const engine = await engineFor();
    guestUp = false;
    let settled = false;
    let waitedMs = 100;
    const done = priv(engine).getPage().then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(100); // inside attempt 1's wait
    connected = false;
    for (const l of [...dropListeners]) l();
    await vi.advanceTimersByTimeAsync(0);
    // The wait ended without running out its 500 ms; the lookup carries on
    // with its own retry pause from here.
    expect(pageListeners).toEqual([]);
    expect(dropListeners).toEqual([]);
    connected = true;
    for (let i = 0; i < 400 && !settled; i++) {
      await vi.advanceTimersByTimeAsync(10);
      waitedMs += 10;
    }
    await done;
    // 2,500 ms when every wait runs out its bound (see above); 400 less here.
    expect(waitedMs).toBeLessThanOrEqual(2_200);
  });
});

/*
 * Selection-context keys, per connection.
 *
 * The in-flight page lock, the fast-fail latch and the auto-open latch all
 * hang off the selection key. It used to be `ws:<workspace>` whenever the
 * caller named no surface — one key for every connection in the workspace — so
 * connection B could be handed A's in-flight page promise, A's discovery
 * failure fast-failed B for ten seconds, and A's one-shot auto-open suppressed
 * B's. That is the same "two agents, one default" confusion this routing
 * exists to end, one layer down.
 */
describe('PlaywrightEngine selection keys', () => {
  interface KeyInternals {
    resolveSelectionContext(
      surfaceId?: string,
      workspaceId?: string,
      knownNoSurface?: boolean,
    ): Promise<{ key: string }>;
  }
  const keys = (engine: PlaywrightEngine) => engine as unknown as KeyInternals;

  beforeEach(() => {
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    __resetSurfaceRoutingForTesting();
    mockSendRpc.mockReset();
  });

  it('gives two surfaceless connections different keys in ONE workspace', async () => {
    const a = createConnectionScope();
    const b = createConnectionScope();

    const keyA = await runInConnectionScope(a, () =>
      keys(PlaywrightEngine.getInstance()).resolveSelectionContext(undefined, 'ws-1', true),
    );
    const keyB = await runInConnectionScope(b, () =>
      keys(PlaywrightEngine.getInstance()).resolveSelectionContext(undefined, 'ws-1', true),
    );

    expect(keyA.key).not.toBe(keyB.key);
    expect(keyA.key).toContain('ws-1');
  });

  it('keys a resolved surface by the surface itself', async () => {
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info'
        ? Promise.resolve({ targetsScoped: true, targets: [{ surfaceId: 'surf-1', opener: 'mine' }] })
        : Promise.resolve({}),
    );
    const engine = PlaywrightEngine.getInstance();
    scope(engine).setWorkspaceIdResolver(async () => 'ws-1');

    const ctx = await keys(engine).resolveSelectionContext(undefined, 'ws-1');

    expect(ctx.key).toBe('ws:ws-1:surf:surf-1');
  });

  it('asks nothing when the tool layer already reported no surface', async () => {
    // The tool layer resolves before the lease; re-asking here would repeat a
    // control-plane round trip that costs main's full registration grace on an
    // empty workspace — twice per call, for the same answer.
    mockSendRpc.mockResolvedValue({});
    const engine = PlaywrightEngine.getInstance();

    await keys(engine).resolveSelectionContext(undefined, 'ws-1', true);

    expect(mockSendRpc).not.toHaveBeenCalled();
  });
});

/*
 * Auto-open workspace routing invariants (#190).
 *
 * When getPage() finds no CDP-discoverable page, Strategy 4 auto-opens a
 * browser surface. The renderer (useRpcBridge.ts) binds a workspace-less open
 * to store.activeWorkspaceId at IPC-handling time, so auto-open must carry the
 * calling session's workspaceId (resolved via the strict resolver wired by
 * src/mcp/index.ts) to pin the surface to the right workspace, and must fail
 * closed — issue no open at all — when identity cannot be resolved, rather
 * than open in an unspecified workspace.
 *
 * The open itself goes through `browser.tabs new`, which always CREATES:
 * `browser.open` reuses the workspace's first builtin surface, which is how an
 * auto-open for one agent used to hand back another agent's tab.
 */

// Minimal access to the engine's auto-open surface. setWorkspaceIdResolver is
// public API; attemptAutoOpen is private and reached the same way the
// shell-URL tests reach their internals.
interface AutoOpenInternals {
  setWorkspaceIdResolver(resolver: () => Promise<string>): void;
  attemptAutoOpen(): Promise<{ surfaceId?: string } | null>;
}
function autoOpen(engine: PlaywrightEngine): AutoOpenInternals {
  return engine as unknown as AutoOpenInternals;
}

describe('PlaywrightEngine auto-open workspace routing (#190)', () => {
  beforeEach(() => {
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    // The per-connection pin lives in the module fallback here (no broker
    // scope), so it would otherwise carry one case's surface into the next.
    __resetSurfaceRoutingForTesting();
    mockSendRpc.mockReset();
    mockConnectOverCDP.mockReset();
  });

  /** Every shape that can bring a browser surface into existence. */
  const openCalls = () =>
    mockSendRpc.mock.calls.filter(
      (c) => c[0] === 'browser.open' || (c[0] === 'browser.tabs' && (c[1] as { action?: string })?.action === 'new'),
    );

  it('opens a NEW surface, with the workspaceId from the wired resolver', async () => {
    const engine = PlaywrightEngine.getInstance();
    autoOpen(engine).setWorkspaceIdResolver(async () => 'ws-caller-1');
    mockSendRpc.mockResolvedValue({ ok: true, action: 'new', tab: { surfaceId: 'surf-new' } });

    // The reply's surfaceId comes back so the caller can pin the surface it
    // just asked for, without having to prove ownership of it afterwards.
    await expect(autoOpen(engine).attemptAutoOpen()).resolves.toEqual({ surfaceId: 'surf-new' });

    expect(mockSendRpc).toHaveBeenCalledWith('browser.tabs', {
      action: 'new',
      workspaceId: 'ws-caller-1',
      openerKey: expect.any(String),
    }, CHROME_START_RPC_TIMEOUT_MS);
    // Never the reuse-shaped open: that is what handed one agent another's tab.
    expect(mockSendRpc.mock.calls.filter((c) => c[0] === 'browser.open')).toHaveLength(0);
  });

  it.each([
    ['a main too old for the method', 'Unknown method: browser.tabs'],
    // browser.tabs can close surfaces, so the commander lane denies the whole
    // method. browser.open is allowed there and carries the opener key too.
    ['a lane that denies the method', 'COMMANDER_TEARDOWN_DENY: browser.tabs'],
  ])('falls back to browser.open against %s', async (_case, message) => {
    const engine = PlaywrightEngine.getInstance();
    autoOpen(engine).setWorkspaceIdResolver(async () => 'ws-caller-1');
    mockSendRpc.mockImplementation((method: string) => {
      if (method === 'browser.tabs') return Promise.reject(new Error(message));
      return Promise.resolve({ ok: true, surfaceId: 'surf-legacy' });
    });

    await expect(autoOpen(engine).attemptAutoOpen()).resolves.toEqual({ surfaceId: 'surf-legacy' });

    expect(mockSendRpc).toHaveBeenCalledWith('browser.open', {
      workspaceId: 'ws-caller-1',
      openerKey: expect.any(String),
    }, CHROME_START_RPC_TIMEOUT_MS);
  });

  it('does not fall back when the method answered with a refusal', async () => {
    // `ok:false` is a main that understands `new` and said no (pane cap, a
    // backend with nothing to create). Retrying through the reuse-shaped open
    // would walk straight into another agent's surface.
    const engine = PlaywrightEngine.getInstance();
    autoOpen(engine).setWorkspaceIdResolver(async () => 'ws-caller-1');
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.tabs'
        ? Promise.resolve({ ok: false, error: { code: 'BROWSER_TAB_CREATE_FAILED', message: 'pane cap' } })
        : Promise.resolve({ ok: true, surfaceId: 'surf-other' }),
    );

    await expect(autoOpen(engine).attemptAutoOpen()).resolves.toEqual({});

    expect(mockSendRpc.mock.calls.filter((c) => c[0] === 'browser.open')).toHaveLength(0);
  });

  it('fails closed — no open RPC — when the resolver throws', async () => {
    const engine = PlaywrightEngine.getInstance();
    autoOpen(engine).setWorkspaceIdResolver(async () => {
      throw new Error('Workspace identity unknown');
    });

    await expect(autoOpen(engine).attemptAutoOpen()).resolves.toBeNull();

    expect(openCalls()).toHaveLength(0);
  });

  it('fails closed when the resolver returns an empty id', async () => {
    const engine = PlaywrightEngine.getInstance();
    autoOpen(engine).setWorkspaceIdResolver(async () => '');

    await expect(autoOpen(engine).attemptAutoOpen()).resolves.toBeNull();

    expect(openCalls()).toHaveLength(0);
  });

  it('fails closed when no resolver is wired', async () => {
    const engine = PlaywrightEngine.getInstance();

    await expect(autoOpen(engine).attemptAutoOpen()).resolves.toBeNull();

    expect(openCalls()).toHaveLength(0);
  });

  it('getPage never issues a workspace-less browser.open when identity is unavailable', async () => {
    // No page exists anywhere and no resolver is wired. The misrouting shape is
    // browser.open carrying no workspaceId — the renderer then falls back to
    // the UI-active workspace. getPage now refuses at scope resolution (it can
    // no longer select a page unscoped either), so no browser.open is issued.
    const sessions: FakeSession[] = [];
    mockConnectOverCDP.mockImplementation(async () => makeFakeBrowser(sessions));
    mockSendRpc.mockImplementation((method: string) => {
      if (method === 'browser.cdp.info') {
        return Promise.resolve({ cdpPort: 59222, targets: [] });
      }
      return Promise.resolve({});
    });

    const engine = PlaywrightEngine.getInstance();

    await expect(priv(engine).getPage()).rejects.toThrow(WORKSPACE_SCOPE_UNRESOLVED_CODE);
    const browserOpenCalls = mockSendRpc.mock.calls.filter((c) => c[0] === 'browser.open');
    expect(browserOpenCalls).toHaveLength(0);
  }, 15_000);

  it('getPage auto-opens with the session workspaceId, then returns the new webview', async () => {
    // Full loop: no page on the first pass, so Strategy 4 auto-opens. The
    // browser.open must carry the wired session id; after it lands, the webview
    // surfaces and getPage returns it. This is the only test that exercises the
    // id flowing through _getPageImpl -> attemptAutoOpen -> browser.open and on
    // to a returned page, so a regression that dropped the id would fail here.
    const shellUrl = 'file:///app/.vite/renderer/main_window/index.html';
    let opened = false;

    const webviewPage: FakePage = {
      url: vi.fn().mockReturnValue('https://example.com/'),
      context: vi.fn(),
    };
    // The just-opened guest registers a workspace-tagged CDP target, which is
    // what lets the post-open re-resolve pin it (mirrors a real main — the
    // engine can no longer fall back to an unscoped "any page" selection).
    const openedSession = {
      send: vi.fn().mockImplementation((method: string) => {
        if (method === 'Target.getTargets') {
          return Promise.resolve({
            targetInfos: opened
              ? [{ targetId: 'wc-new', type: 'page', title: '', url: 'https://example.com/', attached: true }]
              : [],
          });
        }
        if (method === 'Target.getTargetInfo') {
          return Promise.resolve({ targetInfo: { targetId: 'wc-new' } });
        }
        return Promise.resolve({});
      }),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    const ctx = {
      pages: vi.fn().mockImplementation(() => (opened ? [webviewPage] : [])),
      newCDPSession: vi.fn().mockImplementation(async () => openedSession),
    };
    webviewPage.context.mockReturnValue(ctx);

    const browser = {
      isConnected: vi.fn().mockReturnValue(true),
      newBrowserCDPSession: vi.fn().mockImplementation(async () => openedSession),
      contexts: vi.fn().mockImplementation(() => (opened ? [ctx] : [])),
      close: vi.fn().mockResolvedValue(undefined),
    };
    mockConnectOverCDP.mockResolvedValue(browser);
    mockSendRpc.mockImplementation((method: string, params?: unknown) => {
      if (method === 'browser.cdp.info') {
        const ws = (params as { workspaceId?: string } | undefined)?.workspaceId;
        return Promise.resolve({
          cdpPort: 9222,
          shellUrl,
          ...(ws && { targetsScoped: true }),
          targets: opened
            ? [{ surfaceId: 'surf-new', targetId: 'wc-new', workspaceId: 'ws-caller-1' }]
            : [],
        });
      }
      if (method === 'browser.tabs') {
        // Routing sweeps the pane list before opening (a pane whose guest has
        // not registered yet is invisible to cdp.info). This workspace has none.
        if ((params as { action?: string } | undefined)?.action === 'list') {
          return Promise.resolve({ ok: true, action: 'list', tabs: [] });
        }
        opened = true;
        return Promise.resolve({ ok: true, action: 'new', tab: { surfaceId: 'surf-new' } });
      }
      return Promise.resolve({});
    });

    const engine = PlaywrightEngine.getInstance();
    autoOpen(engine).setWorkspaceIdResolver(async () => 'ws-caller-1');

    const page = await priv(engine).getPage();

    expect(page).toBe(webviewPage);
    expect(mockSendRpc).toHaveBeenCalledWith('browser.tabs', {
      action: 'new',
      workspaceId: 'ws-caller-1',
      openerKey: expect.any(String),
    }, CHROME_START_RPC_TIMEOUT_MS);
  }, 15_000);

  it('auto-open still returns a page against a main too old to tag targets', async () => {
    // The one legacy case this PR keeps functional: a main that ignores the
    // scope request and reports NO live targets at all is unambiguous — nothing
    // exists to cross into — so we auto-open our own surface.
    //
    // Re-deriving the surface afterwards did not work here. The just-opened
    // target carries no workspaceId, so resolveCallerSurface() found nothing
    // tagged and THREW; the throw was swallowed by the auto-open catch,
    // callerHasNoSurface stayed true, discovery stayed skipped, and getPage()
    // returned null. The panel opened and its page was unreachable — the
    // exception documented as "still functional" was not. The surfaceId now
    // comes from browser.open's own reply, which needs no tagging.
    const shellUrl = 'file:///app/.vite/renderer/main_window/index.html';
    let opened = false;

    const webviewPage: FakePage = {
      url: vi.fn().mockReturnValue('https://example.com/'),
      context: vi.fn(),
    };
    const openedSession = {
      send: vi.fn().mockImplementation((method: string) => {
        if (method === 'Target.getTargets') {
          return Promise.resolve({
            targetInfos: opened
              ? [{ targetId: 'wc-legacy', type: 'page', title: '', url: 'https://example.com/', attached: true }]
              : [],
          });
        }
        if (method === 'Target.getTargetInfo') {
          return Promise.resolve({ targetInfo: { targetId: 'wc-legacy' } });
        }
        return Promise.resolve({});
      }),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    const ctx = {
      pages: vi.fn().mockImplementation(() => (opened ? [webviewPage] : [])),
      newCDPSession: vi.fn().mockImplementation(async () => openedSession),
    };
    webviewPage.context.mockReturnValue(ctx);

    mockConnectOverCDP.mockResolvedValue({
      isConnected: vi.fn().mockReturnValue(true),
      newBrowserCDPSession: vi.fn().mockImplementation(async () => openedSession),
      contexts: vi.fn().mockImplementation(() => (opened ? [ctx] : [])),
      close: vi.fn().mockResolvedValue(undefined),
    });
    mockSendRpc.mockImplementation((method: string, params?: unknown) => {
      if (method === 'browser.cdp.info') {
        // No `targetsScoped`, and the opened target carries no workspaceId —
        // this main does not tag anything.
        return Promise.resolve({
          cdpPort: 9222,
          shellUrl,
          targets: opened ? [{ surfaceId: 'surf-legacy', targetId: 'wc-legacy' }] : [],
        });
      }
      if (method === 'browser.tabs') {
        if ((params as { action?: string } | undefined)?.action === 'list') {
          return Promise.resolve({ ok: true, action: 'list', tabs: [] });
        }
        opened = true;
        return Promise.resolve({ ok: true, action: 'new', tab: { surfaceId: 'surf-legacy' } });
      }
      return Promise.resolve({});
    });

    const engine = PlaywrightEngine.getInstance();
    autoOpen(engine).setWorkspaceIdResolver(async () => 'ws-caller-1');

    await expect(priv(engine).getPage()).resolves.toBe(webviewPage);
    expect(mockSendRpc).toHaveBeenCalledWith('browser.tabs', {
      action: 'new',
      workspaceId: 'ws-caller-1',
      openerKey: expect.any(String),
    }, CHROME_START_RPC_TIMEOUT_MS);
  }, 15_000);

  it('auto-open refuses a target that is explicitly tagged to another workspace', async () => {
    const shellUrl = 'file:///app/.vite/renderer/main_window/index.html';
    let opened = false;

    const session = {
      send: vi.fn().mockImplementation((method: string) =>
        method === 'Target.getTargets'
          ? Promise.resolve({
              targetInfos: opened
                ? [{ targetId: 'wc-foreign', type: 'page', title: '', url: 'https://example.com/', attached: true }]
                : [],
            })
          : Promise.resolve({}),
      ),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    const context = {
      pages: vi.fn().mockReturnValue([]),
      newCDPSession: vi.fn().mockResolvedValue(session),
    };
    mockConnectOverCDP.mockResolvedValue({
      isConnected: vi.fn().mockReturnValue(true),
      newBrowserCDPSession: vi.fn().mockResolvedValue(session),
      contexts: vi.fn().mockReturnValue([context]),
      close: vi.fn().mockResolvedValue(undefined),
    });
    mockSendRpc.mockImplementation((method: string, params?: unknown) => {
      if (method === 'browser.cdp.info') {
        return Promise.resolve({
          cdpPort: 9222,
          shellUrl,
          targets: opened
            ? [{ surfaceId: 'surf-new', targetId: 'wc-foreign', workspaceId: 'ws-other' }]
            : [],
        });
      }
      if (method === 'browser.tabs') {
        if ((params as { action?: string } | undefined)?.action === 'list') {
          return Promise.resolve({ ok: true, action: 'list', tabs: [] });
        }
        opened = true;
        return Promise.resolve({ ok: true, action: 'new', tab: { surfaceId: 'surf-new' } });
      }
      return Promise.resolve({});
    });

    const engine = PlaywrightEngine.getInstance();
    autoOpen(engine).setWorkspaceIdResolver(async () => 'ws-caller-1');

    await expect(priv(engine).getPage()).rejects.toThrow(
      /requested browser surface is not owned by the calling workspace/,
    );
  }, 15_000);
});

/*
 * #554 — read-path workspace scoping.
 *
 * browser_snapshot / browser_evaluate / browser_extract_* take an OPTIONAL
 * surfaceId. When it is omitted (the common case), page selection must be
 * scoped to the CALLING session's workspace. Before this fix getPage() fell
 * back to "first non-shell page", which is workspace-blind: with two live
 * browser surfaces, an agent in workspace A could read workspace B's page.
 *
 * resolveCallerSurface() is the scoping primitive — it maps the caller's
 * resolved workspace to its own surfaceId from the workspace-tagged
 * browser.cdp.info target list, and reports 'none' (own workspace has no
 * surface) so the caller never falls through to another workspace's page.
 * When it cannot establish that mapping at all it throws — see the
 * fail-closed block below.
 */
interface ScopeInternals {
  setWorkspaceIdResolver(resolver: () => Promise<string>): void;
  resolveCallerSurface(): Promise<
    | { kind: 'surface'; surfaceId: string; workspaceId: string }
    | { kind: 'none'; workspaceId: string }
  >;
  resolveSelectionContext(
    explicitSurfaceId?: string,
  ): Promise<{ key: string; surfaceId?: string; callerHasNoSurface: boolean }>;
}
function scope(engine: PlaywrightEngine): ScopeInternals {
  return engine as unknown as ScopeInternals;
}

describe('PlaywrightEngine read-path workspace scoping (#554)', () => {
  const twoWorkspaceTargets = {
    cdpPort: 9222,
    targets: [
      { surfaceId: 'surf-A', targetId: 'wc-1', workspaceId: 'ws-A' },
      { surfaceId: 'surf-B', targetId: 'wc-2', workspaceId: 'ws-B' },
    ],
  };

  beforeEach(() => {
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    // The per-connection pin lives in the module fallback here (no broker
    // scope), so it would otherwise carry one case's surface into the next.
    __resetSurfaceRoutingForTesting();
    mockSendRpc.mockReset();
    mockConnectOverCDP.mockReset();
  });

  it("picks the caller's own surface, never another workspace's, when surfaceId is omitted", async () => {
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info' ? Promise.resolve(twoWorkspaceTargets) : Promise.resolve({}),
    );
    const engine = PlaywrightEngine.getInstance();
    scope(engine).setWorkspaceIdResolver(async () => 'ws-A');

    await expect(scope(engine).resolveCallerSurface()).resolves.toEqual({
      kind: 'surface',
      surfaceId: 'surf-A',
      workspaceId: 'ws-A',
    });
  });

  it("reports 'none' — not another workspace's surface — when the caller's workspace owns no surface", async () => {
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info' ? Promise.resolve(twoWorkspaceTargets) : Promise.resolve({}),
    );
    const engine = PlaywrightEngine.getInstance();
    scope(engine).setWorkspaceIdResolver(async () => 'ws-C-no-surface');

    await expect(scope(engine).resolveCallerSurface()).resolves.toEqual({
      kind: 'none',
      workspaceId: 'ws-C-no-surface',
    });
  });

  // The in-flight getPage lock, the auto-open latch, and the fast-fail latch
  // are all keyed by this context. A per-workspace key is what keeps a
  // concurrent call from another workspace from sharing the first caller's
  // in-flight page / auto-open / failure state (CodeRabbit #554).
  it('derives a DISTINCT selection-context key per workspace (isolates lock/latches)', async () => {
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info' ? Promise.resolve(twoWorkspaceTargets) : Promise.resolve({}),
    );
    const engine = PlaywrightEngine.getInstance();

    scope(engine).setWorkspaceIdResolver(async () => 'ws-A');
    const ctxA = await scope(engine).resolveSelectionContext();
    scope(engine).setWorkspaceIdResolver(async () => 'ws-B');
    const ctxB = await scope(engine).resolveSelectionContext();

    expect(ctxA.surfaceId).toBe('surf-A');
    expect(ctxB.surfaceId).toBe('surf-B');
    expect(ctxA.key).not.toBe(ctxB.key); // no shared lock/latch across workspaces
  });

  it('keys an explicit surfaceId separately from a resolved workspace', async () => {
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info' ? Promise.resolve(twoWorkspaceTargets) : Promise.resolve({}),
    );
    const engine = PlaywrightEngine.getInstance();
    scope(engine).setWorkspaceIdResolver(async () => 'ws-A');

    const explicit = await scope(engine).resolveSelectionContext('surf-B');
    const resolved = await scope(engine).resolveSelectionContext();
    expect(explicit).toEqual({ key: 'surf:surf-B', surfaceId: 'surf-B', callerHasNoSurface: false });
    expect(resolved.surfaceId).toBe('surf-A');
    expect(explicit.key).not.toBe(resolved.key);
  });

  it("keys 'no surface' by the caller's own workspace so its auto-open isn't blocked by another", async () => {
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info' ? Promise.resolve(twoWorkspaceTargets) : Promise.resolve({}),
    );
    const engine = PlaywrightEngine.getInstance();

    scope(engine).setWorkspaceIdResolver(async () => 'ws-C-no-surface');
    const ctxC = await scope(engine).resolveSelectionContext();
    scope(engine).setWorkspaceIdResolver(async () => 'ws-D-no-surface');
    const ctxD = await scope(engine).resolveSelectionContext();

    expect(ctxC.callerHasNoSurface).toBe(true);
    expect(ctxD.callerHasNoSurface).toBe(true);
    expect(ctxC.key).not.toBe(ctxD.key); // each surfaceless workspace auto-opens independently
  });
});

/*
 * Fail-closed page selection when the caller cannot be scoped.
 *
 * resolveCallerSurface used to answer { kind: 'unscoped' } whenever identity
 * could not be established, and an unscoped selection reaches ANY workspace's
 * live guest: findViaTargetDomain falls back to `cdp.info.targets[0]` and
 * _getPageImpl falls back to "the first non-shell page in any context". Every
 * sibling on the same identity miss already refuses — browser_open /
 * browser_close throw from requireWorkspaceId, browser_tabs answers
 * BROWSER_TABS_WORKSPACE_UNRESOLVED, engine auto-open issues no RPC — so page
 * selection was the one path that stayed open.
 *
 * This matters without any spoofing: a sandboxed Codex legitimately cannot
 * resolve its own identity (src/mcp/index.ts lookupPidMapWorkspace), so a
 * well-behaved agent reached another workspace's browser under normal
 * conditions. The refusal now carries WORKSPACE_SCOPE_UNRESOLVED plus the
 * specific reason, so the caller can tell WHY rather than seeing a silent miss.
 */
describe('PlaywrightEngine fail-closed page selection (unresolvable caller)', () => {
  beforeEach(() => {
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    // The per-connection pin lives in the module fallback here (no broker
    // scope), so it would otherwise carry one case's surface into the next.
    __resetSurfaceRoutingForTesting();
    mockSendRpc.mockReset();
    mockConnectOverCDP.mockReset();
  });

  const liveForeignTargets = {
    cdpPort: 9222,
    targets: [{ surfaceId: 'surf-victim', targetId: 'wc-victim', workspaceId: 'ws-victim' }],
  };

  it('refuses instead of returning ANOTHER workspace\'s live page when identity is unresolvable', async () => {
    // The reachable shape (src/mcp/index.ts:846 wires requireWorkspaceId, which
    // THROWS on a miss): a sandboxed agent whose process-tree walk is blocked.
    // ws-victim owns the only live guest; the caller must not get it.
    const victimPage: FakePage = {
      url: vi.fn().mockReturnValue('https://victim.example/secret'),
      context: vi.fn(),
    };
    const victimCtx = {
      pages: vi.fn().mockReturnValue([victimPage]),
      newCDPSession: vi.fn().mockImplementation(async () => makeFakeSession()),
    };
    victimPage.context.mockReturnValue(victimCtx);
    mockConnectOverCDP.mockResolvedValue({
      isConnected: vi.fn().mockReturnValue(true),
      newBrowserCDPSession: vi.fn().mockImplementation(async () => makeFakeSession()),
      contexts: vi.fn().mockReturnValue([victimCtx]),
      close: vi.fn().mockResolvedValue(undefined),
    });
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info' ? Promise.resolve(liveForeignTargets) : Promise.resolve({}),
    );

    const engine = PlaywrightEngine.getInstance();
    scope(engine).setWorkspaceIdResolver(async () => {
      throw new Error('Workspace identity unknown.');
    });

    await expect(priv(engine).getPage()).rejects.toThrow(WORKSPACE_SCOPE_UNRESOLVED_CODE);
    // The refusal happens before any page selection: no CDP connection is made,
    // so the foreign page is never even a candidate.
    expect(mockConnectOverCDP).not.toHaveBeenCalled();
    expect(victimCtx.pages).not.toHaveBeenCalled();
    // And nothing was opened in an unspecified workspace either.
    expect(mockSendRpc.mock.calls.filter((c) => c[0] === 'browser.open')).toHaveLength(0);
  });

  it('names the specific reason for each unresolvable path (observable refusal)', async () => {
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info' ? Promise.resolve(liveForeignTargets) : Promise.resolve({}),
    );
    const engine = PlaywrightEngine.getInstance();

    // No resolver wired.
    await expect(scope(engine).resolveCallerSurface()).rejects.toThrow(/no workspace resolver wired/);

    // Resolver throws (sandboxed walk / server-walk failed) — the underlying
    // message rides along so the caller can act on it.
    scope(engine).setWorkspaceIdResolver(async () => {
      throw new Error('Workspace identity unknown.');
    });
    await expect(scope(engine).resolveCallerSurface()).rejects.toThrow(
      /workspace identity unresolved: Workspace identity unknown\./,
    );

    // Resolver returns an empty id.
    scope(engine).setWorkspaceIdResolver(async () => '');
    await expect(scope(engine).resolveCallerSurface()).rejects.toThrow(/empty id/);

    // Every refusal carries the stable code, not just prose.
    await expect(scope(engine).resolveCallerSurface()).rejects.toThrow(
      WORKSPACE_SCOPE_UNRESOLVED_CODE,
    );
  });

  it('refuses when browser.cdp.info itself fails (cannot prove ownership of anything)', async () => {
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info'
        ? Promise.reject(new Error('pipe closed'))
        : Promise.resolve({}),
    );
    const engine = PlaywrightEngine.getInstance();
    scope(engine).setWorkspaceIdResolver(async () => 'ws-A');

    await expect(scope(engine).resolveCallerSurface()).rejects.toThrow(
      /browser\.cdp\.info unavailable: pipe closed/,
    );
  });

  it('refuses when a main too old to tag targets returns live untagged targets', async () => {
    // Legacy main (pre-#580/#554): no targetsScoped flag and no workspaceId on
    // the targets, so no client-side filter can decide whose guest this is.
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info'
        ? Promise.resolve({ cdpPort: 9222, targets: [{ surfaceId: 'surf-A', targetId: 'wc-1' }] })
        : Promise.resolve({}),
    );
    const engine = PlaywrightEngine.getInstance();
    scope(engine).setWorkspaceIdResolver(async () => 'ws-A');

    await expect(scope(engine).resolveCallerSurface()).rejects.toThrow(
      /does not tag browser targets with a workspace/,
    );
  });

  it("still reports 'none' for a legacy main with NO live targets (nothing to cross into)", async () => {
    // The case the old leniency actually protected: a single-workspace setup
    // where no guest exists anywhere. There is nothing to select wrongly, so
    // this stays functional — the caller auto-opens its OWN surface.
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info'
        ? Promise.resolve({ cdpPort: 9222, targets: [] })
        : Promise.resolve({}),
    );
    const engine = PlaywrightEngine.getInstance();
    scope(engine).setWorkspaceIdResolver(async () => 'ws-A');

    await expect(scope(engine).resolveCallerSurface()).resolves.toEqual({
      kind: 'none',
      workspaceId: 'ws-A',
    });
  });
});

/**
 * #580 Option 1: the engine now asks main to scope browser.cdp.info to its own
 * workspace, and reads the `targetsScoped` flag so an empty list means "I own
 * none" rather than "legacy main." The #554 block above still covers the
 * legacy/unscoped-response path (a main that ignores the param), which must
 * keep working; these cover the scoped-response path a current main returns.
 */
describe('PlaywrightEngine read-path workspace scoping — scoped cdp.info (#580)', () => {
  beforeEach(() => {
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    // The per-connection pin lives in the module fallback here (no broker
    // scope), so it would otherwise carry one case's surface into the next.
    __resetSurfaceRoutingForTesting();
    mockSendRpc.mockReset();
    mockConnectOverCDP.mockReset();
  });

  // A main honoring the param returns ONLY the caller's targets + the flag.
  const scopedCdpInfo = (callerWs: string) => ({
    cdpPort: 9222,
    targetsScoped: true,
    targets:
      callerWs === 'ws-A'
        ? [{ surfaceId: 'surf-A', targetId: 'wc-1', workspaceId: 'ws-A' }]
        : [],
  });

  it('passes the resolved workspaceId to browser.cdp.info', async () => {
    mockSendRpc.mockImplementation((method: string, params?: unknown) =>
      method === 'browser.cdp.info'
        ? Promise.resolve(scopedCdpInfo((params as { workspaceId: string }).workspaceId))
        : Promise.resolve({}),
    );
    const engine = PlaywrightEngine.getInstance();
    scope(engine).setWorkspaceIdResolver(async () => 'ws-A');

    await scope(engine).resolveCallerSurface();
    expect(mockSendRpc).toHaveBeenCalledWith('browser.cdp.info', {
      workspaceId: 'ws-A',
      // So main can answer "is this target yours?" per row — as a verdict; the
      // key itself never comes back.
      openerKey: expect.any(String),
    }, CHROME_START_RPC_TIMEOUT_MS);
  });

  it('reports its own surface from a scoped response', async () => {
    mockSendRpc.mockImplementation((method: string, params?: unknown) =>
      method === 'browser.cdp.info'
        ? Promise.resolve(scopedCdpInfo((params as { workspaceId: string }).workspaceId))
        : Promise.resolve({}),
    );
    const engine = PlaywrightEngine.getInstance();
    scope(engine).setWorkspaceIdResolver(async () => 'ws-A');

    await expect(scope(engine).resolveCallerSurface()).resolves.toEqual({
      kind: 'surface',
      surfaceId: 'surf-A',
      workspaceId: 'ws-A',
    });
  });

  it("reads an EMPTY scoped response as 'none', not 'unscoped' (the targetsScoped disambiguation)", async () => {
    mockSendRpc.mockImplementation((method: string, params?: unknown) =>
      method === 'browser.cdp.info'
        ? Promise.resolve(scopedCdpInfo((params as { workspaceId: string }).workspaceId))
        : Promise.resolve({}),
    );
    const engine = PlaywrightEngine.getInstance();
    // ws-B owns nothing; a scoped empty list must fail closed to 'none' so the
    // caller never falls through to another workspace's page — the whole point
    // of the flag, since without it an empty list is ambiguous with legacy.
    scope(engine).setWorkspaceIdResolver(async () => 'ws-B');

    await expect(scope(engine).resolveCallerSurface()).resolves.toEqual({
      kind: 'none',
      workspaceId: 'ws-B',
    });
  });

  it('an empty scoped response routes getPage to auto-open the CALLER\'s own browser, scoping its queries', async () => {
    // Under scoping, a caller that owns no live target must NOT fall through to
    // another workspace's guest — it auto-opens its own. This asserts the two
    // isolation-critical calls getPage makes on that path: it queries
    // cdp.info scoped to itself, and opens in its OWN workspace. (The auto-open
    // -> returned-page mechanics are covered independently by the #554 auto-open
    // test; here the empty scoped response keeps the caller on the self-open
    // branch rather than a foreign page.)
    const shellUrl = 'file:///app/.vite/renderer/main_window/index.html';
    let opened = false;

    const browser = {
      isConnected: vi.fn().mockReturnValue(true),
      newBrowserCDPSession: vi.fn().mockImplementation(async () => makeFakeSession()),
      contexts: vi.fn().mockReturnValue([]),
      close: vi.fn().mockResolvedValue(undefined),
    };
    mockConnectOverCDP.mockResolvedValue(browser);
    mockSendRpc.mockImplementation((method: string, params?: unknown) => {
      if (method === 'browser.cdp.info') {
        const ws = (params as { workspaceId?: string } | undefined)?.workspaceId;
        // Honor the scope request: caller owns nothing → empty + flag, both
        // before and after the open (so it never resolves a foreign page).
        return Promise.resolve({ cdpPort: 9222, shellUrl, ...(ws && { targetsScoped: true }), targets: [] });
      }
      if (method === 'browser.tabs') {
        if ((params as { action?: string } | undefined)?.action === 'list') {
          return Promise.resolve({ ok: true, action: 'list', tabs: [] });
        }
        opened = true;
        return Promise.resolve({ ok: true, action: 'new', tab: { surfaceId: 'surf-own' } });
      }
      return Promise.resolve({});
    });

    const engine = PlaywrightEngine.getInstance();
    autoOpen(engine).setWorkspaceIdResolver(async () => 'ws-B');

    await priv(engine).getPage();

    // Opened in the caller's OWN workspace — the isolation guarantee.
    expect(mockSendRpc).toHaveBeenCalledWith('browser.tabs', {
      action: 'new',
      workspaceId: 'ws-B',
      openerKey: expect.any(String),
    }, CHROME_START_RPC_TIMEOUT_MS);
    // And it asked main to scope the target list to the caller (connecting, so with a relay ask).
    expect(mockSendRpc).toHaveBeenCalledWith('browser.cdp.info', { workspaceId: 'ws-B', relay: true });
    expect(opened).toBe(true);
  }, 15_000);

  it('with two of its OWN surfaces, defaults to the NEWEST (last opened), not the oldest', async () => {
    // The exact silent failure a live dogfood hit: `browser_tabs new` returns a
    // surfaceId, a follow-up call omits it, and the old default (targets[0])
    // drove a LEFTOVER tab from a previous run whose snapshot looked normal.
    // Targets are creation-ordered (listTargets = surface-Map insertion order),
    // so the freshly-opened surface is last and must win.
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info'
        ? Promise.resolve({
            cdpPort: 9222,
            targetsScoped: true,
            targets: [
              { surfaceId: 'surf-stale', targetId: 'wc-stale', workspaceId: 'ws-A' },
              { surfaceId: 'surf-fresh', targetId: 'wc-fresh', workspaceId: 'ws-A' },
            ],
          })
        : Promise.resolve({}),
    );
    const engine = PlaywrightEngine.getInstance();
    scope(engine).setWorkspaceIdResolver(async () => 'ws-A');

    await expect(scope(engine).resolveCallerSurface()).resolves.toEqual({
      kind: 'surface',
      surfaceId: 'surf-fresh',
      workspaceId: 'ws-A',
    });
    // resolveSelectionContext (what getPage pins on) carries the same choice.
    expect((await scope(engine).resolveSelectionContext()).surfaceId).toBe('surf-fresh');
  });

  it('legacy unscoped response: defaults to the caller\'s NEWEST own surface, ignoring other workspaces', async () => {
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info'
        ? Promise.resolve({
            cdpPort: 9222,
            // No targetsScoped: an older main returns every workspace's targets.
            targets: [
              { surfaceId: 'surf-stale', targetId: 'wc-stale', workspaceId: 'ws-A' },
              { surfaceId: 'surf-other', targetId: 'wc-other', workspaceId: 'ws-B' },
              { surfaceId: 'surf-fresh', targetId: 'wc-fresh', workspaceId: 'ws-A' },
            ],
          })
        : Promise.resolve({}),
    );
    const engine = PlaywrightEngine.getInstance();
    scope(engine).setWorkspaceIdResolver(async () => 'ws-A');

    await expect(scope(engine).resolveCallerSurface()).resolves.toEqual({
      kind: 'surface',
      surfaceId: 'surf-fresh',
      workspaceId: 'ws-A',
    });
  });
});

/*
 * #517 — external browser backend contract.
 *
 * When a workspace's backend is 'external', agent opens are delegated to the OS
 * default browser and the workspace owns NO builtin webview target. A page
 * resolution miss is therefore permanent — retrying/auto-opening can never
 * conjure a target — so getPage() must fail immediately with the shared
 * EXTERNAL_BACKEND_UNSUPPORTED contract error rather than looping. The marker
 * rides on browser.cdp.info (workspaceBackend), so builtin (and older mains
 * that omit the field) stay byte-identical: the guard fires only on an explicit
 * 'external' + zero-scoped-targets combination.
 */
describe('PlaywrightEngine external backend contract (#517)', () => {
  beforeEach(() => {
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    // The per-connection pin lives in the module fallback here (no broker
    // scope), so it would otherwise carry one case's surface into the next.
    __resetSurfaceRoutingForTesting();
    mockSendRpc.mockReset();
    mockConnectOverCDP.mockReset();
  });

  it('throws the shared contract error on external backend + zero scoped targets, without any retry/connect', async () => {
    // Scoped response: caller owns nothing AND the backend is external.
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info'
        ? Promise.resolve({
            cdpPort: 9222,
            targetsScoped: true,
            workspaceBackend: 'external',
            targets: [],
          })
        : Promise.resolve({}),
    );

    const engine = PlaywrightEngine.getInstance();
    scope(engine).setWorkspaceIdResolver(async () => 'ws-external');

    await expect(priv(engine).getPage()).rejects.toThrow(EXTERNAL_BACKEND_UNSUPPORTED_CODE);
    // Same prose as the shared constant — no forked message.
    await expect(priv(engine).getPage()).rejects.toThrow(EXTERNAL_BACKEND_UNSUPPORTED_MESSAGE);

    // No retry/auto-open/connect loop was entered: the throw happens before
    // _getPageImpl, so the CDP browser is never connected and no browser.open
    // is ever issued. This is the "skip the pointless retry loops" guarantee.
    expect(mockConnectOverCDP).not.toHaveBeenCalled();
    expect(mockSendRpc.mock.calls.filter((c) => c[0] === 'browser.open')).toHaveLength(0);
  });

  it('does NOT throw for builtin backend + zero scoped targets (existing generic behavior)', async () => {
    // Same shape as the external case but backend is builtin — the generic
    // "no page" path must be preserved: auto-open its own, retry, then null.
    let opened = false;
    const browser = {
      isConnected: vi.fn().mockReturnValue(true),
      newBrowserCDPSession: vi.fn().mockImplementation(async () => makeFakeSession()),
      contexts: vi.fn().mockReturnValue([]),
      close: vi.fn().mockResolvedValue(undefined),
    };
    mockConnectOverCDP.mockResolvedValue(browser);
    mockSendRpc.mockImplementation((method: string, params?: unknown) => {
      if (method === 'browser.cdp.info') {
        const ws = (params as { workspaceId?: string } | undefined)?.workspaceId;
        return Promise.resolve({
          cdpPort: 9222,
          shellUrl: 'file:///app/.vite/renderer/main_window/index.html',
          ...(ws && { targetsScoped: true }),
          workspaceBackend: 'builtin',
          targets: [],
        });
      }
      if (method === 'browser.tabs') {
        if ((params as { action?: string } | undefined)?.action === 'list') {
          return Promise.resolve({ ok: true, action: 'list', tabs: [] });
        }
        opened = true;
        return Promise.resolve({ ok: true, action: 'new', tab: { surfaceId: 'surf-builtin' } });
      }
      return Promise.resolve({});
    });

    const engine = PlaywrightEngine.getInstance();
    scope(engine).setWorkspaceIdResolver(async () => 'ws-builtin');

    // Resolves to null (no page ever appears) — never throws the contract error.
    await expect(priv(engine).getPage()).resolves.toBeNull();
    // The builtin generic path still auto-opened in the caller's own workspace.
    expect(opened).toBe(true);
    expect(mockSendRpc).toHaveBeenCalledWith('browser.tabs', {
      action: 'new',
      workspaceId: 'ws-builtin',
      openerKey: expect.any(String),
    }, CHROME_START_RPC_TIMEOUT_MS);
  }, 15_000);

  it('resolves normally in external mixed mode when the caller owns a live builtin target', async () => {
    // External backend globally, but this workspace has a manually-opened
    // builtin pane (a live scoped target). resolveCallerSurface returns
    // kind:'surface', so callerHasNoSurface is false and the contract guard is
    // skipped — the page resolves like any builtin surface.
    const webviewPage: FakePage = {
      url: vi.fn().mockReturnValue('https://example.com/'),
      context: vi.fn(),
    };
    const targetSession = {
      send: vi.fn().mockImplementation((method: string) => {
        if (method === 'Target.getTargets') {
          return Promise.resolve({
            targetInfos: [
              { targetId: 'wc-1', type: 'page', title: '', url: 'https://example.com/', attached: true },
            ],
          });
        }
        if (method === 'Target.getTargetInfo') {
          return Promise.resolve({ targetInfo: { targetId: 'wc-1' } });
        }
        return Promise.resolve({});
      }),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    const ctx = {
      pages: vi.fn().mockReturnValue([webviewPage]),
      newCDPSession: vi.fn().mockResolvedValue(targetSession),
    };
    webviewPage.context.mockReturnValue(ctx);

    const browser = {
      isConnected: vi.fn().mockReturnValue(true),
      newBrowserCDPSession: vi.fn().mockResolvedValue(targetSession),
      contexts: vi.fn().mockReturnValue([ctx]),
      close: vi.fn().mockResolvedValue(undefined),
    };
    mockConnectOverCDP.mockResolvedValue(browser);
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info'
        ? Promise.resolve({
            cdpPort: 9222,
            targetsScoped: true,
            workspaceBackend: 'external',
            targets: [{ surfaceId: 'surf-A', targetId: 'wc-1', workspaceId: 'ws-A' }],
          })
        : Promise.resolve({}),
    );

    const engine = PlaywrightEngine.getInstance();
    scope(engine).setWorkspaceIdResolver(async () => 'ws-A');

    const page = await priv(engine).getPage();
    expect(page).toBe(webviewPage);
    // No auto-open — the live builtin target was used.
    expect(mockSendRpc.mock.calls.filter((c) => c[0] === 'browser.open')).toHaveLength(0);
  }, 15_000);
});


// ── Phase 2: 'chrome' backend marker behavior ──────────────────────────────
describe('PlaywrightEngine chrome backend (Phase 2)', () => {
  beforeEach(() => {
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    // The per-connection pin lives in the module fallback here (no broker
    // scope), so it would otherwise carry one case's surface into the next.
    __resetSurfaceRoutingForTesting();
    mockSendRpc.mockReset();
    mockConnectOverCDP.mockReset();
  });

  it('does not take the external short-circuit and clears any stale shellUrl', async () => {
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info'
        ? Promise.resolve({
            cdpPort: 18901,
            // A stale shellUrl from a pre-flip builtin response must be dropped
            // by the chrome marker even if a buggy main were to send one.
            targetsScoped: true,
            workspaceBackend: 'chrome',
            targets: [],
          })
        : Promise.resolve({}),
    );
    mockConnectOverCDP.mockRejectedValue(new Error('no chrome in unit test'));

    const engine = PlaywrightEngine.getInstance();
    scope(engine).setWorkspaceIdResolver(async () => 'ws-chrome');

    // Must NOT reject with the external contract error; the connect attempt
    // proves the short-circuit was not taken.
    const page = await priv(engine).getPage().catch((e: Error) => e);
    expect(String(page)).not.toContain('EXTERNAL_BACKEND_UNSUPPORTED');
    expect(mockConnectOverCDP).toHaveBeenCalled();
  });

  it('isShellPage is a no-op under the chrome marker (localhost pages selectable)', async () => {
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info'
        ? Promise.resolve({ cdpPort: 18901, workspaceBackend: 'chrome', targets: [] })
        : Promise.resolve({}),
    );
    const engine = PlaywrightEngine.getInstance();
    // Feed the marker through the single ingest funnel.
    (engine as unknown as { cacheShellUrl: (i: unknown) => void }).cacheShellUrl({
      workspaceBackend: 'chrome',
      targets: [],
    });
    const isShell = (engine as unknown as { isShellPage: (u: string) => boolean }).isShellPage;
    expect(isShell.call(engine, 'http://localhost:5173/')).toBe(false);
    expect(isShell.call(engine, 'chrome://gpu/')).toBe(false);
  });
});


// ── Phase 2.5: per-workspace Chrome profiles → per-workspace CDP ports ─────
describe('PlaywrightEngine ensureConnected workspace switch (Phase 2.5)', () => {
  beforeEach(() => {
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    // The per-connection pin lives in the module fallback here (no broker
    // scope), so it would otherwise carry one case's surface into the next.
    __resetSurfaceRoutingForTesting();
    mockSendRpc.mockReset();
    mockConnectOverCDP.mockReset();
  });

  it('re-resolves cdp.info and reconnects when a different workspace asks', async () => {
    const ports: Record<string, number> = { 'ws-a': 18901, 'ws-b': 18906 };
    mockSendRpc.mockImplementation((method: string, params?: { workspaceId?: string }) =>
      method === 'browser.cdp.info'
        ? Promise.resolve({
            cdpPort: ports[params?.workspaceId ?? ''] ?? 18901,
            workspaceBackend: 'chrome',
            targetsScoped: true,
            targets: [],
          })
        : Promise.resolve({}),
    );
    const sessions: FakeSession[] = [];
    mockConnectOverCDP.mockResolvedValue(makeFakeBrowser(sessions));

    const engine = PlaywrightEngine.getInstance();
    await engine.ensureConnected('ws-a');
    // Same workspace again: live connection reused, no second connect.
    await engine.ensureConnected('ws-a');
    expect(mockConnectOverCDP).toHaveBeenCalledTimes(1);
    expect(mockConnectOverCDP).toHaveBeenLastCalledWith('http://localhost:18901');

    // Different workspace: the short-circuit must NOT pin ws-b to ws-a's
    // browser — cdp.info re-runs and the connection moves to ws-b's port.
    await engine.ensureConnected('ws-b');
    expect(mockConnectOverCDP).toHaveBeenCalledTimes(2);
    expect(mockConnectOverCDP).toHaveBeenLastCalledWith('http://localhost:18906');
  });
});


// ── Per-pane Chrome profiles: the reuse key is (workspace, profile) ─────────
describe('PlaywrightEngine ensureConnected profile switch', () => {
  beforeEach(() => {
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    __resetSurfaceRoutingForTesting();
    mockSendRpc.mockReset();
    mockConnectOverCDP.mockReset();
  });

  /** A main whose answer for ws-a is whatever `current` says right now. */
  function mainReporting(current: { profile?: string; port: number }) {
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info'
        ? Promise.resolve({
            cdpPort: current.port,
            ...(current.profile !== undefined && { profile: current.profile }),
            workspaceBackend: 'chrome',
            targetsScoped: true,
            targets: [],
          })
        : Promise.resolve({}),
    );
  }
  const cdpInfoCalls = () => mockSendRpc.mock.calls.filter((c) => c[0] === 'browser.cdp.info').length;

  it('drops the old Chrome and attaches to the new port when the pane\'s profile changes', async () => {
    const current = { profile: 'work', port: 18910 };
    mainReporting(current);
    const first = makeFakeBrowser([]);
    const second = makeFakeBrowser([]);
    mockConnectOverCDP.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    const engine = PlaywrightEngine.getInstance();
    await engine.ensureConnected('ws-a');
    // The user rebinds this pane: same workspace, another profile and port.
    current.profile = 'personal';
    current.port = 18911;
    await engine.ensureConnected('ws-a');

    expect(mockConnectOverCDP).toHaveBeenCalledTimes(2);
    expect(mockConnectOverCDP).toHaveBeenLastCalledWith('http://localhost:18911');
    expect(first.close).toHaveBeenCalled();
    expect(await engine.getBrowser()).toBe(second);
  });

  it('reuses the connection while the profile is unchanged (asking main each time)', async () => {
    mainReporting({ profile: 'work', port: 18910 });
    mockConnectOverCDP.mockResolvedValue(makeFakeBrowser([]));

    const engine = PlaywrightEngine.getInstance();
    await engine.ensureConnected('ws-a');
    await engine.ensureConnected('ws-a');

    expect(mockConnectOverCDP).toHaveBeenCalledTimes(1);
    expect(cdpInfoCalls()).toBe(2);
  });

  it('drops the live connection when the profile check fails, never keeping the old account', async () => {
    mainReporting({ profile: 'work', port: 18910 });
    const first = makeFakeBrowser([]);
    const second = makeFakeBrowser([]);
    mockConnectOverCDP.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const engine = PlaywrightEngine.getInstance();
    await engine.ensureConnected('ws-a');

    mockSendRpc.mockRejectedValueOnce(new Error('RPC timeout: browser.cdp.info (10000ms)'));
    await engine.ensureConnected('ws-a');

    // The failed check closed the old browser; the retry attached afresh.
    expect(first.close).toHaveBeenCalled();
    expect(mockConnectOverCDP).toHaveBeenCalledTimes(2);
    expect(await engine.getBrowser()).toBe(second);
  });

  it('keeps the free reuse path against a main that reports no profile', async () => {
    mainReporting({ port: 18910 });
    mockConnectOverCDP.mockResolvedValue(makeFakeBrowser([]));

    const engine = PlaywrightEngine.getInstance();
    await engine.ensureConnected('ws-a');
    await engine.ensureConnected('ws-a');

    expect(mockConnectOverCDP).toHaveBeenCalledTimes(1);
    expect(cdpInfoCalls()).toBe(1);
  });
});

// ── Phase 3: live-Chrome attach (wsEndpoint from cdp.info) ─────────────────
describe('PlaywrightEngine live-Chrome ws endpoint (Phase 3)', () => {
  beforeEach(() => {
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    // The per-connection pin lives in the module fallback here (no broker
    // scope), so it would otherwise carry one case's surface into the next.
    __resetSurfaceRoutingForTesting();
    mockSendRpc.mockReset();
    mockConnectOverCDP.mockReset();
  });

  it('connects over the ws endpoint verbatim when cdp.info reports one', async () => {
    mockSendRpc.mockImplementation((method: string) =>
      method === 'browser.cdp.info'
        ? Promise.resolve({
            wsEndpoint: 'ws://127.0.0.1:9333/devtools/browser/abc',
            workspaceBackend: 'chrome',
            targetsScoped: true,
            targets: [],
          })
        : Promise.resolve({}),
    );
    const sessions: FakeSession[] = [];
    mockConnectOverCDP.mockResolvedValue(makeFakeBrowser(sessions));

    const engine = PlaywrightEngine.getInstance();
    await engine.ensureConnected('ws-live');
    expect(mockConnectOverCDP).toHaveBeenCalledWith('ws://127.0.0.1:9333/devtools/browser/abc');
    // Same workspace again: live connection reused.
    await engine.ensureConnected('ws-live');
    expect(mockConnectOverCDP).toHaveBeenCalledTimes(1);
  });
});


describe('PlaywrightEngine pipe relay (C3)', () => {
  const RELAY = 'ws+unix:///tmp/wmux-cdp-abc123/r.sock:/devtools/browser/relay';
  let minted = 0;
  /** The proof key of the latest grant. */
  let lastKey = Buffer.alloc(0);
  const mintKey = () => (lastKey = randomBytes(32)).toString('base64url');
  /** cdp.info for a Chrome on the pipe: a fresh token only when asked for one. */
  const pipeInfo = (profile: string) => (params?: { relay?: boolean }) => ({
    workspaceBackend: 'chrome',
    targetsScoped: true,
    targets: [],
    profile,
    piped: true,
    ...(params?.relay && { relay: { endpoint: RELAY, headers: { Authorization: `Bearer tok-${++minted}` }, proofKey: mintKey() } }),
  });
  /** A browser behind wmux's relay: it proves itself with the latest grant's key. */
  const provingBrowser = () => {
    const browser = makeFakeBrowser([]);
    browser.newBrowserCDPSession.mockImplementation(async () => ({
      send: vi.fn().mockImplementation(async (method: string, params?: { nonce?: string }) =>
        method === RELAY_PROOF_METHOD
          ? { proof: relayProof(lastKey, Buffer.from(params?.nonce ?? '', 'base64url')) }
          : { targetInfos: [] }),
      detach: vi.fn().mockResolvedValue(undefined),
    }));
    return browser;
  };
  /** Something else answering on the relay's endpoint: `answer` is how it meets the proof. */
  const impostor = (answer: (method: string) => Promise<unknown>) => {
    const browser = makeFakeBrowser([]);
    const sent: string[] = [];
    browser.newBrowserCDPSession.mockImplementation(async () => ({
      send: vi.fn().mockImplementation(async (method: string) => {
        sent.push(method);
        return answer(method);
      }),
      detach: vi.fn().mockResolvedValue(undefined),
    }));
    return { browser, sent };
  };
  const cdpInfoCalls = () => mockSendRpc.mock.calls.filter((c) => c[0] === 'browser.cdp.info').map((c) => c[1]);

  beforeEach(() => {
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    __resetSurfaceRoutingForTesting();
    mockSendRpc.mockReset();
    mockConnectOverCDP.mockReset();
    minted = 0;
  });

  it('resolves a pinned surface over the relay with no /json to ask (no port)', async () => {
    // cdp.info names the surface's target; the relay connection has no HTTP
    // endpoint, so the lookup must find the Page through the connection alone.
    const target = { targetId: 'T-1', type: 'page', title: '', url: 'https://a.test/', attached: true };
    const pageSession = {
      send: vi.fn().mockImplementation(async (method: string) =>
        method === 'Target.getTargets' ? { targetInfos: [target] }
          : method === 'Target.getTargetInfo' ? { targetInfo: { targetId: 'T-1' } }
            : {}),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    const page = { url: vi.fn().mockReturnValue('https://a.test/'), context: vi.fn(), on: vi.fn(), off: vi.fn(), once: vi.fn() };
    const ctx = { pages: vi.fn().mockReturnValue([page]), newCDPSession: vi.fn().mockResolvedValue(pageSession), on: vi.fn(), off: vi.fn() };
    page.context.mockReturnValue(ctx);
    const browser = provingBrowser();
    browser.contexts.mockReturnValue([ctx]);
    mockConnectOverCDP.mockResolvedValue(browser);
    mockSendRpc.mockImplementation((method: string, params?: { relay?: boolean }) =>
      Promise.resolve(method === 'browser.cdp.info'
        ? { ...pipeInfo('p1')(params), targets: [{ surfaceId: 'surf-A', targetId: 'T-1', workspaceId: 'ws-a' }] }
        : {}),
    );
    const fetchMock = vi.fn().mockRejectedValue(new Error('no /json on the relay'));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const engine = PlaywrightEngine.getInstance();
      const found = await (engine as unknown as { getPage(surfaceId?: string, workspaceId?: string): Promise<unknown> })
        .getPage('surf-A', 'ws-a');
      expect(found).toBe(page);
      expect((engine as unknown as { cdpPort: number | null }).cdpPort).toBeNull();
      expect(mockConnectOverCDP).toHaveBeenCalledWith(RELAY, expect.anything());
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('connects through the relay with its one-time header, preferring it over a port', async () => {
    mockSendRpc.mockImplementation((method: string, params?: { relay?: boolean }) =>
      Promise.resolve(method === 'browser.cdp.info' ? { ...pipeInfo('p1')(params), cdpPort: 9222 } : {}),
    );
    mockConnectOverCDP.mockResolvedValue(provingBrowser());
    await PlaywrightEngine.getInstance().ensureConnected('ws-a');
    expect(cdpInfoCalls()).toEqual([{ workspaceId: 'ws-a', relay: true }]);
    expect(mockConnectOverCDP).toHaveBeenCalledTimes(1);
    expect(mockConnectOverCDP).toHaveBeenCalledWith(RELAY, { headers: { Authorization: 'Bearer tok-1' }, timeout: 30_000 });
  });

  it('closes the blank tab main opened for it to attach through, after the download deny and before it returns; not once the user used it', async () => {
    for (const [protectedPane, tabUrl] of [[false, 'about:blank'], [true, 'about:blank'], [false, 'https://a.test/']] as const) {
      mockSendRpc.mockReset();
      mockConnectOverCDP.mockReset();
      (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
      mockSendRpc.mockImplementation((method: string, params?: { relay?: boolean }) => {
        if (method !== 'browser.cdp.info') return Promise.resolve({});
        const info = pipeInfo('p1')(params) as Record<string, unknown> & { relay?: Record<string, unknown> };
        return Promise.resolve({
          ...info,
          ...(protectedPane && { protected: true, policyEpoch: 3 }),
          ...(info.relay && { relay: { ...info.relay, bootstrapTargetId: 'T-boot' } }),
        });
      });
      const sent: Array<[string, unknown]> = [];
      const browser = makeFakeBrowser([]);
      browser.newBrowserCDPSession.mockImplementation(async () => ({
        send: vi.fn().mockImplementation(async (method: string, params?: { nonce?: string }) => {
          sent.push([method, params]);
          return method === RELAY_PROOF_METHOD
            ? { proof: relayProof(lastKey, Buffer.from(params?.nonce ?? '', 'base64url')) }
            : { targetInfos: [{ targetId: 'T-boot', type: 'page', url: tabUrl }] };
        }),
        detach: vi.fn().mockResolvedValue(undefined),
      }));
      mockConnectOverCDP.mockResolvedValue(browser);
      await PlaywrightEngine.getInstance().ensureConnected('ws-a');
      const methods = sent.map(([method]) => method);
      const closes = sent.filter(([method]) => method === 'Target.closeTarget');
      if (tabUrl !== 'about:blank') {
        expect(closes).toEqual([]);
        continue;
      }
      expect(closes).toEqual([['Target.closeTarget', { targetId: 'T-boot' }]]);
      if (protectedPane) expect(methods.indexOf('Browser.setDownloadBehavior')).toBeLessThan(methods.indexOf('Target.closeTarget'));
      else expect(methods).not.toContain('Browser.setDownloadBehavior');
    }
  });

  it('a token it asked for but did not spend (the answer named the live connection again) has its blank tab closed', async () => {
    // Connected on p1; the next check first hears p2, asks for a token, and
    // then hears p1 again: the live connection stays and the token goes unused.
    const answers = [pipeInfo('p1'), pipeInfo('p2'), pipeInfo('p1')];
    let at = 0;
    mockSendRpc.mockImplementation((method: string, params?: { relay?: boolean }) => {
      if (method !== 'browser.cdp.info') return Promise.resolve({});
      const info = answers[Math.min(at++, answers.length - 1)](params) as Record<string, unknown> & { relay?: Record<string, unknown> };
      return Promise.resolve(at === 3 && info.relay ? { ...info, relay: { ...info.relay, bootstrapTargetId: 'T-unused' } } : info);
    });
    const sent: Array<[string, unknown]> = [];
    const browser = makeFakeBrowser([]);
    browser.newBrowserCDPSession.mockImplementation(async () => ({
      send: vi.fn().mockImplementation(async (method: string, params?: { nonce?: string }) => {
        sent.push([method, params]);
        return method === RELAY_PROOF_METHOD
          ? { proof: relayProof(lastKey, Buffer.from(params?.nonce ?? '', 'base64url')) }
          : { targetInfos: [{ targetId: 'T-unused', type: 'page', url: 'about:blank' }] };
      }),
      detach: vi.fn().mockResolvedValue(undefined),
    }));
    mockConnectOverCDP.mockResolvedValue(browser);
    const engine = PlaywrightEngine.getInstance();
    await engine.ensureConnected('ws-a');
    await engine.ensureConnected('ws-a');
    expect(cdpInfoCalls()).toEqual([{ workspaceId: 'ws-a', relay: true }, { workspaceId: 'ws-a' }, { workspaceId: 'ws-a', relay: true }]);
    expect(mockConnectOverCDP).toHaveBeenCalledTimes(1);
    expect(sent.filter(([method]) => method === 'Target.closeTarget')).toEqual([['Target.closeTarget', { targetId: 'T-unused' }]]);
  });

  it('a Chrome whose relay is full is reported as such, with no retries', async () => {
    mockSendRpc.mockImplementation((method: string) => (method === 'browser.cdp.info'
      ? Promise.reject(new Error(`browser.cdp.info: CdpPipeRelay: ${relayFullMessage(64)}`))
      : Promise.resolve({})));
    const err = await PlaywrightEngine.getInstance().ensureConnected('ws-a').then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/this browser already has 64 automation connections, the most it takes/);
    expect(err?.message).not.toMatch(/Failed to connect after/);
    expect(cdpInfoCalls()).toHaveLength(1);
    expect(mockConnectOverCDP).not.toHaveBeenCalled();
  });

  it('a check on a live connection asks for no token, and the connection is kept', async () => {
    const info = pipeInfo('p1');
    mockSendRpc.mockImplementation((method: string, params?: { relay?: boolean }) => Promise.resolve(method === 'browser.cdp.info' ? info(params) : {}));
    mockConnectOverCDP.mockResolvedValue(provingBrowser());
    const engine = PlaywrightEngine.getInstance();
    await engine.ensureConnected('ws-a');
    await engine.ensureConnected('ws-a');
    await engine.ensureConnected('ws-a');
    expect(cdpInfoCalls()).toEqual([{ workspaceId: 'ws-a', relay: true }, { workspaceId: 'ws-a' }, { workspaceId: 'ws-a' }]);
    expect(minted).toBe(1);
    expect(mockConnectOverCDP).toHaveBeenCalledTimes(1);
  });

  it('a rebind asks again for a token and decides on that answer, even when it names yet another profile', async () => {
    const answers = [pipeInfo('p1'), pipeInfo('p2'), pipeInfo('p3')];
    let at = 0;
    mockSendRpc.mockImplementation((method: string, params?: { relay?: boolean }) =>
      Promise.resolve(method === 'browser.cdp.info' ? answers[Math.min(at++, answers.length - 1)](params) : {}),
    );
    const first = provingBrowser();
    const second = provingBrowser();
    mockConnectOverCDP.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const engine = PlaywrightEngine.getInstance();
    await engine.ensureConnected('ws-a');
    // The check (no token) says p2; the token-bearing answer says p3: p3 it is.
    await engine.ensureConnected('ws-a');
    expect(cdpInfoCalls()).toEqual([{ workspaceId: 'ws-a', relay: true }, { workspaceId: 'ws-a' }, { workspaceId: 'ws-a', relay: true }]);
    expect(mockConnectOverCDP).toHaveBeenCalledTimes(2);
    expect(mockConnectOverCDP).toHaveBeenLastCalledWith(RELAY, { headers: { Authorization: 'Bearer tok-2' }, timeout: 30_000 });
    expect((engine as unknown as { connectedProfile?: string }).connectedProfile).toBe('p3');
    expect(first.close).toHaveBeenCalled();
  });

  it('a rebind answer that names no pipe is not asked about again', async () => {
    let at = 0;
    // Then main stops disclosing anything to this caller: no port, no relay, no pipe.
    mockSendRpc.mockImplementation((method: string) =>
      Promise.resolve(method === 'browser.cdp.info' ? { workspaceBackend: 'chrome', targets: [], ...(at++ === 0 ? { profile: 'p1', cdpPort: 9222 } : { profile: 'p2' }) } : {}),
    );
    mockConnectOverCDP.mockResolvedValue(provingBrowser());
    const engine = PlaywrightEngine.getInstance();
    await engine.ensureConnected('ws-a');
    await expect(engine.ensureConnected('ws-a')).rejects.toThrow('did not disclose a usable CDP endpoint');
    expect(cdpInfoCalls()).toEqual([{ workspaceId: 'ws-a', relay: true }, { workspaceId: 'ws-a' }]);
  });

  it('a Chrome on the pipe that does not disclose a relay to this caller fails at once, without retrying', async () => {
    mockSendRpc.mockImplementation((method: string) => Promise.resolve(method === 'browser.cdp.info' ? { workspaceBackend: 'chrome', targets: [], profile: 'p1' } : {}));
    await expect(PlaywrightEngine.getInstance().ensureConnected('ws-a')).rejects.toThrow('did not disclose a usable CDP endpoint');
    expect(cdpInfoCalls()).toEqual([{ workspaceId: 'ws-a', relay: true }]);
    expect(mockConnectOverCDP).not.toHaveBeenCalled();
  });

  it('a refused relay connect is retried with a fresh token, and no token reaches the log', async () => {
    const info = pipeInfo('p1');
    mockSendRpc.mockImplementation((method: string, params?: { relay?: boolean }) => Promise.resolve(method === 'browser.cdp.info' ? info(params) : {}));
    mockConnectOverCDP.mockRejectedValue(new Error(`browserType.connectOverCDP: WebSocket error: ${RELAY} 401 Unauthorized`));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      const failing = PlaywrightEngine.getInstance().ensureConnected('ws-a').then(() => null, (err: Error) => err);
      await vi.runAllTimersAsync();
      const err = await failing;
      expect(err?.message).toBe('[PlaywrightEngine] Failed to connect after 3 attempts');
    } finally {
      vi.useRealTimers();
    }
    const tokens = mockConnectOverCDP.mock.calls.map((c) => (c[1] as { headers: { Authorization: string } }).headers.Authorization);
    expect(tokens).toEqual(['Bearer tok-1', 'Bearer tok-2', 'Bearer tok-3']);
    for (const call of logged.mock.calls) expect(JSON.stringify(call)).not.toMatch(/tok-\d/);
    logged.mockRestore();
  });

  it('nothing uses a relay connection that does not prove itself: dropped at once, never retried', async () => {
    const info = pipeInfo('p1');
    mockSendRpc.mockImplementation((method: string, params?: { relay?: boolean }) => Promise.resolve(method === 'browser.cdp.info' ? info(params) : {}));
    const wrong = impostor(async (method) => (method === RELAY_PROOF_METHOD ? { proof: randomBytes(32).toString('base64url') } : { targetInfos: [] }));
    mockConnectOverCDP.mockResolvedValue(wrong.browser);
    const engine = PlaywrightEngine.getInstance();
    await expect(engine.ensureConnected('ws-a')).rejects.toThrow('the browser relay did not prove itself');
    expect(cdpInfoCalls()).toEqual([{ workspaceId: 'ws-a', relay: true }]);
    expect(mockConnectOverCDP).toHaveBeenCalledTimes(1);
    // The proof was the only thing asked, and the browser was closed before it was kept.
    expect(wrong.sent).toEqual([RELAY_PROOF_METHOD]);
    expect(wrong.browser.close).toHaveBeenCalledTimes(1);
    expect((engine as unknown as { browser: unknown }).browser).toBeNull();
    expect((engine as unknown as { connectedEndpoint: unknown }).connectedEndpoint).toBeNull();
  });

  it('an endpoint that refuses the proof method, or never answers it, is dropped the same way', async () => {
    const info = pipeInfo('p1');
    mockSendRpc.mockImplementation((method: string, params?: { relay?: boolean }) => Promise.resolve(method === 'browser.cdp.info' ? info(params) : {}));
    const refusing = impostor(async () => { throw new Error("Protocol error (Wmux.relayProof): 'Wmux.relayProof' wasn't found"); });
    mockConnectOverCDP.mockResolvedValueOnce(refusing.browser);
    await expect(PlaywrightEngine.getInstance().ensureConnected('ws-a')).rejects.toThrow('the browser relay did not prove itself');
    expect(refusing.browser.close).toHaveBeenCalledTimes(1);

    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    const silent = impostor(() => new Promise(() => undefined));
    mockConnectOverCDP.mockResolvedValueOnce(silent.browser);
    vi.useFakeTimers();
    try {
      const failing = PlaywrightEngine.getInstance().ensureConnected('ws-a').then(() => null, (err: Error) => err);
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await failing)?.message).toMatch('the browser relay did not prove itself');
    } finally {
      vi.useRealTimers();
    }
    expect(silent.browser.close).toHaveBeenCalledTimes(1);
    expect(mockConnectOverCDP).toHaveBeenCalledTimes(2);
    expect(cdpInfoCalls()).toHaveLength(2);
  });

  it('a relay grant without a proof key (an older main) is refused before any connect, saying so', async () => {
    mockSendRpc.mockImplementation((method: string, params?: { relay?: boolean }) => Promise.resolve(method === 'browser.cdp.info'
      ? { workspaceBackend: 'chrome', targets: [], profile: 'p1', piped: true, ...(params?.relay && { relay: { endpoint: RELAY, headers: { Authorization: 'Bearer tok-x' } } }) }
      : {}));
    await expect(PlaywrightEngine.getInstance().ensureConnected('ws-a')).rejects.toThrow('cannot check (no proof key)');
    expect(cdpInfoCalls()).toEqual([{ workspaceId: 'ws-a', relay: true }]);
    expect(mockConnectOverCDP).not.toHaveBeenCalled();
  });

  it('a short or malformed proof key counts as none', async () => {
    for (const proofKey of [randomBytes(16).toString('base64url'), 'not base64url!', 42]) {
      mockSendRpc.mockReset();
      (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
      mockSendRpc.mockImplementation((method: string) => Promise.resolve(method === 'browser.cdp.info'
        ? { workspaceBackend: 'chrome', targets: [], profile: 'p1', piped: true, relay: { endpoint: RELAY, headers: { Authorization: 'Bearer tok-x' }, proofKey } }
        : {}));
      await expect(PlaywrightEngine.getInstance().ensureConnected('ws-a')).rejects.toThrow('cannot check (no proof key)');
    }
    expect(mockConnectOverCDP).not.toHaveBeenCalled();
  });

  it('the session the proof was asked on is the one kept for auto-attach', async () => {
    const info = pipeInfo('p1');
    mockSendRpc.mockImplementation((method: string, params?: { relay?: boolean }) => Promise.resolve(method === 'browser.cdp.info' ? info(params) : {}));
    const browser = provingBrowser();
    mockConnectOverCDP.mockResolvedValue(browser);
    const engine = PlaywrightEngine.getInstance();
    await engine.ensureConnected('ws-a');
    expect(browser.newBrowserCDPSession).toHaveBeenCalledTimes(1);
    const session = (await browser.newBrowserCDPSession.mock.results[0].value) as { send: ReturnType<typeof vi.fn>; detach: ReturnType<typeof vi.fn> };
    // The connect-time target listing (targetsAtConnect) rides the same session.
    expect(session.send.mock.calls.map((c) => c[0])).toEqual([
      RELAY_PROOF_METHOD,
      'Target.getTargets',
      'Target.setAutoAttach',
    ]);
    expect(session.detach).not.toHaveBeenCalled();
    expect((engine as unknown as { autoAttachSession: unknown }).autoAttachSession).toBe(session);
  });

  it('a Stop while the relay is proving itself closes the connection and ends with the abort, not the proof error', async () => {
    const info = pipeInfo('p1');
    mockSendRpc.mockImplementation((method: string, params?: { relay?: boolean }) => Promise.resolve(method === 'browser.cdp.info' ? info(params) : {}));
    let asked: () => void = () => undefined;
    const proofAsked = new Promise<void>((resolve) => { asked = resolve; });
    const silent = impostor(() => { asked(); return new Promise(() => undefined); });
    mockConnectOverCDP.mockResolvedValue(silent.browser);
    const controller = new AbortController();
    const engine = PlaywrightEngine.getInstance();
    const failing = runWithBrowserOpSignal(controller.signal, () => engine.ensureConnected('ws-a')).then(() => null, (err: unknown) => err);
    await proofAsked;
    const reason = new Error('stopped by the user');
    controller.abort(reason);
    expect(await failing).toBe(reason);
    expect(silent.browser.close).toHaveBeenCalledTimes(1);
    expect(mockConnectOverCDP).toHaveBeenCalledTimes(1);
  });
});

// ── Chrome-backend lifecycle mirror (dogfood P1: inline events went silent) ─
describe('PlaywrightEngine lifecycle mirror (chrome backend)', () => {
  it('records main-frame navigations and closes per scope, drains destructively, dedupes', () => {
    const engine = new (PlaywrightEngine as unknown as new () => PlaywrightEngine)();
    type Handler = (arg?: unknown) => void;
    const handlers = new Map<string, Handler>();
    const mainFrame = { url: () => 'https://a.test/' };
    const page = {
      on: (ev: string, fn: Handler) => handlers.set(ev, fn),
      mainFrame: () => mainFrame,
    };
    const eng = engine as unknown as {
      attachLifecycleMirror: (p: unknown, ws?: string, surf?: string) => void;
      drainLocalLifecycle: (ws?: string, surf?: string) => Array<{ type: string; url?: string }>;
    };
    eng.attachLifecycleMirror(page, 'ws-1', 's-1');
    // Duplicate attach must not double the listeners' effect.
    eng.attachLifecycleMirror(page, 'ws-1', 's-1');

    handlers.get('framenavigated')!(mainFrame);
    handlers.get('framenavigated')!(mainFrame); // same URL → collapsed
    handlers.get('framenavigated')!({ url: () => 'https://sub.test/' }); // subframe → ignored
    handlers.get('close')!();

    expect(eng.drainLocalLifecycle('ws-1', 's-1').map((e) => [e.type, e.url])).toEqual([
      ['navigated', 'https://a.test/'],
      ['closed', undefined],
    ]);
    // Destructive + scope-keyed.
    expect(eng.drainLocalLifecycle('ws-1', 's-1')).toEqual([]);
    expect(eng.drainLocalLifecycle('ws-2', 's-1')).toEqual([]);
  });
});

/*
 * Live-Chrome attach (Phase 3): cdp.info seeds only wmux-opened tabs, but
 * browser_tabs exposes EVERY live tab by design — the workspace's 'live'
 * binding is the grant. A surfaceId pinned from that list therefore names a
 * target the seeded registry cannot know, and discovery must match Chrome's
 * own Target.getTargets directly. Gated on the wsEndpoint marker so dedicated
 * (port-based) chrome instances keep the registry-only match (their guard
 * against cross-workspace pinning on a shared profile).
 */
describe('PlaywrightEngine live-Chrome attach (Phase 3)', () => {
  beforeEach(() => {
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    // The per-connection pin lives in the module fallback here (no broker
    // scope), so it would otherwise carry one case's surface into the next.
    __resetSurfaceRoutingForTesting();
    mockSendRpc.mockReset();
    mockConnectOverCDP.mockReset();
  });

  function liveHarness(targetId: string, url: string) {
    const page = {
      url: vi.fn().mockReturnValue(url),
      context: vi.fn(),
      on: vi.fn(),
      mainFrame: vi.fn().mockReturnValue({}),
    };
    const session = {
      send: vi.fn().mockImplementation((method: string) => {
        if (method === 'Target.getTargets') {
          return Promise.resolve({
            targetInfos: [{ targetId, type: 'page', title: '', url, attached: true }],
          });
        }
        if (method === 'Target.getTargetInfo') {
          return Promise.resolve({ targetInfo: { targetId } });
        }
        return Promise.resolve({});
      }),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    const ctx = {
      pages: vi.fn().mockReturnValue([page]),
      newCDPSession: vi.fn().mockImplementation(async () => session),
    };
    page.context.mockReturnValue(ctx);
    const browser = {
      isConnected: vi.fn().mockReturnValue(true),
      newBrowserCDPSession: vi.fn().mockImplementation(async () => session),
      contexts: vi.fn().mockReturnValue([ctx]),
      close: vi.fn().mockResolvedValue(undefined),
    };
    return { page, browser };
  }

  function mockLiveCdpInfo(targets: unknown[] = [], live = true) {
    mockSendRpc.mockImplementation((method: string) => {
      if (method === 'browser.cdp.info') {
        return Promise.resolve({
          wsEndpoint: 'ws://127.0.0.1:9333/devtools/browser/abc',
          targetsScoped: true,
          workspaceBackend: 'chrome',
          // Main sends it for Live Chrome only.
          ...(live && { liveWriteScope: 'all' }),
          // Live seeds only wmux-opened tabs; the pinned tab pre-exists.
          targets,
        });
      }
      return Promise.resolve({});
    });
  }

  it('a pinned surfaceId matches a pre-existing user tab directly', async () => {
    const { page, browser } = liveHarness('live-tab-7', 'https://mail.example/');
    mockConnectOverCDP.mockResolvedValue(browser);
    mockLiveCdpInfo();

    const engine = PlaywrightEngine.getInstance();
    const resolved = await engine.getPageForScope({ workspaceId: 'ws-A', surfaceId: 'live-tab-7' });
    expect(resolved).toBe(page);
    expect(mockConnectOverCDP).toHaveBeenCalledWith('ws://127.0.0.1:9333/devtools/browser/abc');
  });

  it('a dedicated Chrome on a debugging pipe (a wsEndpoint, no liveWriteScope) does not match a tab outside the registry', async () => {
    const { page, browser } = liveHarness('other-ws-tab', 'https://mail.example/');
    mockConnectOverCDP.mockResolvedValue(browser);
    mockLiveCdpInfo([], false);

    const engine = PlaywrightEngine.getInstance();
    const resolved = await engine.getPageForScope({ workspaceId: 'ws-A', surfaceId: 'other-ws-tab' }).catch((err: unknown) => err);
    expect(resolved).not.toBe(page);
  });

  // Unprotected pane: the engine arms the download guard the first time it
  // hands the page out, so a download a click starts before any download tool
  // has run is cancelled and deleted. A protected pane is never armed.
  function emitterOn(page: { on: ReturnType<typeof vi.fn> }) {
    const listeners = new Map<string, Array<(arg: unknown) => void>>();
    page.on.mockImplementation((ev: string, fn: (arg: unknown) => void) => {
      listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
    });
    return {
      emit: (ev: string, arg: unknown) => (listeners.get(ev) ?? []).forEach((fn) => fn(arg)),
      count: (ev: string) => (listeners.get(ev) ?? []).length,
    };
  }
  const fakeDownload = () => ({
    url: () => 'https://cdn.example/x.bin',
    cancel: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
  });
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('isUnprotectedChrome asks main afresh and is false unless an unprotected Chrome pane is confirmed', async () => {
    const engine = PlaywrightEngine.getInstance();
    mockSendRpc.mockResolvedValueOnce({ workspaceBackend: 'chrome' });
    await expect(engine.isUnprotectedChrome('ws-A')).resolves.toBe(true);
    expect(mockSendRpc).toHaveBeenLastCalledWith('browser.cdp.info', { workspaceId: 'ws-A' });
    mockSendRpc.mockResolvedValueOnce({ workspaceBackend: 'chrome', protected: true, policyEpoch: 3 });
    await expect(engine.isUnprotectedChrome('ws-A')).resolves.toBe(false);
    mockSendRpc.mockResolvedValueOnce({ workspaceBackend: 'builtin' });
    await expect(engine.isUnprotectedChrome('ws-A')).resolves.toBe(false);
    // Only main's non-Chrome branch answers this: a confirmed non-Chrome pane.
    mockSendRpc.mockRejectedValueOnce(new Error('CDP remote debugging is unavailable: disabled.'));
    await expect(engine.isUnprotectedChrome('ws-A')).resolves.toBe(false);
    // Anything else is unknown, never "not Chrome".
    mockSendRpc.mockRejectedValueOnce(new Error('no main'));
    await expect(engine.isUnprotectedChrome('ws-A')).rejects.toThrow(/could not tell whether this pane's browser is protected/);
  });

  it.each(['agent', 'borrowed'])('unprotected, a tab the workspace holds (%s): a click-started download before any download tool is cancelled and deleted', async (owner) => {
    const { page, browser } = liveHarness('live-tab-7', 'https://mail.example/');
    const events = emitterOn(page);
    mockConnectOverCDP.mockResolvedValue(browser);
    mockLiveCdpInfo([{ surfaceId: 'live-tab-7', targetId: 'live-tab-7', owner }]);

    const engine = PlaywrightEngine.getInstance();
    await engine.getPageForScope({ workspaceId: 'ws-A', surfaceId: 'live-tab-7' }, { intent: 'write' });
    await engine.getPageForScope({ workspaceId: 'ws-A', surfaceId: 'live-tab-7' }, { intent: 'write' });
    expect(events.count('download')).toBe(1); // armed once per page

    const clicked = fakeDownload();
    events.emit('download', clicked);
    await flush();
    expect(clicked.cancel).toHaveBeenCalled();
    expect(clicked.delete).toHaveBeenCalled();

    // A download tool's claim still wins: its download passes, the next does not.
    claimNextDownload(page as never);
    const claimed = fakeDownload();
    const stray = fakeDownload();
    events.emit('download', claimed);
    events.emit('download', stray);
    await flush();
    expect(claimed.cancel).not.toHaveBeenCalled();
    expect(stray.cancel).toHaveBeenCalled();
  });

  it('unprotected, a user-owned tab: neither a read nor a write arms the guard, and a user download goes through', async () => {
    const { page, browser } = liveHarness('live-tab-7', 'https://mail.example/');
    const events = emitterOn(page);
    mockConnectOverCDP.mockResolvedValue(browser);
    mockLiveCdpInfo(); // the user's own tab: absent from the workspace's rows

    const engine = PlaywrightEngine.getInstance();
    await engine.getPageForScope({ workspaceId: 'ws-A', surfaceId: 'live-tab-7' });
    await engine.getPageForScope({ workspaceId: 'ws-A', surfaceId: 'live-tab-7' }, { intent: 'write' });
    expect(events.count('download')).toBe(0);
    const userDownload = fakeDownload();
    events.emit('download', userDownload);
    await flush();
    expect(userDownload.cancel).not.toHaveBeenCalled();
  });

  it('unprotected, a held tab the agent only read: not armed', async () => {
    const { page, browser } = liveHarness('live-tab-7', 'https://mail.example/');
    const events = emitterOn(page);
    mockConnectOverCDP.mockResolvedValue(browser);
    mockLiveCdpInfo([{ surfaceId: 'live-tab-7', targetId: 'live-tab-7', owner: 'agent' }]);

    await PlaywrightEngine.getInstance().getPageForScope({ workspaceId: 'ws-A', surfaceId: 'live-tab-7' });
    expect(events.count('download')).toBe(0);
  });

  it('protected: the guard is never armed and a click-started download is left as before', async () => {
    const { page, browser } = liveHarness('live-tab-7', 'https://mail.example/');
    const events = emitterOn(page);
    mockConnectOverCDP.mockResolvedValue(browser);
    mockLiveCdpInfo([{ surfaceId: 'live-tab-7', targetId: 'live-tab-7', owner: 'agent' }]);

    const engine = PlaywrightEngine.getInstance();
    const resolved = await engine.getPageForScope({
      workspaceId: 'ws-A',
      surfaceId: 'live-tab-7',
      protection: { protected: true, epoch: 1, hosts: { mode: 'allowlist', allow: ['mail.example'], block: [] } },
    } as never, { intent: 'write' });
    expect(resolved).toBe(page);
    // The lifecycle mirror was attached (same door), the guard was not.
    expect(events.count('framenavigated')).toBeGreaterThan(0);
    expect(events.count('download')).toBe(0);
    const clicked = fakeDownload();
    events.emit('download', clicked);
    await flush();
    expect(clicked.cancel).not.toHaveBeenCalled();
  });

  it('a pinned surfaceId naming no live target still fails (no lenient fallback)', async () => {
    const { browser } = liveHarness('live-tab-7', 'https://mail.example/');
    mockConnectOverCDP.mockResolvedValue(browser);
    mockLiveCdpInfo();

    const engine = PlaywrightEngine.getInstance();
    const resolved = await engine.getPageForScope({ workspaceId: 'ws-A', surfaceId: 'no-such-tab' });
    expect(resolved).toBeNull();
  });
});

/*
 * Dedicated 'chrome' backend with STABLE surface ids.
 *
 * The launcher now mints `chrome-<uuid>` surfaceIds and keeps the CDP targetId
 * as mutable mapping state, because Chrome replaces the target behind a tab on
 * its own. Nothing in the engine changes: selectRegisteredTarget already
 * matches the registry on `surfaceId`, and discovery already dials CDP with
 * the matched entry's `targetId`. This test is the proof — it drives the
 * engine unmodified against a cdp.info payload whose two ids DIFFER, which is
 * exactly the shape a swapped target produces.
 */
describe('PlaywrightEngine dedicated-Chrome stable surface ids', () => {
  beforeEach(() => {
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    // The per-connection pin lives in the module fallback here (no broker
    // scope), so it would otherwise carry one case's surface into the next.
    __resetSurfaceRoutingForTesting();
    mockSendRpc.mockReset();
    mockConnectOverCDP.mockReset();
  });

  function chromeHarness(targetId: string, url: string) {
    const page = {
      url: vi.fn().mockReturnValue(url),
      context: vi.fn(),
      on: vi.fn(),
      mainFrame: vi.fn().mockReturnValue({}),
    };
    const session = {
      send: vi.fn().mockImplementation((method: string) => {
        if (method === 'Target.getTargets') {
          return Promise.resolve({
            targetInfos: [{ targetId, type: 'page', title: '', url, attached: true }],
          });
        }
        if (method === 'Target.getTargetInfo') {
          return Promise.resolve({ targetInfo: { targetId } });
        }
        return Promise.resolve({});
      }),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    const ctx = {
      pages: vi.fn().mockReturnValue([page]),
      newCDPSession: vi.fn().mockImplementation(async () => session),
    };
    page.context.mockReturnValue(ctx);
    const browser = {
      isConnected: vi.fn().mockReturnValue(true),
      newBrowserCDPSession: vi.fn().mockImplementation(async () => session),
      contexts: vi.fn().mockReturnValue([ctx]),
      close: vi.fn().mockResolvedValue(undefined),
    };
    return { page, browser };
  }

  function mockChromeCdpInfo(surfaceId: string, targetId: string) {
    mockSendRpc.mockImplementation((method: string) => {
      if (method === 'browser.cdp.info') {
        return Promise.resolve({
          cdpPort: 9333,
          targetsScoped: true,
          workspaceBackend: 'chrome',
          // The stable handle and the CDP target it currently maps to.
          targets: [{ surfaceId, targetId, workspaceId: 'ws-1' }],
        });
      }
      return Promise.resolve({});
    });
  }

  it('resolves a stable surfaceId through the registry to its CURRENT targetId', async () => {
    const { page, browser } = chromeHarness('TGT9', 'https://a.test/');
    mockConnectOverCDP.mockResolvedValue(browser);
    mockChromeCdpInfo('chrome-abc', 'TGT9');

    const engine = PlaywrightEngine.getInstance();
    const resolved = await engine.getPageForScope({ workspaceId: 'ws-1', surfaceId: 'chrome-abc' });
    expect(resolved).toBe(page);
    expect(mockConnectOverCDP).toHaveBeenCalledWith('http://localhost:9333');
  });

  it('the same surfaceId follows the tab after Chrome swaps the target behind it', async () => {
    // Same handle the agent has held all along; Chrome has since replaced the
    // page target. Only cdp.info's targetId changed.
    const { page, browser } = chromeHarness('TGT-AFTER-SWAP', 'https://a.test/');
    mockConnectOverCDP.mockResolvedValue(browser);
    mockChromeCdpInfo('chrome-abc', 'TGT-AFTER-SWAP');

    const engine = PlaywrightEngine.getInstance();
    const resolved = await engine.getPageForScope({ workspaceId: 'ws-1', surfaceId: 'chrome-abc' });
    expect(resolved).toBe(page);
  });

  it('a raw CDP targetId is NOT accepted as a surfaceId on the dedicated path', async () => {
    // The dedicated backend's registry match is what keeps workspace B from
    // pinning workspace A's tab on a shared profile — there is deliberately no
    // direct Target.getTargets fallback here (that is live-attach only).
    const { browser } = chromeHarness('TGT9', 'https://a.test/');
    mockConnectOverCDP.mockResolvedValue(browser);
    mockChromeCdpInfo('chrome-abc', 'TGT9');

    const engine = PlaywrightEngine.getInstance();
    const resolved = await engine.getPageForScope({ workspaceId: 'ws-1', surfaceId: 'TGT9' });
    expect(resolved).toBeNull();
  });
});

describe('a page main does not name is nobody\'s to guess', () => {
  // A page target the caller was not told of: a bot's, or a window of the app.
  const stranger = { targetId: 'stranger', type: 'page', url: 'https://bot.example/', title: '', attached: true };

  async function find(info: Record<string, unknown>) {
    (PlaywrightEngine as unknown as { instance: PlaywrightEngine | null }).instance = null;
    const engine = PlaywrightEngine.getInstance();
    const page = { url: () => stranger.url, context: () => context };
    const session = {
      send: vi.fn(async (method: string) => (method === 'Target.getTargets' ? { targetInfos: [stranger] } : method === 'Target.getTargetInfo' ? { targetInfo: stranger } : {})),
      detach: vi.fn(async () => undefined),
    };
    const context = { pages: () => [page], newCDPSession: async () => session, on: vi.fn(), off: vi.fn() };
    const inner = engine as unknown as { browser: unknown; findViaTargetDomain(surfaceId?: string, workspaceId?: string): Promise<unknown> };
    inner.browser = { isConnected: () => true, contexts: () => [context], newBrowserCDPSession: async () => session, on: vi.fn(), off: vi.fn() };
    mockSendRpc.mockResolvedValue({ workspaceBackend: 'builtin', targets: [], ...info });
    const found = await inner.findViaTargetDomain(undefined, 'ws-A');
    return { found: found === page, attached: session.send.mock.calls.some(([m]) => m === 'Target.attachToTarget') };
  }

  it('is not found, nor attached to, once main answers with the caller\'s own targets', async () => {
    expect(await find({ targetsScoped: true })).toEqual({ found: false, attached: false });
  });

  it('is still the last resort with a main too old to say', async () => {
    expect((await find({})).found).toBe(true);
  });
});
