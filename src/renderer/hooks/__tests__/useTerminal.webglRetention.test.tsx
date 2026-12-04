// @vitest-environment jsdom
//
// A hidden terminal keeps its WebGL context. Rebuilding the renderer on reveal
// (context + synchronous shader compile, ~225 ms per terminal measured) runs
// inside the workspace switch's input task, so a pane hidden longer than the
// old 5 s release timer painted only after it. Hiding must not dispose the
// addon, and revealing must not build a second one.
// Mounts the REAL useTerminal against a real xterm under jsdom, with a stub
// WebGL addon that counts constructions and disposals.

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { installCanvas2dStub } from '../../../test-utils/canvas2dStub';
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { deliberateSleep } from '../../../test-utils/waitFor';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const webgl = vi.hoisted(() => ({ created: 0, disposed: 0 }));
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    constructor() { webgl.created += 1; }
    activate() { /* stub: xterm keeps its DOM renderer */ }
    onContextLoss() { return { dispose: () => undefined }; }
    dispose() { webgl.disposed += 1; }
  },
}));

const unsub = () => () => undefined;

beforeAll(() => {
  installCanvas2dStub();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'linux',
      windowsBuildNumber: null,
      pty: {
        onData: unsub, onExit: unsub, onFlushComplete: unsub, onRestarted: unsub,
        resize: vi.fn(async () => undefined),
        setViewerVisibility: vi.fn(),
        write: vi.fn(async () => undefined),
        list: vi.fn(async () => []),
        reconnect: vi.fn(async () => ({ success: true })),
      },
      daemon: { onConnected: unsub },
      shell: { openPath: vi.fn(async () => ({ ok: true })) },
    },
  });
  Object.defineProperty(window, 'clipboardAPI', {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined), readText: vi.fn(async () => '') },
  });
  window.matchMedia ??= ((q: string) => ({
    matches: false, media: q, onchange: null,
    addEventListener: () => undefined, removeEventListener: () => undefined,
    addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver ??= class { observe() { /* inert */ } unobserve() { /* inert */ } disconnect() { /* inert */ } } as unknown as typeof ResizeObserver;
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
  (document as unknown as { fonts: unknown }).fonts ??= {
    ready: Promise.resolve(),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  vi.useRealTimers();
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

// The first case pays for importing the whole hook under jsdom.
describe('useTerminal WebGL retention', { timeout: 60_000 }, () => {
  it('keeps the WebGL addon across a long hide and reuses it on reveal', async () => {
    const { useTerminal } = await import('../useTerminal');
    function Harness({ visible }: { visible: boolean }) {
      const ref = useRef<HTMLDivElement>(null);
      useTerminal(ref, { ptyId: 'p-webgl', isVisible: visible });
      return <div ref={ref} style={{ width: 800, height: 600 }} />;
    }
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root!.render(<Harness visible />); });
    // A pane shown without a context paints with the DOM renderer and is
    // upgraded once reveals settle (webglUpgradeQueue). Then fonts.ready may
    // rebuild it once for the atlas. Count from that settled state.
    await act(async () => { await deliberateSleep(900, 'real timer: reveal settle and webgl upgrade queue must run'); });
    const created = webgl.created;
    const disposed = webgl.disposed;
    expect(created).toBeGreaterThan(0);

    // Hidden far longer than any grace period a release timer could use.
    vi.useFakeTimers();
    await act(async () => { root!.render(<Harness visible={false} />); });
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(webgl.disposed).toBe(disposed);
    vi.useRealTimers();

    await act(async () => { root!.render(<Harness visible />); });
    expect(webgl.created).toBe(created);
    expect(webgl.disposed).toBe(disposed);

    // Unmount still gives the context back.
    act(() => root!.unmount());
    root = null;
    expect(webgl.disposed).toBe(disposed + 1);
  });
});

// With more terminals than the budget, a pane shown without a context used to
// take one at once: evict another terminal and rebuild a renderer before it
// could paint, on every step of cycling workspaces by shortcut. Taking it a
// moment later instead swapped renderers on screen, and DOM and WebGL lay
// glyphs out up to a pixel apart. A shown pane never swaps renderers on
// screen. It takes a hidden terminal's context on reveal, built while the pane
// is held invisible (webglUpgradeQueue); with none hidden it keeps the
// renderer it has and takes a context on a later reveal once one is free.
describe('useTerminal WebGL grant when the pool is full', { timeout: 60_000 }, () => {
  const fillers: string[] = [];

  afterEach(async () => {
    const { webglContextPool } = await import('../../terminal/webglContextPool');
    for (const token of fillers.splice(0)) webglContextPool.release(token);
  });

  /** Fills the budget with `fillerCount` stub terminals (all of it by
   *  default), the first `hiddenCount` of them hidden. */
  async function setup(hiddenCount = 0, fillerCount?: number) {
    const { useTerminal } = await import('../useTerminal');
    const { webglContextPool, MAX_WEBGL_CONTEXTS } = await import('../../terminal/webglContextPool');
    const disposedFillers: string[] = [];
    for (let i = 0; i < (fillerCount ?? MAX_WEBGL_CONTEXTS); i++) {
      const token = `filler-${i}`;
      fillers.push(token);
      webglContextPool.acquire(token, () => undefined, () => { disposedFillers.push(token); });
      if (i < hiddenCount) webglContextPool.markHidden(token);
    }
    function Harness({ visible, ptyId = 'p-full-pool' }: { visible: boolean; ptyId?: string }) {
      const ref = useRef<HTMLDivElement>(null);
      useTerminal(ref, { ptyId, isVisible: visible });
      return <div ref={ref} data-pty={ptyId} style={{ width: 800, height: 600 }} />;
    }
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const ownTokens = () => webglContextPool.grantedTokens().filter((t) => !t.startsWith('filler-'));
    return { Harness, webglContextPool, disposedFillers, ownTokens };
  }

  it('a pane shown while every context is held by a shown terminal keeps the DOM renderer and takes nothing', async () => {
    const { Harness, webglContextPool } = await setup();
    const before = webgl.created;
    await act(async () => { root!.render(<Harness visible />); });
    // Longer than any delay a deferred grant could use.
    await act(async () => { await deliberateSleep(1_000, 'negative: no deferred grant creates a context'); });
    expect(webgl.created).toBe(before);
    expect(fillers.every((t) => webglContextPool.grantedTokens().includes(t))).toBe(true);
  });

  it('takes a freed slot on its next reveal, not while it is shown', async () => {
    const { Harness, webglContextPool } = await setup();
    const before = webgl.created;
    await act(async () => { root!.render(<Harness visible />); });
    await act(async () => { await deliberateSleep(30, 'not yet converted (#2363): lets the reveal paint under act; nothing polled'); });

    // A slot frees while the pane is on screen: no swap under the reader.
    webglContextPool.release(fillers.shift()!);
    await act(async () => { await deliberateSleep(300, 'negative: no context swap while the pane is shown'); });
    expect(webgl.created).toBe(before);

    // The next reveal takes it, after the reveal has painted.
    await act(async () => { root!.render(<Harness visible={false} />); });
    await act(async () => { root!.render(<Harness visible />); });
    expect(webgl.created).toBe(before);
    await act(async () => { await deliberateSleep(900, 'real timer: the next reveal\'s webgl upgrade must run'); });
    expect(webgl.created).toBe(before + 1);
  });

  it('a pane shown while the pool is full takes the least recently used hidden terminal\'s context', async () => {
    const { Harness, webglContextPool, disposedFillers, ownTokens } = await setup(3);
    const before = webgl.created;
    await act(async () => { root!.render(<Harness visible />); });
    // Built after the reveal's paint, with the pane held invisible meanwhile.
    expect(webgl.created).toBe(before);
    expect((host!.querySelector('.xterm') as HTMLElement).style.opacity).toBe('0');
    await act(async () => { await deliberateSleep(900, 'real timer: the reveal\'s webgl upgrade must run'); });
    expect(webgl.created).toBe(before + 1);
    expect((host!.querySelector('.xterm') as HTMLElement).style.opacity).toBe('');
    expect(disposedFillers).toEqual(['filler-0']);
    expect(ownTokens()).toHaveLength(1);
    expect(webglContextPool.grantedCount()).toBe(webglContextPool.grantedTokens().length);
    expect(fillers.slice(1).every((t) => webglContextPool.grantedTokens().includes(t))).toBe(true);
  });

  it('the hidden terminal it takes from drops to the DOM renderer and rebuilds on its next reveal', async () => {
    const { MAX_WEBGL_CONTEXTS } = await import('../../terminal/webglContextPool');
    // One slot free, for terminal A; every filler stays shown.
    const { Harness, disposedFillers, ownTokens } = await setup(0, MAX_WEBGL_CONTEXTS - 1);
    const settle = (why: string) => act(async () => { await deliberateSleep(900, why); });
    const render = (a: boolean, b: boolean | null) => act(async () => {
      root!.render(<>
        <Harness ptyId="p-a" visible={a} />
        {b === null ? null : <Harness ptyId="p-b" visible={b} />}
      </>);
    });
    const created0 = webgl.created;
    const disposed0 = webgl.disposed;

    await render(true, null);
    await settle('real timer: A\'s webgl upgrade must run');
    expect(webgl.created).toBe(created0 + 1);
    const [tokenA] = ownTokens();
    expect(tokenA).toBeDefined();

    // A is hidden and B is shown: B takes A's context, the only hidden one.
    await render(false, true);
    await settle('real timer: B\'s webgl upgrade must run');
    expect(webgl.created).toBe(created0 + 2);
    expect(webgl.disposed).toBe(disposed0 + 1);
    expect(ownTokens()).not.toContain(tokenA);
    expect(ownTokens()).toHaveLength(1);
    expect(disposedFillers).toEqual([]);
    // A still renders: xterm's DOM renderer is back in its screen.
    expect(host!.querySelector('[data-pty="p-a"] .xterm-rows')).not.toBeNull();

    // A shown again and B hidden: A takes B's context back.
    await render(true, false);
    await settle('real timer: A\'s second webgl upgrade must run');
    expect(webgl.created).toBe(created0 + 3);
    expect(webgl.disposed).toBe(disposed0 + 2);
    expect(ownTokens()).toEqual([tokenA]);
    expect(disposedFillers).toEqual([]);
  });
});
