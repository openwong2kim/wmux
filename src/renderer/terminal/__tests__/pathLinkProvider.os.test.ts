/**
 * Tests for `findPathMatches` and `createPathLinkProvider`.
 *
 * The matcher is the source of truth for which characters in a terminal
 * line are "a clickable path". It must:
 *   • detect absolute Windows / UNC / POSIX paths
 *   • strip trailing punctuation + source-location suffixes (`:42`, `:42:10`)
 *   • ignore relative paths, time strings, URL path components
 *   • be stable across repeated calls (no regex state bleed)
 *
 * The thin xterm wrapper (`createPathLinkProvider`) just maps matches into
 * ILink ranges, so we only test the matcher heavily and smoke-test the
 * provider for coordinate translation + range correctness.
 */
import { describe, it, expect, vi } from 'vitest';
import { findPathMatches, createPathLinkProvider } from '../pathLinkProvider';

describe('findPathMatches', () => {
  describe('Windows drive paths', () => {
    it('matches a bare drive path', () => {
      const matches = findPathMatches('C:\\Users\\rizz\\file.txt', 'win32');
      expect(matches).toHaveLength(1);
      expect(matches[0].text).toBe('C:\\Users\\rizz\\file.txt');
    });

    it('matches a forward-slash drive path', () => {
      const matches = findPathMatches('see c:/foo/bar.log for details', 'win32');
      expect(matches).toHaveLength(1);
      expect(matches[0].text).toBe('c:/foo/bar.log');
    });

    it('strips trailing period', () => {
      const matches = findPathMatches('Open C:\\Users\\rizz\\file.txt.', 'win32');
      expect(matches[0].text).toBe('C:\\Users\\rizz\\file.txt');
    });

    it('strips trailing comma + period combo', () => {
      const matches = findPathMatches('open C:\\foo\\bar.ts,.', 'win32');
      expect(matches[0].text).toBe('C:\\foo\\bar.ts');
    });

    it('strips source-location suffix `:42`', () => {
      const matches = findPathMatches('Error at D:\\wmux\\src\\index.ts:42', 'win32');
      expect(matches[0].text).toBe('D:\\wmux\\src\\index.ts');
    });

    it('strips source-location suffix `:42:10`', () => {
      const matches = findPathMatches('Error at D:\\wmux\\src\\index.ts:42:10', 'win32');
      expect(matches[0].text).toBe('D:\\wmux\\src\\index.ts');
    });

    it('handles wrapped (parens) source location', () => {
      const matches = findPathMatches('(see D:\\wmux\\src\\foo.ts:42)', 'win32');
      expect(matches[0].text).toBe('D:\\wmux\\src\\foo.ts');
    });

    it('strips multi-segment numeric trailer (semver-shaped, e.g. :1.2.3)', () => {
      // SOURCE_LOCATION_SUFFIX peels one `:NNN` at a time. The fixed-point
      // loop in trimPunctuation must keep iterating until nothing changes,
      // otherwise a path with a semver-shaped trailer keeps a stray `:N`
      // at the end and openPath rejects it.
      const matches = findPathMatches('release D:\\dist\\app.json:1.2.3', 'win32');
      expect(matches[0].text).toBe('D:\\dist\\app.json');
    });
  });

  describe('Windows UNC paths', () => {
    it('matches a basic UNC share', () => {
      const matches = findPathMatches('check \\\\server\\share\\file.txt', 'win32');
      expect(matches).toHaveLength(1);
      expect(matches[0].text).toBe('\\\\server\\share\\file.txt');
    });

    it('matches a hyphenated server name', () => {
      const matches = findPathMatches('\\\\file-srv-01\\share', 'win32');
      expect(matches).toHaveLength(1);
      expect(matches[0].text).toBe('\\\\file-srv-01\\share');
    });
  });

  describe('POSIX paths', () => {
    it('matches a basic absolute path', () => {
      const matches = findPathMatches('see /etc/hosts for the entry', 'linux');
      expect(matches).toHaveLength(1);
      expect(matches[0].text).toBe('/etc/hosts');
    });

    it('matches a home-dir-style path', () => {
      const matches = findPathMatches('open /home/rizz/.config/wmux/config.json', 'linux');
      expect(matches[0].text).toBe('/home/rizz/.config/wmux/config.json');
    });

    it('strips trailing period in prose', () => {
      const matches = findPathMatches('look at /var/log/syslog.', 'linux');
      expect(matches[0].text).toBe('/var/log/syslog');
    });

    it('does not match the path component of an http URL', () => {
      // POSIX rule requires a word boundary before `/`. http://host/path
      // has no whitespace before the second slash, so we expect zero hits.
      const matches = findPathMatches('see http://example.com/some/path here', 'linux');
      expect(matches).toHaveLength(0);
    });

    it('does not match plain time strings', () => {
      const matches = findPathMatches('meeting at 12:34 today', 'linux');
      expect(matches).toHaveLength(0);
    });

    it('does not match a bare slash', () => {
      const matches = findPathMatches('a / b', 'linux');
      expect(matches).toHaveLength(0);
    });
  });

  describe('multiple matches', () => {
    it('returns matches in order', () => {
      const matches = findPathMatches(
        'cp /etc/hosts /tmp/hosts.bak',
        'linux',
      );
      expect(matches.map((m) => m.text)).toEqual(['/etc/hosts', '/tmp/hosts.bak']);
      expect(matches[0].start).toBeLessThan(matches[1].start);
    });

    it('mixes Windows + POSIX paths on win32 host', () => {
      const matches = findPathMatches(
        'src D:\\foo\\a.ts dst /tmp/x',
        'win32',
      );
      expect(matches.map((m) => m.text)).toEqual(['D:\\foo\\a.ts', '/tmp/x']);
    });

    it('handles two UNC paths on the same line (dedupe stays ordered)', () => {
      const matches = findPathMatches(
        '\\\\srv-a\\share\\one \\\\srv-b\\share\\two',
        'win32',
      );
      expect(matches.map((m) => m.text)).toEqual([
        '\\\\srv-a\\share\\one',
        '\\\\srv-b\\share\\two',
      ]);
    });

    it('matches a file:// URI whole, not just its path component', () => {
      const matches = findPathMatches('see file:///etc/hosts please', 'linux');
      expect(matches.map((m) => m.text)).toEqual(['file:///etc/hosts']);
    });
  });

  describe('regex state stability', () => {
    // Module-scoped regex instances retain `lastIndex`. The implementation
    // must reset it; otherwise the second call could miss matches near
    // the start of the line.
    it('returns identical results on repeated calls with the same input', () => {
      const input = 'cp /etc/hosts /tmp/x';
      const first = findPathMatches(input, 'linux');
      const second = findPathMatches(input, 'linux');
      expect(second).toEqual(first);
    });

    it('finds match at offset 0 after a prior longer call', () => {
      findPathMatches('xxxxxxxxxxxxxxxxxxxx /etc/hosts xxxxxxxxxxxx', 'linux');
      const matches = findPathMatches('/etc/hosts', 'linux');
      expect(matches).toHaveLength(1);
      expect(matches[0].start).toBe(0);
    });
  });

  describe('range correctness', () => {
    it('reports start/end aligned with the cleaned path', () => {
      const input = 'open /etc/hosts.';
      const matches = findPathMatches(input, 'linux');
      expect(matches[0].start).toBe(5);
      expect(matches[0].end).toBe(15); // /etc/hosts (10 chars), 5..15
      expect(input.slice(matches[0].start, matches[0].end)).toBe('/etc/hosts');
    });
  });

  describe('edge cases', () => {
    it('returns empty for empty input', () => {
      expect(findPathMatches('', 'linux')).toEqual([]);
    });

    it('returns empty for a single drive letter (no slash)', () => {
      expect(findPathMatches('C:', 'win32')).toEqual([]);
    });

    it('matches a prefixed or dir/name.ext relative path', () => {
      expect(findPathMatches('see ./foo/bar.txt now', 'linux').map((m) => m.text)).toEqual(['./foo/bar.txt']);
      expect(findPathMatches('foo/bar.txt', 'linux').map((m) => m.text)).toEqual(['foo/bar.txt']);
      expect(findPathMatches('edit ../up.md', 'linux').map((m) => m.text)).toEqual(['../up.md']);
    });

    it('does not match prose that only looks relative', () => {
      expect(findPathMatches('and/or', 'linux')).toEqual([]);
      expect(findPathMatches('visit example.com/index.html today', 'linux')).toEqual([]);
      expect(findPathMatches('http://example.com/a/b.html', 'linux')).toEqual([]);
    });
  });

  describe('file URLs and line locations', () => {
    it('matches a file URL', () => {
      const m = findPathMatches('open file:///tmp/x.md please', 'linux');
      expect(m).toHaveLength(1);
      expect(m[0].text).toBe('file:///tmp/x.md');
    });

    it('extends the link range over :line and :line:col but not trailing punctuation', () => {
      const line = 'x /src/a.ts:42 y';
      const [a] = findPathMatches(line, 'linux');
      expect(line.slice(a.start, a.end)).toBe('/src/a.ts:42');
      const wrapped = '(see /src/a.ts:42:10).';
      const [b] = findPathMatches(wrapped, 'linux');
      expect(wrapped.slice(b.start, b.end)).toBe('/src/a.ts:42:10');
      const win = 'C:\\Temp\\t.txt:42';
      const [c] = findPathMatches(win, 'win32');
      expect(win.slice(c.start, c.end)).toBe(win);
    });

    it('reports :line and :line:col separately from the path text', () => {
      const [a] = findPathMatches('/src/a.ts:42', 'linux');
      expect(a).toMatchObject({ text: '/src/a.ts', line: 42 });
      expect(a.col).toBeUndefined();
      const [b] = findPathMatches('(see /src/a.ts:42:10)', 'linux');
      expect(b).toMatchObject({ text: '/src/a.ts', line: 42, col: 10 });
    });

    it('does not read a semver trailer as a line', () => {
      const [m] = findPathMatches('/foo.ts:1.2.3', 'linux');
      expect(m.text).toBe('/foo.ts');
      expect(m.line).toBeUndefined();
    });

    it('passes the location to the open callback', () => {
      const open = vi.fn();
      const term = {
        buffer: { active: { getLine: () => ({ isWrapped: false, translateToString: () => '/a/b.ts:7:2' }) } },
      };
      let links: any[] = [];
      createPathLinkProvider(term as any, open, 'linux').provideLinks(1, (l) => { links = l ?? []; });
      links[0].activate({ button: 0 } as MouseEvent);
      expect(open).toHaveBeenCalledWith('/a/b.ts', { line: 7, col: 2 });
    });
  });
});

describe('createPathLinkProvider', () => {
  /**
   * Minimal xterm Terminal stub. The provider only touches
   * `buffer.active.getLine(n).translateToString(true)` and
   * `getLine(n).isWrapped`, so a stub is faster + clearer than mocking
   * the full xterm interface.
   */
  function makeTerminal(lines: { text: string; wrapped?: boolean; padded?: boolean; wideEnd?: boolean }[], cols?: number) {
    return {
      cols,
      buffer: {
        active: {
          getLine: (i: number) => {
            const l = lines[i];
            if (!l) return undefined;
            return {
              translateToString: (trim?: boolean) => (trim ? l.text.trimEnd() : l.text),
              isWrapped: !!l.wrapped,
              // `padded`: the last cell was left empty by a wide character
              // that moved to the next row (xterm prints it as a space).
              // `wideEnd`: a wide character fills the last two cells; the
              // last is its empty width-0 right half (not in `text`).
              length: l.text.length + (l.wideEnd ? 1 : 0),
              getCell: (x: number) => {
                const half = l.wideEnd && x === l.text.length;
                return {
                  getChars: () => (half || (l.padded && x === l.text.length - 1) ? '' : l.text[x]),
                  getWidth: () => (half ? 0 : 1),
                };
              },
            };
          },
        },
      },
    } as unknown as import('@xterm/xterm').Terminal;
  }

  it('emits one link per match with 1-based xterm coordinates', () => {
    const terminal = makeTerminal([{ text: 'open /etc/hosts here' }]);
    const openPath = vi.fn();
    const provider = createPathLinkProvider(terminal, openPath, 'linux');
    const cb = vi.fn();
    provider.provideLinks(1, cb);

    expect(cb).toHaveBeenCalledTimes(1);
    const links = cb.mock.calls[0][0];
    expect(links).toHaveLength(1);
    // /etc/hosts starts at offset 5 (0-based) → xterm x=6 (1-based).
    expect(links[0].range.start).toEqual({ x: 6, y: 1 });
    // end is inclusive; /etc/hosts is 10 chars long ending at offset 15
    // (exclusive) → inclusive last cell = 15.
    expect(links[0].range.end).toEqual({ x: 15, y: 1 });
    expect(links[0].text).toBe('/etc/hosts');
  });

  it('reads a soft-wrapped path whole, from either of its rows', () => {
    // A narrow pane wrapped the path after "AppData/L".
    const terminal = makeTerminal([
      { text: 'see /mnt/c/Users/me/AppData/L' },
      { text: 'ocal/x.txt', wrapped: true },
    ]);
    const openPath = vi.fn();
    const provider = createPathLinkProvider(terminal, openPath, 'linux');
    for (const row of [1, 2]) {
      const cb = vi.fn();
      provider.provideLinks(row, cb);
      const links = cb.mock.calls[0][0];
      expect(links).toHaveLength(1);
      expect(links[0].text).toBe('/mnt/c/Users/me/AppData/Local/x.txt');
      expect(links[0].range).toEqual({ start: { x: 5, y: 1 }, end: { x: 10, y: 2 } });
    }
    const cb = vi.fn();
    provider.provideLinks(2, cb);
    cb.mock.calls[0][0][0].activate({ button: 0 } as MouseEvent);
    expect(openPath).toHaveBeenCalledWith('/mnt/c/Users/me/AppData/Local/x.txt');
  });

  it('does not match the tail of a wrapped path as a path of its own', () => {
    const terminal = makeTerminal([
      { text: 'x /var/lo' },
      { text: 'g/system.log /etc/hosts', wrapped: true },
    ]);
    const provider = createPathLinkProvider(terminal, vi.fn(), 'linux');
    const cb = vi.fn();
    provider.provideLinks(2, cb);
    expect(cb.mock.calls[0][0].map((l: { text: string }) => l.text)).toEqual(['/var/log/system.log', '/etc/hosts']);
  });

  it('drops the empty cell a wide character left at the end of a wrapped row', () => {
    const terminal = makeTerminal([
      { text: 'see /tmp/漢 ', padded: true },
      { text: '字/x.txt', wrapped: true },
    ]);
    const provider = createPathLinkProvider(terminal, vi.fn(), 'linux');
    const cb = vi.fn();
    provider.provideLinks(2, cb);
    expect(cb.mock.calls[0][0].map((l: { text: string }) => l.text)).toEqual(['/tmp/漢字/x.txt']);
  });

  it('keeps a wide character that fills the last two cells of a wrapped row', () => {
    const terminal = makeTerminal([
      { text: 'see /tmp/漢', wideEnd: true },
      { text: '字/x.txt', wrapped: true },
    ]);
    const provider = createPathLinkProvider(terminal, vi.fn(), 'linux');
    const cb = vi.fn();
    provider.provideLinks(2, cb);
    expect(cb.mock.calls[0][0].map((l: { text: string }) => l.text)).toEqual(['/tmp/漢字/x.txt']);
  });

  it('reads a line longer than the row limit one row at a time, from every row', () => {
    // 41 rows: past the limit, so no row joins its neighbours, and a path
    // cut at a row edge reads the same (cut) from the rows on both sides.
    const rows: { text: string; wrapped?: boolean }[] = [{ text: 'x /opt/fir' }, { text: 'st.txt ', wrapped: true }];
    for (let i = 0; i < 39; i++) rows.push({ text: `/opt/r${String(i).padStart(2, '0')}.txt `, wrapped: true });
    const provider = createPathLinkProvider(makeTerminal(rows), vi.fn(), 'linux');
    const textsAt = (row: number): string[] => {
      const cb = vi.fn();
      provider.provideLinks(row, cb);
      return (cb.mock.calls[0][0] ?? []).map((l: { text: string }) => l.text);
    };
    expect(textsAt(1)).toEqual(['/opt/fir']);
    expect(textsAt(2)).toEqual([]);
    expect(textsAt(41)).toEqual(['/opt/r38.txt']);
  });

  describe('a path the program wrapped itself (no isWrapped)', () => {
    const textsAt = (terminal: import('@xterm/xterm').Terminal, row: number): string[] => {
      const cb = vi.fn();
      createPathLinkProvider(terminal, vi.fn(), 'linux').provideLinks(row, cb);
      return (cb.mock.calls[0][0] ?? []).map((l: { text: string }) => l.text);
    };

    it('joins an indented continuation and maps its cells past the indentation', () => {
      // 30 columns; Ink broke the path 1 cell short of the edge and indented
      // the rest by 2, as Claude Code does under its bullet.
      const terminal = makeTerminal([
        { text: '⏺ see /home/me/project/src/co ' },
        { text: '  mponents/Pane.tsx for it' },
      ], 30);
      for (const row of [1, 2]) expect(textsAt(terminal, row)).toEqual(['/home/me/project/src/components/Pane.tsx']);
      const cb = vi.fn();
      createPathLinkProvider(terminal, vi.fn(), 'linux').provideLinks(2, cb);
      expect(cb.mock.calls[0][0][0].range).toEqual({ start: { x: 7, y: 1 }, end: { x: 19, y: 2 } });
    });

    it('does not join when the row ends short of the edge', () => {
      const terminal = makeTerminal([
        { text: 'see /home/me/src/a      ' },
        { text: 'b/c.ts' },
      ], 30);
      expect(textsAt(terminal, 1)).toEqual(['/home/me/src/a']);
    });

    it('does not join a next row that starts a path of its own, or plain words', () => {
      const own = makeTerminal([{ text: 'x /home/me/project/src/compone' }, { text: '/etc/hosts' }], 30);
      expect(textsAt(own, 1)).toEqual(['/home/me/project/src/compone']);
      const words = makeTerminal([{ text: 'x /home/me/project/src/compone' }, { text: 'and then more' }], 30);
      expect(textsAt(words, 1)).toEqual(['/home/me/project/src/compone']);
    });

    it('does not join two pieces that would have fit on one row', () => {
      // A wrapper only splits a token longer than its width: "/a/b" + "c.ts"
      // fits in 30 columns, so the break is between two words.
      const terminal = makeTerminal([{ text: 'some long prose that ends /a/b' }, { text: 'c.ts' }], 30);
      expect(textsAt(terminal, 1)).toEqual(['/a/b']);
    });

    it('does not join a next row that starts an explicitly relative path', () => {
      const terminal = makeTerminal([{ text: 'x /home/me/project/src/compone' }, { text: '  ./src/b.ts' }], 30);
      expect(textsAt(terminal, 1)).toEqual(['/home/me/project/src/compone']);
    });

    it('carries a path through a middle row that holds only a directory fragment', () => {
      const terminal = makeTerminal([
        { text: `/${'a'.repeat(28)}/` },
        { text: `  ${'b'.repeat(27)}/` },
        { text: '  file.ts' },
      ], 30);
      const whole = `/${'a'.repeat(28)}/${'b'.repeat(27)}/file.ts`;
      for (const row of [1, 2, 3]) expect(textsAt(terminal, row)).toEqual([whole]);
    });

    it('needs the terminal width: no join without it', () => {
      const terminal = makeTerminal([
        { text: '⏺ see /home/me/project/src/co ' },
        { text: '  mponents/Pane.tsx for it' },
      ]);
      expect(textsAt(terminal, 1)).toEqual(['/home/me/project/src/co']);
    });
  });

  it('passes undefined when the line is empty', () => {
    const terminal = makeTerminal([{ text: '' }]);
    const provider = createPathLinkProvider(terminal, vi.fn(), 'linux');
    const cb = vi.fn();
    provider.provideLinks(1, cb);
    expect(cb).toHaveBeenCalledWith(undefined);
  });

  it('passes undefined when getLine returns nothing (line past the buffer)', () => {
    const terminal = makeTerminal([]);
    const provider = createPathLinkProvider(terminal, vi.fn(), 'linux');
    const cb = vi.fn();
    provider.provideLinks(999, cb);
    expect(cb).toHaveBeenCalledWith(undefined);
  });

  it('activate() forwards the cleaned path to openPath', () => {
    const terminal = makeTerminal([{ text: 'see /var/log/syslog.' }]);
    const openPath = vi.fn();
    const provider = createPathLinkProvider(terminal, openPath, 'linux');
    const cb = vi.fn();
    provider.provideLinks(1, cb);
    const link = cb.mock.calls[0][0][0];
    // MouseEvent is a DOM type; vitest's default node env doesn't provide
    // it. The provider's `activate` reads only `button`, so a plain object
    // is fine for the test.
    link.activate({ button: 0 } as MouseEvent, link.text);
    expect(openPath).toHaveBeenCalledWith('/var/log/syslog');
  });

  it.each([
    [0, true],
    [1, false],
    [2, false],
  ])('activate() with mouse button %i opens the path: %s (#2901)', (button, opens) => {
    const terminal = makeTerminal([{ text: 'see /var/log/syslog.' }]);
    const openPath = vi.fn();
    const provider = createPathLinkProvider(terminal, openPath, 'linux');
    const cb = vi.fn();
    provider.provideLinks(1, cb);
    const link = cb.mock.calls[0][0][0];
    link.activate({ button } as MouseEvent, link.text);
    expect(openPath).toHaveBeenCalledTimes(opens ? 1 : 0);
  });
});
