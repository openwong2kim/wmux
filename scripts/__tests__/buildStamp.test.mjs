import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fingerprint, isFresh, writeStamp } from '../lib/build-stamp.mjs';

describe('build-stamp', () => {
  let root;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'wmux-stamp-'));
    mkdirSync(join(root, 'src/deep'), { recursive: true });
    writeFileSync(join(root, 'src/a.ts'), 'a');
    writeFileSync(join(root, 'src/deep/b.ts'), 'b');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  describe('fingerprint', () => {
    it('is stable for identical content', () => {
      expect(fingerprint(root, ['src'])).toBe(fingerprint(root, ['src']));
    });

    it('ignores mtime: restoring the same bytes is not a change', () => {
      const before = fingerprint(root, ['src']);
      const later = new Date(Date.now() + 60_000);
      utimesSync(join(root, 'src/a.ts'), later, later);
      expect(fingerprint(root, ['src'])).toBe(before);
    });

    it('changes when a nested file changes, is added, or is removed', () => {
      const base = fingerprint(root, ['src']);
      writeFileSync(join(root, 'src/deep/b.ts'), 'changed');
      const edited = fingerprint(root, ['src']);
      expect(edited).not.toBe(base);
      writeFileSync(join(root, 'src/c.ts'), 'c');
      const added = fingerprint(root, ['src']);
      expect(added).not.toBe(edited);
      rmSync(join(root, 'src/c.ts'));
      expect(fingerprint(root, ['src'])).toBe(edited);
    });

    it('changes with the extra strings (profile, toolchain)', () => {
      expect(fingerprint(root, ['src'], ['release'])).not.toBe(fingerprint(root, ['src'], ['dev-fast']));
    });

    it('does not let file contents run together across file boundaries', () => {
      writeFileSync(join(root, 'src/a.ts'), 'ab');
      writeFileSync(join(root, 'src/deep/b.ts'), 'c');
      const one = fingerprint(root, ['src']);
      writeFileSync(join(root, 'src/a.ts'), 'a');
      writeFileSync(join(root, 'src/deep/b.ts'), 'bc');
      expect(fingerprint(root, ['src'])).not.toBe(one);
    });

    it('treats a missing input as absent, not as an error, and notices it appearing', () => {
      const without = fingerprint(root, ['src', 'tsconfig.json']);
      writeFileSync(join(root, 'tsconfig.json'), '{}');
      expect(fingerprint(root, ['src', 'tsconfig.json'])).not.toBe(without);
    });

    it('skips build output and dependency directories', () => {
      const base = fingerprint(root, ['src']);
      mkdirSync(join(root, 'src/node_modules'), { recursive: true });
      mkdirSync(join(root, 'src/dist'), { recursive: true });
      writeFileSync(join(root, 'src/node_modules/x.js'), 'x');
      writeFileSync(join(root, 'src/dist/y.js'), 'y');
      expect(fingerprint(root, ['src'])).toBe(base);
    });
  });

  describe('isFresh / writeStamp', () => {
    let stamp;
    let out;
    beforeEach(() => {
      stamp = join(root, 'dist/.build-stamps/step');
      out = join(root, 'dist/out.js');
      mkdirSync(join(root, 'dist'), { recursive: true });
      writeFileSync(out, 'built');
    });

    it('is stale before any stamp exists', () => {
      expect(isFresh(stamp, 'k', [out])).toBe(false);
    });

    it('is fresh for the same key and untouched outputs', () => {
      writeStamp(stamp, 'k', [out]);
      expect(isFresh(stamp, 'k', [out])).toBe(true);
    });

    it('is stale when the key moved', () => {
      writeStamp(stamp, 'k', [out]);
      expect(isFresh(stamp, 'other', [out])).toBe(false);
    });

    it('is stale when an output is gone', () => {
      writeStamp(stamp, 'k', [out]);
      rmSync(out);
      expect(isFresh(stamp, 'k', [out])).toBe(false);
    });

    it('is stale when another build rewrote an output after the stamp', () => {
      writeStamp(stamp, 'k', [out]);
      writeFileSync(out, 'built by something else');
      expect(isFresh(stamp, 'k', [out])).toBe(false);
    });

    it('is stale, not a crash, for a corrupt stamp file', () => {
      mkdirSync(join(root, 'dist/.build-stamps'), { recursive: true });
      writeFileSync(stamp, 'not json');
      expect(isFresh(stamp, 'k', [out])).toBe(false);
    });
  });
});

describe('isFresh with files recorded by the stamped run', () => {
  it('is stale when a recorded file is gone, even if the caller does not name it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wmux-stamp-'));
    try {
      const font = join(dir, 'font.woff2');
      const stamp = join(dir, 'stamp');
      writeFileSync(font, 'x');
      writeStamp(stamp, 'key', [font]);
      expect(isFresh(stamp, 'key', [])).toBe(true);
      rmSync(font);
      expect(isFresh(stamp, 'key', [])).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
