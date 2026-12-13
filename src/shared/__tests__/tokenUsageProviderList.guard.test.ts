// The token-usage provider list is read from the agent registry (`tokenUsage`
// rows, src/shared/activeProviders.ts). A copy written out by hand would miss
// the next agent that gains token usage, so none may come back.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(__dirname, '../..');
const q = `['"]`;
/** The exact hand-written list: an array, a Set argument or a type union of these three, in this order. */
const COPY = new RegExp(
  [
    `\\[\\s*${q}claude${q}\\s*,\\s*${q}codex${q}\\s*,\\s*${q}agy${q}\\s*,?\\s*\\]`,
    `${q}claude${q}\\s*\\|\\s*${q}codex${q}\\s*\\|\\s*${q}agy${q}(?!\\s*\\|)`,
  ].join('|'),
);

function sources(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== '__tests__' && e.name !== 'node_modules') sources(p, out);
    } else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}

describe('the token-usage provider list', () => {
  it('is not written out by hand anywhere in src/', () => {
    const copies = sources(SRC)
      .filter((f) => COPY.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(SRC, f));
    expect(copies).toEqual([]);
  });

  it('catches the shapes it looks for', () => {
    for (const s of [`['claude', 'codex', 'agy']`, `new Set(["claude","codex","agy"])`, `type T = 'claude' | 'codex' | 'agy';`]) {
      expect(COPY.test(s), s).toBe(true);
    }
    for (const s of [`['claude', 'codex']`, `'claude' | 'codex' | 'agy' | 'gemini'`, `['claude', 'codex', 'gemini', 'agy']`]) {
      expect(COPY.test(s), s).toBe(false);
    }
  });
});
