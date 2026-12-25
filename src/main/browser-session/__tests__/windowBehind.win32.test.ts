// @wmux-lane unit — every user32 call goes through a fake; nothing here reaches the OS.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWindowPlacer, FRONT_LOOK_MS, MISSED_MS, windowPlacerWhen, type Rect, type WindowCalls } from '../windowBehind.win32';

const CHROME = 10;
const rect = (left: number, width = 800): Rect => ({ left, top: 0, right: left + width, bottom: 600 });
interface FakeWindow { hwnd: bigint; pid: number; rect: Rect; open?: boolean; ordinary?: boolean }

/** `windows` is the Z order, topmost first. */
function fake(windows: FakeWindow[], front = 0n) {
  const get = (h: bigint) => windows.find((w) => w.hwnd === h);
  const state = { front, moves: [] as Array<{ hwnd: bigint; rect: Rect }>, onMove: (w: FakeWindow, to: Rect) => { w.rect = to; } };
  const calls: WindowCalls = {
    chromeWindows: () => windows.map((w) => w.hwnd),
    pidOf: (h) => get(h)?.pid ?? 0,
    isOpen: (h) => get(h)?.open !== false,
    isOrdinary: (h) => get(h)?.ordinary !== false,
    rectOf: (h) => get(h)?.rect ?? null,
    screensLeft: () => -1920,
    toBottom: (hwnd, to) => {
      state.moves.push({ hwnd, rect: to });
      const w = get(hwnd);
      if (w) state.onMove(w, to);
    },
    frontWindow: () => state.front,
    toFront: (h) => { state.front = h; },
    close: () => undefined,
  };
  return { calls, state };
}
const mainPixels: Rect = { left: 0, top: 0, right: 1920, bottom: 1040 };
const screens = () => ({ left: -1920, main: { left: 0, top: 0, width: 1920, height: 1040 }, mainPixels, toUnits: (r: Rect) => ({ left: r.left, top: r.top, width: r.right - r.left, height: r.bottom - r.top }) });
const OUTSIDE = rect(-5920);

describe('createWindowPlacer', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('asks for a place left of every screen and brings the window in as large as the person\'s Chrome', async () => {
    const windows: FakeWindow[] = [
      { hwnd: 9n, pid: 77, rect: rect(1) }, // another Chrome
      { hwnd: 8n, pid: CHROME, rect: rect(2, 200), ordinary: false }, // picture-in-picture
      { hwnd: 1n, pid: CHROME, rect: rect(5), open: false }, // minimized
      { hwnd: 2n, pid: CHROME, rect: rect(50) },
    ];
    const { calls, state } = fake(windows, 2n);
    const behind = createWindowPlacer(calls, screens).behind(CHROME);
    expect(behind.spot.left + behind.spot.width).toBeLessThan(-1920);
    const placed = behind.place();
    // The person opens a window in the same moment, on a screen.
    windows.push({ hwnd: 4n, pid: CHROME, rect: rect(20) }, { hwnd: 5n, pid: CHROME, rect: OUTSIDE });
    await vi.advanceTimersByTimeAsync(300);
    expect(await placed).toBe(5n);
    expect(state.moves).toEqual([{ hwnd: 5n, rect: rect(50) }]);
    expect(state.front).toBe(2n);
  });

  it('fills the main screen without a Chrome window of the person\'s, also when agents have some', async () => {
    const windows: FakeWindow[] = [];
    const { calls, state } = fake(windows);
    const placer = createWindowPlacer(calls, screens);
    for (const hwnd of [5n, 6n]) {
      const placed = placer.behind(CHROME).place();
      windows.push({ hwnd, pid: CHROME, rect: OUTSIDE });
      await vi.advanceTimersByTimeAsync(300);
      expect(await placed).toBe(hwnd);
    }
    expect(state.moves.map((m) => m.rect)).toEqual([mainPixels, mainPixels]);
  });

  it('sets the size once more when a screen with another scale changed it', async () => {
    const windows: FakeWindow[] = [{ hwnd: 2n, pid: CHROME, rect: rect(50) }];
    const { calls, state } = fake(windows, 2n);
    state.onMove = (w, to) => { w.rect = state.moves.length === 1 ? rect(50, 1200) : to; };
    const placed = createWindowPlacer(calls, screens).behind(CHROME).place();
    windows.push({ hwnd: 5n, pid: CHROME, rect: OUTSIDE });
    await vi.advanceTimersByTimeAsync(300);
    await placed;
    expect(windows[1].rect).toEqual(rect(50));
  });

  it('never takes a window that is on a screen, and gives up when it cannot move its own', async () => {
    const windows: FakeWindow[] = [];
    const { calls, state } = fake(windows);
    const placer = createWindowPlacer(calls, screens);
    const first = placer.behind(CHROME);
    const missed = first.place();
    windows.push({ hwnd: 5n, pid: CHROME, rect: rect(0) });
    first.opened();
    await vi.advanceTimersByTimeAsync(MISSED_MS + 10);
    expect(await missed).toBeNull();
    expect(state.moves).toEqual([]);
    // Then Chrome's own bounds tell it from one the person opened.
    windows.push({ hwnd: 7n, pid: CHROME, rect: rect(300) });
    expect(await first.adopt({ left: 9, top: 9, width: 9, height: 9 })).toBeNull();
    const adopted = first.adopt({ left: 1, top: 0, width: 800, height: 600 });
    await vi.advanceTimersByTimeAsync(300);
    expect(await adopted).toBe(5n);

    state.onMove = () => undefined;
    const stuck = placer.behind(CHROME).place();
    windows.push({ hwnd: 6n, pid: CHROME, rect: OUTSIDE });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await stuck).toBeNull();
  });

  it('a window is the person\'s once it was in front, or when it is gone', async () => {
    const windows: FakeWindow[] = [];
    const { calls, state } = fake(windows);
    const placer = createWindowPlacer(calls, screens);
    for (const hwnd of [5n, 6n]) {
      const placed = placer.behind(CHROME).place();
      windows.push({ hwnd, pid: CHROME, rect: OUTSIDE });
      await vi.advanceTimersByTimeAsync(300);
      await placed;
    }
    expect([placer.isTheirs(5n), placer.isTheirs(6n)]).toEqual([false, false]);
    state.front = 5n;
    await vi.advanceTimersByTimeAsync(FRONT_LOOK_MS);
    state.front = 2n;
    windows.pop();
    expect([placer.isTheirs(5n), placer.isTheirs(6n)]).toEqual([true, true]);
  });
});

describe('windowPlacerWhen', () => {
  it('follows the setting, and is off for good where user32 is missing', () => {
    let behind = false;
    const load = vi.fn(() => fake([]).calls);
    const get = windowPlacerWhen(() => behind, screens, load);
    expect(get()).toBeNull();
    expect(load).not.toHaveBeenCalled();
    behind = true;
    expect(get()).not.toBeNull();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const broken = vi.fn(() => { throw new Error('no koffi'); });
    const none = windowPlacerWhen(() => true, screens, broken);
    expect([none(), none()]).toEqual([null, null]);
    expect(broken).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
