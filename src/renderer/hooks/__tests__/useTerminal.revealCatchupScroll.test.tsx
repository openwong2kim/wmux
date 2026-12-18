// @vitest-environment jsdom
//
// A pane that held output while unseen and came back to FEWER rows (the
// window shrank meanwhile) must keep following its output. xterm pauses the
// renderer of a terminal its IntersectionObserver sees hidden, and while
// paused a resize leaves the renderer's canvas at the old (taller) size. The
// browser tells xterm the slot is shown again only after the reveal's first
// frame; a fit before that let xterm's viewport clamp the scroll position to
// the taller canvas, a few rows short of the bottom, and treat that as the
// user scrolling up. The IntersectionObserver here is driven by the test, in
// the browser's order: notified after the first animation frame.
// Mounts the REAL useTerminal against a real xterm under jsdom.

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { installCanvas2dStub } from '../../../test-utils/canvas2dStub';
import { act, useRef, type MutableRefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import { Terminal as HeadlessTerminal } from '@xterm/headless';
import { createRoot, type Root } from 'react-dom/client';
import { FitAddon } from '@xterm/addon-fit';
import { setDaemonModeActive } from '../../daemon/daemonMode';
import { getQueuedCharCount, noteTerminalInput } from '../../terminal/terminalOutputScheduler';
import { useStore } from '../../stores';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// A covered pane keeps its WebGL context through the page visit, so its
// reveal has no renderer build to wait for. A WebGL addon that loads and
// draws nothing stands for it (xterm keeps its DOM renderer under jsdom).
// `webgl.works = false` stands for a pane that holds no context yet (the
// first reveal after start), whose reveal queues a renderer build.
const webgl = vi.hoisted(() => ({ works: true }));
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    constructor() { if (!webgl.works) throw new Error('no WebGL context'); }
    onContextLoss() { return { dispose: () => undefined }; }
    activate() { /* inert */ }
    dispose() { /* inert */ }
  },
}));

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
const reconnect = vi.fn<(id: string, opts?: unknown) => Promise<{ success: boolean }>>(async () => ({ success: true }));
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
function fireResize(): void { for (const cb of [...resizeObservers]) cb([], {} as ResizeObserver); }
function setIntersecting(isIntersecting: boolean): void {
  const entry = { isIntersecting, intersectionRatio: isIntersecting ? 1 : 0 } as IntersectionObserverEntry;
  for (const cb of observers) cb([entry], {} as IntersectionObserver);
}

beforeAll(() => {
  installCanvas2dStub();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'linux',
      windowsBuildNumber: null,
      pty: {
        onData: (cb: typeof emitData) => { emitData = cb; return () => undefined; },
        onFlushComplete: unsub, onExit: unsub, onRestarted: unsub,
        resize,
        reconnect,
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
  (document as unknown as { fonts: unknown }).fonts ??= {
    ready: Promise.resolve(),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let termRef: MutableRefObject<Terminal | null> | null = null;
let attempt = 0;

afterEach(() => {
  manualFrames = null;
  webgl.works = true;
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  termRef = null;
  resize.mockClear();
  setDaemonModeActive(false);
});

/**
 * Until a fresh mount's first-resize gate opens and its attach settles, the
 * pane holds its PTY resizes, and a teardown disposes it instead of parking it
 * (the park ladder in useTerminal), so a split mounts a fresh terminal. The
 * gate opens on frames and the font, not on output, so this waits for the
 * attach itself: its call, its answer, then one task for the hook's promise
 * reactions to that answer.
 */
async function attached(ptyId: string): Promise<void> {
  await act(async () => {
    await vi.waitFor(() => expect(reconnect.mock.calls.some(([id]) => id === ptyId)).toBe(true), { timeout: 5_000 });
    await reconnect.mock.results[reconnect.mock.calls.findIndex(([id]) => id === ptyId)]?.value;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(ptyId: string): Promise<(shown: boolean, observerByTest?: boolean) => Promise<void>> {
  const { useTerminal } = await import('../useTerminal');
  function Harness({ shown }: { shown: boolean }) {
    const ref = useRef<HTMLDivElement>(null);
    termRef = useTerminal(ref, { ptyId, isVisible: shown, deskVisible: true }).terminal;
    return <div ref={ref} />;
  }
  host = document.createElement('div');
  document.body.appendChild(host);
  const r = createRoot(host);
  root = r;
  await act(async () => { r.render(<Harness shown />); });
  await act(async () => { await vi.waitFor(() => expect(termRef?.current?.cols).toBe(40), { timeout: 10_000 }); });
  await attached(ptyId);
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

const lines = (from: number, n: number) => {
  let s = '';
  for (let i = from; i < from + n; i++) s += `line ${i}\r\n`;
  return s;
};

/** Live output: through the scheduler, then parsed. */
async function writeLive(term: Terminal, id: string, data: string): Promise<void> {
  emitData?.(id, data, false);
  await act(async () => {
    await vi.waitFor(() => expect(getQueuedCharCount(term)).toBe(0), { timeout: 5_000 });
    await new Promise<void>((resolve) => term.write('', resolve));
  });
}

/** Park, shrink the window to fewer rows, hold output, reveal: the catch-up runs. */
async function parkShrinkReveal(term: Terminal, id: string, setShown: (shown: boolean) => Promise<void>, propose: { mockReturnValue(v: { cols: number; rows: number }): unknown }): Promise<void> {
  await setShown(false);
  propose.mockReturnValue({ cols: 40, rows: 8 });
  emitData?.(id, lines(100, 30), false);
  expect(getQueuedCharCount(term)).toBeGreaterThan(0);
  await setShown(true);
  await act(async () => {
    await vi.waitFor(() => expect(term.rows).toBe(8), { timeout: 10_000 });
    // A few frames: the viewport syncs on the frame after the resize.
    for (let i = 0; i < 4; i++) await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
  });
}

describe('useTerminal reveal of a held backlog into fewer rows', { timeout: 60_000 }, () => {
  it('keeps the pane at the bottom, following new output', async () => {
    const propose = vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({ cols: 40, rows: 12 });
    try {
      layoutSize = 800;
      setDaemonModeActive(true);
      const id = `p-shrink-follow-${++attempt}`;
      const setShown = await mount(id);
      const term = termRef?.current;
      if (!term) throw new Error('no terminal');
      await writeLive(term, id, lines(0, 100));
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);

      await parkShrinkReveal(term, id, setShown, propose);
      expect(term.buffer.active.baseY).toBeGreaterThan(0);
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);

      // Output still streaming: the pane follows it.
      await writeLive(term, id, lines(200, 20));
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
    } finally {
      propose.mockRestore();
    }
  });

  it('keeps following when xterm\'s viewport sync runs after the fit in the reveal\'s first frame', async () => {
    // The held output enters and leaves the alternate screen (a full-screen
    // program): the switch queues a viewport sync on xterm's next frame. It is
    // parsed after the reveal asked for its frame and before that frame runs,
    // so in the first frame xterm's sync runs AFTER the reveal's callback, and
    // the observer hears of the reveal only after the whole frame.
    const propose = vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({ cols: 40, rows: 12 });
    try {
      layoutSize = 800;
      setDaemonModeActive(true);
      const id = `p-shrink-frame-order-${++attempt}`;
      const setShown = await mount(id);
      const term = termRef?.current;
      if (!term) throw new Error('no terminal');
      await writeLive(term, id, lines(0, 100));

      await setShown(false);
      propose.mockReturnValue({ cols: 40, rows: 8 });
      emitData?.(id, `\x1b[?1049hfull screen\x1b[?1049l${lines(100, 30)}`, false);
      expect(getQueuedCharCount(term)).toBeGreaterThan(0);

      // The blink the reveal turns back on, set now: its option write would
      // queue an xterm frame ahead of the reveal's, and xterm's next frame is
      // to be the one the parse below asks for.
      term.options.cursorBlink = true;
      // Frames already asked for run on the real clock first.
      await act(async () => { for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())); });
      manualFrames = [];
      await setShown(true, true);
      // Every held byte parsed (and the catch-up's barrier settled) before
      // the first frame.
      await act(async () => {
        await vi.waitFor(() => expect(getQueuedCharCount(term)).toBe(0), { timeout: 5_000 });
        await new Promise<void>((resolve) => term.write('', resolve));
        // The catch-up's own barrier write settles right behind ours.
        for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
      expect(term.buffer.active.type).toBe('normal');
      await act(async () => { runFrame(); });
      // The observer's notification: a task after the first frame.
      await act(async () => { setIntersecting(true); });
      await act(async () => {
        for (let i = 0; i < 4; i++) {
          runFrame();
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      });
      manualFrames = null;
      expect(term.rows).toBe(8);
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);

      await writeLive(term, id, lines(200, 20));
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
    } finally {
      propose.mockRestore();
    }
  });

  it('keeps a pane the user scrolled up where xterm puts it, without jumping to the bottom', async () => {
    const propose = vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({ cols: 40, rows: 12 });
    try {
      layoutSize = 800;
      setDaemonModeActive(true);
      const id = `p-shrink-scrolled-${++attempt}`;
      const setShown = await mount(id);
      const term = termRef?.current;
      if (!term) throw new Error('no terminal');
      await writeLive(term, id, lines(0, 100));
      await act(async () => { term.scrollLines(-20); });
      expect(term.buffer.active.baseY - term.buffer.active.viewportY).toBe(20);

      await parkShrinkReveal(term, id, setShown, propose);
      await writeLive(term, id, lines(200, 20));

      // The control: the same steps on a terminal with no renderer or viewport.
      const scrollback = useStore.getState().scrollbackLines;
      const control = new HeadlessTerminal({ cols: 40, rows: 12, scrollback, allowProposedApi: true });
      await new Promise<void>((resolve) => control.write(lines(0, 100), resolve));
      control.scrollLines(-20);
      await new Promise<void>((resolve) => control.write(lines(100, 30), resolve));
      control.resize(40, 8);
      await new Promise<void>((resolve) => control.write(lines(200, 20), resolve));
      const at = (t: { buffer: { active: { baseY: number; viewportY: number } } }) => [t.buffer.active.baseY, t.buffer.active.viewportY];
      expect(at(term)).toEqual(at(control));
      expect(term.buffer.active.viewportY).toBeLessThan(term.buffer.active.baseY);
      control.dispose();
    } finally {
      propose.mockRestore();
    }
  });
});

describe('useTerminal reveal with nothing held into fewer rows', { timeout: 60_000 }, () => {
  async function setup(tag: string) {
    const propose = vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({ cols: 40, rows: 12 });
    layoutSize = 800;
    setDaemonModeActive(true);
    const id = `p-audit-${tag}-${++attempt}`;
    const setShown = await mount(id);
    const term = termRef?.current;
    if (!term) throw new Error('no terminal');
    await writeLive(term, id, lines(0, 100));
    expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
    await setShown(false);
    // Window shrink / font zoom-in / split while parked: fewer rows on reveal.
    propose.mockReturnValue({ cols: 40, rows: 8 });
    expect(getQueuedCharCount(term)).toBe(0);
    term.options.cursorBlink = true;
    await act(async () => { for (let i = 0; i < 3; i++) await new Promise<void>((r) => requestAnimationFrame(() => r())); });
    return { propose, id, setShown, term };
  }

  it('follows output after a plain reveal, the observer told after frame 1', async () => {
    const { propose, id, setShown, term } = await setup('plain');
    try {
      manualFrames = [];
      await setShown(true, true);
      await act(async () => { runFrame(); });
      await act(async () => { setIntersecting(true); });
      await act(async () => { for (let i = 0; i < 4; i++) { runFrame(); await new Promise<void>((r) => setTimeout(r, 0)); } });
      manualFrames = null;
      expect(term.rows).toBe(8);
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
      await writeLive(term, id, lines(200, 20));
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
    } finally { propose.mockRestore(); }
  });

  it('follows output parsed between frame 1 and the observer task', async () => {
    const { propose, id, setShown, term } = await setup('live-between');
    try {
      manualFrames = [];
      await setShown(true, true);
      expect(getQueuedCharCount(term)).toBe(0);
      await act(async () => { runFrame(); });
      // A pty data task wins the race against the IntersectionObserver task.
      emitData?.(id, lines(100, 5), false);
      await act(async () => {
        await vi.waitFor(() => expect(getQueuedCharCount(term)).toBe(0), { timeout: 5_000 });
        await new Promise<void>((r) => term.write('', r));
      });
      await act(async () => { setIntersecting(true); });
      await act(async () => { for (let i = 0; i < 4; i++) { runFrame(); await new Promise<void>((r) => setTimeout(r, 0)); } });
      manualFrames = null;
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
      await writeLive(term, id, lines(200, 20));
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
    } finally { propose.mockRestore(); }
  });

  it('follows output after an alt-screen toggle parsed before frame 1', async () => {
    const { propose, id, setShown, term } = await setup('alt-before-frame');
    try {
      manualFrames = [];
      await setShown(true, true);
      emitData?.(id, `\x1b[?1049hfull\x1b[?1049l${lines(100, 3)}`, false);
      await act(async () => {
        await vi.waitFor(() => expect(getQueuedCharCount(term)).toBe(0), { timeout: 5_000 });
        await new Promise<void>((r) => term.write('', r));
      });
      await act(async () => { runFrame(); });
      await act(async () => { setIntersecting(true); });
      await act(async () => { for (let i = 0; i < 4; i++) { runFrame(); await new Promise<void>((r) => setTimeout(r, 0)); } });
      manualFrames = null;
      expect(term.rows).toBe(8);
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
      await writeLive(term, id, lines(200, 20));
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
    } finally { propose.mockRestore(); }
  });
});

describe('useTerminal split while covered (adoption into a covered slot)', { timeout: 60_000 }, () => {
  it('adopted under cover with held output: reveal fits to the new size, sends it, stays at bottom', async () => {
    const propose = vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({ cols: 40, rows: 12 });
    try {
      layoutSize = 800;
      setDaemonModeActive(true);
      const id = `p-audit-adopt-${++attempt}`;
      const { useTerminal } = await import('../useTerminal');
      const Harness = ({ shown }: { shown: boolean }) => {
        const ref = useRef<HTMLDivElement>(null);
        termRef = useTerminal(ref, { ptyId: id, isVisible: shown, deskVisible: true }).terminal;
        return <div ref={ref} />;
      };
      host = document.createElement('div');
      document.body.appendChild(host);
      const r = createRoot(host);
      root = r;
      await act(async () => { r.render(<Harness key="a" shown />); });
      await act(async () => { await vi.waitFor(() => expect(termRef?.current?.cols).toBe(40), { timeout: 10_000 }); });
      const term = termRef?.current;
      if (!term) throw new Error('no terminal');
      await attached(id);
      await writeLive(term, id, lines(0, 100));
      // Cover.
      layoutSize = 0;
      await act(async () => { r.render(<Harness key="a" shown={false} />); });
      setIntersecting(false);
      await act(async () => { fireResize(); });
      // Split while covered: the pane remounts in a new container (adoption).
      await act(async () => { r.render(<Harness key="b" shown={false} />); });
      await act(async () => { await vi.waitFor(() => expect(termRef?.current).toBe(term), { timeout: 5_000 }); });
      propose.mockReturnValue({ cols: 30, rows: 8 });
      emitData?.(id, lines(100, 30), false);
      expect(getQueuedCharCount(term)).toBeGreaterThan(0);
      resize.mockClear();
      // Reveal.
      layoutSize = 800;
      await act(async () => {
        r.render(<Harness key="b" shown />);
        requestAnimationFrame(() => setTimeout(() => { setIntersecting(true); fireResize(); }, 0));
      });
      await act(async () => {
        await vi.waitFor(() => expect(term.rows).toBe(8), { timeout: 10_000 });
        for (let i = 0; i < 6; i++) await new Promise<void>((res) => requestAnimationFrame(() => setTimeout(res, 0)));
        await vi.waitFor(() => expect(resize.mock.calls.at(-1)?.slice(1)).toEqual([30, 8]), { timeout: 5_000 });
      });
      expect(term.cols).toBe(30);
      expect(resize.mock.calls.at(-1)?.slice(1)).toEqual([30, 8]);
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
      await writeLive(term, id, lines(200, 20));
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
    } finally { propose.mockRestore(); }
  });
});

describe('useTerminal font size and theme change while covered', { timeout: 60_000 }, () => {
  it('font zoom-in + theme change while covered: reveal applies options, fits, sends, follows', async () => {
    const propose = vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({ cols: 40, rows: 12 });
    const before = useStore.getState().terminalFontSize;
    try {
      layoutSize = 800;
      setDaemonModeActive(true);
      const id = `p-audit-font-${++attempt}`;
      const setShown = await mount(id);
      const term = termRef?.current;
      if (!term) throw new Error('no terminal');
      await writeLive(term, id, lines(0, 100));
      await setShown(false);
      const fitSpy = vi.spyOn(FitAddon.prototype, 'fit');
      await act(async () => { useStore.getState().setTerminalFontSize(before + 4); });
      await act(async () => { useStore.setState({ theme: useStore.getState().theme === 'light' ? 'dark' : 'light' } as never); });
      expect(term.options.fontSize).toBe(before + 4);
      expect(fitSpy).not.toHaveBeenCalled();
      propose.mockReturnValue({ cols: 32, rows: 8 });
      resize.mockClear();
      await setShown(true);
      await act(async () => {
        await vi.waitFor(() => expect(term.rows).toBe(8), { timeout: 10_000 });
        for (let i = 0; i < 4; i++) await new Promise<void>((res) => requestAnimationFrame(() => setTimeout(res, 0)));
      });
      expect(resize.mock.calls.at(-1)?.slice(1)).toEqual([32, 8]);
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
      await writeLive(term, id, lines(200, 20));
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
      fitSpy.mockRestore();
    } finally {
      propose.mockRestore();
      useStore.getState().setTerminalFontSize(before);
    }
  });
});

describe('useTerminal reveal whose observer is told frames late', { timeout: 60_000 }, () => {
  /** Mounted, 100 lines in, hidden, the window shrunk to 8 rows. */
  async function parked(tag: string) {
    const propose = vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({ cols: 40, rows: 12 });
    layoutSize = 800;
    setDaemonModeActive(true);
    const id = `p-late-${tag}-${++attempt}`;
    const setShown = await mount(id);
    const term = termRef?.current;
    if (!term) throw new Error('no terminal');
    await writeLive(term, id, lines(0, 100));
    await setShown(false);
    propose.mockReturnValue({ cols: 40, rows: 8 });
    // As in the frame-order test: the reveal's blink write queues no xterm
    // frame ahead of the reveal's.
    term.options.cursorBlink = true;
    await act(async () => { for (let i = 0; i < 3; i++) await new Promise<void>((r) => requestAnimationFrame(() => r())); });
    return { propose, id, setShown, term };
  }

  /** Reveal; run `frames` frames (each followed by `between`) before the
   *  observer is told, then a few more. */
  async function revealObservedLate(term: Terminal, setShown: (shown: boolean, observerByTest?: boolean) => Promise<void>, frames: number, between?: () => Promise<void>): Promise<void> {
    manualFrames = [];
    await setShown(true, true);
    await act(async () => {
      await vi.waitFor(() => expect(getQueuedCharCount(term)).toBe(0), { timeout: 5_000 });
      await new Promise<void>((r) => term.write('', r));
      for (let i = 0; i < 3; i++) await new Promise<void>((r) => setTimeout(r, 0));
    });
    await act(async () => {
      for (let i = 0; i < frames; i++) {
        runFrame();
        await new Promise<void>((r) => setTimeout(r, 0));
        await between?.();
      }
    });
    // Not fitted while xterm takes the pane for hidden.
    expect(term.rows).toBe(12);
    await act(async () => { setIntersecting(true); });
    await act(async () => {
      for (let i = 0; i < 4; i++) {
        runFrame();
        await new Promise<void>((r) => setTimeout(r, 0));
      }
    });
    manualFrames = null;
    expect(term.rows).toBe(8);
  }

  it('fits held output only once xterm is told, however many frames that takes', async () => {
    const { propose, id, setShown, term } = await parked('catchup');
    try {
      emitData?.(id, lines(100, 30), false);
      expect(getQueuedCharCount(term)).toBeGreaterThan(0);
      await revealObservedLate(term, setShown, 5);
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
      await writeLive(term, id, lines(200, 20));
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
    } finally { propose.mockRestore(); }
  });

  it('follows a focused pane\'s echo written while the observer is late', async () => {
    const { propose, id, setShown, term } = await parked('focused');
    try {
      emitData?.(id, lines(100, 3), false);
      let n = 300;
      await revealObservedLate(term, setShown, 5, async () => {
        // Typing: the echo takes the scheduler's direct path into xterm.
        noteTerminalInput(term);
        emitData?.(id, `echo ${n++}\r\n`, false);
        await new Promise<void>((r) => term.write('', r));
      });
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
      await writeLive(term, id, lines(200, 20));
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
    } finally { propose.mockRestore(); }
  });

  it('fits a pane whose first reveal builds its renderer only once xterm is told', async () => {
    // No WebGL context yet (the first trip after start): the reveal queues
    // a renderer build, whose end used to fit on its own frame.
    webgl.works = false;
    const { propose, id, setShown, term } = await parked('first-build');
    try {
      emitData?.(id, lines(100, 3), false);
      await revealObservedLate(term, setShown, 5);
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
      await writeLive(term, id, lines(200, 20));
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
    } finally { propose.mockRestore(); }
  });
});
