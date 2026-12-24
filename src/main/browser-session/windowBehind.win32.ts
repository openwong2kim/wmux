// Windows: puts a new Chrome window of an agent's behind all others, without
// it ever taking the front. CDP can open a window that is not activated, but
// not say where it goes in the Z order, so Chrome is asked for it outside every
// screen and one SetWindowPos brings it in, at the bottom.
//
// At the bottom, not directly behind the person's Chrome: when they minimize
// or close a window, Windows gives the front to the next one below it.
//
// Never left outside: Chrome remembers where its last window was, and would
// open the person's next one there.

/** The user32 calls. A fake stands in for them in tests. */
export interface WindowCalls {
  /** Top-level windows of Chrome's class, topmost first. */
  chromeWindows(): bigint[];
  /** 0 when the window is gone. */
  pidOf(hwnd: bigint): number;
  /** Shown, with a title, and not minimized. */
  isOpen(hwnd: bigint): boolean;
  /** An ordinary window on this desktop: not always on top (picture-in-picture), not on another virtual desktop. */
  isOrdinary(hwnd: bigint): boolean;
  rectOf(hwnd: bigint): Rect | null;
  /** The left edge of all screens together, in the same pixels as rectOf. */
  screensLeft(): number;
  /** Asks for the bottom of all windows, at `rect`, without activating. Does not wait for the other program. */
  toBottom(hwnd: bigint, rect: Rect): void;
  frontWindow(): bigint;
  toFront(hwnd: bigint): void;
  /** Asks the window to close, as its X does. */
  close(hwnd: bigint): void;
}

export interface Rect { left: number; top: number; right: number; bottom: number }

/** A place for a window in Chrome's own units, as CDP takes it. */
export interface Spot { left: number; top: number; width: number; height: number }

export interface Screens {
  /** The left edge of all screens, in Chrome's units. */
  left: number;
  /** The main screen without the taskbar, in Chrome's units and in pixels. */
  main: Spot;
  mainPixels: Rect;
  /** Pixels to Chrome's units. */
  toUnits(rect: Rect): Spot;
}

export interface WindowBehind {
  /** Outside every screen: where to ask Chrome for the window. */
  spot: Spot;
  /** On the main screen, for a window that could not be moved from here. */
  inside: Spot;
  /** Resolves with the window Chrome opens at `spot` once it is behind all others, or null. */
  place(): Promise<bigint | null>;
  /** Chrome says the window is open. */
  opened(): void;
  /** After `place` missed it: the new window with these bounds, put behind; null when that is not exactly one. */
  adopt(bounds: Spot): Promise<bigint | null>;
  /** Stops looking. */
  cancel(): void;
}

export interface WindowPlacer {
  /** For a window the Chrome with this process id is about to open. */
  behind(pid: number): WindowBehind;
  /** The person had the window in front at some time, or it is gone: its tab may be in a window of theirs now. */
  isTheirs(hwnd: bigint): boolean;
  /** For the person's own click in wmux, which has the front then and may give it away. */
  toFront(hwnd: bigint): void;
  close(hwnd: bigint): void;
}

/** How long Chrome may take to show the window after it was asked. */
export const APPEARS_MS = 10_000;
/** A maximized window moves onto the screen by itself soon after it is shown, so this has to be quick. */
const LOOK_MS = 2;
/** After Chrome said so: still not seen outside the screens, so it went onto one by itself. */
export const MISSED_MS = 1_000;
/** How long the window may take to move. */
const MOVES_MS = 2_000;
/** A window that came to a screen with another scale resizes itself once. */
const SETTLES_MS = 150;
/** How often to look whether the person has one of the windows in front. */
export const FRONT_LOOK_MS = 500;
const SIZE = { width: 1200, height: 800 };
const MARGIN = 4_000;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The placer while agents may not take the person's front, else null. Null for
 * good where user32 cannot be loaded: agents' tabs then open the usual way.
 */
export function windowPlacerWhen(
  staysBehind: () => boolean,
  screens: () => Screens,
  load: () => WindowCalls = loadWindowCalls,
): () => WindowPlacer | null {
  let placer: WindowPlacer | null | undefined;
  return () => {
    if (!staysBehind()) return null;
    if (placer === undefined) {
      try {
        placer = createWindowPlacer(load(), screens);
      } catch (err) {
        console.warn('[windowBehind] not available:', err);
        placer = null;
      }
    }
    return placer;
  };
}

export function createWindowPlacer(win: WindowCalls, screens: () => Screens): WindowPlacer {
  /** The windows put behind so far, with their process, and whether the person had one in front. */
  const placed = new Map<bigint, { pid: number; seen: boolean }>();
  let watch: ReturnType<typeof setInterval> | undefined;

  const look = (): void => {
    const front = placed.get(win.frontWindow());
    if (front) front.seen = true;
  };
  const outside = (hwnd: bigint): boolean => {
    const rect = win.rectOf(hwnd);
    return rect !== null && rect.right <= win.screensLeft();
  };
  const same = (a: Rect | null, b: Rect): boolean =>
    a !== null && a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;

  const behind = (pid: number): WindowBehind => {
    const ours = (hwnd: bigint) => win.pidOf(hwnd) === pid;
    const before = new Set(win.chromeWindows());
    const { left, main, mainPixels, toUnits } = screens();
    let openedAt = Infinity;
    let over = false;
    const fresh = () => win.chromeWindows().filter((h) => !before.has(h) && !placed.has(h) && ours(h) && win.isOpen(h));
    const bringIn = async (born: bigint): Promise<bigint | null> => {
      // As large as the person's Chrome, so that the page has a usual size.
      const theirs = win.chromeWindows().find((h) => h !== born && !placed.has(h) && ours(h) && win.isOpen(h) && win.isOrdinary(h) && !outside(h));
      const rect = (theirs === undefined ? null : win.rectOf(theirs)) ?? mainPixels;
      win.toBottom(born, rect);
      const moved = Date.now() + MOVES_MS;
      while (outside(born)) {
        if (Date.now() >= moved) return null;
        await pause(LOOK_MS);
      }
      placed.set(born, { pid, seen: false });
      if (!watch) {
        watch = setInterval(look, FRONT_LOOK_MS);
        watch.unref?.();
      }
      await pause(SETTLES_MS);
      if (!same(win.rectOf(born), rect) && win.frontWindow() !== born) win.toBottom(born, rect);
      return born;
    };
    return {
      spot: { left: Math.round(left) - MARGIN, top: 100, ...SIZE },
      inside: main,
      opened: () => { openedAt = Date.now(); },
      cancel: () => { over = true; },
      adopt: async (bounds) => {
        const near = (a: number, b: number) => Math.abs(a - b) <= 2;
        const alike = fresh().filter((h) => {
          const rect = win.rectOf(h);
          const at = rect && toUnits(rect);
          return at && near(at.left, bounds.left) && near(at.top, bounds.top) && near(at.width, bounds.width) && near(at.height, bounds.height);
        });
        // One the person opened is in front; ours never is.
        return alike.length === 1 && alike[0] !== win.frontWindow() ? bringIn(alike[0]) : null;
      },
      place: async () => {
        const until = Date.now() + APPEARS_MS;
        // New, of this Chrome, and outside every screen: never a window the
        // person opens in the same moment.
        const find = () => fresh().find(outside);
        let born = find();
        while (born === undefined) {
          if (over || Date.now() >= until || Date.now() - openedAt > MISSED_MS) return null;
          await pause(LOOK_MS);
          born = find();
        }
        return bringIn(born);
      },
    };
  };
  return {
    behind,
    isTheirs: (hwnd) => {
      look();
      const window = placed.get(hwnd);
      return !window || window.seen || win.pidOf(hwnd) !== window.pid;
    },
    toFront: (hwnd) => {
      const window = placed.get(hwnd);
      if (!window || win.pidOf(hwnd) !== window.pid) return;
      window.seen = true;
      win.toFront(hwnd);
    },
    close: win.close,
  };
}

interface Koffi {
  load(lib: string): { func(proto: string): (...args: unknown[]) => unknown };
}

/** user32 through koffi. Throws if unavailable. */
export function loadWindowCalls(): WindowCalls {
  // Runtime require, external to every bundle (its binary sits beside the package).
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const koffi = require('koffi') as Koffi;
  const user32 = koffi.load('user32.dll');
  const FindWindowExW = user32.func('intptr __stdcall FindWindowExW(intptr parent, intptr after, const char16_t *cls, const char16_t *title)');
  const GetWindowThreadProcessId = user32.func('uint32 __stdcall GetWindowThreadProcessId(intptr hwnd, _Out_ uint32 *pid)');
  const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(intptr hwnd)');
  const IsIconic = user32.func('bool __stdcall IsIconic(intptr hwnd)');
  const InternalGetWindowText = user32.func('int32 __stdcall InternalGetWindowText(intptr hwnd, _Out_ uint16 *text, int32 max)');
  const GetWindowRect = user32.func('bool __stdcall GetWindowRect(intptr hwnd, _Out_ int32 *rect)');
  const GetSystemMetrics = user32.func('int32 __stdcall GetSystemMetrics(int32 index)');
  const SetWindowPos = user32.func('bool __stdcall SetWindowPos(intptr hwnd, intptr after, int32 x, int32 y, int32 cx, int32 cy, uint32 flags)');
  const GetForegroundWindow = user32.func('intptr __stdcall GetForegroundWindow()');
  const SetForegroundWindow = user32.func('bool __stdcall SetForegroundWindow(intptr hwnd)');
  const ShowWindowAsync = user32.func('bool __stdcall ShowWindowAsync(intptr hwnd, int32 cmd)');
  const SW_RESTORE = 9;
  const SM_XVIRTUALSCREEN = 76;
  const HWND_BOTTOM = 1n;
  const SWP_NOACTIVATE = 0x0010;
  const SWP_ASYNCWINDOWPOS = 0x4000;
  const GetWindowLongW = user32.func('int32 __stdcall GetWindowLongW(intptr hwnd, int32 index)');
  const GWL_EXSTYLE = -20;
  const WS_EX_TOPMOST = 0x8;
  const DwmGetWindowAttribute = koffi.load('dwmapi.dll').func('int32 __stdcall DwmGetWindowAttribute(intptr hwnd, uint32 attribute, _Out_ uint32 *value, uint32 size)');
  const DWMWA_CLOAKED = 14;
  const PostMessageW = user32.func('bool __stdcall PostMessageW(intptr hwnd, uint32 msg, uintptr wparam, intptr lparam)');
  const WM_CLOSE = 0x0010;
  return {
    chromeWindows: () => {
      const found: bigint[] = [];
      // Bounded: the order can change between two calls.
      for (let last = 0n; found.length < 500;) {
        last = BigInt(FindWindowExW(0n, last, 'Chrome_WidgetWin_1', null) as bigint | number);
        if (last === 0n || found.includes(last)) break;
        found.push(last);
      }
      return found;
    },
    pidOf: (hwnd) => {
      const pid = [0];
      return Number(GetWindowThreadProcessId(hwnd, pid)) === 0 ? 0 : pid[0];
    },
    isOpen: (hwnd) => {
      const text = new Uint16Array(2);
      // Not GetWindowText: it can wait for the other program.
      return Boolean(IsWindowVisible(hwnd)) && !IsIconic(hwnd) && Number(InternalGetWindowText(hwnd, text, 2)) > 0;
    },
    isOrdinary: (hwnd) => {
      const cloaked = [0];
      return (Number(GetWindowLongW(hwnd, GWL_EXSTYLE)) & WS_EX_TOPMOST) === 0
        && !(Number(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, cloaked, 4)) === 0 && cloaked[0] !== 0);
    },
    rectOf: (hwnd) => {
      const r = new Int32Array(4);
      return GetWindowRect(hwnd, r) ? { left: r[0], top: r[1], right: r[2], bottom: r[3] } : null;
    },
    screensLeft: () => Number(GetSystemMetrics(SM_XVIRTUALSCREEN)),
    toBottom: (hwnd, r) => {
      SetWindowPos(hwnd, HWND_BOTTOM, r.left, r.top, r.right - r.left, r.bottom - r.top, SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
    },
    frontWindow: () => BigInt(GetForegroundWindow() as bigint | number),
    toFront: (hwnd) => {
      if (IsIconic(hwnd)) ShowWindowAsync(hwnd, SW_RESTORE);
      SetForegroundWindow(hwnd);
    },
    close: (hwnd) => { PostMessageW(hwnd, WM_CLOSE, 0, 0); },
  };
}
