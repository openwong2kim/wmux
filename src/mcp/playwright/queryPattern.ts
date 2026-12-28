/**
 * How a snapshot's `q` is read: `/pattern/flags` as a regular expression,
 * anything else as a case-insensitive substring. One reading for the
 * accessibility tree (snapshot.ts queryMatcher) and for the DOM listing, which
 * matches inside the page (dom-intelligence.ts).
 */
export interface QueryPattern {
  /** Set when `q` was a pattern that may run; no `g` or `y` flag. */
  regex?: { source: string; flags: string };
  /** `q` lower-cased, for the substring reading. */
  literal: string;
  /** Non-empty when a `/…/` was refused and read as literal text instead. */
  note: string;
}

/**
 * Longest regex source `q` will compile.
 *
 * The pattern is caller text compiled into this process's regex engine, so it
 * is an untrusted program: the cap plus the nested-quantifier refusal below
 * keep a snapshot from being turned into an unbounded CPU burn.
 */
const MAX_Q_REGEX_SOURCE = 200;

/** How long a page may spend on one filtered listing before it is stopped: a
 *  pattern runs on the page's own thread, over the page's own text. */
export const Q_LISTING_TIMEOUT_MS = 5_000;

export function queryPattern(q: string): QueryPattern {
  const asRegex = /^\/(.+)\/([gimsuy]*)$/.exec(q);
  const literal = q.toLowerCase();
  if (!asRegex) return { literal, note: '' };
  const source = asRegex[1];
  let refused = '';
  if (source.length > MAX_Q_REGEX_SOURCE) {
    refused = `the pattern is longer than ${MAX_Q_REGEX_SOURCE} characters`;
  } else if (hasNestedQuantifier(source)) {
    refused = 'the pattern repeats an already-quantified group, or one with alternatives, which can backtrack forever';
  } else {
    // `g` AND `y` are dropped. Both keep `lastIndex` across calls, and ONE
    // compiled regex is tested against every node, so with either flag on a
    // match on one node would move the start for the next and nodes further
    // down would be silently skipped.
    const flags = asRegex[2].replace(/[gy]/g, '');
    try {
      new RegExp(source, flags);
      return { regex: { source, flags }, literal, note: '' };
    } catch {
      refused = 'the pattern does not compile';
    }
  }
  return { literal, note: `(note: q read as literal text — ${refused})` };
}

/**
 * Is a quantifier applied to a group that already contains one, or that has
 * alternatives (`(\w|\d)+` backtracks the same way)?
 *
 * `(a+)+` and friends are the shape whose backtracking is exponential in the
 * length of the subject. Deliberately conservative — a false positive costs
 * the caller the regex reading and says so, while a false negative costs the
 * snapshot process an unbounded loop it cannot be interrupted out of.
 */
function hasNestedQuantifier(source: string): boolean {
  const groupStarts: number[] = [];
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') {
      i++;
      continue;
    }
    if (c === '[') {
      // A character class holds no groups and no quantifiers of its own.
      while (i < source.length && source[i] !== ']') {
        if (source[i] === '\\') i++;
        i++;
      }
      continue;
    }
    if (c === '(') {
      groupStarts.push(i);
      continue;
    }
    if (c === ')') {
      const start = groupStarts.pop();
      if (start === undefined) continue;
      const after = source[i + 1];
      if (after !== '*' && after !== '+' && after !== '{') continue;
      // Escapes and classes are one character each here; the `?` of `(?:` is no quantifier.
      const inner = source.slice(start + 1, i).replace(/\\./g, 'x').replace(/\[[^\]]*\]/g, 'x');
      if (/[*+{|]|[^(]\?/.test(inner)) return true;
    }
  }
  return false;
}
