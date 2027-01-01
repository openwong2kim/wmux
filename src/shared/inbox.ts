// The inbox's order and its to-do rule are adapted from stablyai/orca@f44bf463
// (src/renderer/src/components/activity/inbox/activity-inbox-order.ts and
// activity-inbox-entry-state.ts), MIT.
//
// ─── The owner's inbox: what waits on the owner, gathered in one list ──────
//
// Main gathers the items (main/factory/inboxSources.ts) from the stores that
// own them; the inbox never copies an item, only keeps the owner's marks on
// it (main/factory/inboxMarks.ts, `<wmuxDir>/factory/inbox-marks.json`).
// Read and written only through the main window's IPC (INBOX_LIST,
// INBOX_MARK): no pipe method, MCP tool, bot tool or phone route reaches it.
//
// Two kinds of item:
// - a to-do still waits on the owner's answer (a bot's open question, its
//   live plan, an open proposal, approval, key or login request: the Bots
//   badge's own predicate, `waitsOnOwner`). It is answered where it lives,
//   never read or archived here; it leaves once its source closes it.
//   Snooze hides it from the inbox only: its source still counts it.
// - news is something to look at: a routine that could not start, a look
//   around suggestion, a bot's work item that waits on something else or
//   has gone stale. It can be read, re-marked unread, archived, snoozed.
//
// A mark is against the item's `at`: news that changes later (a newer `at`)
// reads as unread again and comes back from the archive. "Until it changes"
// keeps the item's `sig` and ends once the item's state signature moves.

import type { CardKind, CardNotice } from './room';

export const INBOX_LIMITS = {
  /** Marks kept, newest written first. */
  MARKS_MAX: 2000,
  /** A mark not written for this long is dropped. */
  MARK_TTL_MS: 30 * 24 * 3_600_000,
  /** News older than this is not listed. */
  NEWS_MAX_AGE_MS: 30 * 24 * 3_600_000,
  /** The longest timed snooze. */
  SNOOZE_MAX_MS: 30 * 24 * 3_600_000,
  /** Patches per INBOX_MARK call. */
  PATCH_MAX: 200,
  KEY_MAX: 300,
  SIG_MAX: 200,
  TITLE_MAX: 200,
} as const;

/** `card`: a bot card that waits on the owner. `routine`: a routine's
 *  "Couldn't start" card. `look`: a look around suggestion. `item`: a bot's
 *  work item that is waiting or stale (shared/botWorkItem.ts). `a2a`: an A2A
 *  task waiting on input (the renderer's own source; main keeps its marks). */
export type InboxItemKind = 'card' | 'routine' | 'look' | 'item' | 'a2a';

/** Where opening the item goes. */
export type InboxTarget =
  | { kind: 'card'; workspaceId: string; threadId: string; cardId: string }
  | { kind: 'look'; botId: string; suggestionId: string }
  | { kind: 'item'; botId: string; n: number }
  | { kind: 'task'; taskId: string };

export interface InboxItem {
  /** Stable across reads (inboxKey). */
  key: string;
  kind: InboxItemKind;
  todo: boolean;
  /** When it arrived, or last changed. */
  at: number;
  /** Its state signature, for "until it changes". */
  sig: string;
  title: string;
  botId?: string;
  workspaceId?: string;
  cardKind?: CardKind;
  /** A question main words itself (RoomCard.notice): its title in the
   *  reader's language comes from it. */
  notice?: CardNotice;
  /** Written in a guest-sourced turn: outside text, shown as such. */
  outside?: true;
  /** A question card's row: the bot's open work item that waits on this
   *  answer (`needs_you`, linked by its `ask`), shown as a label. */
  workItem?: { n: number; title: string };
  /** A work item's row: why it is news. `staleDays` while it has gone
   *  without a change too long; else what it waits on. */
  itemState?: { staleDays?: number; waitingOn?: string };
  target: InboxTarget;
}

export interface InboxMark {
  /** When it was written (the TTL runs from here). */
  at: number;
  read?: number;
  archived?: number;
  snoozeUntil?: number;
  snoozeSig?: string;
}

export type InboxMarkOp = 'read' | 'unread' | 'archive' | 'unarchive' | 'snooze' | 'unsnooze';

export interface InboxMarkPatch {
  key: string;
  op: InboxMarkOp;
  /** `snooze`: until this time, or, absent, until the item changes. */
  until?: number;
  /** `snooze` of an `a2a` item until it changes: its signature (main does
   *  not hold A2A tasks). */
  sig?: string;
}

/** An item as the inbox lists it: archived items are not listed. */
export interface InboxRow extends InboxItem {
  read: boolean;
  snoozed: boolean;
  /** A timed snooze's end, while snoozed; absent: until it changes. */
  snoozeUntil?: number;
}

export type InboxListResult =
  | { ok: true; items: InboxRow[]; /** The marks on `a2a:` keys, which the renderer applies itself. */ marks: Record<string, InboxMark> }
  | { ok: false; code: 'refused' | 'unavailable'; message: string };

export type InboxMarkRefusal = 'not_found' | 'todo' | 'invalid_argument';

export type InboxMarkResult =
  | { ok: true; results: Array<{ key: string; ok: true } | { key: string; ok: false; code: InboxMarkRefusal }> }
  | { ok: false; code: 'refused' | 'unavailable' | 'invalid_argument'; message: string };

// ── Keys ────────────────────────────────────────────────────────────────────

export const inboxKey = {
  card: (workspaceId: string, cardId: string): string => `card:${workspaceId}:${cardId}`,
  routine: (workspaceId: string, cardId: string): string => `routine:${workspaceId}:${cardId}`,
  look: (botId: string, suggestionId: string): string => `look:${botId}:${suggestionId}`,
  item: (botId: string, n: number): string => `item:${botId}:${n}`,
  a2a: (taskId: string): string => `a2a:${taskId}`,
};

const KEY_RE = /^(card|routine|look|item|a2a):[^\s]+$/;

/** The kind a key names, or null when it is not an inbox key. Pure. */
export function inboxKeyKind(key: string): InboxItemKind | null {
  if (key.length > INBOX_LIMITS.KEY_MAX) return null;
  const m = KEY_RE.exec(key);
  return m ? (m[1] as InboxItemKind) : null;
}

// ── Marks ───────────────────────────────────────────────────────────────────

/** What the owner's mark says of an item now: read or archived while the
 *  mark is at the item's time or later. A to-do is never read or archived.
 *  Pure. */
export function inboxMarkState(item: Pick<InboxItem, 'todo' | 'at' | 'sig'>, mark: InboxMark | undefined, now: number): { read: boolean; archived: boolean; snoozed: boolean } {
  if (!mark) return { read: false, archived: false, snoozed: false };
  const snoozed = (mark.snoozeUntil !== undefined && mark.snoozeUntil > now)
    || (mark.snoozeSig !== undefined && mark.snoozeSig === item.sig);
  if (item.todo) return { read: false, archived: false, snoozed };
  return {
    read: mark.read !== undefined && mark.read >= item.at,
    archived: mark.archived !== undefined && mark.archived >= item.at,
    snoozed,
  };
}

/** The patches of an INBOX_MARK call, or why not. Pure. */
export function parseInboxPatches(raw: unknown): { ok: true; patches: InboxMarkPatch[] } | { ok: false; message: string } {
  const list = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { patches?: unknown }).patches : undefined;
  if (!Array.isArray(list) || list.length === 0) return { ok: false, message: 'patches is a non-empty list' };
  if (list.length > INBOX_LIMITS.PATCH_MAX) return { ok: false, message: `at most ${INBOX_LIMITS.PATCH_MAX} patches` };
  const ops: readonly string[] = ['read', 'unread', 'archive', 'unarchive', 'snooze', 'unsnooze'];
  const patches: InboxMarkPatch[] = [];
  for (const p of list) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { ok: false, message: 'a patch is an object' };
    const r = p as Record<string, unknown>;
    if (typeof r.key !== 'string' || inboxKeyKind(r.key) === null) return { ok: false, message: 'a patch names an inbox key' };
    if (typeof r.op !== 'string' || !ops.includes(r.op)) return { ok: false, message: 'a patch has a known op' };
    const patch: InboxMarkPatch = { key: r.key, op: r.op as InboxMarkOp };
    if (r.until !== undefined) {
      if (typeof r.until !== 'number' || !Number.isFinite(r.until)) return { ok: false, message: 'until is a time' };
      patch.until = r.until;
    }
    if (r.sig !== undefined) {
      if (typeof r.sig !== 'string' || r.sig.length === 0 || r.sig.length > INBOX_LIMITS.SIG_MAX) return { ok: false, message: 'sig is a short string' };
      patch.sig = r.sig;
    }
    patches.push(patch);
  }
  return { ok: true, patches };
}

/**
 * One patch against the marks. `item`: the item the key names now; null
 * when it is not listed. An `a2a` key is the renderer's (main lists no A2A
 * task): it is always a to-do, so only snooze applies, and the patch carries
 * its signature. Returns the next marks (a new object) or a refusal. Pure.
 */
export function applyInboxPatch(
  marks: Readonly<Record<string, InboxMark>>,
  patch: InboxMarkPatch,
  item: Pick<InboxItem, 'todo' | 'at' | 'sig'> | null,
  now: number,
): { ok: true; marks: Record<string, InboxMark> } | { ok: false; code: InboxMarkRefusal } {
  const a2a = inboxKeyKind(patch.key) === 'a2a';
  if (!item && !a2a) return { ok: false, code: 'not_found' };
  const todo = a2a || item?.todo === true;
  // The item's own time as observed: a change after it, however soon, moves
  // `at` past the mark and reads as new.
  const at = item?.at ?? now;
  const prev = marks[patch.key];
  const next: InboxMark = { ...(prev ?? {}), at: now };
  switch (patch.op) {
    case 'read':
      if (todo) return { ok: false, code: 'todo' };
      next.read = at;
      break;
    case 'unread':
      if (todo) return { ok: false, code: 'todo' };
      delete next.read;
      break;
    case 'archive':
      if (todo) return { ok: false, code: 'todo' };
      next.archived = at;
      next.read = at;
      break;
    case 'unarchive':
      if (todo) return { ok: false, code: 'todo' };
      delete next.archived;
      break;
    case 'snooze':
      delete next.snoozeUntil;
      delete next.snoozeSig;
      if (patch.until !== undefined) {
        if (patch.until <= now || patch.until > now + INBOX_LIMITS.SNOOZE_MAX_MS) return { ok: false, code: 'invalid_argument' };
        next.snoozeUntil = patch.until;
      } else {
        const sig = a2a ? patch.sig : item?.sig;
        if (!sig) return { ok: false, code: 'invalid_argument' };
        next.snoozeSig = sig;
      }
      break;
    case 'unsnooze':
      delete next.snoozeUntil;
      delete next.snoozeSig;
      break;
  }
  const empty = next.read === undefined && next.archived === undefined && next.snoozeUntil === undefined && next.snoozeSig === undefined;
  if (empty && prev === undefined) return { ok: true, marks: marks as Record<string, InboxMark> };
  const out = { ...marks };
  if (next.read === undefined && next.archived === undefined && next.snoozeUntil === undefined && next.snoozeSig === undefined) delete out[patch.key];
  else out[patch.key] = next;
  return { ok: true, marks: out };
}

/**
 * The marks to keep: none older than the TTL, none whose item is gone
 * (`live(key)` false; undefined when the caller does not know that key's
 * kind), at most MARKS_MAX, the newest written. Returns the same object
 * when nothing is dropped. Pure.
 */
export function pruneInboxMarks(
  marks: Readonly<Record<string, InboxMark>>,
  live: (key: string) => boolean | undefined,
  now: number,
): Readonly<Record<string, InboxMark>> {
  const kept = Object.entries(marks).filter(([key, m]) => now - m.at <= INBOX_LIMITS.MARK_TTL_MS && live(key) !== false);
  if (kept.length > INBOX_LIMITS.MARKS_MAX) {
    kept.sort((a, b) => b[1].at - a[1].at || (a[0] < b[0] ? -1 : 1));
    kept.length = INBOX_LIMITS.MARKS_MAX;
  }
  if (kept.length === Object.keys(marks).length) return marks;
  return Object.fromEntries(kept);
}

// ── Order (adapted from Orca's activity inbox) ──────────────────────────────

/** Every to-do and unread news sorts first. Pure. */
export function inboxSortsFirst(row: Pick<InboxRow, 'todo' | 'read'>): boolean {
  return row.todo || !row.read;
}

type Rank = Readonly<{ at: number; top: boolean }>;

/** Each listed row's group as the visit committed it, by key. */
export type InboxRanks = ReadonlyMap<string, Rank>;

export const NO_INBOX_RANKS: InboxRanks = new Map();

/**
 * The rows in inbox order against the ranks the visit committed, and the
 * ranks to commit next: to-dos and unread above read, newest first, then by
 * key. A row keeps its committed group while its `at` is unchanged, so
 * reading a row (or Mark all read) never moves it out from under the
 * keyboard cursor; a new row, or one whose time moved, ranks by its state
 * now. The next ranks hold only the rows given. Pure.
 */
export function orderInboxRows<R extends Pick<InboxRow, 'key' | 'at' | 'todo' | 'read'>>(committed: InboxRanks, rows: readonly R[]): { ordered: R[]; ranks: InboxRanks } {
  const ranks = new Map<string, Rank>();
  for (const row of rows) {
    const kept = committed.get(row.key);
    ranks.set(row.key, kept !== undefined && kept.at === row.at ? kept : { at: row.at, top: inboxSortsFirst(row) });
  }
  const top = (row: R): number => (ranks.get(row.key)?.top ? 1 : 0);
  const ordered = [...rows].sort((a, b) => top(b) - top(a) || b.at - a.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { ordered, ranks };
}
