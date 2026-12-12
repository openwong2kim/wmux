import { describe, it, expect } from 'vitest';
import { filesOutsideScope, normalizeScopeEntry, scopesOverlap, validateFanoutTaskGraph } from '../fanoutTaskGraph';

describe('fanout task graph', () => {
  it('normalizes scopes and refuses absolute or escaping ones', () => {
    expect(normalizeScopeEntry('./src//a/')).toEqual({ scope: 'src/a' });
    expect(normalizeScopeEntry('.')).toEqual({ scope: '.' });
    expect(normalizeScopeEntry('/etc/passwd')).toHaveProperty('error');
    expect(normalizeScopeEntry('C:\\x')).toHaveProperty('error');
    expect(normalizeScopeEntry('src/../..')).toHaveProperty('error');
    expect(normalizeScopeEntry('{../x,src}/**')).toHaveProperty('error');
    expect(normalizeScopeEntry('@(..|src)/**')).toHaveProperty('error');
    expect(normalizeScopeEntry('src/a..b.ts')).toEqual({ scope: 'src/a..b.ts' });
  });

  it('compares scopes by their fixed directory prefix', () => {
    expect(scopesOverlap('src/a', 'src/a/b.ts')).toBe(true);
    expect(scopesOverlap('src/**/*.ts', 'src/a/b.ts')).toBe(true);
    expect(scopesOverlap('src/a/**', 'src/b/**')).toBe(false);
    expect(scopesOverlap('src/ab', 'src/a')).toBe(false);
    expect(scopesOverlap('.', 'docs')).toBe(true);
    // Conservative on purpose: same fixed prefix, different extensions.
    expect(scopesOverlap('src/*.ts', 'src/*.md')).toBe(true);
    // Extglob ends the fixed prefix instead of being read as a directory name.
    expect(scopesOverlap('@(src|lib)/**', 'src/a.ts')).toBe(true);
    expect(scopesOverlap('src/+(a|b)/x', 'src/a/x')).toBe(true);
    // Compared case-insensitively.
    expect(scopesOverlap('Src/A', 'src/a/x.ts')).toBe(true);
  });

  it('lets tasks ordered by dependency share a scope', () => {
    expect(validateFanoutTaskGraph([['src'], ['lib'], ['src/x.ts']], [[], [0], [1]], 3)).toHaveProperty('files');
    expect(validateFanoutTaskGraph([['src'], ['lib'], ['src/x.ts']], [[], [], [1]], 3)).toHaveProperty('error');
  });

  it('requires one non-empty scope list per task once files is given', () => {
    expect(validateFanoutTaskGraph([['src']], undefined, 2)).toHaveProperty('error');
    expect(validateFanoutTaskGraph([['src'], []], undefined, 2)).toHaveProperty('error');
    expect(validateFanoutTaskGraph([['src'], null], undefined, 2)).toHaveProperty('error');
  });

  it('refuses overlapping scopes across tasks but not within one', () => {
    const ok = validateFanoutTaskGraph([['src/a/**', 'src/a/x.ts'], ['src/b/**']], undefined, 2);
    expect(ok).toEqual({ files: [['src/a/**', 'src/a/x.ts'], ['src/b/**']], dependsOn: [[], []] });
    const bad = validateFanoutTaskGraph([['src/a/**'], ['src/a/x.ts']], undefined, 2);
    expect(bad).toHaveProperty('error');
    expect((bad as { error: string }).error).toContain('files[0]');
  });

  it('refuses out-of-range, self and cyclic dependencies', () => {
    expect(validateFanoutTaskGraph(undefined, [[], [0], [1]], 3)).toEqual({
      files: [[], [], []],
      dependsOn: [[], [0], [1]],
    });
    expect(validateFanoutTaskGraph(undefined, [[3]], 3)).toHaveProperty('error');
    expect(validateFanoutTaskGraph(undefined, [[1.5]], 3)).toHaveProperty('error');
    expect(validateFanoutTaskGraph(undefined, [[0]], 3)).toHaveProperty('error');
    const cyc = validateFanoutTaskGraph(undefined, [[2], [0], [1]], 3);
    expect((cyc as { error: string }).error).toMatch(/cycle/);
    expect(validateFanoutTaskGraph(undefined, [[], [], []], 2)).toHaveProperty('error');
  });
});

describe('filesOutsideScope (#3021 nested adopt)', () => {
  it('admits files under an owned directory or equal to an entry, case exactly', () => {
    expect(filesOutsideScope(['src', 'docs/a.md'], ['src/x.ts', 'src/deep/y.ts', 'docs/a.md'])).toEqual([]);
    expect(filesOutsideScope(['src'], ['SRC/x.ts', 'srcx/y.ts', 'lib/z.ts'])).toEqual(['SRC/x.ts', 'srcx/y.ts', 'lib/z.ts']);
  });

  it('reads changed files as plain paths, and a pattern entry by its fixed directory', () => {
    expect(filesOutsideScope(['app'], ['app/[id]/page.tsx', 'app/*star*.ts'])).toEqual([]);
    expect(filesOutsideScope(['src/**/*.ts'], ['src/a/b.ts', 'lib/c.ts'])).toEqual(['lib/c.ts']);
  });

  it('an empty scope, or the whole repository, admits everything', () => {
    expect(filesOutsideScope([], ['anything'])).toEqual([]);
    expect(filesOutsideScope(['.'], ['anything'])).toEqual([]);
  });

  it('a long change list is checked whole', () => {
    const files = Array.from({ length: 5000 }, (_, i) => `src/f${i}.ts`);
    expect(filesOutsideScope(['src'], [...files, 'out.ts'])).toEqual(['out.ts']);
  });
});

describe('filesOutsideScope — a scope none of whose entries can be read (#3021)', () => {
  it('puts every file outside, rather than reading as unrestricted', () => {
    expect(filesOutsideScope(['../outside', '/abs/path'], ['src/a.ts', 'README.md'])).toEqual(['src/a.ts', 'README.md']);
    expect(filesOutsideScope([], ['src/a.ts'])).toEqual([]);
    expect(filesOutsideScope(['../outside', 'src'], ['src/a.ts', 'lib/b.ts'])).toEqual(['lib/b.ts']);
  });
});
