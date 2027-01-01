// ─── Bot memory digest — what the owner said that is worth keeping ─────────
//
// Contract and pure rules for main/factory/botMemoryDigest.ts (what it reads,
// its state) and botMemoryDigestRun.ts (the nightly call).
//
// Once a night a bot's digest reads the owner's own messages to it, and the
// work items finished since the last one, and proposes a few changes to the
// three memory stores (shared/botMemory.ts). It writes nothing: the lines wait
// for the owner.
//
// No bot answer is read, not even as context. A conversation's marks follow
// how its wakes started, so an unmarked answer may still repeat a page, an
// issue or a worker's output the bot read on the way; the owner's own messages
// cannot, whatever the conversation holds. What looks pasted inside one (a
// code block, a quoted block, a long text) is left out as well.
//
// The model's answer is checked here line by line: a line names the message or
// the item it comes from, and the entry it changes; one that names none, says
// what is there already, tells a time that only holds today, or brings in a number,
// path or link its source does not hold is left out.

import { MEMORY_TARGETS, type MemorySaveBlock, type MemoryTarget } from './botMemory';
import { RULE_WORDS_RE, exactTokens, words } from './botMemoryTidy';

export const MEMORY_DIGEST_LIMITS = {
  /** A longer message reads as pasted text and is left out whole. */
  MESSAGE_MAX: 1500,
  /** Fewer messages than this and no finished item: no call. */
  MIN_MESSAGES: 3,
  /** Characters of messages and items one call is given, the newest kept. */
  INPUT_MAX: 24_000,
  /** Lines of one night, over every bot. */
  LINES_MAX: 5,
  LINE_MAX: 300,
  /** Calls of one night. */
  BOTS_MAX: 5,
  /** A first digest reads this far back, a later one (the computer was off)
   *  no further than MAX_BACK_MS. */
  FIRST_BACK_MS: 24 * 3_600_000,
  MAX_BACK_MS: 3 * 24 * 3_600_000,
  /** Lines nobody answered go after this. */
  WAIT_MS: 24 * 3_600_000,
  /** A line the owner skipped is not proposed again for this long. */
  SKIPPED_MS: 30 * 24 * 3_600_000,
  /** Cards in a row with nothing saved before a pause, and how long it is. */
  SKIPS: 2,
  PAUSE_MS: 7 * 24 * 3_600_000,
} as const;

/** One thing a digest read: the owner's message (its card) or a finished work
 *  item (its number). `text` is what the model is shown of it. */
export type DigestSource =
  | { kind: 'message'; cardId: string; at: number; text: string }
  | { kind: 'item'; n: number; at: number; text: string };

export type DigestStores = Record<MemoryTarget, readonly string[]>;

export type DigestOp = 'add' | 'replace' | 'drop';

/** One proposed change. `entry`: the entry it replaces or drops, as shown. */
export interface DigestLine {
  op: DigestOp;
  target: MemoryTarget;
  text?: string;
  entry?: string;
  source: DigestSource;
}

/** The owner's answer, over the main window only. */
export const MEMORY_DIGEST_IPC = {
  /** The waiting lines (→ DigestReadResult). */
  read: 'factory:memory:digest:read',
  /** Save the ticked lines and skip the others (DigestAnswerRequest → DigestAnswerResult). */
  answer: 'factory:memory:digest:answer',
} as const;

/** One waiting line as the owner reads it. */
export interface DigestLineView {
  id: string;
  op: DigestOp;
  target: MemoryTarget;
  /** The bot whose notes it is for, or whose chat it comes from. */
  botId: string;
  botName: string;
  text?: string;
  /** The entry it replaces or drops, as it reads now. */
  entry?: string;
  /** That entry has changed or gone since: the line no longer fits. */
  gone?: true;
  /** `words`: the start of the message or the item's title; absent when it is
   *  no longer kept. */
  from: { kind: 'message' | 'item'; at: number; words?: string };
}
/** `at`: the night's digest the lines are of; null: nothing waits. */
export type DigestReadResult = { ok: true; at: number | null; lines: DigestLineView[] } | { ok: false; error: string };
/** `lines`: the ticked ones, each with the words the owner read or wrote
 *  (none: everything is skipped). */
export interface DigestAnswerRequest { at: number; lines: Array<{ id: string; text?: string }> }
/** `left`: ticked lines that were not saved. One whose entry changed is gone;
 *  any other waits on, to be changed or skipped (`over`: characters too many). */
export type DigestAnswerResult =
  | { ok: true; saved: number; left: Array<{ id: string; why: MemorySaveBlock; over?: number }> }
  | { ok: false; error: string };

/** What the model calls the stores. */
const LISTS: Record<string, MemoryTarget> = { notes: 'memory', about: 'user', people: 'people' };
const ENTRY_PREFIX: Record<MemoryTarget, string> = { memory: 'N', user: 'A', people: 'P' };

export const entryRef = (target: MemoryTarget, index: number): string => `${ENTRY_PREFIX[target]}${index + 1}`;
export const sourceRef = (s: DigestSource, index: number): string => `${s.kind === 'message' ? 'M' : 'W'}${index + 1}`;

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,}|"{3,})/;
/** Only a line of nothing else closes one: "```sh" inside a block opens another. */
const FENCE_END_RE = /^\s{0,3}(`{3,}|~{3,}|"{3,})\s*$/;

/** The owner's message without what reads as pasted: a fenced block (one left
 *  open runs to the end), an indented code block, and a quote with the lines
 *  that belong to it, up to the next empty line. Pure. */
export function ownWordsOnly(text: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  let quote = false;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (fence !== null) {
      const end: string | undefined = FENCE_END_RE.exec(line)?.[1];
      if (end && end[0] === fence[0] && end.length >= fence.length) fence = null;
      continue;
    }
    const f = FENCE_RE.exec(line)?.[1];
    if (f) { fence = f; continue; }
    if (!line.trim()) { quote = false; out.push(''); continue; }
    if (/^\s{0,3}>/.test(line)) { quote = true; continue; }
    if (quote || /^(?: {4}|\t)/.test(line)) continue;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** A time that means another day when the line is read: "this week", "내일". */
const RELATIVE_TIME_RE = new RegExp([
  '\\b(?:today|tonight|tomorrow|yesterday|(?:this|next|last|coming) (?:week|weekend|month|quarter|year|spring|summer|autumn|fall|winter|(?:mon|tues|wednes|thurs|fri|satur|sun)day))\\b',
  '오늘|내일|모레|어제|(?:이번|다음|지난)\\s*(?:주|달|분기|학기|해|[월화수목금토일]요일)|올해|내년|작년',
  '今天|明天|后天|昨天|[这本下上]个?(?:周|星期|月|季度)|今年|明年|去年',
  '(?<!\\p{L})(?:dzisiaj|dziś|jutro|wczoraj|(?:tym|przyszłym|zeszłym|następnym) (?:tygodniu|miesiącu|roku|kwartale))(?!\\p{L})',
].join('|'), 'iu');

/** The same words in the same order, whatever their case and punctuation: in
 *  another order they may say something else. Pure. */
export function lineKey(line: Pick<DigestLine, 'op' | 'target' | 'text' | 'entry'>): string {
  return [line.op === 'drop' ? 'drop' : 'keep', line.target, ...words((line.op === 'drop' ? line.entry : line.text) ?? '')].join(' ');
}

/** Whether `entry` says what `text` does: the same words, or `text` as a phrase
 *  of it, unless the entry turns it around ("do not use npm" holds "use npm"). */
function says(entry: string, text: string): boolean {
  const e = words(entry).join(' ');
  const t = words(text).join(' ');
  return e === t || (` ${e} `.includes(` ${t} `) && RULE_WORDS_RE.test(entry) === RULE_WORDS_RE.test(text));
}

/** A date the model worked out from the day the message was sent ("from next
 *  month"): a real one, YYYY-MM-DD or YYYY-MM, at most a month before that day
 *  or some thirteen after it. Any other number has to be in the message. */
function workedOutDate(token: string, sentAt: number): boolean {
  const m = /^(\d{4})-(\d\d)(?:-(\d\d))?$/.exec(token);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 1)];
  const at = new Date(y, mo - 1, d);
  const days = (at.getTime() - sentAt) / 86_400_000;
  return at.getMonth() === mo - 1 && at.getDate() === d && days > -32 && days < 400;
}

/** The numbers, paths, links and names a text holds, without the code marks and
 *  the closing punctuation; a number below zero keeps its sign. */
function exactParts(text: string): string[] {
  return exactTokens(text.replace(/`/g, '').replace(/(^|[\s(~])[-\u2212](?=\d)/g, '$1neg')).map((t) => t.replace(/[.,;:!?'")\]]+$/, '')).filter(Boolean);
}

/** The same part, or one with a short word ending written against it, as Korean
 *  does ("https://x.com/docs에"). */
function samePart(a: string, b: string): boolean {
  const ending = (long: string, short: string) => long.startsWith(short) && /\w$/.test(short) && /^[^\x00-\x7f]{1,5}$/.test(long.slice(short.length));
  return a === b || ending(a, b) || ending(b, a);
}

interface RawLine { op: DigestOp; list: string; entry?: string; text?: string; from: string }

/** The model's answer: exactly one JSON object with its lines, or null. Pure. */
export function parseDigestReply(reply: string): RawLine[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(reply);
  } catch {
    return null;
  }
  const lines = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { lines?: unknown }).lines : null;
  if (!Array.isArray(lines)) return null;
  return lines.filter((l): l is RawLine => !!l && typeof l === 'object'
    && ['add', 'replace', 'drop'].includes((l as RawLine).op)
    && typeof (l as RawLine).list === 'string' && typeof (l as RawLine).from === 'string');
}

/** The lines of the answer that hold, in its order. `prepare`: an entry's text
 *  as the store would keep it, or null when it would refuse it. `skipped`: the
 *  keys (lineKey) the owner said no to. Pure. */
export function planDigest(
  raw: readonly RawLine[],
  sources: readonly DigestSource[],
  stores: DigestStores,
  opts: { prepare: (text: string) => string | null; skipped: (key: string) => boolean },
): DigestLine[] {
  const byRef = new Map(sources.map((s, i) => [sourceRef(s, i), s]));
  const have = MEMORY_TARGETS.flatMap((t) => stores[t].map((e, i) => ({ at: `${t}:${i}`, entry: e })));
  const out: DigestLine[] = [];
  const touched = new Set<string>();
  const keys = new Set<string>();
  for (const r of raw) {
    if (out.length >= MEMORY_DIGEST_LIMITS.LINES_MAX) break;
    const target = Object.hasOwn(LISTS, r.list) ? LISTS[r.list] : undefined;
    const source = byRef.get(r.from);
    if (!target || !source) continue;
    const index = r.op === 'add' ? -1 : stores[target].findIndex((_, i) => entryRef(target, i) === r.entry);
    const entry = stores[target][index];
    if (r.op !== 'add' && (entry === undefined || touched.has(`${target}:${index}`))) continue;
    const line: DigestLine = { op: r.op, target, source, ...(entry !== undefined ? { entry } : {}) };
    if (r.op !== 'drop') {
      if (typeof r.text !== 'string' || r.text.length > MEMORY_DIGEST_LIMITS.LINE_MAX) continue;
      const text = opts.prepare(r.text.replace(/\s+/g, ' ').trim());
      if (!text || RELATIVE_TIME_RE.test(text)) continue;
      // Said already by an entry. The one it replaces may hold more: a
      // correction can be shorter.
      const own = `${target}:${index}`;
      if (words(text).length === 0 || have.some((h) => (h.at === own ? words(h.entry).join(' ') === words(text).join(' ') : says(h.entry, text)))) continue;
      const from = exactParts(`${source.text}\n${entry ?? ''}`);
      if (exactParts(text).some((t) => !from.some((f) => samePart(f, t)) && !workedOutDate(t, source.at))) continue;
      line.text = text;
    }
    const key = lineKey(line);
    if (keys.has(key) || opts.skipped(key)) continue;
    keys.add(key);
    if (entry !== undefined) touched.add(`${target}:${index}`);
    out.push(line);
  }
  return out;
}
