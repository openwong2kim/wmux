// What a screen rule's pattern may cost. The readers run their patterns on
// every row an agent prints, on the event loop that carries every pane, and a
// backtracking engine can take minutes over one row for a badly written one.
// Two checks, both pure:
//   - patternProblem: the shapes that can blow up are not allowed at all. Only
//     a single character or class may repeat, so no repeat sits inside another
//     and no alternation is retried; what is left is polynomial in the row;
//   - worstRows: rows built from the pattern to make what is left as slow as it
//     gets, each repeat fed a long run of what it takes and then refused. The
//     caller times the pattern over them (rules.test.ts for the bundled rules).

/** Longest pattern. The longest bundled one is under 150. */
export const PATTERN_MAX_LENGTH = 512;
/** Most repeats without an upper bound in one pattern. */
export const PATTERN_MAX_REPEATS = 32;
/** Highest count in a bounded repeat. */
export const PATTERN_MAX_COUNT = 1000;
/** No row the readers match is longer: the detector's buffer cut (AgentDetector MAX_BUFFER). */
export const ROW_MAX_LENGTH = 16 * 1024;

type Node =
  /** One character, an escape or a class: `text` is its source. */
  | { type: 'char'; text: string }
  /** An assertion that takes no characters (`^`, `$`, `\b`). */
  | { type: 'edge' }
  | { type: 'group'; branches: Node[][]; capture: boolean; look: '' | 'ahead' | 'behind' | 'not' }
  | { type: 'repeat'; of: Node; min: number; max: number };

class PatternError extends Error {}

/** The parts of a RegExp source this needs to tell apart. Throws PatternError on anything a rule may not use. */
function parse(source: string): Node[][] {
  let at = 0;
  const branches = (nested: boolean): Node[][] => {
    const out: Node[][] = [[]];
    while (at < source.length) {
      const ch = source[at];
      if (ch === ')') {
        if (nested) return out;
        throw new PatternError('unbalanced group');
      }
      at += 1;
      if (ch === '|') { out.push([]); continue; }
      out[out.length - 1].push(repeated(atom(ch)));
    }
    if (nested) throw new PatternError('unbalanced group');
    return out;
  };
  const atom = (ch: string): Node => {
    if (ch === '^' || ch === '$') return { type: 'edge' };
    if (ch === '[') {
      const from = at - 1;
      while (at < source.length && source[at] !== ']') at += source[at] === '\\' ? 2 : 1;
      at += 1;
      return { type: 'char', text: source.slice(from, at) };
    }
    if (ch === '\\') {
      const from = at - 1;
      const kind = source[at];
      at += 1;
      if (kind === 'b' || kind === 'B') return { type: 'edge' };
      if (/[1-9k]/.test(kind)) throw new PatternError('a backreference');
      if (/[pP]/.test(kind)) throw new PatternError('a Unicode property');
      if (kind === 'x') at += 2;
      else if (kind === 'u') at += 4;
      else if (kind === 'c') at += 1;
      return { type: 'char', text: source.slice(from, at) };
    }
    if (ch === '(') {
      let look: '' | 'ahead' | 'behind' | 'not' = '';
      let capture = true;
      const mark = /^\?(?::|=|!|<=|<!)/.exec(source.slice(at));
      if (mark) {
        capture = false;
        at += mark[0].length;
        look = mark[0].endsWith('!') ? 'not' : mark[0] === '?=' ? 'ahead' : mark[0] === '?<=' ? 'behind' : '';
      } else if (source[at] === '?') throw new PatternError('a named group or modifier');
      const inner = branches(true);
      at += 1;
      return { type: 'group', branches: inner, capture, look };
    }
    return { type: 'char', text: ch };
  };
  const repeated = (of: Node): Node => {
    const mark = /^(?:([*+?])|\{(\d+)(?:(,)(\d*))?\})\??/.exec(source.slice(at));
    if (!mark) return of;
    at += mark[0].length;
    const [min, max] = mark[1] === '*' ? [0, Infinity] : mark[1] === '+' ? [1, Infinity] : mark[1] === '?' ? [0, 1]
      : [Number(mark[2]), mark[3] ? (mark[4] ? Number(mark[4]) : Infinity) : Number(mark[2])];
    return { type: 'repeat', of, min, max };
  };
  return branches(false);
}

function* walk(branches: Node[][]): Generator<Node> {
  for (const node of branches.flat()) {
    yield node;
    if (node.type === 'group') yield* walk(node.branches);
    else if (node.type === 'repeat') yield* walk([[node.of]]);
  }
}

/** Why a rule may not use this pattern, or null. */
export function patternProblem(source: string, flags = ''): string | null {
  if (!source || source.length > PATTERN_MAX_LENGTH) return `must be 1 to ${PATTERN_MAX_LENGTH} characters`;
  // g and y keep a position between calls, so one shared pattern would answer differently each time.
  if (!/^(?!.*(.).*\1)[ims]*$/.test(flags)) return 'may only use the i, m and s flags';
  try {
    new RegExp(source, flags);
  } catch {
    return 'is not a valid pattern';
  }
  let repeats = 0;
  try {
    for (const node of walk(parse(source))) {
      // A reader takes a match's first group as its text.
      if (node.type === 'group' && node.capture) return 'has a capture group';
      if (node.type !== 'repeat' || node.max <= 1) continue;
      if (node.of.type !== 'char') return 'repeats a group';
      if (node.max === Infinity) repeats += 1;
      if (Math.max(node.min, node.max === Infinity ? 0 : node.max) > PATTERN_MAX_COUNT) return `repeats more than ${PATTERN_MAX_COUNT} times`;
    }
  } catch (error) {
    if (error instanceof PatternError) return `uses ${error.message}`;
    throw error;
  }
  if (repeats > PATTERN_MAX_REPEATS) return `has more than ${PATTERN_MAX_REPEATS} open repeats`;
  return new RegExp(source, flags).test('') ? 'matches an empty row' : null;
}

/** Characters to try as a member of a class or escape, the common ones of a terminal first. */
const CANDIDATES = [' ', 'a', 'A', '1', '─', '│', '.', '(', '-', '_', '/', '\t', '\u001b', '\u0007', ...Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i)), '⠋', '█', '❯', '✻', '·', '…'];

function memberOf(text: string): string {
  if (text.length === 1 && text !== '.') return text;
  const re = new RegExp(`^${text}$`);
  const listed = CANDIDATES.find((ch) => re.test(ch));
  if (listed) return listed;
  for (let code = 0; code < 0x10000; code += 1) if (re.test(String.fromCharCode(code))) return String.fromCharCode(code);
  return ' ';
}

/** The shortest text the nodes take, by their first branch. */
function shortest(nodes: readonly Node[]): string {
  return nodes.map((node) => {
    if (node.type === 'char') return memberOf(node.text);
    if (node.type === 'repeat') return shortest([node.of]).repeat(node.min);
    if (node.type === 'group' && node.look !== 'not') return shortest(node.branches[0]);
    return '';
  }).join('');
}

/** Each open repeat: the text that leads to it, and a character it takes. */
function* repeatsOf(branches: Node[][], lead = ''): Generator<{ lead: string; pump: string }> {
  for (const nodes of branches) {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      const before = lead + shortest(nodes.slice(0, i));
      if (node.type === 'group') yield* repeatsOf(node.branches, before);
      else if (node.type === 'repeat' && node.of.type === 'group') yield* repeatsOf(node.of.branches, before);
      else if (node.type === 'repeat' && node.max > 1 && node.of.type === 'char') yield { lead: before, pump: memberOf(node.of.text) };
    }
  }
}

/**
 * Rows of `length` characters on which the pattern works hardest: up to each
 * repeat and then a long run of what it takes, the run alone, and the way in
 * over and over, each ended by a character no rule takes.
 */
export function worstRows(source: string, length = ROW_MAX_LENGTH): string[] {
  const rows = new Set<string>();
  const end = '\u0000';
  const add = (row: string): void => { rows.add(row.slice(0, length - 1) + end); };
  for (const { lead, pump } of repeatsOf(parse(source))) {
    add(lead + pump.repeat(length));
    add(pump.repeat(length));
    add((lead + pump).repeat(Math.ceil(length / (lead.length + 1))));
  }
  const all = shortest(parse(source)[0]);
  if (all) add(all.repeat(Math.ceil(length / all.length)));
  return [...rows];
}
