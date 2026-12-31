// The page's tinted fills (bots.css) on every built-in look: the owner's
// bubble in each bot's hue (--bots-tint), and a dangerous go-ahead's light red (--bots-no).
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { UI_THEME_TOKENS, deriveBuiltinPalette, type BuiltinThemeId } from '../../../themes';
import { isLight, mixHex } from '../../../tailwindPalette';
import { BOT_IDENTITY_HUES } from '../../Room/BotAvatar';

const css = readFileSync(path.join(__dirname, '..', 'bots.css'), 'utf8');
const [dark, light] = [...css.matchAll(/--bots-tint: (\d+)%/g)].map((m) => Number(m[1]) / 100);
const lightLooks = [...(/:root:is\(([^)]*)\) \.wmux-bots \{ --bots-tint/.exec(css)?.[1] ?? '').matchAll(/data-theme="([\w-]+)"/g)].map((m) => m[1]);

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

describe('the owner\'s bubble', () => {
  const looks = Object.keys(UI_THEME_TOKENS) as BuiltinThemeId[];

  it('takes the light share on exactly the light looks', () => {
    expect(light).toBeLessThan(dark);
    expect(looks.filter((id) => isLight(deriveBuiltinPalette(id).bgBase)).sort()).toEqual([...lightLooks].sort());
  });

  it('keeps its text at 4.5:1 or better on every look and hue', () => {
    const low: string[] = [];
    for (const id of looks) {
      const { bgBase, textMain } = deriveBuiltinPalette(id);
      for (const hue of BOT_IDENTITY_HUES) {
        const got = contrast(textMain, mixHex(bgBase, hue, lightLooks.includes(id) ? light : dark));
        if (got < 4.5) low.push(`${id} ${hue} ${got.toFixed(2)}`);
      }
    }
    expect(low).toEqual([]);
  });
});

describe('the go-ahead of a dangerous act', () => {
  it('reads at 4.5:1 or better on its light red', () => {
    const share = (name: string): number => Number(new RegExp(`--${name}: color-mix\\(in srgb, var\\(--accent-red\\) (\\d+)%`).exec(css)?.[1]) / 100;
    const low = (Object.keys(UI_THEME_TOKENS) as BuiltinThemeId[]).flatMap((id) => {
      const { bgBase, textMain, accentRed } = deriveBuiltinPalette(id);
      const got = contrast(mixHex(textMain, accentRed, share('bots-no-text')), mixHex(bgBase, accentRed, share('bots-no')));
      return got >= 4.5 ? [] : [`${id} ${got.toFixed(2)}`];
    });
    expect(low).toEqual([]);
  });
});
