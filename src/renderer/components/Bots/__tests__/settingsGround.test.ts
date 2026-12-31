// The settings page draws its cards on a filled ground with no ring (bots.css):
// the step between the two must show, and muted text must read on both, in
// every built-in look and in a custom theme whose own text is legible.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { UI_THEME_TOKENS, deriveBuiltinPalette, type BuiltinThemeId } from '../../../themes';
import { mixHex } from '../../../tailwindPalette';

const css = readFileSync(path.join(__dirname, '..', 'bots.css'), 'utf8');
const page = /\.wmux-bot-settings \{([^}]*)\}/.exec(css)?.[1] ?? '';
const FILL = Number(/--bots-fill: color-mix\(in srgb, var\(--text-main\) (\d+)%/.exec(css)?.[1]) / 100;
const RAISE = Number(/--bots-raise: color-mix\(in srgb, white (\d+)%/.exec(page)?.[1]) / 100;

const LIFT = Number(/--bots-lift: (\d+)%/.exec(page)?.[1]) / 100;
const lifted = /:root:is\(([^)]*)\) \.wmux-bot-settings \{ --bots-lift: (\d+)%/.exec(css);
const liftOf = (id: string) => (lifted?.[1].includes(`"${id}"`) ? Number(lifted[2]) / 100 : LIFT);

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const ground = (base: string, text: string) => mixHex(base, text, FILL);
const card = (base: string) => mixHex(base, '#FFFFFF', RAISE);
const grey = (v: number) => `#${v.toString(16).padStart(2, '0').repeat(3)}`;

describe('the settings page\'s ground and cards', () => {
  const looks = Object.keys(UI_THEME_TOKENS) as BuiltinThemeId[];

  it('is the fill, and a card on it has no ring', () => {
    expect(page).toMatch(/background:\s*var\(--bots-fill\)/);
    expect(css).toMatch(/\.wmux-bot-settings \.wmux-bots-group \{ padding: 0; background: transparent; \}/);
  });

  it('a card is lighter than the ground by a step that shows, in every look', () => {
    const flat = looks.flatMap((id) => {
      const { bgBase, textMain } = deriveBuiltinPalette(id);
      const got = contrast(card(bgBase), ground(bgBase, textMain));
      return got >= 1.08 && luminance(card(bgBase)) > luminance(ground(bgBase, textMain)) ? [] : [`${id} ${got.toFixed(3)}`];
    });
    expect(flat).toEqual([]);
  });

  it('and in a custom theme, for any grey ground its text reads on', () => {
    const flat: string[] = [];
    for (let b = 0; b <= 255; b += 5) {
      for (let c = 0; c <= 255; c += 5) {
        const [base, text] = [grey(b), grey(c)];
        if (contrast(base, text) >= 4.5 && contrast(card(base), ground(base, text)) < 1.05) flat.push(`${base} ${text} ${contrast(card(base), ground(base, text)).toFixed(3)}`);
      }
    }
    expect(flat).toEqual([]);
  });

  it('keeps the text of names and lines readable on both', () => {
    const low = looks.flatMap((id) => {
      const { bgBase, textMain, textSub, textSubtle } = deriveBuiltinPalette(id);
      const lift = (text: string) => mixHex(text, textMain, liftOf(id));
      return [ground(bgBase, textMain), card(bgBase)].flatMap((on) => [textMain, lift(textSub), lift(textSubtle)].flatMap((text) => (contrast(text, on) >= 4.5 ? [] : [`${id} ${text} on ${on} ${contrast(text, on).toFixed(2)}`])));
    });
    expect(low).toEqual([]);
  });
});
