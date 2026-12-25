// @vitest-environment jsdom
//
// RemoteMirrorTerminal contract (Task 7): the remote's meta event is the sole
// driver of terminal geometry (reset + resize + repaint the decoded
// snapshot), data events append, and unmount tears down cleanly (unsubscribe
// + paneDetach). Real @xterm/xterm needs canvas/DOM APIs jsdom doesn't
// faithfully provide (same constraint documented in
// hooks/__tests__/useTerminal.osc52.test.ts), so this mocks '@xterm/xterm'
// with a minimal spy Terminal — the wiring under test is this component's
// own event handling, not xterm's rendering internals.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import RemoteMirrorTerminal from '../RemoteMirrorTerminal';
import { useStore } from '../../../stores';
import { getLeafPanes } from '../../../../shared/paneUtils';
import { holdFits, releaseFits } from '../../../utils/layoutTransitionGate';

// One shared log so "before open()" is an assertion about the same clock.
// Two independent counters would compare cleanly and prove nothing.
const setupLog = vi.hoisted(() => [] as string[]);
const widthModelMock = vi.hoisted(() => vi.fn());
vi.mock('../../../../shared/terminalUnicode', () => ({
  applyUnicodeWidthModel: (t: unknown) => {
    setupLog.push('width-model');
    widthModelMock(t);
  },
}));

class FakeTerminal {
  /** What the component asked for at construction. */
  ctorOptions: Record<string, unknown> = {};
  /** Live options bag, like xterm's — the runtime settings effect writes here. */
  options: Record<string, unknown> = {};
  written: unknown[] = [];
  resized: Array<{ cols: number; rows: number }> = [];
  resetCalls = 0;
  disposed = false;
  /** xterm's user-input signal (`coreService.onUserInput`), which fires just
   *  before the `onData` of anything the user produced — the gate keys on it. */
  userInputListeners: Array<() => void> = [];
  _core = {
    coreService: {
      onUserInput: (listener: () => void) => {
        this.userInputListeners.push(listener);
        return { dispose: vi.fn() };
      },
    },
  };
  /** User input: the signal, then `onData` — what xterm does for a key. */
  onDataHandler: ((data: string) => void) | null = null;
  rawDataHandler: ((data: string) => void) | null = null;
  /** An answer xterm gives by itself to a query in the output: `onData` alone. */
  reply(data: string): void { this.rawDataHandler?.(data); }

  open(): void {
    // Ordering only — the fake never touches the DOM container.
    setupLog.push('open');
  }
  reset(): void { this.resetCalls++; }
  /** xterm's own grid, as `term.cols`/`term.rows` report it. */
  cols = 80;
  rows = 24;
  /** Left undefined unless a test lays the terminal out — `runFit` returns
   *  early without an `.xterm-screen`, which is every other test's world. */
  element: HTMLElement | undefined = undefined;
  resize(cols: number, rows: number): void {
    this.resized.push({ cols, rows });
    this.cols = cols;
    this.rows = rows;
  }
  /**
   * xterm's `write(data, callback)` — the callback fires once the parser has
   * consumed the chunk, which is the seam the repaint gate hangs off. The fake
   * holds it so a test can drive "during the write" and "after the write"
   * separately, and `flushWrites()` is the "after".
   */
  pendingWriteCallbacks: Array<() => void> = [];
  /** Set to make write() throw the way xterm's WriteBuffer does past its
   *  discard watermark — BEFORE the callback is ever queued. */
  writeThrows = false;
  write(data: unknown, cb?: () => void): void {
    if (this.writeThrows) throw new Error('write buffer full');
    this.written.push(data);
    if (cb) this.pendingWriteCallbacks.push(cb);
  }
  flushWrites(): void {
    const cbs = this.pendingWriteCallbacks;
    this.pendingWriteCallbacks = [];
    cbs.forEach((cb) => cb());
  }
  onData(cb: (data: string) => void): { dispose: () => void } {
    this.rawDataHandler = cb;
    this.onDataHandler = (data) => {
      this.userInputListeners.forEach((listener) => listener());
      cb(data);
    };
    return { dispose: vi.fn() };
  }

  /** Selection + key plumbing the #895 editing conveniences hang off. Set
   *  `selection` to stand in for a user drag, then drive `keyHandler`. */
  selection = '';
  selectionHandler: (() => void) | null = null;
  keyHandler: ((e: KeyboardEvent) => boolean) | null = null;
  clearSelectionCalls = 0;
  onSelectionChange(cb: () => void): { dispose: () => void } {
    this.selectionHandler = cb;
    return { dispose: vi.fn() };
  }
  /** #1086/#1091 — RemoteMirrorTerminal always wires this in its mount
   *  effect now, whether or not a test passes onTitleChange. */
  titleHandler: ((title: string) => void) | null = null;
  onTitleChange(cb: (title: string) => void): { dispose: () => void } {
    this.titleHandler = cb;
    return { dispose: vi.fn() };
  }
  getSelection(): string { return this.selection; }
  hasSelection(): boolean { return this.selection.length > 0; }
  clearSelection(): void { this.clearSelectionCalls++; this.selection = ''; }
  attachCustomKeyEventHandler(cb: (e: KeyboardEvent) => boolean): void { this.keyHandler = cb; }

  /** xterm's OSC registry — the fake keeps the handlers so a test can play
   *  the remote app emitting a sequence. */
  oscHandlers = new Map<number, (data: string) => boolean>();
  /** Read by the Alt+click guard on every mousedown in the mirror. */
  modes = { mouseTrackingMode: 'none' };
  parser = {
    registerOscHandler: (ident: number, cb: (data: string) => boolean) => {
      this.oscHandlers.set(ident, cb);
      return { dispose: () => { this.oscHandlers.delete(ident); } };
    },
    /** DECSET / DECRST hooks of the #1792 prompt-mode guard. */
    csiHandlers: [] as { id: { prefix?: string; final: string } }[],
    registerCsiHandler(id: { prefix?: string; final: string }) {
      this.csiHandlers.push({ id });
      return { dispose: () => { /* no-op */ } };
    },
  };

  dispose(): void { this.disposed = true; }
}

const termInstances: FakeTerminal[] = [];

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    constructor(opts: Record<string, unknown>) {
      const t = new FakeTerminal();
      t.ctorOptions = { ...opts };
      t.options = { ...opts };
      termInstances.push(t);
      return t as unknown as this;
    }
  },
}));

type Handler = (e: Record<string, unknown>) => void;

function render(ui: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(ui));
  return {
    container,
    rerender: (next: React.ReactElement) => act(() => root.render(next)),
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

describe('RemoteMirrorTerminal', () => {
  let metaHandlers: Handler[];
  let resizeHandlers: Handler[];
  let dataHandlers: Handler[];
  let exitHandlers: Handler[];
  let errorHandlers: Handler[];
  let paneDetach: ReturnType<typeof vi.fn>;
  let paneWrite: ReturnType<typeof vi.fn>;
  let paneResize: ReturnType<typeof vi.fn>;
  let clipboardWrite: ReturnType<typeof vi.fn>;
  let clipboardRead: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setupLog.length = 0;
    termInstances.length = 0;
    metaHandlers = [];
    resizeHandlers = [];
    dataHandlers = [];
    exitHandlers = [];
    errorHandlers = [];
    paneDetach = vi.fn(() => Promise.resolve());
    paneWrite = vi.fn();
    paneResize = vi.fn(() => Promise.resolve({ ok: true }));

    (window as unknown as { electronAPI: unknown }).electronAPI = {
      remote: {
        onPaneMeta: (cb: Handler) => {
          metaHandlers.push(cb);
          return () => { metaHandlers = metaHandlers.filter((h) => h !== cb); };
        },
        onPaneResize: (cb: Handler) => {
          resizeHandlers.push(cb);
          return () => { resizeHandlers = resizeHandlers.filter((h) => h !== cb); };
        },
        onPaneData: (cb: Handler) => {
          dataHandlers.push(cb);
          return () => { dataHandlers = dataHandlers.filter((h) => h !== cb); };
        },
        onPaneExit: (cb: Handler) => {
          exitHandlers.push(cb);
          return () => { exitHandlers = exitHandlers.filter((h) => h !== cb); };
        },
        onPaneError: (cb: Handler) => {
          errorHandlers.push(cb);
          return () => { errorHandlers = errorHandlers.filter((h) => h !== cb); };
        },
        paneDetach,
        paneWrite,
        paneResize,
      },
    };

    clipboardWrite = vi.fn(() => Promise.resolve());
    clipboardRead = vi.fn(() => Promise.resolve(''));
    (window as unknown as { clipboardAPI: unknown }).clipboardAPI = {
      writeText: clipboardWrite,
      readText: clipboardRead,
    };
  });

  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    delete (window as unknown as { clipboardAPI?: unknown }).clipboardAPI;
  });

  it('meta event resets, resizes, and repaints the decoded snapshot', () => {
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
    const term = termInstances[0];
    expect(term).toBeDefined();

    act(() => {
      metaHandlers.forEach((h) => h({ attachId: 'a1', cols: 80, rows: 24, snapshotB64: btoa('hello') }));
    });

    expect(term.resetCalls).toBe(1);
    expect(term.resized).toEqual([{ cols: 80, rows: 24 }]);
    expect(term.written).toHaveLength(1);

    unmount();
  });

  it('resizes by ConPTY\'s rules only for a pane that runs on it', () => {
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
    const term = termInstances[0];
    const before = { ...term.options };
    act(() => {
      metaHandlers.forEach((h) => h({ attachId: 'a1', cols: 80, rows: 24, snapshotB64: btoa('$ ') }));
      resizeHandlers.forEach((h) => h({ attachId: 'a1', cols: 40, rows: 24 }));
    });
    // macOS, Linux, or a host too old to say: the terminal stays as it was built.
    expect(term.options.windowsPty).toBeUndefined();
    expect(term.options.reflowCursorLine).toBeUndefined();
    expect(Object.keys(term.options)).toEqual(Object.keys(before));

    const windowsPty = { backend: 'conpty', buildNumber: 22621 };
    act(() => resizeHandlers.forEach((h) => h({ attachId: 'a1', cols: 60, rows: 24, windowsPty })));
    expect(term.options).toMatchObject({ windowsPty, reflowCursorLine: true });
    unmount();
  });

  // #1271: without a linkHandler xterm falls back to window.open(about:blank),
  // which Electron denies, so a confirmed OSC 8 click did nothing.
  describe('OSC 8 link handler', () => {
    type LinkHandler = {
      allowNonHttpProtocols?: boolean;
      activate: (event: MouseEvent, uri: string, range: unknown) => void;
    };
    const browserSurfaceCount = () => useStore.getState().workspaces.flatMap((ws) =>
      getLeafPanes(ws.rootPane).flatMap((pane) => pane.surfaces)
        .filter((surface) => surface.surfaceType === 'browser')).length;

    let openExternal: ReturnType<typeof vi.fn>;
    let prevBackend: ReturnType<typeof useStore.getState>['browserBackend'];
    beforeEach(() => {
      openExternal = vi.fn(() => Promise.resolve());
      (window as unknown as { electronAPI: { shell: unknown } }).electronAPI.shell = { openExternal };
      // Off for local links: a mirror must still follow the remote switch.
      useStore.setState({ linkWarning: null, linkWarningEnabled: false, remoteLinkWarningEnabled: true });
      vi.spyOn(window, 'open').mockReturnValue(null);
      // Builtin is the mode where a local pane WOULD embed localhost, so it is
      // the one that proves the mirror never does.
      prevBackend = useStore.getState().browserBackend;
      useStore.setState({ browserBackend: 'builtin' });
    });
    afterEach(() => {
      useStore.setState({ browserBackend: prevBackend, linkWarning: null, linkWarningEnabled: true });
      vi.restoreAllMocks();
    });

    function mountHandler(): { handler: LinkHandler; unmount: () => void } {
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      return { handler: termInstances[0].ctorOptions.linkHandler as LinkHandler, unmount };
    }

    it('opens a confirmed web link in the system browser, never a local pane', () => {
      const { handler, unmount } = mountHandler();
      const panesBefore = browserSurfaceCount();
      expect(handler.allowNonHttpProtocols).toBe(false);
      handler.activate(new MouseEvent('click'), 'https://example.com/report', {});
      expect(useStore.getState().linkWarning?.kind).toBe('remote');
      expect(openExternal).not.toHaveBeenCalled();
      useStore.getState().linkWarning?.open();
      expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://example.com/report');
      expect(window.open).not.toHaveBeenCalled();
      expect(browserSurfaceCount()).toBe(panesBefore);
      unmount();
    });

    it.each([
      'http://localhost:3000/admin',
      'http://127.0.0.1:8080/',
      'http://[::1]:5000/',
      'http://0.0.0.0:9000/',
    ])('refuses remote loopback destination %s', (url) => {
      const { handler, unmount } = mountHandler();
      const panesBefore = browserSurfaceCount();
      handler.activate(new MouseEvent('click', { ctrlKey: true }), url, {});
      expect(useStore.getState().linkWarning).toBeNull();
      expect(openExternal).not.toHaveBeenCalled();
      expect(window.open).not.toHaveBeenCalled();
      expect(browserSurfaceCount()).toBe(panesBefore);
      unmount();
    });
  });

  it('ignores meta/data events for a different attachId', () => {
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
    const term = termInstances[0];

    act(() => {
      metaHandlers.forEach((h) => h({ attachId: 'other', cols: 10, rows: 10, snapshotB64: btoa('x') }));
      dataHandlers.forEach((h) => h({ attachId: 'other', dataB64: btoa('x') }));
    });

    expect(term.resetCalls).toBe(0);
    expect(term.written).toHaveLength(0);

    unmount();
  });

  it('data event writes the decoded bytes', () => {
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
    const term = termInstances[0];

    act(() => {
      dataHandlers.forEach((h) => h({ attachId: 'a1', dataB64: btoa('world') }));
    });

    expect(term.written).toHaveLength(1);

    unmount();
  });

  it('#1086/#1091 — fires onTitleChange with the sanitized OSC title', () => {
    const onTitleChange = vi.fn();
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" onTitleChange={onTitleChange} />);
    const term = termInstances[0];

    act(() => {
      term.titleHandler?.('claude: feature-x\x07');
    });

    expect(onTitleChange).toHaveBeenCalledWith('claude: feature-x');
    unmount();
  });

  it('#1086/#1091 — drops an all-control-character title (nothing printable to show)', () => {
    const onTitleChange = vi.fn();
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" onTitleChange={onTitleChange} />);
    const term = termInstances[0];

    act(() => {
      term.titleHandler?.('\x07');
    });

    expect(onTitleChange).not.toHaveBeenCalled();
    unmount();
  });

  it('#1086/#1091 — works without an onTitleChange prop (mirror-grid callers pass none)', () => {
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
    const term = termInstances[0];

    expect(() => {
      act(() => {
        term.titleHandler?.('claude: feature-x');
      });
    }).not.toThrow();
    unmount();
  });

  it('routes term input through remote.paneWrite', () => {
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
    const term = termInstances[0];

    act(() => {
      term.onDataHandler?.('ls\n');
    });

    expect(paneWrite).toHaveBeenCalledWith('a1', 'ls\n');

    unmount();
  });

  it('#1792 — installs the prompt-mode guard (OSC 133 + DECSET/DECRST hooks)', () => {
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
    const term = termInstances[0];
    expect(term.oscHandlers.has(133)).toBe(true);
    // `>q` is holdNewXtermReplies (XTVERSION stays unanswered); the guard's are ?h / ?l.
    expect(term.parser.csiHandlers.map((h) => `${h.id.prefix}${h.id.final}`)).toEqual(['>q', '?h', '?l']);
    unmount();
  });

  // ①c — xterm auto-answers DA1/DSR/CPR through the same onData this component
  // forwards, so anything it parses can make the mirror type into the REMOTE
  // pane's stdin. The remote's own GUI is the authoritative responder
  // (HeadlessSnapshot never wires onData for the same reason).
  //
  // Two layers: replies are filtered by shape wherever they come from, and the
  // whole channel is closed for the duration of a repaint, where a snapshot's
  // worth of queries lands at once.
  const attach = (snapshot = 'scrollback'): void => {
    act(() => {
      metaHandlers.forEach((h) =>
        h({ attachId: 'a1', cols: 80, rows: 24, snapshotB64: btoa(snapshot) }),
      );
    });
  };

  it('★ suppresses paneWrite while a snapshot repaint is being written', () => {
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
    const term = termInstances[0];
    attach('\x1b[?1049h\x1b[c');

    // Ordinary typing, not a reply — so this asserts the GATE, not the filter.
    // The write callback has not fired yet: the parser is still consuming, and
    // that is exactly when it emits its answers.
    act(() => { term.onDataHandler?.('x'); });
    expect(paneWrite).not.toHaveBeenCalled();

    // Once the chunk is consumed the gate drops and real typing flows again.
    act(() => { term.flushWrites(); });
    act(() => { term.onDataHandler?.('ls\n'); });
    expect(paneWrite).toHaveBeenCalledTimes(1);
    expect(paneWrite).toHaveBeenCalledWith('a1', 'ls\n');

    unmount();
  });

  it('★ keeps the gate closed while two repaints overlap', () => {
    // xterm parses a big write in ~12 ms slices, so a reconnect can start a
    // second repaint while the first is still being consumed. With a boolean
    // gate the FIRST callback reopened the channel underneath the second.
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
    const term = termInstances[0];
    attach('first');
    attach('second');
    expect(term.pendingWriteCallbacks).toHaveLength(2);

    // The first snapshot finishes parsing; the second has not.
    act(() => { term.pendingWriteCallbacks.shift()?.(); });
    act(() => { term.onDataHandler?.('x'); });
    expect(paneWrite).not.toHaveBeenCalled();

    // Both done — back to normal.
    act(() => { term.flushWrites(); });
    act(() => { term.onDataHandler?.('x'); });
    expect(paneWrite).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('★ a throwing write does not latch the gate shut forever', () => {
    // xterm's WriteBuffer refuses past its discard watermark, and it throws
    // before the callback exists — so nothing would ever reopen the gate, and
    // the pane would silently swallow every keystroke from then on.
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
    const term = termInstances[0];
    term.writeThrows = true;
    attach('too much');
    term.writeThrows = false;

    act(() => { term.onDataHandler?.('ls\n'); });
    expect(paneWrite).toHaveBeenCalledWith('a1', 'ls\n');

    unmount();
  });

  it('★ never forwards a device-query reply on the LIVE data path', () => {
    // The repaint gate does not cover this: a TUI sends `ESC[6n` mid-session,
    // long after any snapshot, and the mirror was answering it.
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
    const term = termInstances[0];
    attach();
    act(() => { term.flushWrites(); }); // repaint over — the gate is open

    const replies = [
      '\x1b[?62;1;6c', // DA1
      '\x1b[>0;276;0c', // DA2
      '\x1b[0n', // DSR
      '\x1b[24;80R', // CPR
      '\x1b[?2004;1$y', // DECRPM
      '\x1b[4;2$y', // ANSI DECRPM (no `?`)
      '\x1b[8;24;80t', // text-area report
      '\x1bP1$r0m\x1b\\', // DECRQSS
      '\x1b]11;rgb:1e1e/1e1e/2e2e\x07', // OSC background report
    ];
    act(() => { replies.forEach((r) => term.reply(r)); });
    expect(paneWrite).not.toHaveBeenCalled();

    unmount();
  });

  it('still forwards the escape sequences a KEY produces', () => {
    // Real input passes whatever its shape: arrows, modified arrows, function
    // keys (a modified F3 is byte for byte a cursor report), shift-tab,
    // bracketed paste, mouse.
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
    const term = termInstances[0];
    attach();
    act(() => { term.flushWrites(); });

    const keys = [
      '\x1b[A', '\x1b[D', '\x1b[1;5C', '\x1b[3~', '\x1b[15~', '\x1b[Z',
      '\x1bOR', '\x1b[200~pasted\x1b[201~', '\x1b[<0;10;5M', '\x03',
      '\x1b[1;2R', '\x1b[1;5R',
    ];
    act(() => { keys.forEach((k) => term.onDataHandler?.(k)); });
    expect(paneWrite).toHaveBeenCalledTimes(keys.length);

    unmount();
  });

  // A resize on the machine that owns the pane arrives as GEOMETRY. Answering
  // it with a fresh snapshot would mean `reset()` + replay on every viewer —
  // wiping the mirrored scrollback and yanking a user who was scrolled up back
  // to the bottom every time someone dragged a divider on the other machine.
  it('★ re-grids on a resize event without resetting or repainting', () => {
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
    const term = termInstances[0];

    act(() => {
      metaHandlers.forEach((h) =>
        h({ attachId: 'a1', cols: 80, rows: 24, snapshotB64: btoa('scrollback') }),
      );
      term.flushWrites();
    });
    const resetsAfterAttach = term.resetCalls;
    const writesAfterAttach = term.written.length;

    act(() => {
      resizeHandlers.forEach((h) => h({ attachId: 'a1', cols: 120, rows: 40 }));
    });

    expect(term.resized.at(-1)).toEqual({ cols: 120, rows: 40 });
    expect(term.resetCalls).toBe(resetsAfterAttach); // scrollback survives
    expect(term.written).toHaveLength(writesAfterAttach); // nothing repainted

    unmount();
  });

  // The remote mirror "breathing" bug: every grant arrived as a resize event,
  // changed the remote grid, and re-armed the resize request — so the mirror
  // asked again, against a font the fit had just changed, for a grid one or
  // two cells away, forever (~2 Hz, SIGWINCH on the host each time).
  describe('remote resize requests', () => {
    // A stepped cell model: xterm's cell size is not proportional to the font
    // size (it rounds through the pixel ratio), which is what made each
    // extrapolation disagree.
    const dpr = () => window.devicePixelRatio || 1;
    const cellW = (f: number) => Math.ceil(0.6021 * f * dpr()) / dpr();
    const cellH = (f: number) => Math.ceil(1.1719 * f * dpr()) / dpr();

    function layOut(container: HTMLElement, term: FakeTerminal, box: { w: number; h: number }) {
      const el = document.createElement('div');
      const screen = document.createElement('div');
      screen.className = 'xterm-screen';
      el.appendChild(screen);
      const font = () => Number(term.options['fontSize']);
      Object.defineProperty(screen, 'offsetWidth', { get: () => term.cols * cellW(font()) });
      Object.defineProperty(screen, 'offsetHeight', { get: () => term.rows * cellH(font()) });
      term.element = el;
      const boxEl = container.querySelector('div.relative') as HTMLElement;
      Object.defineProperty(boxEl, 'clientWidth', { get: () => box.w, configurable: true });
      Object.defineProperty(boxEl, 'clientHeight', { get: () => box.h, configurable: true });
    }

    const settle = (ms = 1000) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const remoteResize = (cols: number, rows: number) => act(async () => {
      resizeHandlers.forEach((h) => h({ attachId: 'a1', cols, rows }));
      await vi.advanceTimersByTimeAsync(1000);
    });

    async function mountAttached(box: { w: number; h: number }, grid: { cols: number; rows: number } | null) {
      const view = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      layOut(view.container, term, box);
      if (grid) {
        await act(async () => {
          metaHandlers.forEach((h) => h({ attachId: 'a1', ...grid, snapshotB64: btoa('') }));
          term.flushWrites();
          await vi.advanceTimersByTimeAsync(1000);
        });
      }
      return { ...view, term };
    }

    beforeEach(() => {
      vi.useFakeTimers();
      useStore.setState({ terminalFontSize: 12.5 });
      paneResize.mockImplementation((_id: string, cols: number, rows: number) =>
        Promise.resolve({ ok: true, cols, rows }));
    });
    afterEach(() => {
      vi.useRealTimers();
      Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true });
    });

    it('★ the echo of our own grant never re-opens the decision', async () => {
      const { unmount } = await mountAttached({ w: 448, h: 726 }, { cols: 36, rows: 44 });
      expect(paneResize).toHaveBeenCalledTimes(1);
      expect(paneResize).toHaveBeenLastCalledWith('a1', 56, 48);

      await remoteResize(56, 48);
      await settle(30_000);
      expect(paneResize).toHaveBeenCalledTimes(1);
      unmount();
    });

    it('an external re-grid re-opens the decision once, and it settles', async () => {
      const { unmount } = await mountAttached({ w: 448, h: 726 }, { cols: 36, rows: 44 });
      await remoteResize(56, 48); // our grant

      // Someone else (the host window, another viewer) re-grids the pane.
      await remoteResize(53, 46);
      expect(paneResize).toHaveBeenCalledTimes(2);
      expect(paneResize).toHaveBeenLastCalledWith('a1', 56, 48);

      await remoteResize(56, 48); // the echo of the re-request
      await settle(30_000);
      expect(paneResize).toHaveBeenCalledTimes(2);
      unmount();
    });

    it('yields to a party that keeps overriding its grants (no ping-pong)', async () => {
      const { unmount } = await mountAttached({ w: 448, h: 726 }, { cols: 36, rows: 44 });
      await remoteResize(56, 48);
      await remoteResize(53, 46); // override 1 → one re-request
      await remoteResize(56, 48);
      expect(paneResize).toHaveBeenCalledTimes(2);

      await remoteResize(53, 46); // override 2 inside the window → yield
      await settle(30_000);
      expect(paneResize).toHaveBeenCalledTimes(2);
      unmount();
    });

    it('asks again when the box itself changes size', async () => {
      const box = { w: 448, h: 726 };
      const { unmount } = await mountAttached(box, { cols: 36, rows: 44 });
      expect(paneResize).toHaveBeenCalledTimes(1);

      box.w = 800;
      // A ResizeObserver callback in the app; jsdom has none, and a remote
      // resize event is the other path that re-runs the fit.
      await remoteResize(56, 48);
      expect(paneResize).toHaveBeenCalledTimes(2);
      expect(paneResize).toHaveBeenLastCalledWith('a1', 100, 48);
      unmount();
    });

    it('a box narrower than the route floor asks for the floor, then follows the box back up', async () => {
      // 200 px holds 25 cols at the user's font: the request is the 40-col floor,
      // not nothing (which left 80x24 squeezed into the box at ~6px).
      const box = { w: 200, h: 726 };
      const { unmount } = await mountAttached(box, { cols: 80, rows: 24 });
      expect(paneResize).toHaveBeenCalledTimes(1);
      expect(paneResize).toHaveBeenLastCalledWith('a1', 40, 48);

      // Our grant's echo settles it; a wider box re-decides at its own size.
      await remoteResize(40, 48);
      await settle(30_000);
      expect(paneResize).toHaveBeenCalledTimes(1);
      box.w = 448;
      await remoteResize(40, 48);
      expect(paneResize).toHaveBeenCalledTimes(2);
      expect(paneResize).toHaveBeenLastCalledWith('a1', 56, 48);
      unmount();
    });

    it('never grows a grid that is already below the floor', async () => {
      // 24 cols already fit a 120 px box by font; 40 would crop it at any font.
      const { unmount } = await mountAttached({ w: 120, h: 726 }, { cols: 24, rows: 48 });
      await settle(30_000);
      expect(paneResize).not.toHaveBeenCalled();
      unmount();
    });

    it('a sidebar toggle asks the remote once, after the transition, not per frame', async () => {
      const roCallbacks: Array<() => void> = [];
      vi.stubGlobal('ResizeObserver', class {
        constructor(cb: () => void) { roCallbacks.push(cb); }
        observe() { /* no-op */ }
        disconnect() { /* no-op */ }
      });
      try {
        const box = { w: 448, h: 726 };
        const { unmount } = await mountAttached(box, { cols: 36, rows: 44 });
        expect(paneResize).toHaveBeenCalledTimes(1);

        holdFits(1000);
        // The animation: the box grows every frame, one frame stalls past the
        // fit debounce (a busy main thread).
        for (let f = 1; f <= 12; f++) {
          box.w = 448 + Math.round((352 * f) / 12);
          act(() => { roCallbacks.forEach((cb) => cb()); });
          await act(async () => { await vi.advanceTimersByTimeAsync(f === 6 ? 300 : 16); });
        }
        expect(paneResize).toHaveBeenCalledTimes(1);

        act(() => releaseFits()); // transitionend
        await settle(30_000);
        expect(paneResize).toHaveBeenCalledTimes(2);
        expect(paneResize).toHaveBeenLastCalledWith('a1', 100, 48);
        unmount();
      } finally {
        releaseFits();
        vi.unstubAllGlobals();
      }
    });

    it('a font change while shrunk measures the new ceiling first and ends at the configured font', async () => {
      const { term, unmount } = await mountAttached({ w: 448, h: 726 }, { cols: 36, rows: 44 });
      await remoteResize(56, 48);

      await act(async () => {
        useStore.setState({ terminalFontSize: 15 });
        await vi.advanceTimersByTimeAsync(1000);
      });
      // 448 / ceil(0.6021 × 15) = 44 cols, 726 / ceil(1.1719 × 15) = 40 rows —
      // the real 15px cell, not one extrapolated from the shrunk font.
      expect(paneResize).toHaveBeenLastCalledWith('a1', 44, 40);
      await remoteResize(44, 40);
      expect(term.options['fontSize']).toBe(15);
      unmount();
    });

    it('a change of device pixel ratio invalidates the measured cell and re-decides', async () => {
      let onResolutionChange: (() => void) | null = null;
      const matchMedia = vi.fn(() => ({
        addEventListener: (_t: string, cb: () => void) => { onResolutionChange = cb; },
        removeEventListener: vi.fn(),
      }));
      (window as unknown as { matchMedia: unknown }).matchMedia = matchMedia;
      useStore.setState({ terminalFontSize: 12 });
      try {
        const { unmount } = await mountAttached({ w: 448, h: 726 }, { cols: 36, rows: 44 });
        expect(paneResize).toHaveBeenLastCalledWith('a1', 56, 48);
        await remoteResize(56, 48);

        Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });
        await act(async () => {
          onResolutionChange?.();
          await vi.advanceTimersByTimeAsync(1000);
        });
        // At 2x, a 12px cell is ceil(14.45)/2 = 7.5 × ceil(28.13)/2 = 14.5.
        expect(paneResize).toHaveBeenLastCalledWith('a1', 59, 50);
        expect(matchMedia).toHaveBeenLastCalledWith('(resolution: 2dppx)');
        unmount();
      } finally {
        delete (window as unknown as { matchMedia?: unknown }).matchMedia;
      }
    });

    it('retries a rate-limited request with backoff, then stops at the grant', async () => {
      paneResize
        .mockImplementationOnce(() => Promise.resolve({ ok: false, reason: 'resize-too-often' }))
        .mockImplementationOnce(() => Promise.reject(new Error('fetch failed')));
      const { unmount } = await mountAttached({ w: 448, h: 726 }, { cols: 36, rows: 44 });
      await settle(2000);
      expect(paneResize).toHaveBeenCalledTimes(3);
      expect(paneResize).toHaveBeenLastCalledWith('a1', 56, 48);
      await remoteResize(56, 48);
      await settle(30_000);
      expect(paneResize).toHaveBeenCalledTimes(3);
      unmount();
    });

    it('a desk-owned refusal is not hammered, only probed slowly until the host lets go', async () => {
      paneResize.mockImplementation(() => Promise.resolve({ ok: false, reason: 'desk-owns-size' }));
      const { unmount } = await mountAttached({ w: 448, h: 726 }, { cols: 36, rows: 44 });
      expect(paneResize).toHaveBeenCalledTimes(1);
      await settle(9_000);
      expect(paneResize).toHaveBeenCalledTimes(1);

      // The host window looked away (it sends no event for that).
      paneResize.mockImplementation((_id: string, cols: number, rows: number) =>
        Promise.resolve({ ok: true, cols, rows }));
      await settle(2_000);
      expect(paneResize).toHaveBeenCalledTimes(2);
      await remoteResize(56, 48);
      await settle(30_000);
      expect(paneResize).toHaveBeenCalledTimes(2);
      unmount();
    });

    it('learns the grid from a resize when the meta was missed', async () => {
      const { unmount } = await mountAttached({ w: 448, h: 726 }, null);
      await settle();
      expect(paneResize).not.toHaveBeenCalled(); // xterm's default grid is not the remote's
      await remoteResize(36, 44);
      expect(paneResize).toHaveBeenCalledTimes(1);
      expect(paneResize).toHaveBeenLastCalledWith('a1', 56, 48);
      unmount();
    });
  });

  it('ignores a resize aimed at a different attach', () => {
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
    const term = termInstances[0];
    act(() => {
      resizeHandlers.forEach((h) => h({ attachId: 'other', cols: 10, rows: 5 }));
    });
    expect(term.resized).toHaveLength(0);
    unmount();
  });

  it('calls remote.paneDetach on unmount', () => {
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
    unmount();
    expect(paneDetach).toHaveBeenCalledWith('a1');
  });

  // m8 — a rejected paneDetach (e.g. daemon hiccup on teardown) must not
  // throw out of the unmount cleanup; it's best-effort and swallowed.
  it('does not throw when paneDetach rejects on unmount', async () => {
    paneDetach.mockImplementation(() => Promise.reject(new Error('IPC channel closed')));
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
    expect(() => unmount()).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
  });

  // m7 — when the host is read-only, keystrokes must be swallowed locally
  // instead of forwarded (the server would reject them anyway, but a
  // forwarded write is a wasted POST at best and a confusing partial-echo
  // at worst).
  it('does not forward paneWrite when readOnly is true', () => {
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" readOnly />);
    const term = termInstances[0];

    act(() => {
      term.onDataHandler?.('ls\n');
    });

    expect(paneWrite).not.toHaveBeenCalled();

    unmount();
  });

  it('an attach refused for needs-HTTPS shows the notice and swallows input, even with an attachId present', () => {
    const { container, unmount } = render(
      <RemoteMirrorTerminal attachId="a1" error="attach refused" insecureTransport hostLabel="lan-mac" />,
    );
    const term = termInstances[0];
    act(() => { term.onDataHandler?.('ls\n'); });
    expect(paneWrite).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('lan-mac needs HTTPS — re-pair over HTTPS');
    // The generic error overlay does not cover the specific notice.
    expect(container.textContent).not.toContain('attach refused');
    unmount();
  });

  it('after the host rejects the credential, keystrokes are swallowed and the host is flagged', () => {
    act(() => {
      useStore.setState({
        remoteWorkspaces: [{ key: 'host-1:ws-1', hostId: 'host-1', hostLabel: 'box', workspaceId: 'ws-1', name: '', panes: [] }],
      });
    });
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" hostId="host-1" hostLabel="box" />);
    const term = termInstances[0];

    act(() => {
      errorHandlers.forEach((h) => h({ attachId: 'a1', message: 'rejected', reason: 'auth-rejected' }));
    });
    act(() => {
      term.onDataHandler?.('ls\n');
    });

    expect(paneWrite).not.toHaveBeenCalled();
    expect(useStore.getState().remoteWorkspaces[0].authRejected).toBe(true);
    unmount();
    act(() => { useStore.setState({ remoteWorkspaces: [] }); });
  });

  it('does nothing while attachId is null (attach still in flight)', () => {
    const { unmount } = render(<RemoteMirrorTerminal attachId={null} />);
    expect(metaHandlers).toHaveLength(0);
    unmount();
    expect(paneDetach).not.toHaveBeenCalled();
  });

  it('shows a disconnected overlay when the client gives up reconnecting', () => {
    const { container, unmount } = render(<RemoteMirrorTerminal attachId="a1" />);

    expect(container.textContent).not.toContain('Connection lost');

    act(() => {
      errorHandlers.forEach((h) => h({ attachId: 'a1', message: 'gave up reconnecting' }));
    });

    expect(container.textContent).toContain('Connection lost');

    unmount();
  });

  it('ignores an error event for a different attachId', () => {
    const { container, unmount } = render(<RemoteMirrorTerminal attachId="a1" />);

    act(() => {
      errorHandlers.forEach((h) => h({ attachId: 'other', message: 'gave up' }));
    });

    expect(container.textContent).not.toContain('Connection lost');

    unmount();
  });

  it('unsubscribes onPaneError on unmount', () => {
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
    expect(errorHandlers).toHaveLength(1);
    unmount();
    expect(errorHandlers).toHaveLength(0);
  });

  /**
   * A mirror sits in the sidebar next to local panes and must not look like a
   * different application. Constructed bare it fell back to xterm's own
   * defaults — `monospace` at 15px on black, outside the theme's ANSI palette
   * — which read as "this pane is slightly bolder and bigger" and was.
   */
  /**
   * The mirror re-renders a grid the REMOTE daemon computed. `terminalUnicode`
   * exists because two grids that must agree drift silently otherwise, and
   * this was the one terminal that skipped it — visible as torn, interleaved
   * rows on CJK text, where every character is double-width.
   */
  it('applies the shared Unicode width model, before open()', () => {
    const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);

    expect(widthModelMock).toHaveBeenCalledWith(termInstances[0]);
    // The addon has to be installed before the terminal is attached, or the
    // first paint measures with the wrong model.
    expect(setupLog).toEqual(['width-model', 'open']);

    unmount();
  });

  // The component's header claims the parent CSS letterboxes an aspect
  // mismatch. Nothing in the chain did, so a remote pane taller than its cell
  // painted over the composer and the sidebar.
  it('clips its own overflow rather than trusting a parent to do it', () => {
    const { container, unmount } = render(<RemoteMirrorTerminal attachId="a1" />);

    const outer = container.firstElementChild as HTMLElement;
    expect(outer.className).toContain('overflow-hidden');
    expect((outer.firstElementChild as HTMLElement).className).toContain('overflow-hidden');

    unmount();
  });

  describe('visual settings', () => {
    // Reads the COMPONENT's ctor bag. The sibling ctor suite proves this flag
    // is what keeps the width model from throwing; this proves the component
    // actually sends it. Neither test alone would have caught the crash.
    it('asks for proposed API, which the width model requires', () => {
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      expect(termInstances[0]!.ctorOptions['allowProposedApi']).toBe(true);
      unmount();
    });

    it('constructs with the app font and theme, not xterm defaults', () => {
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);

      const opts = termInstances[0]!.ctorOptions;
      // xterm's own defaults are fontSize 15 / fontFamily 'monospace'. Asserting
      // against those specifically is the point: this is the regression.
      expect(opts['fontSize']).toBe(useStore.getState().terminalFontSize);
      expect(opts['fontSize']).not.toBe(15);
      expect(String(opts['fontFamily'])).toContain(useStore.getState().terminalFontFamily);
      expect(opts['fontFamily']).not.toBe('monospace');
      expect(opts['theme']).toBeTruthy();
      expect(typeof opts['minimumContrastRatio']).toBe('number');
      expect(opts['cursorStyle']).toBe(useStore.getState().terminalCursorStyle);

      unmount();
    });

    it('applies a font-family change without recreating the terminal', async () => {
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      const before = termInstances.length;

      await act(async () => {
        useStore.setState({ terminalFontFamily: 'IBM Plex Mono' });
      });

      // Same instance, new option — recreating would drop everything the
      // remote has already sent, and the remote only repaints on re-attach.
      expect(termInstances).toHaveLength(before);
      expect(term.disposed).toBe(false);
      expect(String(term.options['fontFamily'])).toContain('IBM Plex Mono');

      unmount();
    });

    it('applies a cursor-style change without recreating the terminal', async () => {
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      const before = termInstances.length;

      await act(async () => {
        useStore.setState({ terminalCursorStyle: 'bar' });
      });

      expect(termInstances).toHaveLength(before);
      expect(term.options['cursorStyle']).toBe('bar');

      unmount();
    });

    // fontSize has exactly ONE writer, the fit (see mirrorFit.ts) — the user's
    // setting is its upper bound, not a value assigned straight through. Two
    // writers is how the fit gets undone: this effect re-runs on any settings
    // change and would put the full-size font back, re-overflowing the box and
    // cropping the remote TUI's input row again.
    //
    // jsdom reports every layout as 0×0, so the fit correctly declines to
    // decide here and the constructed size stands. The arithmetic itself is
    // covered by mirrorFit.test.ts, which needs no DOM.
    it('does not let the settings effect write fontSize behind the fit', async () => {
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      const constructed = term.ctorOptions['fontSize'];

      await act(async () => {
        useStore.setState({ terminalFontSize: 22 });
      });

      expect(term.options['fontSize']).not.toBe(22);
      expect(term.options['fontSize'] ?? constructed).toBe(constructed);

      unmount();
    });
  });

  // #895 — the mirror forwarded EVERY keystroke raw, so the editing
  // conveniences that operate on the LOCAL selection and the LOCAL clipboard
  // were simply absent: a drag copied nothing, Ctrl+C interrupted the remote
  // instead of copying, Ctrl+V did nothing, Shift+Enter submitted.
  //
  // The chord table is covered by mirrorInput.os.test.ts, which needs no DOM.
  // These are about the WIRING it hangs on: that a copy never reaches
  // `paneWrite`, that a direct write carries the live attach, and that a
  // read-only host still receives nothing.
  describe('local editing conveniences', () => {
    function press(term: FakeTerminal, over: Record<string, unknown>): boolean {
      const ev = {
        type: 'keydown',
        key: 'a',
        code: 'KeyA',
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        isComposing: false,
        preventDefault: vi.fn(),
        ...over,
      } as unknown as KeyboardEvent;
      return term.keyHandler?.(ev) ?? true;
    }

    it('★ Ctrl+C over a selection copies locally and sends nothing to the remote', async () => {
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      term.selection = 'npm run build';

      let handled = true;
      await act(async () => {
        handled = press(term, { key: 'c', code: 'KeyC', ctrlKey: true });
      });

      expect(clipboardWrite).toHaveBeenCalledWith('npm run build');
      // The whole point: this used to arrive on the remote as SIGINT.
      expect(paneWrite).not.toHaveBeenCalled();
      expect(handled).toBe(false); // consumed here — xterm must not encode it

      unmount();
    });

    it('★ Ctrl+C with nothing selected still interrupts the remote', async () => {
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;

      let handled = false;
      await act(async () => {
        handled = press(term, { key: 'c', code: 'KeyC', ctrlKey: true });
      });

      expect(handled).toBe(true); // xterm encodes it → onData → paneWrite
      expect(clipboardWrite).not.toHaveBeenCalled();

      unmount();
    });

    // The CSI-u newline is a NEGOTIATED encoding, so the mirror has to have
    // seen the remote ask for it. It learns that the same way it learns
    // bracketed paste: from the remote's own output.
    it('Shift+Enter sends the CSI-u newline once the remote enables kitty keys', async () => {
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;

      await act(async () => {
        // CSI > 1 u — the remote pushes a kitty flag set.
        for (const h of dataHandlers) {
          h({ attachId: 'a1', dataB64: btoa('\x1b[>1u') });
        }
      });
      await act(async () => {
        press(term, { key: 'Enter', code: 'Enter', shiftKey: true });
      });

      expect(paneWrite).toHaveBeenCalledWith('a1', '\x1b[13;2u');

      unmount();
    });

    it('Shift+Enter goes through xterm while the remote has not asked', async () => {
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;

      await act(async () => {
        press(term, { key: 'Enter', code: 'Enter', shiftKey: true });
      });

      // No direct write: xterm encodes the legacy CR, which is what an app
      // that never negotiated expects. Injecting the escape form here is what
      // would leave vim's insert mode and run the remainder as commands.
      expect(paneWrite).not.toHaveBeenCalledWith('a1', '\x1b[13;2u');

      unmount();
    });

    // #1754: the host's pane row says native Windows Codex; the mirror's own
    // fold of the remote's OSC 133 markers ends the mapping at the prompt.
    describe('native Windows Codex on the host', () => {
      const row = (pane: Record<string, unknown>) => ({
        key: 'h1:w1', hostId: 'h1', hostLabel: 'pc', workspaceId: 'w1', name: '',
        panes: [{ sessionId: 's1', ...pane }],
      });
      const feed = async (bytes: string) => {
        await act(async () => {
          for (const h of dataHandlers) h({ attachId: 'a1', dataB64: btoa(bytes) });
        });
      };
      const ctrlJ = async (term: FakeTerminal) => {
        paneWrite.mockClear();
        await act(async () => { press(term, { key: 'j', code: 'KeyJ', ctrlKey: true }); });
        return paneWrite.mock.calls.map((c) => c[1]);
      };
      afterEach(() => { useStore.setState({ remoteWorkspaces: [] }); });

      it('sends Alt+Enter while Codex runs, and LF again once the shell prompt returns', async () => {
        useStore.setState({ remoteWorkspaces: [row({ hostPlatform: 'win32', wsl: false, agentSlug: 'codex' })] });
        const { unmount } = render(<RemoteMirrorTerminal attachId="a1" hostId="h1" sessionId="s1" />);
        const term = termInstances[0]!;

        expect(await ctrlJ(term)).toEqual(['\x1b\r']);
        // The prompt marker, split across two chunks.
        await feed('\x1b]13');
        await feed('3;A\x07');
        expect(await ctrlJ(term)).toEqual(['\n']);
        // A command started before the host drops the stale slug stays on LF.
        await feed('\x1b]133;C\x07');
        expect(await ctrlJ(term)).toEqual(['\n']);
        // The host's next poll drops the slug, and a fresh Codex arms it again.
        await act(async () => { useStore.setState({ remoteWorkspaces: [row({ hostPlatform: 'win32', wsl: false })] }); });
        await act(async () => { useStore.setState({ remoteWorkspaces: [row({ hostPlatform: 'win32', wsl: false, agentSlug: 'codex' })] }); });
        expect(await ctrlJ(term)).toEqual(['\x1b\r']);

        unmount();
      });

      it('a stale host row does not clear the end-of-Codex latch', async () => {
        useStore.setState({ remoteWorkspaces: [row({ hostPlatform: 'win32', wsl: false, agentSlug: 'codex' })] });
        const { unmount } = render(<RemoteMirrorTerminal attachId="a1" hostId="h1" sessionId="s1" />);
        const term = termInstances[0]!;
        await feed('\x1b]133;A\x07');
        await feed('\x1b]133;C\x07');
        // One failed poll: the row goes stale, then comes back still naming Codex.
        await act(async () => { useStore.setState({ remoteWorkspaces: [{ ...row({ hostPlatform: 'win32', wsl: false, agentSlug: 'codex' }), stale: true }] }); });
        await act(async () => { useStore.setState({ remoteWorkspaces: [row({ hostPlatform: 'win32', wsl: false, agentSlug: 'codex' })] }); });
        expect(await ctrlJ(term)).toEqual(['\n']);
        unmount();
      });

      it('an attach snapshot that ends at the prompt latches a stale Codex slug', async () => {
        useStore.setState({ remoteWorkspaces: [row({ hostPlatform: 'win32', wsl: false, agentSlug: 'codex' })] });
        const { unmount } = render(<RemoteMirrorTerminal attachId="a1" hostId="h1" sessionId="s1" />);
        const term = termInstances[0]!;
        await act(async () => {
          metaHandlers.forEach((h) => h({ attachId: 'a1', cols: 80, rows: 24, snapshotB64: btoa('codex\r\n\x1b]133;A\x07PS> ') }));
        });
        expect(await ctrlJ(term)).toEqual(['\n']);
        await feed('\x1b]133;C\x07');
        expect(await ctrlJ(term)).toEqual(['\n']);
        unmount();
      });

      it('a slug that first reads codex at the prompt latches it (a Codex the poll missed)', async () => {
        useStore.setState({ remoteWorkspaces: [row({ hostPlatform: 'win32', wsl: false })] });
        const { unmount } = render(<RemoteMirrorTerminal attachId="a1" hostId="h1" sessionId="s1" />);
        const term = termInstances[0]!;
        // Codex starts and exits between two polls: no row ever named it.
        await feed('\x1b]133;C\x07');
        await feed('\x1b]133;A\x07');
        // The next poll names it, stale, while the shell sits at its prompt.
        await act(async () => { useStore.setState({ remoteWorkspaces: [row({ hostPlatform: 'win32', wsl: false, agentSlug: 'codex' })] }); });
        expect(await ctrlJ(term)).toEqual(['\n']);
        // The next command (git commit, say) is not Codex.
        await feed('\x1b]133;C\x07');
        expect(await ctrlJ(term)).toEqual(['\n']);
        // Once the slug drops, a Codex the host detects mid-command arms it.
        await act(async () => { useStore.setState({ remoteWorkspaces: [row({ hostPlatform: 'win32', wsl: false })] }); });
        await act(async () => { useStore.setState({ remoteWorkspaces: [row({ hostPlatform: 'win32', wsl: false, agentSlug: 'codex' })] }); });
        expect(await ctrlJ(term)).toEqual(['\x1b\r']);
        unmount();
      });

      it('a row that arrives after an at-prompt snapshot still latches a stale Codex slug', async () => {
        const { unmount } = render(<RemoteMirrorTerminal attachId="a1" hostId="h1" sessionId="s1" />);
        const term = termInstances[0]!;
        await act(async () => {
          metaHandlers.forEach((h) => h({ attachId: 'a1', cols: 80, rows: 24, snapshotB64: btoa('codex\r\n\x1b]133;A\x07PS> ') }));
        });
        await act(async () => { useStore.setState({ remoteWorkspaces: [row({ hostPlatform: 'win32', wsl: false, agentSlug: 'codex' })] }); });
        expect(await ctrlJ(term)).toEqual(['\n']);
        await feed('\x1b]133;C\x07');
        expect(await ctrlJ(term)).toEqual(['\n']);
        unmount();
      });

      it('a new attachId does not inherit the last stream\'s prompt state or latch', async () => {
        const codexRow = (sessionId: string) => ({
          ...row({}), panes: [{ sessionId, hostPlatform: 'win32', wsl: false, agentSlug: 'codex' }],
        });
        useStore.setState({ remoteWorkspaces: [codexRow('s1')] });
        const { rerender, unmount } = render(<RemoteMirrorTerminal attachId="a1" hostId="h1" sessionId="s1" />);
        const term = termInstances[0]!;
        // s1 ends Codex at its prompt: at the prompt, latch stamped.
        await feed('\x1b]133;A\x07');
        expect(await ctrlJ(term)).toEqual(['\n']);
        // The mirror moves to s2, where Codex is running; its stream opens
        // with output and no prompt marker.
        await act(async () => { useStore.setState({ remoteWorkspaces: [codexRow('s2')] }); });
        rerender(<RemoteMirrorTerminal attachId="a2" hostId="h1" sessionId="s2" />);
        await act(async () => {
          for (const h of dataHandlers) h({ attachId: 'a2', dataB64: btoa('thinking...') });
        });
        expect(await ctrlJ(term)).toEqual(['\x1b\r']);
        unmount();
      });

      it('keeps LF for a host that sends no platform, and for a WSL pane', async () => {
        useStore.setState({ remoteWorkspaces: [row({ agentSlug: 'codex' })] });
        const { unmount } = render(<RemoteMirrorTerminal attachId="a1" hostId="h1" sessionId="s1" />);
        const term = termInstances[0]!;
        expect(await ctrlJ(term)).toEqual(['\n']);
        await act(async () => { useStore.setState({ remoteWorkspaces: [row({ hostPlatform: 'win32', wsl: true, agentSlug: 'codex' })] }); });
        expect(await ctrlJ(term)).toEqual(['\n']);
        unmount();
      });
    });

    it('Ctrl+V writes the clipboard text to the remote pane', async () => {
      clipboardRead.mockResolvedValue('echo hello');
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;

      await act(async () => {
        press(term, { key: 'v', code: 'KeyV', ctrlKey: true });
        await Promise.resolve();
      });

      const sent = paneWrite.mock.calls.map((c) => c[1]).join('');
      expect(sent).toContain('echo hello');
      expect(paneWrite.mock.calls.every((c) => c[0] === 'a1')).toBe(true);

      unmount();
    });

    it('Ctrl+V with only an image uploads it, types the answer through the checked write, and a waiting prompt (409) comes back as its toast', async () => {
      (window as unknown as { clipboardAPI: Record<string, unknown> }).clipboardAPI.hasImage = vi.fn(() => Promise.resolve(true));
      const paneSendFiles = vi.fn(() => Promise.resolve({ ok: true, count: 1, text: "'/h/uploads/phone/p.png'" }));
      const paneWriteChecked = vi.fn(() => Promise.resolve({ ok: false, reason: 'prompt-active' }));
      Object.assign((window as unknown as { electronAPI: { remote: Record<string, unknown> } }).electronAPI.remote, { paneSendFiles, paneWriteChecked });
      const original = useStore.getState().pushToast;
      const pushToast = vi.fn(() => 'toast-1');
      useStore.setState({ pushToast });
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" hostLabel="desk" />);
      const term = termInstances[0]!;

      await act(async () => {
        press(term, { key: 'v', code: 'KeyV', ctrlKey: true });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });

      expect(paneSendFiles).toHaveBeenCalledWith('a1', { kind: 'clipboard-image' }, { wsl: false });
      expect(paneWriteChecked).toHaveBeenCalledWith('a1', "'/h/uploads/phone/p.png'");
      expect(pushToast).toHaveBeenCalledWith({ level: 'warn', message: 'Answer the prompt on that pane first, then send the file again.' });
      expect(paneWrite).not.toHaveBeenCalled();

      unmount();
      useStore.setState({ pushToast: original });
    });

    it('a pane that changed while the image went up gets nothing typed', async () => {
      (window as unknown as { clipboardAPI: Record<string, unknown> }).clipboardAPI.hasImage = vi.fn(() => Promise.resolve(true));
      let finish: (v: unknown) => void = () => undefined;
      const paneSendFiles = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
      const paneWriteChecked = vi.fn();
      Object.assign((window as unknown as { electronAPI: { remote: Record<string, unknown> } }).electronAPI.remote, { paneSendFiles, paneWriteChecked });
      const original = useStore.getState().pushToast;
      const pushToast = vi.fn(() => 'toast-1');
      useStore.setState({ pushToast });
      const { rerender, unmount } = render(<RemoteMirrorTerminal attachId="a1" hostLabel="desk" />);
      const term = termInstances[0]!;
      await act(async () => {
        press(term, { key: 'v', code: 'KeyV', ctrlKey: true });
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(paneSendFiles).toHaveBeenCalled();
      rerender(<RemoteMirrorTerminal attachId="a2" hostLabel="desk" />);
      await act(async () => {
        finish({ ok: true, count: 1, text: "'/h/uploads/phone/p.png'" });
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(paneWriteChecked).not.toHaveBeenCalled();
      expect(pushToast).toHaveBeenCalledWith({ level: 'warn', message: 'That pane changed or closed while the file was being sent, so nothing was typed.' });
      unmount();
      useStore.setState({ pushToast: original });
    });

    it('a read-only mirror sends no image at all', async () => {
      (window as unknown as { clipboardAPI: Record<string, unknown> }).clipboardAPI.hasImage = vi.fn(() => Promise.resolve(true));
      const paneSendFiles = vi.fn();
      (window as unknown as { electronAPI: { remote: Record<string, unknown> } }).electronAPI.remote.paneSendFiles = paneSendFiles;
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" readOnly />);
      const term = termInstances[0]!;
      await act(async () => {
        press(term, { key: 'v', code: 'KeyV', ctrlKey: true });
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(paneSendFiles).not.toHaveBeenCalled();
      unmount();
    });

    it('auto-copies a finished selection, debounced', () => {
      vi.useFakeTimers();
      try {
        const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
        const term = termInstances[0]!;
        term.selection = 'copied by drag';

        act(() => { term.selectionHandler?.(); });
        // Mid-drag: onSelectionChange fires once per cell, so nothing is
        // written until the user stops moving.
        expect(clipboardWrite).not.toHaveBeenCalled();

        act(() => { vi.advanceTimersByTime(200); });
        expect(clipboardWrite).toHaveBeenCalledWith('copied by drag');

        unmount();
      } finally {
        vi.useRealTimers();
      }
    });

    // `--allow-input` is off on the host. The remote would refuse the write, so
    // the mirror must not send one — including down the direct-write path,
    // which does not pass through the `onData` gate that already handles this.
    it('★ a read-only host receives nothing from a paste or a newline key', async () => {
      clipboardRead.mockResolvedValue('rm -rf /');
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" readOnly />);
      const term = termInstances[0]!;

      await act(async () => {
        press(term, { key: 'Enter', code: 'Enter', shiftKey: true });
        press(term, { key: 'v', code: 'KeyV', ctrlKey: true });
        await Promise.resolve();
      });

      expect(paneWrite).not.toHaveBeenCalled();

      unmount();
    });

    it('a read-only host can still copy — the selection is local', async () => {
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" readOnly />);
      const term = termInstances[0]!;
      term.selection = 'read me';

      await act(async () => {
        press(term, { key: 'c', code: 'KeyC', ctrlKey: true });
      });

      expect(clipboardWrite).toHaveBeenCalledWith('read me');

      unmount();
    });
  });

  // Remote copy through OSC 52. With mouse tracking on (Claude Code
  // fullscreen) a drag never becomes an xterm selection; the remote app copies
  // by emitting OSC 52, which the mirror used to drop — so the highlight was
  // visible and nothing reached the clipboard.
  describe('OSC 52 clipboard writes from the remote app', () => {
    const osc52 = (text: string) => `c;${btoa(String.fromCharCode(...new TextEncoder().encode(text)))}`;
    const surface = (rootEl: HTMLElement) => rootEl.firstElementChild!.firstElementChild as HTMLElement;
    const gesture = (el: HTMLElement) => {
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    };
    afterEach(() => { vi.useRealTimers(); });

    it('★ a write right after a drag in the mirror reaches the local clipboard', () => {
      const { container, unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      gesture(surface(container));

      const consumed = term.oscHandlers.get(52)?.(osc52('hello 한글 복사'));

      expect(consumed).toBe(true);
      expect(clipboardWrite).toHaveBeenCalledWith('hello 한글 복사');
      unmount();
    });

    it('typing in the mirror does not open the window (no per-keystroke clipboard swap)', () => {
      const { container, unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      const el = surface(container);
      for (const key of ['a', 'Shift', 'Meta', 'y']) {
        el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      }

      term.oscHandlers.get(52)?.(osc52('swapped while typing'));

      expect(clipboardWrite).not.toHaveBeenCalled();
      unmount();
    });

    it('a bare mousedown with no matching mouseup does not open the window', () => {
      const { container, unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      surface(container).dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));

      term.oscHandlers.get(52)?.(osc52('mid-press'));

      expect(clipboardWrite).not.toHaveBeenCalled();
      unmount();
    });

    it('a lost mouseup is not revived by a later click elsewhere', () => {
      const { container, unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      // Pressed in the mirror, released where the window never saw it.
      surface(container).dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      // A later, unrelated click somewhere else in the app.
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));

      term.oscHandlers.get(52)?.(osc52('injected'));

      expect(clipboardWrite).not.toHaveBeenCalled();
      unmount();
    });

    it('a completed drag is revoked by a click elsewhere before the write arrives', () => {
      const { container, unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      gesture(surface(container));
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));

      term.oscHandlers.get(52)?.(osc52('injected'));

      expect(clipboardWrite).not.toHaveBeenCalled();
      unmount();
    });

    it('window blur disarms a pending press', () => {
      const { container, unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      surface(container).dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      window.dispatchEvent(new Event('blur'));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));

      term.oscHandlers.get(52)?.(osc52('injected'));

      expect(clipboardWrite).not.toHaveBeenCalled();
      unmount();
    });

    it('a press held longer than the gesture bound does not count', () => {
      vi.useFakeTimers();
      const { container, unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      surface(container).dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      vi.advanceTimersByTime(11_000);
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));

      term.oscHandlers.get(52)?.(osc52('late'));

      expect(clipboardWrite).not.toHaveBeenCalled();
      unmount();
    });

    it('an honoured write is announced with the host it came from', () => {
      const { container, unmount } = render(<RemoteMirrorTerminal attachId="a1" hostLabel="build-box" />);
      const term = termInstances[0]!;
      gesture(surface(container));

      term.oscHandlers.get(52)?.(osc52('hello'));

      expect(clipboardWrite).toHaveBeenCalledWith('hello');
      expect(document.getElementById('wmux-copy-toast')?.textContent).toContain('build-box');
      unmount();
    });

    it('with no gesture in the mirror, the host cannot set the clipboard', () => {
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;

      const consumed = term.oscHandlers.get(52)?.(osc52('injected'));

      // Consumed either way, so it cannot fall through to another handler.
      expect(consumed).toBe(true);
      expect(clipboardWrite).not.toHaveBeenCalled();
      unmount();
    });

    it('a gesture outside the mirror does not arm it', () => {
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));

      term.oscHandlers.get(52)?.(osc52('injected'));

      expect(clipboardWrite).not.toHaveBeenCalled();
      unmount();
    });

    it('a gesture older than the window no longer counts', () => {
      vi.useFakeTimers();
      const { container, unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      gesture(surface(container));
      vi.advanceTimersByTime(2500);

      term.oscHandlers.get(52)?.(osc52('late'));

      expect(clipboardWrite).not.toHaveBeenCalled();
      unmount();
    });

    it('one gesture authorises one write', () => {
      const { container, unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      gesture(surface(container));

      term.oscHandlers.get(52)?.(osc52('first'));
      term.oscHandlers.get(52)?.(osc52('second'));

      expect(clipboardWrite).toHaveBeenCalledTimes(1);
      expect(clipboardWrite).toHaveBeenCalledWith('first');
      unmount();
    });

    it('never answers a clipboard read/query', () => {
      const { container, unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      gesture(surface(container));

      term.oscHandlers.get(52)?.('c;?');

      expect(clipboardWrite).not.toHaveBeenCalled();
      expect(clipboardRead).not.toHaveBeenCalled();
      expect(paneWrite).not.toHaveBeenCalled();
      unmount();
    });

    it('is muted while an attach snapshot is being replayed', () => {
      const { container, unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      gesture(surface(container));
      act(() => {
        metaHandlers.forEach((h) => h({ attachId: 'a1', cols: 80, rows: 24, snapshotB64: btoa('x') }));
      });

      term.oscHandlers.get(52)?.(osc52('old copy in the snapshot'));
      expect(clipboardWrite).not.toHaveBeenCalled();

      term.flushWrites();
      term.oscHandlers.get(52)?.(osc52('live copy'));
      expect(clipboardWrite).toHaveBeenCalledWith('live copy');
      unmount();
    });

    it('a read-only host is ignored — the remote app never saw the gesture', () => {
      const { container, unmount } = render(<RemoteMirrorTerminal attachId="a1" readOnly />);
      const term = termInstances[0]!;
      gesture(surface(container));

      term.oscHandlers.get(52)?.(osc52('from a spectator view'));

      expect(clipboardWrite).not.toHaveBeenCalled();
      unmount();
    });

    it('unregisters the handler on unmount', () => {
      const { unmount } = render(<RemoteMirrorTerminal attachId="a1" />);
      const term = termInstances[0]!;
      expect(term.oscHandlers.has(52)).toBe(true);
      unmount();
      expect(term.oscHandlers.has(52)).toBe(false);
    });
  });
});
