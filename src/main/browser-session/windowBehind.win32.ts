// Windows: puts a new Chrome window of an agent's directly behind the person's
// own, without it ever taking the front. CDP can open a window that is not
// activated, but not say where it goes in the Z order, so Chrome is asked for
// it outside every screen and one SetWindowPos brings it in, behind.
//
// Never left outside: Chrome remembers where its last window was, and would
// open the person's next one there.

/** The user32 calls. A fake stands in for them in tests. */
export interface WindowCalls {
  /** Top-level windows of Chrome's class, topmost first. */
  chromeWindows(): bigint[];
  pidOf(hwnd: bigint): number;
  /** Shown, with a title, and not minimized. */
  isOpen(hwnd: bigint): boolean;
  rectOf(hwnd: bigint): Rect | null;
  /** The left edge of all screens together, in the same pixels as rectOf. */
  screensLeft(): number;
  /** Moves without activating; `after` is the window to go behind, or null for behind all. Off main's thread. */
  move(hwnd: bigint, after: bigint | null, rect: Rect): Promise<boolean>;
  frontWindow(): bigint;
  toFront(hwnd: bigint): void;
}

export interface Rect { left: number; top: number; right: number; bottom: number }

/** Where CDP is asked to open the window, in Chrome's own units. */
export interface Spot { left: number; top: number; width: number; height: number }

export interface WindowBehind {
  spot: Spot;
  /** Resolves with the window Chrome opens at `spot` once it is behind the person's, or null. */
  place(): Promise<bigint | null>;
  /** Chrome says the window is open. */
  opened(): void;
  /** No longer wait for the window. */
  cancel(): void;
}

export interface WindowPlacer {
  /** For a window the Chrome with this process id is about to open. */
  behind(pid: number): WindowBehind;
  /** The window was the front window at some time since: the person has seen it. */
  wasInFront(hwnd: bigint): boolean;
  /** For the person's own click in wmux, which has the front then and may give it away. */
  toFront(hwnd: bigint): void;
}

/** How long Chrome may take to show the window after it was asked. */
export const APPEARS_MS = 5_000;
/** A maximized window moves onto the screen by itself soon after it is shown, so this has to be quick. */
const LOOK_MS = 2;
/** After Chrome said so: still not seen outside the screens, so it went onto one by itself. */
const MISSED_MS = 300;
/** How often to look whether the person has one of the windows in front. */
export const FRONT_LOOK_MS = 500;
const SIZE = { width: 1200, height: 800 };
const MARGIN = 4_000;

/**
 * The placer while agents may not take the person's front, else null. Null for
 * good where user32 cannot be loaded: agents' tabs then open the usual way.
 */
export function windowPlacerWhen(
  staysBehind: () => boolean,
  screens: () => { left: number; area: Rect },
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

/**
 * `screens`: the left edge of all screens in Chrome's units, and, in pixels,
 * where a window goes when the person has no open Chrome window.
 */
export function createWindowPlacer(win: WindowCalls, screens: () => { left: number; area: Rect }): WindowPlacer {
  // Handles of the windows put behind so far, checked again before use.
  const placed = new Set<bigint>();
  const seen = new Set<bigint>();
  let watch: ReturnType<typeof setInterval> | undefined;

  const look = (): void => {
    const front = win.frontWindow();
    if (placed.has(front)) seen.add(front);
  };

  const outside = (rect: Rect | null, left: number): boolean => rect !== null && rect.right <= left;

  const behind = (pid: number): WindowBehind => {
    const ours = (hwnd: bigint) => win.pidOf(hwnd) === pid;
    const before = new Set(win.chromeWindows());
    for (const hwnd of [...placed]) {
      if (before.has(hwnd) && ours(hwnd)) continue;
      placed.delete(hwnd);
      seen.delete(hwnd);
    }
    const { left, area } = screens();
    let over = false;
    let openedAt = Infinity;
    return {
      spot: { left: Math.round(left) - MARGIN, top: 100, ...SIZE },
      opened: () => { openedAt = Date.now(); },
      cancel: () => { over = true; },
      place: async () => {
        const until = Date.now() + APPEARS_MS;
        while (!over && Date.now() < until) {
          const edge = win.screensLeft();
          // New, of this Chrome, and outside every screen: never a window the
          // person opens in the same moment.
          const fresh = win.chromeWindows().filter((h) => !before.has(h) && ours(h) && win.isOpen(h));
          let born = fresh.find((h) => outside(win.rectOf(h), edge));
          // One the person opened is in front; ours never is.
          if (born === undefined && Date.now() - openedAt > MISSED_MS && fresh.length === 1 && fresh[0] !== win.frontWindow()) born = fresh[0];
          if (born === undefined) {
            await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
            continue;
          }
          const theirs = win.chromeWindows().find((h) => h !== born && !placed.has(h) && ours(h) && win.isOpen(h) && !outside(win.rectOf(h), edge));
          const rect = theirs === undefined ? null : win.rectOf(theirs);
          const moved = await win.move(born, theirs !== undefined && rect ? theirs : null, rect ?? area);
          if (!moved || outside(win.rectOf(born), edge)) return null;
          placed.add(born);
          if (!watch) {
            watch = setInterval(look, FRONT_LOOK_MS);
            watch.unref?.();
          }
          return born;
        }
        return null;
      },
    };
  };
  return {
    behind,
    wasInFront: (hwnd) => {
      look();
      return seen.has(hwnd);
    },
    toFront: (hwnd) => {
      if (placed.has(hwnd)) seen.add(hwnd);
      win.toFront(hwnd);
    },
  };
}

interface Koffi {
  load(lib: string): { func(proto: string): ((...args: unknown[]) => unknown) & { async(...args: unknown[]): void } };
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
    rectOf: (hwnd) => {
      const r = new Int32Array(4);
      return GetWindowRect(hwnd, r) ? { left: r[0], top: r[1], right: r[2], bottom: r[3] } : null;
    },
    screensLeft: () => Number(GetSystemMetrics(SM_XVIRTUALSCREEN)),
    // On a worker thread: it waits for Chrome's own thread.
    move: (hwnd, after, r) => new Promise((resolve) => {
      SetWindowPos.async(hwnd, after ?? HWND_BOTTOM, r.left, r.top, r.right - r.left, r.bottom - r.top, SWP_NOACTIVATE,
        (err: unknown, ok: unknown) => resolve(!err && Boolean(ok)));
    }),
    frontWindow: () => BigInt(GetForegroundWindow() as bigint | number),
    toFront: (hwnd) => {
      if (IsIconic(hwnd)) ShowWindowAsync(hwnd, SW_RESTORE);
      SetForegroundWindow(hwnd);
    },
  };
}
