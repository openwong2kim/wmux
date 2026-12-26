// What a screen rule's pattern may cost. The readers run their patterns on
// every row an agent prints, on the event loop that carries every pane, and a
// backtracking engine can take minutes over one row for a badly written one.
// Two checks, both pure:
//   - patternProblem: the shapes that can blow up are not allowed at all. Only
//     a single character or class may repeat, so no repeat sits inside another
//     and no alternation is retried; what is left is polynomial in the row, its
//     power set by how many repeats can divide one run of text between them
//     (sharedRuns). A third repeat on the same run is not allowed either: it takes
//     minutes over a full row. Nor are many optional or alternative parts in a
//     row (choicesOf), which can be combined in twice as many ways with each;
//   - worstRows: rows built from the pattern to make what is left as slow as it
//     gets, each repeat fed a long run of what it takes, and each two that share
//     text a run of that, then refused. The caller times the pattern over them
//     (rules.test.ts for the bundled rules).

/** Longest pattern. The longest bundled one is under 150. */
export const PATTERN_MAX_LENGTH = 512;
/** Most repeats without an upper bound in one pattern. */
export const PATTERN_MAX_REPEATS = 32;
/** Highest count in a bounded repeat. */
export const PATTERN_MAX_COUNT = 1000;
/** Most ways through a pattern's optional parts and alternatives. The most a bundled one has is 24. */
const CHOICES_MAX = 64;
/** Most ways the repeats of one pattern may divide a full row: a run two of them share, and some short repeats beside it. */
const WAYS_MAX = 100 * 16 * 1024;
/**
 * The detector's buffer cut (AgentDetector MAX_BUFFER): the longest row the
 * readers match, but for one that holds an unfinished OSC, which the detector
 * keeps up to 4 KB longer. Such a row costs up to 1.6 times as much.
 */
export const ROW_MAX_LENGTH = 16 * 1024;

type Node =
  /** One character, an escape or a class: `text` is its source. */
  | { type: 'char'; text: string }
  /** An assertion that takes no characters (`^`, `$`, `\b`). */
  | { type: 'edge'; text: string }
  | { type: 'group'; branches: Node[][]; capture: boolean; look: '' | 'ahead' | 'behind' | 'not' | 'not behind' }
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
    if (ch === '^' || ch === '$') return { type: 'edge', text: ch };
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
      if (kind === 'b' || kind === 'B') return { type: 'edge', text: ch + kind };
      if (/[1-9k]/.test(kind)) throw new PatternError('a backreference');
      if (/[pP]/.test(kind)) throw new PatternError('a Unicode property');
      // Written short, or \0 with a digit behind it, the engine reads another character than this would.
      const rest = source.slice(at);
      if (kind === '0' && /^\d/.test(rest)) throw new PatternError('an octal escape');
      if ((kind === 'x' && !/^[\da-f]{2}/i.test(rest)) || (kind === 'u' && !/^[\da-f]{4}/i.test(rest)) || (kind === 'c' && !/^[a-z]/i.test(rest))) throw new PatternError('an unfinished escape');
      if (kind === 'x') at += 2;
      else if (kind === 'u') at += 4;
      else if (kind === 'c') at += 1;
      return { type: 'char', text: source.slice(from, at) };
    }
    if (ch === '(') {
      let look: '' | 'ahead' | 'behind' | 'not' | 'not behind' = '';
      let capture = true;
      const mark = /^\?(?::|=|!|<=|<!)/.exec(source.slice(at));
      if (mark) {
        capture = false;
        at += mark[0].length;
        look = mark[0] === '?<!' ? 'not behind' : mark[0] === '?!' ? 'not' : mark[0] === '?=' ? 'ahead' : mark[0] === '?<=' ? 'behind' : '';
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
  let choices: number;
  try {
    const parsed = parse(source);
    choices = choicesOf(parsed);
    for (const node of walk(parsed)) {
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
  if (choices > CHOICES_MAX) return 'has too many optional parts and alternatives';
  if (sharedRuns(source, flags).ways > WAYS_MAX) return 'has too many repeats that can take the same text';
  return new RegExp(source, flags).test('') ? 'matches an empty row' : null;
}

/**
 * patternProblem for a pattern an update adds, which nobody timed by hand. A
 * lookbehind reads backwards, over text worstRows does not build, so none may
 * hold a repeat.
 */
export function addedPatternProblem(source: string, flags = ''): string | null {
  const problem = patternProblem(source, flags);
  if (problem) return problem;
  for (const node of walk(parse(source))) {
    if (node.type !== 'group' || (node.look !== 'behind' && node.look !== 'not behind')) continue;
    for (const inner of walk(node.branches)) if (inner.type === 'repeat' && inner.max > 1) return 'repeats inside a lookbehind';
  }
  return null;
}

/** How many ways lead through the optional parts and alternatives, whatever the text. */
function choicesOf(branches: Node[][]): number {
  const ways = (node: Node): number => {
    if (node.type === 'group') return choicesOf(node.branches);
    if (node.type !== 'repeat') return 1;
    return node.max > 1 ? 1 : ways(node.of) + (node.min === 0 ? 1 : 0);
  };
  return branches.reduce((sum, nodes) => sum + nodes.reduce((product, node) => product * ways(node), 1), 0);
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

/** One place in the pattern: what it may read there again and again, and where it can go on to. */
interface Place {
  /** The class a repeat here takes, and how often at most; null: none. */
  loop: { text: string; max: number } | null;
  /** The text that leads here. */
  lead: string;
  /** Without reading anything (`text` null), or by reading one character of `text`. */
  next: { to: number; text: string | null }[];
}

/**
 * The pattern as places in reading order, every step going to a later one. A
 * pattern that is not tied to the row's start may begin anywhere, which reads
 * as a repeat of any character before it. The inside of a lookaround is on the
 * way, and may be skipped.
 */
function places(source: string): Place[] {
  const parsed = parse(source);
  const out: Place[] = [];
  const place = (lead: string): number => out.push({ loop: null, lead, next: [] }) - 1;
  const step = (from: number, to: number, text: string | null): void => { out[from].next.push({ to, text }); };
  const sequence = (nodes: readonly Node[], start: number): number => nodes.reduce(add, start);
  const add = (from: number, node: Node): number => {
    if (node.type === 'edge') return from;
    const { lead } = out[from];
    if (node.type === 'char') {
      const to = place(lead + memberOf(node.text));
      step(from, to, node.text);
      return to;
    }
    if (node.type === 'repeat') {
      if (node.max > 1 && node.of.type === 'char') {
        // Its least count is read on the way in.
        const at = node.min > 0 ? add(from, node.of) : place(lead);
        if (node.min === 0) step(from, at, null);
        const loop = place(out[at].lead);
        step(at, loop, null);
        out[loop].loop = { text: node.of.text, max: node.max };
        const to = place(out[loop].lead);
        step(loop, to, null);
        return to;
      }
      const end = add(from, node.of);
      const to = place(lead);
      step(end, to, null);
      if (node.min === 0) step(from, to, null);
      return to;
    }
    const ends = node.branches.map((branch) => {
      const at = place(lead);
      step(from, at, null);
      return sequence(branch, at);
    });
    const to = place(node.look ? lead : out[ends[0]].lead);
    for (const end of ends) step(end, to, null);
    if (node.look) step(from, to, null);
    return to;
  };
  const start = place('');
  if (!parsed.every(([first]) => first?.type === 'edge' && first.text === '^')) out[start].loop = { text: '[^]', max: Infinity };
  const first = place('');
  step(start, first, null);
  for (const branch of parsed) {
    const at = place('');
    step(first, at, null);
    sequence(branch, at);
  }
  return out;
}

/** What `\s` takes beyond the first 256 characters: single ones, and the run from U+2000 to U+200A. */
const WIDE_SPACES = [0x1680, 0x2000, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff];

/**
 * Characters enough to tell any two classes of the pattern apart. A class is a
 * set of ranges, so two that overlap share an end of one, or a neighbor of it.
 * The ends are the pattern's own characters and those of `\s`, `\w`, `\d` and
 * `.`; every control character is here, so of the escapes only `\u` and `\x`
 * name one that is not. With `i` a range also takes the other case of its ends.
 */
function edgesOf(source: string): string[] {
  const codes = new Set<number>(Array.from({ length: 256 }, (_, code) => code));
  for (const ch of CANDIDATES) codes.add(ch.charCodeAt(0));
  const named = source.replace(/\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})/g, (_all, u: string, x: string) => String.fromCharCode(parseInt(u ?? x, 16)));
  const ends = [...WIDE_SPACES];
  for (const text of [named, named.toLowerCase(), named.toUpperCase()]) for (let i = 0; i < text.length; i += 1) ends.push(text.charCodeAt(i));
  for (const code of ends) for (const by of [-1, 0, 1]) codes.add(Math.min(0xffff, Math.max(0, code + by)));
  return [...codes].map((code) => String.fromCharCode(code));
}

/**
 * Where two repeats can divide one run of text between them in many ways: the
 * same text is taken by either, and by all that stands between them. Each such
 * pair on one path through the pattern multiplies the work by the length they
 * can share; `ways` is the most that comes to on one path, over a full row.
 * `after`: the repeats further on, each reading its own run once per division.
 * `ends`: what to end a row with so that it is refused: NUL, and for each part
 * that takes NUL (`[^z]`) a character it does not take.
 */
function sharedRuns(source: string, flags = ''): { ways: number; ends: string[]; runs: { lead: string; run: string; after: () => { way: string; run: string }[] }[] } {
  const all = places(source);
  const edges = edgesOf(source);
  const sets = new Map<string, ReadonlySet<string>>();
  const setOf = (text: string): ReadonlySet<string> => {
    let set = sets.get(text);
    if (!set) {
      const re = new RegExp(`^(?:${/^[[\\.]/.test(text) ? text : text.replace(/[$()*+?{}|/^\]]/, '\\$&')})$`, flags);
      set = new Set(edges.filter((ch) => re.test(ch)));
      sets.set(text, set);
    }
    return set;
  };
  // A run is made of the characters most of the pattern takes, so that what
  // stands behind the two repeats has work with it too.
  const texts = all.flatMap(({ loop, next }) => [loop?.text, ...next.map(({ text }) => text)]).filter((text) => typeof text === 'string');
  const taking = new Map(edges.map((ch) => [ch, texts.filter((text) => setOf(text).has(ch)).length]));
  const mostTaken = [...edges].sort((a, b) => (taking.get(b) ?? 0) - (taking.get(a) ?? 0));
  const runs: ReturnType<typeof sharedRuns>['runs'] = [];
  // Every step goes to a later place, so one pass in order settles each.
  const ways = all.map(() => 1);
  all.forEach((from, i) => {
    for (const { to } of from.next) ways[to] = Math.max(ways[to], ways[i]);
    if (from.loop === null) return;
    for (let j = i + 1; j < all.length; j += 1) {
      const { loop } = all[j];
      if (loop === null) continue;
      const taken = setOf(from.loop.text);
      const other = setOf(loop.text);
      const shared = new Set(mostTaken.filter((ch) => taken.has(ch) && other.has(ch)));
      if (!shared.size) continue;
      const run = between(all, i, j, (text) => { const read = setOf(text); return [...shared].find((ch) => read.has(ch)); });
      if (run === null) continue;
      ways[j] = Math.max(ways[j], ways[i] * Math.min(from.loop.max, loop.max, ROW_MAX_LENGTH));
      const after = () => all.flatMap(({ loop: later }, k) => {
        const way = later && k > j ? between(all, j, k, memberOf) : null;
        const taker = later && setOf(later.text);
        const own = mostTaken.find((ch) => taker?.has(ch));
        return way === null || own === undefined ? [] : [{ way, run: own }];
      });
      runs.push({ lead: from.lead, run: run || [...shared][0], after });
    }
  });
  const leastTaken = [...mostTaken].reverse();
  const ends = new Set(['\u0000']);
  for (const set of texts.map(setOf)) if (set.has('\u0000')) ends.add(leastTaken.find((ch) => !set.has(ch)) ?? '\u0000');
  return { ways: Math.max(...ways), ends: [...ends], runs };
}

/** The text read from one place to a later one when every step on the way can be read by `pick`, or null. */
function between(all: readonly Place[], from: number, to: number, pick: (text: string) => string | undefined): string | null {
  const read: (string | undefined)[] = [];
  read[from] = '';
  for (let i = from; i < to; i += 1) {
    const so = read[i];
    if (so === undefined) continue;
    for (const { to: next, text } of all[i].next) {
      const ch = text === null ? '' : pick(text);
      if (ch !== undefined && read[next] === undefined) read[next] = so + ch;
    }
  }
  return read[to] ?? null;
}

/** The shortest text the nodes take, by their first branch. */
function shortest(nodes: readonly Node[]): string {
  return nodes.map((node) => {
    if (node.type === 'char') return memberOf(node.text);
    if (node.type === 'repeat') return shortest([node.of]).repeat(node.min);
    if (node.type === 'group' && node.look !== 'not' && node.look !== 'not behind') return shortest(node.branches[0]);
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
 * repeat and then a long run of what it takes, the run alone, the way in over
 * and over, the runs two repeats share, and half a row of such a run followed by
 * what a later repeat takes. Each is ended by a character the pattern should not take.
 */
export function worstRows(source: string, flags = '', length = ROW_MAX_LENGTH): string[] {
  const rows = new Set<string>();
  const { ends, runs } = sharedRuns(source, flags);
  const add = (row: string): void => { for (const end of ends) rows.add(row.slice(0, length - 1) + end); };
  for (const { lead, pump } of repeatsOf(parse(source))) {
    add(lead + pump.repeat(length));
    add(pump.repeat(length));
    add((lead + pump).repeat(Math.ceil(length / (lead.length + 1))));
  }
  for (const { lead, run, after } of runs) {
    add(lead + run.repeat(length));
    add(run.repeat(length));
    for (const next of after()) add(lead + run.repeat(Math.floor(length / 2 / run.length)) + next.way + next.run.repeat(length));
  }
  const all = shortest(parse(source)[0]);
  if (all) add(all.repeat(Math.ceil(length / all.length)));
  return [...rows];
}
