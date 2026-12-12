// @vitest-environment jsdom
//
// A pane that held output while unseen (a background workspace, or one under
// a rail page) and whose container changed size meanwhile must not fit on
// reveal until the held output is parsed: the program wrote those bytes for
// the old width. A backlog above REVEAL_FLUSH_MAX_CHARS drains over several
// frames, so the reveal's one-frame-later fit used to land mid-backlog and the
// rest parsed at the new width. The pane must end on the screen of a control
// that parsed the same bytes at the old width and then fitted.
// Mounts the REAL useTerminal against a real xterm under jsdom.

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { installCanvas2dStub } from '../../../test-utils/canvas2dStub';
import { act, useRef, type MutableRefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import { Terminal as HeadlessTerminal } from '@xterm/headless';
import { createRoot, type Root } from 'react-dom/client';
import { FitAddon } from '@xterm/addon-fit';
import { setDaemonModeActive } from '../../daemon/daemonMode';
import { getQueuedCharCount } from '../../terminal/terminalOutputScheduler';
import { useStore } from '../../stores';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// No WebGL under jsdom: the hook's own fallback (DOM renderer) takes over.
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class { constructor() { throw new Error('no WebGL in jsdom'); } },
}));

const unsub = () => () => undefined;
let emitData: ((ptyId: string, data: string, replay?: boolean) => void) | null = null;
const resize = vi.fn<(id: string, cols: number, rows: number) => Promise<undefined>>(async () => undefined);
// Laid-out size of every element; 0 models a display:none slot.
let layoutSize = 800;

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
  window.matchMedia ??= ((q: string) => ({
    matches: false, media: q, onchange: null,
    addEventListener: () => undefined, removeEventListener: () => undefined,
    addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver ??= class { observe() { /* inert */ } unobserve() { /* inert */ } disconnect() { /* inert */ } } as unknown as typeof ResizeObserver;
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
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  termRef = null;
  resize.mockClear();
  setDaemonModeActive(false);
});

async function mount(ptyId: string): Promise<(shown: boolean) => Promise<void>> {
  const { useTerminal } = await import('../useTerminal');
  function Harness({ shown }: { shown: boolean }) {
    const ref = useRef<HTMLDivElement>(null);
    termRef = useTerminal(ref, { ptyId, isVisible: shown }).terminal;
    return <div ref={ref} />;
  }
  host = document.createElement('div');
  document.body.appendChild(host);
  const r = createRoot(host);
  root = r;
  await act(async () => { r.render(<Harness shown />); });
  await act(async () => { await vi.waitFor(() => expect(termRef?.current?.cols).toBe(40), { timeout: 10_000 }); });
  return async (shown) => {
    layoutSize = shown ? 800 : 0;
    await act(async () => { r.render(<Harness shown={shown} />); });
  };
}

function rows(term: { buffer: { active: { length: number; getLine(i: number): { translateToString(trim: boolean): string } | undefined } } }): string[] {
  const b = term.buffer.active;
  const out: string[] = [];
  for (let i = 0; i < b.length; i++) out.push(b.getLine(i)?.translateToString(true) ?? '');
  return out;
}

describe('useTerminal reveal of a held backlog', { timeout: 60_000 }, () => {
  it('fits only after the held output is parsed, and ends on the control screen', async () => {
    const propose = vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({ cols: 40, rows: 12 });
    try {
      layoutSize = 800;
      setDaemonModeActive(true);
      // A fresh id per run: a CI retry would otherwise adopt the terminal
      // the failed run parked under the same id, at its fitted size.
      const id = `p-backlog-${++attempt}`;
      const setShown = await mount(id);
      const term = termRef?.current;
      if (!term) throw new Error('no terminal');
      await setShown(false);

      // 50-column lines: they wrap at 40 columns, differently at 30.
      const line = (i: number) => `line ${String(i).padStart(5, '0')} `.padEnd(50, 'x');
      let data = '';
      for (let i = 0; i < 6000; i++) data += `${line(i)}\r\n`;
      data += 'END';
      for (let at = 0; at < data.length; at += 4096) emitData?.(id, data.slice(at, at + 4096), false);
      expect(getQueuedCharCount(term)).toBeGreaterThan(256 * 1024);

      // The window changed size while the pane was unseen.
      propose.mockReturnValue({ cols: 30, rows: 10 });
      resize.mockClear();
      const atResize: Array<{ queued: number; parsedAll: boolean }> = [];
      term.onResize(() => {
        atResize.push({ queued: getQueuedCharCount(term), parsedAll: rows(term).some((r) => r.includes('END')) });
      });

      await setShown(true);
      await act(async () => {
        await vi.waitFor(() => expect(term.cols).toBe(30), { timeout: 20_000 });
      });
      // Every resize came after the whole backlog was parsed.
      expect(atResize.length).toBeGreaterThan(0);
      for (const r of atResize) expect(r).toEqual({ queued: 0, parsedAll: true });
      expect(resize).toHaveBeenCalledWith(id, 30, 10);

      // The control: the same bytes parsed at the old width, then the fit.
      const scrollback = useStore.getState().scrollbackLines;
      const control = new HeadlessTerminal({ cols: 40, rows: 12, scrollback, allowProposedApi: true });
      await new Promise<void>((resolve) => control.write(data, resolve));
      control.resize(30, 10);
      expect(rows(term)).toEqual(rows(control));
      expect([term.buffer.active.cursorX, term.buffer.active.cursorY]).toEqual([control.buffer.active.cursorX, control.buffer.active.cursorY]);
      control.dispose();
    } finally {
      propose.mockRestore();
    }
  });
});
