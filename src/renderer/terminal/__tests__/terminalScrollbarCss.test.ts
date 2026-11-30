// The terminal scrollbar rules in globals.css target class names that xterm
// emits at runtime. xterm 6.1 renamed them (`.scrollbar` → `.xterm-scrollbar`,
// `.slider` → `.xterm-slider`, …) and the old rules became dead code without a
// single failing check. This reads the installed xterm and fails if any class a
// rule names is one xterm no longer emits.
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const css = fs.readFileSync(path.join(__dirname, '..', '..', 'styles', 'globals.css'), 'utf8');
const xtermDir = path.dirname(require.resolve('@xterm/xterm/package.json'));
const xtermJs = fs.readFileSync(path.join(xtermDir, 'lib', 'xterm.mjs'), 'utf8');
const xtermCss = fs.readFileSync(path.join(xtermDir, 'css', 'xterm.css'), 'utf8');

/** Selectors of every globals.css rule that styles xterm's scrollable element. */
function scrollbarSelectors(): string[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors: string[] = [];
  for (const match of withoutComments.matchAll(/([^{}]+)\{[^}]*\}/g)) {
    for (const selector of match[1].split(',')) {
      if (selector.includes('.xterm-scrollable-element')) selectors.push(selector.trim());
    }
  }
  return selectors;
}

/** True when xterm's bundle writes `name` as a whole class token in a string. */
function xtermEmits(name: string): boolean {
  return new RegExp(`["' ]${name}["' ]`).test(xtermJs);
}

describe('terminal scrollbar CSS matches the installed xterm', () => {
  const selectors = scrollbarSelectors();

  it('has the scrollbar rules', () => {
    // Always visible, 6px, slider colour, slider hover, hidden on the alternate buffer.
    expect(selectors.length).toBeGreaterThanOrEqual(5);
    expect(selectors.some((s) => s.startsWith('.wmux-alt-buffer '))).toBe(true);
  });

  it('names only classes that xterm emits', () => {
    const classes = new Set(selectors.flatMap((s) => [...s.matchAll(/\.(xterm-[a-z-]+)/g)].map((m) => m[1])));
    for (const name of ['xterm-scrollbar', 'xterm-vertical', 'xterm-slider', 'xterm-invisible']) {
      expect(classes).toContain(name);
    }
    for (const name of classes) {
      expect(xtermEmits(name), `xterm no longer emits .${name}`).toBe(true);
    }
  });

  it('uses xterm’s own structure: the bar is a direct child of the scrollable element', () => {
    expect(xtermCss).toContain('.xterm .xterm-scrollable-element > .xterm-scrollbar');
    for (const selector of selectors) {
      expect(selector).toMatch(/\.xterm-scrollable-element > \.xterm-scrollbar/);
    }
  });

  it('keeps no pre-6.1 class names', () => {
    for (const selector of selectors) {
      expect(selector).not.toMatch(/\.(scrollbar|slider|vertical|invisible)\b/);
    }
  });
});
