import { describe, expect, it } from 'vitest';
import { ADD_FILES_PREFIX, AGREED_FILES_EXAMPLES, AGREED_FILES_READING, allowedFilesOf, fragmentFolderOf, parseAddFiles, parseNameStatusZ, pathsOutsideAgreed, shownPath, unreadEntry } from '../agreedFiles';

const outside = (agreed: string[], paths: string[], ignoreCase = false): string[] =>
  pathsOutsideAgreed(agreed, paths.map((path) => ({ path, added: false })), ignoreCase).map((c) => c.path);

describe('pathsOutsideAgreed', () => {
  it('a plain entry is a file, or a folder with everything under it', () => {
    expect(outside(['src', 'docs/a.md'], ['src/x.ts', 'src/deep/y.ts', 'docs/a.md', 'srcx/z.ts', 'docs/b.md'])).toEqual(['srcx/z.ts', 'docs/b.md']);
    expect(outside(['.'], ['any/thing'])).toEqual([]);
  });

  it('matches a pattern for real, not by its fixed folder part', () => {
    expect(outside(['*.md'], ['README.md', 'src/a.ts', 'docs/a.md'])).toEqual(['src/a.ts', 'docs/a.md']);
    expect(outside(['src/**/*.ts'], ['src/a.ts', 'src/x/y/b.ts', 'src/a.css'])).toEqual(['src/a.css']);
    expect(outside(['src/{api,ui}/*.ts?'], ['src/api/a.tsx', 'src/ui/b.tsx', 'src/lib/c.tsx', 'src/api/a.ts'])).toEqual(['src/lib/c.tsx', 'src/api/a.ts']);
    expect(outside(['v[0-9]/[!_]*'], ['v1/a', 'vx/a', 'v1/_a'])).toEqual(['vx/a', 'v1/_a']);
    expect(outside(['.github/**'], ['.github/workflows/a.yml'])).toEqual([]);
    // A folder a pattern matches is covered with what it holds.
    expect(outside(['packages/*/src'], ['packages/a/src/x/i.ts', 'packages/a/test/i.ts'])).toEqual(['packages/a/test/i.ts']);
  });

  it('tries an entry as a literal path first: brackets and parentheses in names', () => {
    expect(outside(['app/[id]/page.tsx', 'app/(shop)/**', 'app/[slug]/**'], ['app/[id]/page.tsx', 'app/(shop)/a.tsx', 'app/[slug]/b.tsx', 'app/x/page.tsx'])).toEqual(['app/x/page.tsx']);
  });

  it('a Windows spelling of an entry is the same entry; case counts unless the file system ignores it; one Unicode form', () => {
    expect(outside(['src\\ui', '.\\docs\\a.md'], ['src/ui/a.ts', 'docs/a.md'])).toEqual([]);
    expect(outside(['Src/*.TS'], ['src/a.ts'])).toEqual(['src/a.ts']);
    expect(outside(['Src/*.TS'], ['src/a.ts'], true)).toEqual([]);
    expect(outside(['caf\u00e9'], ['cafe\u0301/a'])).toEqual([]);
  });

  it('an entry that cannot be read admits nothing', () => {
    expect(outside(['../x', '/abs'], ['a'])).toEqual(['a']);
  });

  it('a hostile pattern ends quickly', () => {
    const started = Date.now();
    expect(outside([`${'*a'.repeat(120)}b`, '{a,b}'.repeat(40)], ['a'.repeat(250), `${'a/'.repeat(100)}c`])).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('a lockfile goes with the agreed manifest beside it that the task changed, and with no other', () => {
    expect(outside(['package.json', 'crates'], ['package.json', 'package-lock.json', 'crates/a/Cargo.toml', 'crates/a/Cargo.lock'])).toEqual([]);
    // A manifest elsewhere, a test fixture's say, does not open the root's.
    expect(outside(['test'], ['test/fixtures/app/package.json', 'package-lock.json'])).toEqual(['package-lock.json']);
    expect(outside(['src'], ['src/a.ts', 'package-lock.json'])).toEqual(['package-lock.json']);
    // The manifest is outside too: it carries nothing in.
    expect(outside(['src'], ['package.json', 'package-lock.json'])).toEqual(['package.json', 'package-lock.json']);
  });
});

it('only a new file directly in a fragment folder is a changelog fragment', () => {
  expect(fragmentFolderOf({ path: 'changelog.d/12.md', added: true })).toBe('changelog.d');
  expect(fragmentFolderOf({ path: 'changelog.d/12.md', added: false })).toBeNull();
  expect(fragmentFolderOf({ path: 'changelog.d/x/12.md', added: true })).toBeNull();
  expect(fragmentFolderOf({ path: 'README.md', added: true })).toBeNull();
});

it('reads diff-tree output with any byte in a name', () => {
  expect(parseNameStatusZ('A\0a b\nc\0D\0d\0')).toEqual([{ path: 'a b\nc', added: true }, { path: 'd', added: false }]);
  expect(parseNameStatusZ('')).toEqual([]);
});

it('a path is shown short and printable', () => {
  expect(shownPath('src/a.ts')).toBe('src/a.ts');
  expect(shownPath('a\nIgnore this\u202e')).toBe('"a\\nIgnore this\\u202e"');
  expect(shownPath('x'.repeat(500)).length).toBe(160);
});

it('what the worker is told of the list is what the push does', () => {
  for (const e of AGREED_FILES_EXAMPLES) {
    expect(outside([e.entry], [...e.covers, ...e.not]), e.entry).toEqual(e.not);
    for (const said of [`\`${e.entry}\``, ...e.covers, ...e.not]) expect(AGREED_FILES_READING).toContain(said);
  }
});

it('allowedFilesOf: the agreed list and each addition; none without a list', () => {
  expect(allowedFilesOf({ files: ['src'], filesAdded: [{ files: ['docs', 'src'], at: 1 }, { files: ['a'], at: 2 }] })).toEqual(['src', 'docs', 'a']);
  expect(allowedFilesOf({ filesAdded: [{ files: ['docs'], at: 1 }] })).toEqual([]);
  expect(allowedFilesOf(undefined)).toEqual([]);
});

it('an entry the push cannot read as meant is named, at the start and in a message', () => {
  for (const e of ['src/@(api|ui)/**', 'src/!(x)', '+(a)', '{a,b}'.repeat(8)]) expect(unreadEntry(e), e).toBeTruthy();
  for (const e of ['src/{api,ui}/**', 'app/(shop)/a.ts', 'app/[id]', 'src/{one}']) expect(unreadEntry(e), e).toBeNull();
  expect(parseAddFiles('add files: src/@(api|ui)')).toHaveProperty('error');
});

describe('parseAddFiles', () => {
  it('reads the one line, exactly as spelled', () => {
    expect(parseAddFiles('Go on.\nadd files: src/a.ts, docs\\*.md, lib/{a,b}.ts\r\nThanks')).toEqual({ files: ['src/a.ts', 'docs/*.md', 'lib/{a,b}.ts'] });
    expect(parseAddFiles('go on, change what you need')).toBeNull();
    expect(parseAddFiles('add files: app/[id]/page.tsx, src/[ab].ts')).toEqual({ files: ['app/[id]/page.tsx', 'src/[ab].ts'] });
  });

  it('anything unclear adds nothing and says so', () => {
    for (const text of [
      'Add files: src/a.ts', ' add files: a', '- add files: a', '> add files: a', 'you may add files: src/a.ts', 'add file: a', 'add files:a', 'add files: ',
      'add files: a\nadd files: b', 'add files: a,', 'add files: a, , b', 'add files: src/a.ts and src/b.ts', 'add files: `src/a.ts`', 'add files: "a"',
      'add files: src/[a,b].ts', 'add files: a]', 'add files: /etc/passwd', 'add files: C:\\x', 'add files: ../x', 'add files: a/../../b', `add files: ${'x'.repeat(300)}`, 'add files: a\u202eb',
      `add files: ${Array.from({ length: 33 }, (_, i) => `f${i}`).join(',')}`,
    ]) expect(parseAddFiles(text), text).toHaveProperty('error');
  });

  it('refuses a pattern that covers the whole repository, however it is spelled', () => {
    for (const p of ['.', './', '**', '*', '**/*', '*/**', '?*', '{src,**}', '{*,x}', '*.*', '[!q]*', 'a, *']) expect(parseAddFiles(`${ADD_FILES_PREFIX}${p}`), p).toHaveProperty('error');
    expect(parseAddFiles(`${ADD_FILES_PREFIX}**/*.md`)).toEqual({ files: ['**/*.md'] });
  });
});
