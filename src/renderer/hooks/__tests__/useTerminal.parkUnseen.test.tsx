// @vitest-environment jsdom
//
// A pane nobody sees (background workspace or tab, or under a rail page) has
// no cursor blink: the blink timer redraws the cursor row every 600 ms for a
// screen that is not there. The blink comes back when the pane is shown. A
// rail page over the pane leaves the daemon's viewer report as it was
// (deskVisible), so a phone is not handed the PTY size on every Fleet visit.
// Mounts the REAL useTerminal against a real xterm under jsdom.

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { installCanvas2dStub } from '../../../test-utils/canvas2dStub';
import { act, useRef, type MutableRefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import { createRoot, type Root } from 'react-dom/client';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// No WebGL under jsdom: the hook's own fallback (DOM renderer) takes over.
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class { constructor() { throw new Error('no WebGL in jsdom'); } },
}));

const resize = vi.fn<(id: string, cols: number, rows: number) => Promise<undefined>>(async () => undefined);
const setViewerVisibility = vi.fn();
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
        resize,
        reconnect: vi.fn(async () => ({ success: true })),
        setViewerVisibility,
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
  window.matchMedia ??= ((q: string) => ({
    matches: false, media: q, onchange: null,
    addEventListener: () => undefined, removeEventListener: () => undefined,
    addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver ??= class { observe() { /* inert */ } unobserve() { /* inert */ } disconnect() { /* inert */ } } as unknown as typeof ResizeObserver;
  // Zero size, as a hidden or covered (display:none) slot measures.
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 0 });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 0 });
  (document as unknown as { fonts: unknown }).fonts ??= {
    ready: Promise.resolve(),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let termRef: MutableRefObject<Terminal | null> | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  termRef = null;
  resize.mockClear();
  setViewerVisibility.mockClear();
});

type Props = { isVisible: boolean; deskVisible?: boolean };

async function mount(ptyId: string, props: Props): Promise<(next: Props) => Promise<void>> {
  const { useTerminal } = await import('../useTerminal');
  function Harness(p: Props) {
    const ref = useRef<HTMLDivElement>(null);
    termRef = useTerminal(ref, { ptyId, ...p }).terminal;
    return <div ref={ref} />;
  }
  host = document.createElement('div');
  document.body.appendChild(host);
  const r = createRoot(host);
  root = r;
  await act(async () => { r.render(<Harness {...props} />); });
  await act(async () => { await vi.waitFor(() => expect(termRef?.current).toBeTruthy(), { timeout: 10_000 }); });
  return async (next) => { await act(async () => { r.render(<Harness {...next} />); }); };
}

const blink = () => termRef?.current?.options.cursorBlink;
const lastReport = (ptyId: string) => setViewerVisibility.mock.calls.filter(([id]) => id === ptyId).at(-1)?.[1];

// The first case pays for importing the whole hook under jsdom.
describe('useTerminal on a pane nobody sees', { timeout: 60_000 }, () => {
  it('turns the cursor blink off while unseen and back on when shown', async () => {
    const render = await mount('p-blink', { isVisible: true });
    expect(blink()).toBe(true);
    await render({ isVisible: false });
    expect(blink()).toBe(false);
    await render({ isVisible: true });
    expect(blink()).toBe(true);
  });

  it('a pane mounted unseen starts without a blink and gets it on its first reveal', async () => {
    const render = await mount('p-cold', { isVisible: false });
    expect(blink()).toBe(false);
    await render({ isVisible: true });
    expect(blink()).toBe(true);
  });

  it('a rail page over the pane parks it but keeps the viewer report, and sends no resize', async () => {
    const render = await mount('p-covered', { isVisible: true, deskVisible: true });
    expect(lastReport('p-covered')).toBe(true);
    resize.mockClear();
    setViewerVisibility.mockClear();
    await render({ isVisible: false, deskVisible: true });
    expect(blink()).toBe(false);
    // Nothing new to report: the desk still owns the pane's size.
    expect(setViewerVisibility.mock.calls.filter(([id]) => id === 'p-covered')).toEqual([]);
    await render({ isVisible: true, deskVisible: true });
    expect(blink()).toBe(true);
    expect(setViewerVisibility.mock.calls.filter(([id]) => id === 'p-covered')).toEqual([]);
    expect(resize.mock.calls.filter(([id]) => id === 'p-covered')).toEqual([]);
  });

  it('a background workspace still reports nobody looking', async () => {
    const render = await mount('p-bg', { isVisible: true });
    await render({ isVisible: false });
    expect(lastReport('p-bg')).toBe(false);
  });
});
