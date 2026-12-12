// @vitest-environment jsdom
//
// The bundled webfont can settle (document.fonts.ready) while a pane is
// hidden: a background workspace, or one under a rail page. Its WebGL
// renderer drew its glyph atlas with the fallback font, and a hidden pane
// skips the atlas rebuild. The reveal must redraw the glyphs, once xterm
// knows the pane is on screen; otherwise glyph width and spacing stay wrong.
// The atlas is shared by every pane with the same config, so the redraw is
// the coherent clear of the shared atlases (atlasGuard.recoverNow), once for
// all the panes marked before it.
// Mounts the REAL useTerminal against a real xterm under jsdom, with a WebGL
// addon that draws nothing.

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { installCanvas2dStub } from '../../../test-utils/canvas2dStub';
import { act, useRef, type MutableRefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import { createRoot, type Root } from 'react-dom/client';
import { FitAddon } from '@xterm/addon-fit';
import { setDaemonModeActive } from '../../daemon/daemonMode';
import { atlasGuard } from '../../terminal/atlasGuard';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const webgl = vi.hoisted(() => ({ built: 0 }));
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    constructor() { webgl.built++; }
    onContextLoss() { return { dispose: () => undefined }; }
    activate() { /* inert */ }
    dispose() { /* inert */ }
  },
}));
const recoverNow = vi.spyOn(atlasGuard, 'recoverNow');

// document.fonts with a ready promise the test settles.
let settleFonts: () => void = () => undefined;
let fonts = makeFonts();
function makeFonts() {
  return {
    ready: new Promise<void>((resolve) => { settleFonts = resolve; }),
    check: () => true,
    load: async () => [],
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
}

// A paused renderer applies a resize on an idle callback. This models the
// race where that callback loses to the next frame (a busy main thread);
// jsdom has none, and xterm's fallback (a timer) would always win it.
// Installed before xterm loads, since xterm picks its idle queue when its
// module is evaluated.
vi.hoisted(() => {
  const g = globalThis as unknown as Record<string, unknown>;
  g.requestIdleCallback = (cb: IdleRequestCallback) => requestAnimationFrame(() => setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 50 }), 0));
  g.cancelIdleCallback = (id: number) => cancelAnimationFrame(id);
});

const unsub = () => () => undefined;
let emitData: ((ptyId: string, data: string, replay?: boolean) => void) | null = null;
const resize = vi.fn<(id: string, cols: number, rows: number) => Promise<undefined>>(async () => undefined);
// Laid-out size of every element; 0 models a display:none slot.
let layoutSize = 800;

// A frame clock the test can take over: while `manualFrames` is set, every
// animation frame callback waits for runFrame(), which runs those registered
// before it in registration order (ones registered meanwhile wait for the
// next), as a browser frame does.
let manualFrames: Array<{ id: number; cb: FrameRequestCallback }> | null = null;
let manualId = 1_000_000;
function runFrame(): void {
  const batch = manualFrames?.splice(0) ?? [];
  for (const { cb } of batch) cb(performance.now());
}

// xterm's renderer pause: every observer xterm made, told by the test.
const observers = new Set<IntersectionObserverCallback>();
const resizeObservers = new Set<ResizeObserverCallback>();
function setIntersecting(isIntersecting: boolean): void {
  const entry = { isIntersecting, intersectionRatio: isIntersecting ? 1 : 0 } as IntersectionObserverEntry;
  for (const cb of observers) cb([entry], {} as IntersectionObserver);
}

beforeAll(() => {
  installCanvas2dStub();
  vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({ cols: 40, rows: 12 });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'linux',
      windowsBuildNumber: null,
      pty: {
        onData: (cb: typeof emitData) => { emitData = cb; return () => undefined; },
        onFlushComplete: unsub, onExit: unsub, onRestarted: unsub,
        resize,
        reconnect: vi.fn(async () => ({ success: true })),
        setViewerVisibility: vi.fn(),
        write: vi.fn(async () => undefined),
        list: vi.fn(async () => []),
      },
      daemon: { onConnected: unsub },
      shell: { openPath: vi.fn(async () => ({ ok: true })) },
    },
  });
  Object.defineProperty(window, 'clipboardAPI', {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined), readText: vi.fn(async () => '') },
  });
  const realRaf = window.requestAnimationFrame.bind(window);
  const realCancel = window.cancelAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => {
    if (!manualFrames) return realRaf(cb);
    const id = ++manualId;
    manualFrames.push({ id, cb });
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    if (manualFrames && id > 1_000_000) {
      const at = manualFrames.findIndex((f) => f.id === id);
      if (at >= 0) manualFrames.splice(at, 1);
      return;
    }
    realCancel(id);
  };
  Object.defineProperty(window, 'IntersectionObserver', {
    configurable: true,
    value: class {
      private readonly cb: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) { this.cb = cb; }
      observe() { observers.add(this.cb); }
      unobserve() { /* inert */ }
      disconnect() { observers.delete(this.cb); }
      takeRecords() { return []; }
    },
  });
  window.matchMedia ??= ((q: string) => ({
    matches: false, media: q, onchange: null,
    addEventListener: () => undefined, removeEventListener: () => undefined,
    addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver = class {
    private readonly cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) { this.cb = cb; }
    observe() { resizeObservers.add(this.cb); queueMicrotask(() => { if (resizeObservers.has(this.cb)) this.cb([], this as unknown as ResizeObserver); }); }
    unobserve() { /* inert */ }
    disconnect() { resizeObservers.delete(this.cb); }
  } as unknown as typeof ResizeObserver;
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => layoutSize });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => layoutSize });
  Object.defineProperty(document, 'fonts', { configurable: true, get: () => fonts });
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let termRef: MutableRefObject<Terminal | null> | null = null;
let attempt = 0;

afterEach(() => {
  manualFrames = null;
  webgl.built = 0;
  recoverNow.mockClear();
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  termRef = null;
  resize.mockClear();
  setDaemonModeActive(false);
});

async function mount(...ptyIds: string[]): Promise<(shown: boolean, observerByTest?: boolean) => Promise<void>> {
  const { useTerminal } = await import('../useTerminal');
  function Pane({ ptyId, shown }: { ptyId: string; shown: boolean }) {
    const ref = useRef<HTMLDivElement>(null);
    const term = useTerminal(ref, { ptyId, isVisible: shown, deskVisible: true }).terminal;
    if (ptyId === ptyIds[0]) termRef = term;
    return <div ref={ref} />;
  }
  function Harness({ shown }: { shown: boolean }) {
    return <>{ptyIds.map((id) => <Pane key={id} ptyId={id} shown={shown} />)}</>;
  }
  host = document.createElement('div');
  document.body.appendChild(host);
  const r = createRoot(host);
  root = r;
  await act(async () => { r.render(<Harness shown />); });
  await act(async () => { await vi.waitFor(() => expect(termRef?.current?.cols).toBe(40), { timeout: 10_000 }); });
  return async (shown, observerByTest = false) => {
    layoutSize = shown ? 800 : 0;
    if (!shown) {
      await act(async () => { r.render(<Harness shown={false} />); });
      setIntersecting(false);
      return;
    }
    // The browser's order: the slot shows on this commit, the first frame's
    // callbacks run, and only then is xterm's observer told.
    await act(async () => {
      r.render(<Harness shown />);
      if (!observerByTest) requestAnimationFrame(() => setTimeout(() => setIntersecting(true), 0));
    });
  };
}


async function settle(): Promise<void> {
  await act(async () => { settleFonts(); await fonts.ready; await new Promise((r) => setTimeout(r, 0)); });
}

// The browser's order, by hand: the slot shows, its first frames run, then
// xterm's observer is told and the reveal's fit runs on the next task.
async function reveal(setShown: (shown: boolean, observerByTest?: boolean) => Promise<void>): Promise<void> {
  manualFrames = [];
  await setShown(true, true);
  await act(async () => { runFrame(); await new Promise((r) => setTimeout(r, 0)); runFrame(); });
  await act(async () => {
    setIntersecting(true);
    await new Promise((r) => setTimeout(r, 0));
    runFrame();
  });
  manualFrames = null;
}

describe('useTerminal glyph atlas of a pane hidden when the fonts settle', { timeout: 60_000 }, () => {
  it('clears the shared atlas on reveal, once xterm knows the pane is shown', async () => {
    fonts = makeFonts();
    setDaemonModeActive(true);
    const setShown = await mount(`p-atlas-${++attempt}`);
    await act(async () => { await vi.waitFor(() => expect(webgl.built).toBe(1), { timeout: 10_000 }); });

    await setShown(false);
    await settle();
    // Hidden: nothing redrawn yet.
    expect(recoverNow).not.toHaveBeenCalled();

    manualFrames = [];
    await setShown(true, true);
    await act(async () => { runFrame(); await new Promise((r) => setTimeout(r, 0)); runFrame(); });
    // Shown, but xterm's renderer not yet told: still nothing.
    expect(recoverNow).not.toHaveBeenCalled();

    await act(async () => {
      setIntersecting(true);
      await new Promise((r) => setTimeout(r, 0));
      runFrame();
    });
    expect(recoverNow).toHaveBeenCalledTimes(1);

    // Once: a later hide and reveal does not clear again.
    manualFrames = null;
    await setShown(false);
    await reveal(setShown);
    expect(recoverNow).toHaveBeenCalledTimes(1);
  });

  it('two panes parked when the fonts settle share one clear on their return', async () => {
    fonts = makeFonts();
    setDaemonModeActive(true);
    const setShown = await mount(`p-atlas-${++attempt}`, `p-atlas-${++attempt}`);
    await act(async () => { await vi.waitFor(() => expect(webgl.built).toBe(2), { timeout: 10_000 }); });

    await setShown(false);
    await settle();
    await reveal(setShown);
    expect(recoverNow).toHaveBeenCalledTimes(1);
  });

  it('a pane shown when the fonts settle rebuilds then, and does not clear on its next reveal', async () => {
    fonts = makeFonts();
    setDaemonModeActive(true);
    const setShown = await mount(`p-atlas-${++attempt}`);
    await act(async () => { await vi.waitFor(() => expect(webgl.built).toBe(1), { timeout: 10_000 }); });

    await settle();
    expect(webgl.built).toBe(2);

    await setShown(false);
    await reveal(setShown);
    expect(recoverNow).not.toHaveBeenCalled();
  });
});
