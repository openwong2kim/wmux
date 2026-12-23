import { describe, expect, it } from 'vitest';
import { dragEnds } from '../dragEnds';

const page = { viewportSize: () => ({ width: 800, height: 600 }) } as never;

/** An element with this layout box, all of it showing. */
function boxed(box: { x: number; y: number; width: number; height: number }) {
  const visible = box.width > 0 && box.height > 0 ? box : null;
  return {
    boundingBox: async () => box,
    evaluate: async () => ({ origin: box, scale: { x: 1, y: 1 }, visible, framed: false }),
  } as never;
}

describe('dragEnds', () => {
  // A split-pane handle drawn by ::after, or an empty list, has a side of 0.
  it('takes an element without width where it is', async () => {
    const card = boxed({ x: 0, y: 0, width: 40, height: 40 });
    expect(await dragEnds(page, boxed({ x: 300, y: 0, width: 0, height: 400 }), card)).toEqual([
      { x: 300, y: 200 },
      { x: 20, y: 20 },
    ]);
  });

  it('refuses one that is off the screen', async () => {
    const card = boxed({ x: 0, y: 0, width: 40, height: 40 });
    await expect(dragEnds(page, card, boxed({ x: 300, y: 900, width: 0, height: 40 }))).rejects.toThrow('the target is out of view');
  });
});
