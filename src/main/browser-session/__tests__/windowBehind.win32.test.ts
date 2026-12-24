// @wmux-lane unit — every user32 call goes through a fake; nothing here reaches the OS.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPEARS_MS, createWindowPlacer, FRONT_LOOK_MS, windowPlacerWhen, type Rect, type WindowCalls } from '../windowBehind.win32';

const CHROME = 10;
const rect = (left: number, top = 0, right = left + 800, bottom = top + 600): Rect => ({ left, top, right, bottom });
interface FakeWindow { hwnd: bigint; pid: number; rect: Rect; open?: boolean }

/** `windows` is the Z order, topmost first. */
function fake(windows: FakeWindow[], front = 0n) {
  const get = (h: bigint) => windows.find((w) => w.hwnd === h);
  const state = { front, moves: [] as Array<{ hwnd: bigint; after: bigint | null; rect: Rect }>, refuse: false };
  const calls: WindowCalls = {
    chromeWindows: () => windows.map((w) => w.hwnd),
    pidOf: (h) => get(h)?.pid ?? 0,
    isOpen: (h) => get(h)?.open !== false,
    rectOf: (h) => get(h)?.rect ?? null,
    screensLeft: () => -1920,
    move: async (hwnd, after, to) => {
      state.moves.push({ hwnd, after, rect: to });
      const w = get(hwnd);
      if (state.refuse || !w) return false;
      w.rect = to;
      return true;
    },
    frontWindow: () => state.front,
    toFront: (h) => { state.front = h; },
  };
  return { calls, state };
}
const area = rect(0, 0, 1920, 1040);
const screens = () => ({ left: -1920, area });

describe('createWindowPlacer', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('asks for a place left of every screen and moves the window behind the person\'s topmost Chrome window', async () => {
    const windows: FakeWindow[] = [
      { hwnd: 9n, pid: 77, rect: rect(0) }, // another Chrome
      { hwnd: 1n, pid: CHROME, rect: rect(5), open: false }, // minimized
      { hwnd: 2n, pid: CHROME, rect: rect(50) },
      { hwnd: 3n, pid: CHROME, rect: rect(90) },
    ];
    const { calls, state } = fake(windows, 2n);
    const behind = createWindowPlacer(calls, screens).behind(CHROME);
    expect(behind.spot.left + behind.spot.width).toBeLessThan(-1920);
    const placed = behind.place();
    // The person opens a window in the same moment: it is on a screen, and in front.
    windows.unshift({ hwnd: 4n, pid: CHROME, rect: rect(20) });
    windows.push({ hwnd: 5n, pid: CHROME, rect: rect(-5920) });
    await vi.advanceTimersByTimeAsync(10);
    expect(await placed).toBe(5n);
    expect(state.moves).toEqual([{ hwnd: 5n, after: 4n, rect: rect(20) }]);
    expect(state.front).toBe(2n);
  });

  it('goes behind the person\'s window, not behind one it placed itself, and behind all without one', async () => {
    const windows: FakeWindow[] = [];
    const { calls, state } = fake(windows);
    const placer = createWindowPlacer(calls, screens);
    for (const hwnd of [5n, 6n]) {
      const placed = placer.behind(CHROME).place();
      windows.push({ hwnd, pid: CHROME, rect: rect(-5920) });
      await vi.advanceTimersByTimeAsync(10);
      expect(await placed).toBe(hwnd);
    }
    expect(state.moves.map((m) => [m.after, m.rect])).toEqual([[null, area], [null, area]]);
  });

  it('takes a new window that moved onto the screen by itself, but never the front window', async () => {
    const windows: FakeWindow[] = [{ hwnd: 2n, pid: CHROME, rect: rect(50) }];
    const { calls, state } = fake(windows, 2n);
    const placer = createWindowPlacer(calls, screens);
    const first = placer.behind(CHROME);
    const placed = first.place();
    windows.unshift({ hwnd: 5n, pid: CHROME, rect: rect(0) });
    first.opened();
    await vi.advanceTimersByTimeAsync(400);
    expect(await placed).toBe(5n);

    const second = placer.behind(CHROME);
    const never = second.place();
    windows.unshift({ hwnd: 6n, pid: CHROME, rect: rect(0) });
    state.front = 6n;
    second.opened();
    await vi.advanceTimersByTimeAsync(APPEARS_MS + 10);
    expect(await never).toBeNull();
    expect(state.moves).toHaveLength(1);
  });

  it('says so when Windows does not move the window', async () => {
    const windows: FakeWindow[] = [];
    const { calls, state } = fake(windows);
    state.refuse = true;
    const placed = createWindowPlacer(calls, screens).behind(CHROME).place();
    windows.push({ hwnd: 5n, pid: CHROME, rect: rect(-5920) });
    await vi.advanceTimersByTimeAsync(10);
    expect(await placed).toBeNull();
  });

  it('remembers that a window was in front', async () => {
    const windows: FakeWindow[] = [];
    const { calls, state } = fake(windows);
    const placer = createWindowPlacer(calls, screens);
    const placed = placer.behind(CHROME).place();
    windows.push({ hwnd: 5n, pid: CHROME, rect: rect(-5920) });
    await vi.advanceTimersByTimeAsync(10);
    await placed;
    expect(placer.wasInFront(5n)).toBe(false);
    state.front = 5n;
    await vi.advanceTimersByTimeAsync(FRONT_LOOK_MS);
    state.front = 2n;
    expect(placer.wasInFront(5n)).toBe(true);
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
