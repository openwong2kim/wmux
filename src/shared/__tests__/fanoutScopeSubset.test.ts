import { describe, expect, it } from 'vitest';
import { childScopeWithin } from '../fanoutTaskGraph';

describe('childScopeWithin — a nested task\'s scope inside its parent\'s', () => {
  it('accepts a subset by path prefix', () => {
    expect(childScopeWithin(['src'], ['src/a', 'src/b/**'])).toEqual({ files: ['src/a', 'src/b/**'] });
    expect(childScopeWithin(['src/**'], ['src/a.ts'])).toEqual({ files: ['src/a.ts'] });
    expect(childScopeWithin(['src', 'docs'], ['docs/x.md'])).toEqual({ files: ['docs/x.md'] });
  });

  it('accepts an identical entry, glob or not', () => {
    expect(childScopeWithin(['src/*.ts'], ['src/*.ts'])).toEqual({ files: ['src/*.ts'] });
  });

  it('refuses a superset', () => {
    const r = childScopeWithin(['src/a'], ['src']);
    expect('error' in r && r.error).toMatch(/"src" is outside/);
    expect('error' in childScopeWithin(['src/a'], ['.'])).toBe(true);
  });

  it('refuses a sibling path, including one that only shares a name prefix', () => {
    expect('error' in childScopeWithin(['src/a'], ['src/b'])).toBe(true);
    expect('error' in childScopeWithin(['src/a'], ['src/ab'])).toBe(true);
  });

  it('does not treat a glob parent as covering more than itself', () => {
    expect('error' in childScopeWithin(['src/*.ts'], ['src/a.ts'])).toBe(true);
  });

  it('normalises entries first, and refuses one that leaves the repository', () => {
    expect(childScopeWithin(['./src/'], ['src//a/./b'])).toEqual({ files: ['src/a/b'] });
    expect(childScopeWithin(['src\\a'], ['src/a/x'])).toEqual({ files: ['src/a/x'] });
    const up = childScopeWithin(['src'], ['src/../lib']);
    expect('error' in up && up.error).toMatch(/leaves the repository/);
  });

  it('an empty child scope inherits the parent\'s', () => {
    expect(childScopeWithin(['src', 'docs'], [])).toEqual({ files: ['src', 'docs'] });
  });

  it('a parent with no scope (the whole repository) allows any child scope', () => {
    expect(childScopeWithin([], ['anything/at/all'])).toEqual({ files: ['anything/at/all'] });
    expect(childScopeWithin(['.'], ['lib'])).toEqual({ files: ['lib'] });
    expect(childScopeWithin([], [])).toEqual({ files: [] });
  });

  it('keeps case: SRC/x is not inside src (a sibling on a case-sensitive checkout)', () => {
    expect(childScopeWithin(['src'], ['SRC/x'])).toMatchObject({ error: expect.stringContaining('outside') });
    expect(childScopeWithin(['src/**'], ['Src/a.ts'])).toMatchObject({ error: expect.stringContaining('outside') });
    expect(childScopeWithin(['src'], ['src/x'])).toEqual({ files: ['src/x'] });
  });
});
