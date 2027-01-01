// Adapted from stablyai/orca@0d01757c8 (src/shared/bots/bot-tidy-up.ts, src/main/bots/bot-memory-ops.ts, src/main/bots/bot-memory-record.ts), MIT
//
// ─── Bot memory tidy-up — merging and dropping duplicate notes, with undo ──
//
// Contract for main/factory/botMemoryTidy.ts (the run, its state and its undo
// row), the memory module's tidy IPC and the bot's chat line, review dialog
// and Memory upkeep row.
//
// A tidy-up reads only one bot's own notes (shared/botMemory.ts `memory`),
// never a conversation, the owner's profile or anything outside: every entry
// it can see came in through a clean conversation or the owner's approval
// card, and the model call has no tools, so what it writes back is as clean
// as what it read. It may only:
//   merge   two or more entries into one, in their own words (no word that
//           none of them holds but a small set of joining words, every number,
//           path, link and identifier kept verbatim, every negation or rule
//           word kept, never longer than the entries joined);
//   remove  an entry whose whole text another entry that stays already holds.
// It never adds a fact, rewrites a single entry, or touches a protected one
// (a rule or negation word in it, one that reads as the owner deciding,
// shared/botMemoryOwnerDecision.ts, or one the owner approved on a card). At
// most half the entries leave in one run. The run is applied, then shown to
// the owner, who can undo it: undo is the inverse of each op, so it still
// works after the notes change again, and an op whose result has since
// changed is left as it is.

import { readsAsOwnerDecision } from './botMemoryOwnerDecision';

export const MEMORY_TIDY_IPC = {
  /** One bot's tidy-up state and last run (TidyReadRequest → TidyReadResult). */
  read: 'factory:memory:tidy:read',
  /** Undo the last run (TidyUndoRequest → TidyUndoResult). */
  undo: 'factory:memory:tidy:undo',
  /** The bot's Memory upkeep switch (TidySetEnabledRequest → TidySimpleResult). */
  setEnabled: 'factory:memory:tidy:setEnabled',
  /** Tidy now (TidyBotRequest → TidySimpleResult). */
  runNow: 'factory:memory:tidy:runNow',
} as const;

export const MEMORY_TIDY_LIMITS = {
  /** Local hours a nightly run may start in: [START, END). */
  WINDOW_START_HOUR: 3,
  WINDOW_END_HOUR: 6,
  /** A run is worth it from this many entries, or this share of the limit. */
  MIN_ENTRIES: 4,
  MIN_FULL: 0.6,
  /** The model call. */
  TIMEOUT_MS: 60_000,
  /** Real failures in a row (not a usage limit or sign-in) before the bot's
   *  tidy-up turns itself off. */
  FAILURES_OFF: 5,
} as const;

export type TidyOp =
  | { kind: 'merge'; originals: string[]; text: string }
  | { kind: 'remove'; original: string; keptIn: string };

/** The last applied run of one bot: what undo reverses. */
export interface TidyRow {
  at: number;
  ops: TidyOp[];
}

export type TidyOutcome = 'applied' | 'unchanged' | 'refused' | 'failed' | 'skipped';

export interface TidyStatus {
  enabled: boolean;
  /** Turned off after FAILURES_OFF failures in a row. */
  autoOff?: boolean;
  running?: boolean;
  lastRunAt?: number;
  lastOutcome?: TidyOutcome;
  /** Present while the last applied run can be undone. */
  row?: TidyRow;
}

export interface TidyBotRequest { botId: string; }
export type TidyReadRequest = TidyBotRequest;
export type TidyReadResult = { ok: true; status: TidyStatus } | { ok: false; error: string };
/** `at`: the run the owner reviewed; a newer one is not undone. */
export interface TidyUndoRequest { botId: string; at: number; }
export interface TidySetEnabledRequest { botId: string; enabled: boolean; }
export type TidySimpleResult = { ok: true } | { ok: false; error: string };
/** `left`: ops whose result had changed since, so they were left as they are. */
export type TidyUndoResult = { ok: true; undone: number; left: number } | { ok: false; error: string };

/** Words a merge may add to join its entries. */
const JOINING_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'also', 'both', 'of', 'to', 'in', 'on', 'at', 'for', 'with', 'by', 'as', 'is', 'are', 'be',
  'it', 'its', 'this', 'that', 'these', 'those', 'when', 'then', 'so', 'than',
  '그리고', '또', '또는', '및', '와', '과', '이', '그',
]);

/** Words that make an entry a rule (protected) and must survive a merge. */
export const RULE_WORDS_RE = /\b(never|not|no|don'?t|do not|doesn'?t|cannot|can'?t|won'?t|must|always|only|avoid|stop)\b|금지|하지\s*마|않|안\s|말\s*것|반드시|항상|절대/i;

/** Tokens a merge must keep verbatim: numbers, paths, links, identifiers. */
const EXACT_TOKEN_RE = /https?:\/\/\S+|[\w.-]*[/\\][\w./\\-]+|`[^`]+`|\b[\w-]*\d[\w.-]*\b|\b[a-z]+[A-Z][\w]*\b|\b[\w]+_[\w]+\b/g;

/** The exact tokens of a text, a sentence's closing dot not counted. */
export function exactTokens(s: string): string[] {
  return (s.match(EXACT_TOKEN_RE) ?? []).map((t) => t.replace(/\.+$/, '')).filter(Boolean);
}

export function words(s: string): string[] {
  return s.toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}'_-]+/gu) ?? [];
}

function normalized(s: string): string {
  return words(s).join(' ');
}

/** Whether an entry is protected from a tidy-up: it states a rule (a
 *  negation or rule word), reads as the owner deciding, or the owner
 *  approved it on a card. Pure. */
export function isProtectedEntry(entry: string, approved: ReadonlySet<string>): boolean {
  return RULE_WORDS_RE.test(entry) || readsAsOwnerDecision(entry) || approved.has(entryKey(entry));
}

/** The key an approved entry is remembered by. Pure. */
export function entryKey(entry: string): string {
  return normalized(entry);
}

/** Why a merge's text is not its originals' own words, or null. Pure. */
export function mergeRefusal(originals: readonly string[], text: string): string | null {
  if (originals.length < 2) return 'a merge takes two or more entries';
  const joined = originals.join('\n');
  if (!text.trim()) return 'a merge needs its text';
  if (text.length > joined.length) return 'a merged entry is longer than the entries it merges';
  if (originals.some((o) => o.trim() === text.trim())) return 'a merged entry equal to one of its entries is a removal';
  const have = new Set(words(joined));
  const added = words(text).filter((w) => !have.has(w) && !JOINING_WORDS.has(w));
  if (added.length > 0) return `a merged entry adds words its entries do not hold (${added.slice(0, 3).join(', ')})`;
  // The originals' words, in refs order, each note's in its own order,
  // repeats dropped: a merge joins notes, it never moves a word from one
  // note's fact to another's.
  const content = (s: string) => words(s).filter((w) => !JOINING_WORDS.has(w));
  const firsts = (ws: string[]) => ws.filter((w, i) => ws.indexOf(w) === i);
  const merged = content(text);
  if (firsts(merged).join(' ') !== firsts(originals.flatMap(content)).join(' ')) return 'a merged entry drops, moves or reorders words of its entries';
  // Each entry's words in their own order within the merged text ("Bob
  // follows Alice" never becomes "Alice follows Bob").
  for (const o of originals) {
    let at = 0;
    for (const w of firsts(content(o))) {
      at = merged.indexOf(w, at);
      if (at < 0) return 'a merged entry reorders the words of one of its entries';
      at += 1;
    }
  }
  // No content word more often than the entries hold it (a repeat
  // recombined into a new fact); joining words are bound by the length.
  const count = (ws: string[]) => ws.reduce((m, w) => m.set(w, (m.get(w) ?? 0) + 1), new Map<string, number>());
  const have2 = count(originals.flatMap(content));
  for (const [w, n] of count(merged)) if (n > (have2.get(w) ?? 0)) return `a merged entry repeats "${w}" more than its entries do`;
  // Every number, path, link and identifier: whole, verbatim, both ways.
  const tokens = exactTokens;
  const inOriginals = new Set(originals.flatMap(tokens));
  const inText = new Set(tokens(text));
  for (const token of inText) if (!inOriginals.has(token)) return `a merged entry makes up "${token}"`;
  for (const token of inOriginals) if (!inText.has(token)) return `a merged entry drops or changes "${token}"`;
  if (originals.some((o) => RULE_WORDS_RE.test(o)) && !RULE_WORDS_RE.test(text)) return 'a merged entry drops a negation or rule word';
  return null;
}

/** The model's answer, as it must be: exactly one JSON object
 *  `{"ops":[...]}`, each op naming entries by their index in the list it
 *  was given. Anything else is null. Pure. */
export function parseTidyReply(reply: string): Array<{ op: 'merge'; refs: number[]; text: string } | { op: 'remove'; ref: number; keptIn: number }> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(reply.trim());
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const keys = Object.keys(raw);
  const ops = (raw as { ops?: unknown }).ops;
  if (keys.length !== 1 || keys[0] !== 'ops' || !Array.isArray(ops) || ops.length > 64) return null;
  const out: Array<{ op: 'merge'; refs: number[]; text: string } | { op: 'remove'; ref: number; keptIn: number }> = [];
  const int = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
  for (const o of ops as unknown[]) {
    const r = o as Record<string, unknown> | null;
    if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
    if (r.op === 'merge' && Array.isArray(r.refs) && r.refs.every(int) && typeof r.text === 'string' && Object.keys(r).length === 3) {
      out.push({ op: 'merge', refs: r.refs as number[], text: r.text });
    } else if (r.op === 'remove' && int(r.ref) && int(r.keptIn) && Object.keys(r).length === 3) {
      out.push({ op: 'remove', ref: r.ref, keptIn: r.keptIn });
    } else return null;
  }
  return out;
}

/** The ops of a parsed answer checked against the entries it was given, and
 *  the entries after them; or why the whole run is refused. All or nothing.
 *  `approved`: keys of entries the owner approved on a card. Pure. */
export function planTidy(
  entries: readonly string[],
  parsed: NonNullable<ReturnType<typeof parseTidyReply>>,
  approved: ReadonlySet<string> = new Set(),
): { ok: true; ops: TidyOp[]; entries: string[]; byIndex: (string | null)[] } | { ok: false; reason: string } {
  // `used`: entries an op merges or removes; `keepers`: entries that keep a
  // removed duplicate (they stay, and may keep more than one).
  const used = new Set<number>();
  const keepers = new Set<number>();
  const take = (i: number): string | null => {
    if (i >= entries.length || used.has(i) || keepers.has(i)) return null;
    if (isProtectedEntry(entries[i], approved)) return null;
    used.add(i);
    return entries[i];
  };
  const ops: TidyOp[] = [];
  const replaced = new Map<number, string | null>();
  for (const p of parsed) {
    if (p.op === 'merge') {
      const originals: string[] = [];
      for (const i of p.refs) {
        const e = take(i);
        if (e === null) return { ok: false, reason: `entry ${i} is missing, protected or in two ops` };
        originals.push(e);
      }
      const why = mergeRefusal(originals, p.text);
      if (why) return { ok: false, reason: why };
      const text = p.text.trim();
      ops.push({ kind: 'merge', originals, text });
      p.refs.forEach((i, k) => replaced.set(i, k === 0 ? text : null));
    } else {
      if (p.keptIn === p.ref || p.keptIn >= entries.length || used.has(p.keptIn)) return { ok: false, reason: `entry ${p.keptIn} cannot keep entry ${p.ref}` };
      const e = take(p.ref);
      if (e === null) return { ok: false, reason: `entry ${p.ref} is missing, protected or in two ops` };
      const keptIn = entries[p.keptIn];
      // Whole words only ("port 80" is not in "port 8080"), and every exact
      // token of the removed entry in the one that keeps it.
      const keeperTokens = new Set(exactTokens(keptIn));
      const holds = ` ${normalized(keptIn)} `.includes(` ${normalized(e)} `) && exactTokens(e).every((tok) => keeperTokens.has(tok));
      if (!holds) return { ok: false, reason: `entry ${p.ref} is not a duplicate of entry ${p.keptIn}` };
      keepers.add(p.keptIn);
      ops.push({ kind: 'remove', original: e, keptIn });
      replaced.set(p.ref, null);
    }
  }
  // What each given entry becomes: itself, a merge's text, or null (gone).
  const byIndex = entries.map((e, i) => (replaced.has(i) ? replaced.get(i) ?? null : e));
  const after = byIndex.filter((e): e is string => e !== null);
  if (entries.length - after.length > Math.floor(entries.length / 2)) return { ok: false, reason: 'more than half the entries would leave' };
  return { ok: true, ops, entries: after, byIndex };
}

/** Undo a run against the notes as they are now: a merge whose text is
 *  still there gives back its originals in its place; a removed duplicate
 *  comes back after the entry that kept it (or at the end). An op whose
 *  result changed since is left. Pure. */
export function undoTidy(current: readonly string[], row: TidyRow): { entries: string[]; undone: number; left: number } {
  const out = [...current];
  let undone = 0;
  let left = 0;
  for (const op of [...row.ops].reverse()) {
    if (op.kind === 'merge') {
      const at = out.indexOf(op.text);
      if (at < 0) { left += 1; continue; }
      const rest = out.filter((_, i) => i !== at);
      out.splice(at, 1, ...op.originals.filter((o) => !rest.includes(o)));
      undone += 1;
    } else {
      if (out.includes(op.original)) { undone += 1; continue; }
      const at = out.indexOf(op.keptIn);
      out.splice(at < 0 ? out.length : at + 1, 0, op.original);
      undone += 1;
    }
  }
  return { entries: out, undone, left };
}

/** Whether a bot's notes are worth a tidy-up. Pure. */
export function tidyWorthIt(entries: readonly string[], used: number, limit: number): boolean {
  return entries.length >= MEMORY_TIDY_LIMITS.MIN_ENTRIES || used >= limit * MEMORY_TIDY_LIMITS.MIN_FULL;
}

/** Whether `at` falls in tonight's window, local time. Pure. */
export function inTidyWindow(at: Date): boolean {
  const h = at.getHours();
  return h >= MEMORY_TIDY_LIMITS.WINDOW_START_HOUR && h < MEMORY_TIDY_LIMITS.WINDOW_END_HOUR;
}

/** A bot's start offset in the window, in minutes [0, 60): spreads bots so
 *  they do not all call at once. Pure. */
export function tidyOffsetMinutes(botId: string): number {
  let h = 0;
  for (let i = 0; i < botId.length; i++) h = (h * 31 + botId.charCodeAt(i)) >>> 0;
  return h % 60;
}
