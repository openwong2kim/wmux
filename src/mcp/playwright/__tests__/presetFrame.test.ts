import { beforeEach, describe, expect, it, vi } from 'vitest';

const { confirmDisplayPixelRatio, emulatedPixelRatio, useDisplayPixelRatio } = vi.hoisted(() => ({
  confirmDisplayPixelRatio: vi.fn(),
  emulatedPixelRatio: vi.fn(),
  useDisplayPixelRatio: vi.fn(async () => undefined),
}));
vi.mock('../ua-emulation', () => ({ confirmDisplayPixelRatio, emulatedPixelRatio, useDisplayPixelRatio }));

import { matchPresetFrame } from '../presetFrame';

const page = { evaluate: async () => 2 } as never;

/** A target in an iframe drawn 500 px wide. `drawn` null is a same-origin frame, `frame: false` the page itself. */
function target({
  drawn = 500,
  reported = () => 500,
  frame = true,
}: { drawn?: number | null; reported?: () => number; frame?: boolean } = {}) {
  const owner = { evaluate: async () => drawn, dispose: async () => undefined };
  const main = { parentFrame: () => null };
  const inner = { parentFrame: () => main, frameElement: async () => owner, evaluate: async () => reported() };
  return { ownerFrame: async () => (frame ? inner : main) } as never;
}

beforeEach(() => {
  useDisplayPixelRatio.mockClear();
  confirmDisplayPixelRatio.mockClear();
  emulatedPixelRatio.mockReturnValue({ ratio: 3, display: 2 });
});

describe('matchPresetFrame', () => {
  // The frame can take its wrong size after it was asked. Deciding by its
  // answer let 1 tap in 30 press another element.
  it('switches although the frame still reports its right size', async () => {
    const note = await matchPresetFrame(page, target());
    expect(useDisplayPixelRatio).toHaveBeenCalledTimes(1);
    expect(note).toContain('switched from 3 to 2');
  });

  it('waits after the switch until the frame reports its right size', async () => {
    const sizes = [333, 333, 333, 500];
    expect(await matchPresetFrame(page, target({ reported: () => sizes.shift() ?? 500 }))).toContain('switched');
    expect(sizes).toEqual([]);
  });

  it('refuses the action when the frame keeps its wrong size', async () => {
    await expect(matchPresetFrame(page, target({ reported: () => 333 }))).rejects.toThrow('browser_emulate device:null');
    // Unconfirmed, so the next action is checked again.
    expect(confirmDisplayPixelRatio).not.toHaveBeenCalled();
  });

  it.each([
    ['the target is in the page itself', target({ frame: false }), { ratio: 3, display: 2 }],
    ['the iframe is same-origin', target({ drawn: null }), { ratio: 3, display: 2 }],
    ['no preset gives a ratio of its own', target(), undefined],
  ])('leaves the preset alone when %s', async (_name, el, emulated) => {
    emulatedPixelRatio.mockReturnValue(emulated);
    expect(await matchPresetFrame(page, el)).toBe('');
    expect(useDisplayPixelRatio).not.toHaveBeenCalled();
  });
});
