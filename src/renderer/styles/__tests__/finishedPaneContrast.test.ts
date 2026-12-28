// A finished pane's fill lies over the terminal's text and its background. The
// terminal's default text must keep 4.5:1 through it in every look.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { THEME_OPTIONS, XTERM_THEMES, deriveBuiltinPalette, type BuiltinThemeId } from '../../themes';

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const luminance = (c: number[]) => {
  const [r, g, b] = c.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: number[], b: number[]) => {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
};

const css = readFileSync(path.join(__dirname, '../globals.css'), 'utf8');
const share = Number(/pane-finished-fill[^{]*\{\s*opacity: 1;\s*background: color-mix\(in srgb, var\(--accent-green\) (\d+)%/.exec(css)?.[1]) / 100;

describe('the fill of a finished pane', () => {
  it.each(THEME_OPTIONS.map((o) => o.value).filter((id): id is BuiltinThemeId => id !== 'custom'))('%s: default terminal text keeps 4.5:1', (id) => {
    const green = rgb(deriveBuiltinPalette(id).accentGreen);
    const through = (hex: string) => rgb(hex).map((v, i) => v * (1 - share) + green[i] * share);
    expect(ratio(through(XTERM_THEMES[id].foreground), through(XTERM_THEMES[id].background))).toBeGreaterThanOrEqual(4.5);
  });
});
