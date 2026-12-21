// Where a long message folds: only when the fold hides something, and never
// through a line, a code block or a table.
import { describe, expect, it } from 'vitest';
import { FOLD_LINE_PX, FOLD_PX, foldCut, type FoldBox } from '../messageFold';

/** `n` lines of text from `top` (an 18px glyph box in a 24px line). */
const lines = (n: number, top = 0): FoldBox[] => Array.from({ length: n }, (_, i) => ({ top: top + i * FOLD_LINE_PX + 3, bottom: top + i * FOLD_LINE_PX + 21 }));

describe('foldCut', () => {
  it('a message 12 lines show whole, or all but one line, does not fold', () => {
    expect(foldCut(10 * FOLD_LINE_PX, lines(10), [])).toBeNull();
    expect(foldCut(13 * FOLD_LINE_PX, lines(13), [])).toBeNull();
    expect(foldCut(14 * FOLD_LINE_PX, lines(14), [])).toBe(FOLD_PX);
  });

  it('paragraph gaps move the cut to the top of the line it would run through', () => {
    // Two paragraphs, 10px apart: the 12th line spans 277–295.
    const text = [...lines(6), ...lines(12, 6 * FOLD_LINE_PX + 10)];
    const cut = foldCut(18 * FOLD_LINE_PX + 10, text, [])!;
    expect(cut).toBe(text[11].top);
    expect(text.some((l) => l.top < cut && l.bottom > cut)).toBe(false);
  });

  it('a code block or table that starts past the first third is left out whole', () => {
    const block = { top: 200, bottom: 420 };
    expect(foldCut(600, [...lines(8), ...lines(9, 204)], [block])).toBe(200);
  });

  it('a heading left last above the cut goes under it', () => {
    const text = [...lines(9), ...lines(1, 240), ...lines(8, 274)];
    const heading = { top: 240, bottom: 264 };
    expect(foldCut(600, text, [])).toBe(277);
    expect(foldCut(600, text, [], [heading])).toBe(240);
    // One with a line of its section above the cut stays.
    expect(foldCut(600, text, [], [{ top: 192, bottom: 216 }])).toBe(277);
  });

  it('one that starts at the top is cut between two of its lines', () => {
    const rows = lines(20, 10);
    const cut = foldCut(500, rows, [{ top: 0, bottom: 500 }])!;
    expect(cut).toBeGreaterThan(FOLD_PX / 2);
    expect(rows.some((l) => l.top < cut && l.bottom > cut)).toBe(false);
  });
});
