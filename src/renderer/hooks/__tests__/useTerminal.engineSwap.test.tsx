// @vitest-environment jsdom
//
// Labs wongtty switch: a pane whose engine changes (uiSlice.terminalEngine)
// rebuilds its terminal with the other engine while it stays mounted, and keeps
// the session's content: a daemon pane is repainted through pty.resync over the
// live pipe (never a reattach), a local one is carried over by serializing the
// old terminal. Mounts the REAL useTerminal against a real xterm under jsdom;
// "wongtty" is an xterm subclass here, so both engines run in jsdom.

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { installCanvas2dStub } from '../../../test-utils/canvas2dStub';
import { act, useRef, type MutableRefObject } from 'react';
import { Terminal } from '@xterm/xterm';
import { createRoot, type Root } from 'react-dom/client';
import { FitAddon } from '@xterm/addon-fit';
import { setDaemonModeActive } from '../../daemon/daemonMode';
import { useStore } from '../../stores';
import { __resetColdFrames } from '../../terminal/coldFrame';
import { deliberateSleep } from '../../../test-utils/waitFor';
import { xtermKittyFlags } from '../../terminal/kittyKeyboard';
import { addAt } from '../../components/Terminal/scrollbackBookmarks';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class { constructor() { throw new Error('no WebGL in jsdom'); } },
}));

// snapshot: what FakeWongtty's ansiSnapshot does: refuse everything (the
// default), serialize, or refuse unless the modes are left out (scroll margins).
// released: the loader has let go of the module (loadedWongtty() is null).
// built: the size each FakeWongtty was constructed at.
// onLoaded: runs when a mount asks for the module, before it is handed out.
// holds: holdWongtty holds not let go yet.
const fake = vi.hoisted(() => ({ openThrows: false, released: false, holds: 0, onLoaded: null as null | (() => void), snapshot: 'refuse' as 'refuse' | 'ok' | 'margins', built: [] as Array<[number | undefined, number | undefined]> }));
vi.mock('../../terminal/wongtty/load', async () => {
  const xterm = await vi.importActual<typeof import('@xterm/xterm')>('@xterm/xterm');
  const { FitAddon: Fit } = await vi.importActual<typeof import('@xterm/addon-fit')>('@xterm/addon-fit');
  const { SearchAddon } = await vi.importActual<typeof import('@xterm/addon-search')>('@xterm/addon-search');
  const { WebLinksAddon } = await vi.importActual<typeof import('@xterm/addon-web-links')>('@xterm/addon-web-links');
  const { SerializeAddon } = await vi.importActual<typeof import('@xterm/addon-serialize')>('@xterm/addon-serialize');
  class FakeWongtty extends xterm.Terminal {
    constructor(options?: { cols?: number; rows?: number }) {
      super(options);
      fake.built.push([options?.cols, options?.rows]);
    }
    open(parent: HTMLElement) {
      if (fake.openThrows) throw new Error('no WebGL2 context');
      super.open(parent);
    }
    ansiSnapshot(options: { scrollback: number; excludeModes: boolean }) {
      if (fake.snapshot === 'refuse' || (fake.snapshot === 'margins' && !options.excludeModes)) {
        return { ok: false as const, reason: fake.snapshot === 'margins' ? 'margins' : 'test' };
      }
      const addon = new SerializeAddon();
      this.loadAddon(addon);
      const text = addon.serialize({ scrollback: options.scrollback });
      addon.dispose();
      return { ok: true as const, payload: new TextEncoder().encode(text) };
    }
  }
  class ImageAddon { activate() { /* inert */ } dispose() { /* inert */ } }
  const mod = { Terminal: FakeWongtty, FitAddon: Fit, SearchAddon, WebLinksAddon, ImageAddon };
  return {
    preloadWongtty: async () => mod,
    loadedWongtty: () => { fake.onLoaded?.(); return fake.released ? null : mod; },
    wongttyLoadFailure: () => null,
    releaseWongttyWhenIdle: () => undefined,
    holdWongtty: () => {
      fake.holds++;
      let held = true;
      return () => { if (held) { held = false; fake.holds--; } };
    },
    isWongttyTerminal: (t: unknown) => !fake.released && t instanceof FakeWongtty,
    FakeWongtty,
  };
});

const unsub = () => () => undefined;
let emitData: ((ptyId: string, data: string, replay?: boolean) => void) | null = null;
let emitExit: ((ptyId: string, code: number) => void) | null = null;
let emitFlush: ((ptyId: string, recoveredBytes: number) => void) | null = null;
const resync = vi.fn(async () => ({ success: true, mode: 'snapshot' }));
const reconnect = vi.fn(async () => ({ success: true }));
const resize = vi.fn(async () => undefined);

beforeAll(() => {
  installCanvas2dStub();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'linux',
      windowsBuildNumber: null,
      pty: {
        onData: (cb: typeof emitData) => { emitData = cb; return () => undefined; },
        onFlushComplete: (cb: typeof emitFlush) => { emitFlush = cb; return () => undefined; },
        onExit: (cb: typeof emitExit) => { emitExit = cb; return () => undefined; }, onRestarted: unsub,
        resize, reconnect, resync,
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
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 800 });
  (document as unknown as { fonts: unknown }).fonts ??= {
    ready: Promise.resolve(),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let termRef: MutableRefObject<Terminal | null> | null = null;
let containerEl: HTMLDivElement | null = null;
const disposeSpy = vi.spyOn(Terminal.prototype, 'dispose');

beforeEach(() => {
  __resetColdFrames();
  vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({ cols: 40, rows: 6 });
  useStore.setState({ terminalEngine: 'xterm', terminalEngineFailure: null, terminalWongtty: false, terminalBookmarks: {} });
  fake.openThrows = false;
  fake.released = false;
  fake.holds = 0;
  fake.onLoaded = null;
  fake.snapshot = 'refuse';
  fake.built = [];
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  termRef = null;
  vi.mocked(FitAddon.prototype.proposeDimensions).mockRestore();
  resync.mockClear();
  reconnect.mockClear();
  disposeSpy.mockClear();
  setDaemonModeActive(false);
});

const settle = () => act(async () => { await deliberateSleep(60, 'lets xterm parse and the swap settle under act; nothing polled'); });

type UseTerminal = typeof import('../useTerminal').useTerminal;
function Harness({ useTerminal, ptyId, visible }: { useTerminal: UseTerminal; ptyId: string; visible: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  termRef = useTerminal(ref, { ptyId, isVisible: visible }).terminal;
  return <div ref={(el) => { ref.current = el; containerEl = el; }} style={{ width: '100%', height: '100%' }} />;
}

let mountKey = 0;
async function render(ptyId: string, visible = true, opts: { remount?: boolean; before?: () => void } = {}): Promise<void> {
  const { useTerminal } = await import('../useTerminal');
  if (!root) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  }
  if (opts.remount) mountKey++;
  const r = root;
  await act(async () => {
    opts.before?.();
    r.render(<Harness key={mountKey} useTerminal={useTerminal} ptyId={ptyId} visible={visible} />);
  });
  await settle();
}

const setEngine = async (engine: 'xterm' | 'wongtty') => {
  await act(async () => { useStore.setState({ terminalEngine: engine }); });
  await settle();
};

function lines(t: Terminal): string[] {
  const b = t.buffer.active;
  const out: string[] = [];
  for (let i = 0; i < b.length; i++) out.push(b.getLine(i)?.translateToString(true) ?? '');
  return out;
}
const count = (t: Terminal, text: string) => lines(t).filter((l) => l === text).length;
const history = (n: number) => Array.from({ length: n }, (_, i) => `L${i}`).join('\r\n');

/** Holds the next parse barrier written to `terminal` (a local capture waits
 *  on it); the returned function gives what lets it go, once one was held. */
function holdBarrier(terminal: Terminal): () => (() => void) | null {
  const write = terminal.write.bind(terminal);
  let release: (() => void) | null = null;
  let held = false;
  vi.spyOn(terminal, 'write').mockImplementation((data, cb) => {
    if (data === '' && cb && !held) {
      held = true;
      release = () => write(data, cb);
    } else {
      write(data, cb);
    }
  });
  return () => release;
}

async function fakeWongttyClass() {
  return ((await import('../../terminal/wongtty/load')) as unknown as { FakeWongtty: typeof Terminal }).FakeWongtty;
}

describe('useTerminal engine swap (Labs wongtty switch)', { timeout: 60_000 }, () => {
  it('rebuilds a visible daemon pane with the new engine: old one disposed once, resync once, no reattach', async () => {
    const FakeWongtty = await fakeWongttyClass();
    setDaemonModeActive(true);
    await render('p-swap');
    const old = termRef!.current!;
    expect(old).not.toBeInstanceOf(FakeWongtty);
    expect(containerEl!.dataset.terminalEngine).toBe('xterm');
    // The mount's attach waits for its first-resize gate (up to its bound).
    await act(async () => { await vi.waitFor(() => expect(reconnect).toHaveBeenCalled(), { timeout: 2_000 }); });
    const reconnects = reconnect.mock.calls.length;

    await setEngine('wongtty');
    const now = termRef!.current!;
    expect(now).toBeInstanceOf(FakeWongtty);
    expect(now).not.toBe(old);
    expect(containerEl!.dataset.terminalEngine).toBe('wongtty');
    expect(disposeSpy.mock.contexts.filter((c) => c === old)).toHaveLength(1);
    expect(reconnect.mock.calls.length).toBe(reconnects);
    expect(resync).toHaveBeenCalledTimes(1);
    expect(resync.mock.calls[0]).toEqual(['p-swap', expect.anything()] as never);
    // Built at the old terminal's grid, so the first fit changes nothing and
    // the pty sees no resize (R10).
    expect(fake.built).toEqual([[old.cols, old.rows]]);
    expect([now.cols, now.rows]).toEqual([old.cols, old.rows]);
  });

  it('carries the content: buffer, scroll offset, bookmarks, kitty flags and focus; no byte twice (R7, R8)', async () => {
    setDaemonModeActive(true);
    await render('p-carry');
    const old = termRef!.current!;
    await act(async () => {
      emitData!('p-carry', `${history(30)}\r\n\x1b[>5u`, false);
    });
    await settle();
    old.scrollToLine(old.buffer.active.baseY - 5);
    old.scrollToLine(old.buffer.active.viewportY); // the top row is "L<n>"
    expect(addAt(old, 'p-carry', useStore)).toBe('added');
    const markedRow = old.buffer.active.getLine(old.buffer.active.viewportY)!.translateToString(true);
    expect(xtermKittyFlags(old)).toBe(5);
    old.focus();

    await setEngine('wongtty');
    const now = termRef!.current!;
    expect(resync).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(now.textarea);
    // Held while the resync is in flight: live bytes from before the marker
    // (also inside the snapshot), the snapshot itself (RIS first, as the
    // daemon sends it), then a live byte after the marker.
    await act(async () => {
      emitData!('p-carry', 'A\r\n', false);
      emitData!('p-carry', `\x1bc${history(30)}\r\nA\r\n`, true);
      emitFlush!('p-carry', 200);
      emitData!('p-carry', 'B', false);
    });
    await settle();
    expect(count(now, 'A')).toBe(1);
    expect(count(now, 'L0')).toBe(1);
    expect(lines(now)).toContain('B');
    const b = now.buffer.active;
    expect(b.baseY - b.viewportY).toBe(5);
    expect(xtermKittyFlags(now)).toBe(5);
    const ids = useStore.getState().terminalBookmarks['p-carry'] ?? [];
    expect(ids).toHaveLength(1);
    // Back on the line it marked, whatever the new output moved.
    const marker = now.markers.find((m) => m.id === ids[0]);
    expect(marker && now.buffer.active.getLine(marker.line)?.translateToString(true)).toBe(markedRow);
  });

  it('a hidden pane is marked dirty, not resynced, until it is shown', async () => {
    const FakeWongtty = await fakeWongttyClass();
    setDaemonModeActive(true);
    await render('p-hidden', false);
    await setEngine('wongtty');
    expect(termRef!.current).toBeInstanceOf(FakeWongtty);
    expect(resync).not.toHaveBeenCalled();
    await render('p-hidden', true);
    expect(resync).toHaveBeenCalledTimes(1);
  });

  it('a swap while a reveal is still catching up on held output leaves the pane fitting afterwards', async () => {
    setDaemonModeActive(true);
    await render('p-catchup', false);
    const old = termRef!.current!;
    // A held backlog past REVEAL_FLUSH_MAX_CHARS drains over frames on reveal.
    await act(async () => {
      for (let i = 0; i < 80; i++) emitData!('p-catchup', `${'x'.repeat(4000)}\r\n`, false);
    });
    // Keep the catch-up's parse barrier pending until after the swap.
    const releaseOf = holdBarrier(old);
    await render('p-catchup', true);
    await setEngine('wongtty');
    expect(termRef!.current).not.toBe(old);
    await act(async () => { releaseOf()?.(); await deliberateSleep(3_200, 'the catch-up\'s bounded barrier on the disposed terminal ends'); });
    // Fits run again: a font change refits the new terminal to the new size.
    vi.mocked(FitAddon.prototype.proposeDimensions).mockReturnValue({ cols: 30, rows: 5 });
    await act(async () => { useStore.setState({ terminalFontSize: (useStore.getState().terminalFontSize || 13) + 1 }); });
    await settle();
    expect(termRef!.current!.cols).toBe(30);
  });

  it('a local pane (no daemon) is carried by serializing the old terminal; bytes during the swap land once (R12)', async () => {
    const FakeWongtty = await fakeWongttyClass();
    setDaemonModeActive(false);
    await render('p-local');
    await act(async () => { emitData!('p-local', `${history(10)}\r\nBEFORE\r\n`, false); });
    await settle();
    await act(async () => {
      useStore.setState({ terminalEngine: 'wongtty' });
      // After the capture began, before the new terminal is mounted.
      emitData!('p-local', 'DURING\r\n', false);
    });
    await settle();
    const now = termRef!.current!;
    expect(now).toBeInstanceOf(FakeWongtty);
    await act(async () => { emitData!('p-local', 'AFTER\r\n', false); });
    await settle();
    expect(resync).not.toHaveBeenCalled();
    for (const text of ['L0', 'L9', 'BEFORE', 'DURING', 'AFTER']) expect(count(now, text)).toBe(1);
  });

  it('a local pane switched back to xterm.js keeps its content when wongtty refuses a full snapshot', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    setDaemonModeActive(false);
    for (const mode of ['margins', 'refuse'] as const) {
      useStore.setState({ terminalEngine: 'wongtty' });
      fake.snapshot = mode;
      const ptyId = `p-local-off-${mode}`;
      await render(ptyId, true, { remount: true });
      await act(async () => { emitData!(ptyId, `${history(10)}\r\n\x1b[31mRED\x1b[0m\r\nBEFORE\x1b[?2004h\r\n`, false); });
      await settle();
      await setEngine('xterm');
      await settle(); // the capture waits on a parse barrier before the swap
      const now = termRef!.current!;
      expect(now).not.toBeInstanceOf(await fakeWongttyClass());
      for (const text of ['L0', 'L9', 'RED', 'BEFORE']) expect(count(now, text)).toBe(1);
      // Colours come with the screen only when wongtty paints it (margins);
      // the modes come back either way.
      const red = lines(now).indexOf('RED');
      expect(now.buffer.active.getLine(red)!.getCell(0)!.isFgDefault()).toBe(mode !== 'margins');
      expect(now.modes.bracketedPasteMode).toBe(true);
    }
    vi.mocked(console.warn).mockRestore();
  });

  it('a local pane flipped off and on again while its capture waits loses no byte', async () => {
    setDaemonModeActive(false);
    await render('p-local-flip');
    await act(async () => { emitData!('p-local-flip', `${history(10)}\r\nBEFORE\r\n`, false); });
    await settle();
    await act(async () => { useStore.setState({ terminalEngine: 'wongtty' }); });
    await act(async () => {
      emitData!('p-local-flip', 'D1\r\n', false);
      useStore.setState({ terminalEngine: 'xterm' });
    });
    await act(async () => {
      useStore.setState({ terminalEngine: 'wongtty' });
      emitData!('p-local-flip', 'D2\r\n', false);
    });
    await settle();
    await settle();
    const now = termRef!.current!;
    expect(now).toBeInstanceOf(await fakeWongttyClass());
    await act(async () => { emitData!('p-local-flip', 'AFTER\r\n', false); });
    await settle();
    for (const text of ['L0', 'BEFORE', 'D1', 'D2', 'AFTER']) expect(count(now, text)).toBe(1);
  });

  it('a daemon pane whose swap repaint fails keeps the old terminal\'s content and stays dirty', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    setDaemonModeActive(true);
    await render('p-gone');
    await act(async () => { emitData!('p-gone', `${history(30)}\r\nLAST\r\n`, false); });
    await settle();
    resync.mockResolvedValueOnce({ success: false, code: 'session-gone', transient: false } as never);
    await setEngine('wongtty');
    const now = termRef!.current!;
    for (const text of ['L0', 'L29', 'LAST']) expect(count(now, text)).toBe(1);
    const { isTerminalDirty } = await import('../../terminal/terminalOutputScheduler');
    expect(isTerminalDirty(now)).toBe(true);
    vi.mocked(console.warn).mockRestore();
  });

  it('a hidden pane switched on and off again before it is shown keeps its bookmarks and scroll offset', async () => {
    setDaemonModeActive(true);
    await render('p-twice');
    const old = termRef!.current!;
    await act(async () => { emitData!('p-twice', history(30), false); });
    await settle();
    old.scrollToLine(old.buffer.active.baseY - 5);
    expect(addAt(old, 'p-twice', useStore)).toBe('added');
    const markedRow = old.buffer.active.getLine(old.buffer.active.viewportY)!.translateToString(true);
    await render('p-twice', false);
    await setEngine('wongtty');
    await setEngine('xterm');
    expect(resync).not.toHaveBeenCalled();
    await render('p-twice', true);
    expect(resync).toHaveBeenCalledTimes(1);
    const now = termRef!.current!;
    await act(async () => {
      emitData!('p-twice', `\x1bc${history(30)}`, true);
      emitFlush!('p-twice', 200);
    });
    await settle();
    expect(now.buffer.active.baseY - now.buffer.active.viewportY).toBe(5);
    const ids = useStore.getState().terminalBookmarks['p-twice'] ?? [];
    expect(ids).toHaveLength(1);
    const marker = now.markers.find((m) => m.id === ids[0]);
    expect(marker && now.buffer.active.getLine(marker.line)?.translateToString(true)).toBe(markedRow);
  });

  it('a raw replay that pushes the program\'s kitty flags leaves them pushed once', async () => {
    setDaemonModeActive(true);
    await render('p-raw');
    const old = termRef!.current!;
    await act(async () => { emitData!('p-raw', 'x\x1b[>5u', false); });
    await settle();
    expect(xtermKittyFlags(old)).toBe(5);
    resync.mockResolvedValueOnce({ success: true, mode: 'raw' } as never);
    await setEngine('wongtty');
    const now = termRef!.current!;
    await act(async () => {
      emitData!('p-raw', '\x1bcx\x1b[>5u', true);
      emitFlush!('p-raw', 20);
    });
    await settle();
    expect(xtermKittyFlags(now)).toBe(5);
    // The program's one pop on exit leaves no flags behind.
    await act(async () => { emitData!('p-raw', '\x1b[<u', false); });
    await settle();
    expect(xtermKittyFlags(now)).toBe(0);
  });

  it('a local capture that the switch flipped back past keeps the pane on its engine, even with wongtty let go', async () => {
    const pushToast = vi.spyOn(useStore.getState(), 'pushToast');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    setDaemonModeActive(false);
    await render('p-rel');
    const old = termRef!.current!;
    await act(async () => { emitData!('p-rel', `${history(10)}\r\nBEFORE\r\n`, false); });
    await settle();
    // The capture's parse barrier is held while the switch goes off; no
    // wongtty terminal exists yet, so the loader lets the module go.
    const write = old.write.bind(old);
    let barrier: (() => void) | null = null;
    vi.spyOn(old, 'write').mockImplementation((data, cb) => {
      if (data === '' && cb) barrier = () => write(data, cb);
      else write(data, cb);
    });
    await act(async () => { useStore.setState({ terminalEngine: 'wongtty' }); });
    await settle();
    expect(barrier).not.toBeNull();
    await act(async () => {
      emitData!('p-rel', 'D1\r\n', false);
      useStore.setState({ terminalEngine: 'xterm' });
      fake.released = true;
    });
    await act(async () => { barrier!(); });
    await settle();
    expect(useStore.getState().terminalEngineFailure).toBeNull();
    expect(pushToast).not.toHaveBeenCalled();
    expect(termRef!.current).toBe(old);
    expect(containerEl!.dataset.terminalEngine).toBe('xterm');
    await act(async () => { emitData!('p-rel', 'AFTER\r\n', false); });
    await settle();
    for (const text of ['L0', 'BEFORE', 'D1', 'AFTER']) expect(count(old, text)).toBe(1);
    vi.mocked(console.warn).mockRestore();
  });

  it('a swap whose module was let go on its way mounts xterm.js, with no failure', async () => {
    const pushToast = vi.spyOn(useStore.getState(), 'pushToast');
    setDaemonModeActive(true);
    await render('p-gone-mod');
    // The switch goes off, and the loader lets the module go, between the
    // swap toward wongtty and its mount.
    fake.onLoaded = () => {
      fake.onLoaded = null;
      fake.released = true;
      useStore.setState({ terminalEngine: 'xterm' });
    };
    await setEngine('wongtty');
    await settle();
    await settle();
    expect(useStore.getState().terminalEngineFailure).toBeNull();
    expect(pushToast).not.toHaveBeenCalled();
    expect(termRef!.current).not.toBeNull();
    expect(containerEl!.dataset.terminalEngine).toBe('xterm');
  });

  it('a local swap cut inside an escape sequence finishes it in the new terminal, both ways', async () => {
    setDaemonModeActive(false);
    for (const on of [true, false]) {
      // The Labs switch drives the engine (engine controller), as in the app.
      useStore.setState({ terminalWongtty: !on, terminalEngine: on ? 'xterm' : 'wongtty' });
      const ptyId = `p-esc-${on ? 'on' : 'off'}`;
      await render(ptyId, true, { remount: true });
      const old = termRef!.current!;
      expect(old instanceof (await fakeWongttyClass())).toBe(!on);
      if (!on) {
        await act(async () => { emitData!(ptyId, '\x1b[>1u', false); });
        await settle();
      }
      // The capture's parse barrier is held, so the rest of the sequence
      // arrives while the capture holds the output.
      const write = old.write.bind(old);
      let barrier: (() => void) | null = null;
      vi.spyOn(old, 'write').mockImplementation((data, cb) => {
        if (data === '' && cb) barrier = () => write(data, cb);
        else write(data, cb);
      });
      await act(async () => {
        useStore.setState({ terminalWongtty: on });
        emitData!(ptyId, 'x\r\nabc\x1b[3', false);
      });
      await settle();
      expect(barrier).not.toBeNull();
      await act(async () => { emitData!(ptyId, '1mred\x1b[0m\r\n', false); });
      await act(async () => { barrier!(); });
      await settle();
      await settle();
      const now = termRef!.current!;
      expect(now instanceof (await fakeWongttyClass())).toBe(on);
      expect(lines(now)).toContain('abcred');
      const row = lines(now).indexOf('abcred');
      expect(now.buffer.active.getLine(row)!.getCell(3)!.getFgColor()).toBe(1);
      if (!on) expect(xtermKittyFlags(now)).toBe(1);
    }
  });

  it('a local capture holds the wongtty module until it is done, completed or dropped', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    setDaemonModeActive(false);
    for (const dropped of [false, true]) {
      useStore.setState({ terminalWongtty: false, terminalEngine: 'xterm' });
      await render(`p-hold-${dropped}`, true, { remount: true });
      const old = termRef!.current!;
      const barrier = holdBarrier(old);
      await act(async () => { useStore.setState({ terminalWongtty: true }); });
      await settle();
      expect(barrier()).not.toBeNull();
      expect(fake.holds).toBe(1);
      if (dropped) {
        await act(async () => { useStore.setState({ terminalWongtty: false }); });
        await settle();
      }
      await act(async () => { barrier()!(); });
      await settle();
      expect(fake.holds).toBe(0);
      expect(termRef!.current === old).toBe(dropped);
    }
    vi.mocked(console.warn).mockRestore();
  });

  it('an exit while a local capture holds the output lands behind that output, completed or dropped', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    setDaemonModeActive(false);
    for (const dropped of [false, true]) {
      useStore.setState({ terminalWongtty: false, terminalEngine: 'xterm' });
      const ptyId = `p-exit-${dropped}`;
      await render(ptyId, true, { remount: true });
      const barrier = holdBarrier(termRef!.current!);
      await act(async () => { emitData!(ptyId, 'L0\r\n', false); });
      await act(async () => { useStore.setState({ terminalWongtty: true }); });
      await settle();
      expect(barrier()).not.toBeNull();
      await act(async () => {
        emitData!(ptyId, 'LAST\r\n', false);
        emitExit!(ptyId, 0);
        if (dropped) useStore.setState({ terminalWongtty: false });
      });
      await settle();
      await act(async () => { barrier()!(); });
      await settle();
      await settle();
      const shown = lines(termRef!.current!).filter(Boolean);
      expect(shown).toEqual(['L0', 'LAST', '[Process exited with code 0]']);
    }
    vi.mocked(console.warn).mockRestore();
  });

  it('a local swap or a dropped capture finishes a sequence the resting-cursor guard held back', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    setDaemonModeActive(false);
    for (const dropped of [false, true]) {
      useStore.setState({ terminalWongtty: false, terminalEngine: 'xterm' });
      const ptyId = `p-held-${dropped}`;
      await render(ptyId, true, { remount: true });
      const old = termRef!.current!;
      const barrier = holdBarrier(old);
      // A synchronized-output frame whose read ends inside a CSI: the guard
      // holds `ESC [3` back for the next chunk.
      await act(async () => {
        useStore.setState({ terminalWongtty: true });
        emitData!(ptyId, '\x1b[?2026hX\x1b[?2026l\r\nabc\x1b[3', false);
      });
      await settle();
      expect(barrier()).not.toBeNull();
      await act(async () => {
        emitData!(ptyId, '1mred\x1b[0m\r\n', false);
        if (dropped) useStore.setState({ terminalWongtty: false });
      });
      await settle();
      await act(async () => { barrier()!(); });
      await settle();
      await settle();
      const now = termRef!.current!;
      expect(now === old).toBe(dropped);
      const row = lines(now).indexOf('abcred');
      expect(row).toBeGreaterThanOrEqual(0);
      expect(now.buffer.active.getLine(row)!.getCell(3)!.getFgColor()).toBe(1);
    }
    vi.mocked(console.warn).mockRestore();
  });

  it('output that arrives after a cut capture resolved, before the new terminal mounts, still reaches it', async () => {
    setDaemonModeActive(false);
    await render('p-late', true, { remount: true });
    const barrier = holdBarrier(termRef!.current!);
    await act(async () => {
      useStore.setState({ terminalWongtty: true });
      emitData!('p-late', 'x\r\nabc\x1b[3', false);
    });
    await settle();
    expect(barrier()).not.toBeNull();
    // Inside one act the capture resolves, and React mounts the new terminal
    // only once the act ends: the output in between goes to the held tail.
    await act(async () => {
      barrier()!();
      await deliberateSleep(60, 'lets the capture resolve before the new terminal mounts');
      emitData!('p-late', '1mred\x1b[0m\r\nLATE\r\n', false);
    });
    await settle();
    const now = termRef!.current!;
    expect(now).toBeInstanceOf(await fakeWongttyClass());
    expect(count(now, 'abcred')).toBe(1);
    expect(count(now, 'LATE')).toBe(1);
  });

  it('a capture after a dropped one still finishes the sequence the stream stopped inside', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    setDaemonModeActive(false);
    await render('p-again', true, { remount: true });
    const old = termRef!.current!;
    const barrier = holdBarrier(old);
    await act(async () => {
      useStore.setState({ terminalWongtty: true });
      emitData!('p-again', 'x\r\nabc\x1b[3', false);
    });
    await settle();
    expect(barrier()).not.toBeNull();
    await act(async () => { useStore.setState({ terminalWongtty: false }); });
    await settle();
    await act(async () => { barrier()!(); });
    await settle();
    expect(termRef!.current).toBe(old);
    // On again with no output between: the second capture takes the same cut.
    await act(async () => { useStore.setState({ terminalWongtty: true }); });
    await settle();
    await settle();
    const now = termRef!.current!;
    expect(now).toBeInstanceOf(await fakeWongttyClass());
    await act(async () => { emitData!('p-again', '1mred\x1b[0m\r\n', false); });
    await settle();
    const row = lines(now).indexOf('abcred');
    expect(row).toBeGreaterThanOrEqual(0);
    expect(now.buffer.active.getLine(row)!.getCell(3)!.getFgColor()).toBe(1);
    vi.mocked(console.warn).mockRestore();
  });

  it('a local pane with the switch never turned on scans none of its output for a swap', async () => {
    const { IncompleteEscapeSplitter } = await import('../../../shared/incompleteEscape');
    const push = vi.spyOn(IncompleteEscapeSplitter.prototype, 'push');
    setDaemonModeActive(false);
    await render('p-off-scan');
    await act(async () => { emitData!('p-off-scan', 'abc\x1b[3', false); emitData!('p-off-scan', '1mred\r\n', false); });
    await settle();
    expect(count(termRef!.current!, 'abcred')).toBe(1);
    // The swap's scanner is the one bounded at 64 KiB; other users of the class are not counted.
    const swapScans = push.mock.contexts.filter((c) => (c as unknown as { maxHeld: number }).maxHeld === 64 * 1024);
    expect(swapScans).toHaveLength(0);
    push.mockRestore();
  });

  it('a swap that waited for a composition runs after the composed text is sent, not inside compositionend', async () => {
    setDaemonModeActive(true);
    await render('p-ime');
    const old = termRef!.current!;
    containerEl!.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    await setEngine('wongtty');
    expect(termRef!.current).toBe(old);
    // xterm.js sends the committed text from a timer its own compositionend
    // listener arms; the swap must not dispose it before that timer.
    let sent = false;
    old.onData(() => { sent = true; });
    containerEl!.addEventListener('compositionend', () => { setTimeout(() => old.input('한', true), 0); }, { once: true, capture: true });
    containerEl!.dispatchEvent(new Event('compositionend', { bubbles: true }));
    await Promise.resolve();
    expect(disposeSpy.mock.contexts.filter((c) => c === old)).toHaveLength(0);
    await settle();
    expect(sent).toBe(true);
    expect(termRef!.current).toBeInstanceOf(await fakeWongttyClass());
  });

  it('a parked terminal of the other engine is disposed, not adopted (R6)', async () => {
    const FakeWongtty = await fakeWongttyClass();
    setDaemonModeActive(true);
    await render('p-park');
    const old = termRef!.current!;
    // A restructure (the pane remounts in one commit) in the same commit as the flip.
    await render('p-park', true, { remount: true, before: () => useStore.setState({ terminalEngine: 'wongtty' }) });
    const now = termRef!.current!;
    expect(now).toBeInstanceOf(FakeWongtty);
    expect(disposeSpy.mock.contexts.filter((c) => c === old)).toHaveLength(1);
  });

  it('a wongtty pane that cannot open sends every pane back to xterm.js, reported once (R13)', async () => {
    const FakeWongtty = await fakeWongttyClass();
    const pushToast = vi.spyOn(useStore.getState(), 'pushToast');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    setDaemonModeActive(true);
    await render('p-broken');
    fake.openThrows = true;
    await setEngine('wongtty');
    await settle();
    expect(useStore.getState().terminalEngine).toBe('xterm');
    expect(useStore.getState().terminalEngineFailure).toEqual({ message: 'no WebGL2 context' });
    expect(termRef!.current).not.toBeNull();
    expect(termRef!.current).not.toBeInstanceOf(FakeWongtty);
    expect(containerEl!.dataset.terminalEngine).toBe('xterm');
    expect(pushToast).toHaveBeenCalledTimes(1);
    vi.mocked(console.warn).mockRestore();
  });
});
