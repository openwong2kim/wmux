// ─── Bot memory — a bot's own notes and the owner's profile ────────────────
//
// Contract for main/factory/botMemory.ts (the files), the `memory` factory
// module (main/pipe/handlers/memory.rpc.ts), the `memory_update` bot tool
// (src/mcp/botMemory.ts) and the bot profile's Memory section.
//
// Two small stores, each a list of short entries kept by main in a plain
// text file, one entry after another with a DELIMITER line between them:
//
//   <wmuxDir>/factory/bot-memory/<botId>.txt   `memory`: the bot's own notes
//                                              (environment facts, the
//                                              owner's conventions, lessons)
//   <wmuxDir>/factory/bot-memory/owner.txt     `user`: who the owner is and
//                                              how they like to work, shared
//                                              by every bot of the owner
//
// Both load into a bot's session when it starts (a snapshot: what a bot saves
// applies from its next session). A bot writes its notes only through
// `memory_update`, in a conversation known clean (never a guest's, never one
// that ran a wake started from outside text). It never writes the owner's
// profile: `memory_update` on `user` raises an `owner_profile` approval card
// (shared/botApproval.ts) showing the exact change, and only the owner's
// Approve applies it. Every text is checked for instructions and secrets
// before it is kept, and again when the owner approves. The owner reads,
// removes and clears both in the bot's profile (BOT_MEMORY_IPC); the bot
// never names a file or a bot.
//
// A note that leaves the bot's notes through a tidy-up or the bot's own
// remove or replace is kept for a while in its removed notes
// (main/factory/botMemoryRemoved.ts), which the bot reads with the
// read-only `removed` action; what the owner removes or clears is never kept.
//
// Every change to a bot's notes is a row of its notes history
// (main/factory/botMemoryHistory.ts), which names notes by hash only; the
// owner reads it and undoes a row over BOT_MEMORY_IPC, and a bot never can.

export const BOT_MEMORY_RPC = {
  /** `memory_update`: add, replace or remove one entry of the caller's
   *  notes or of the owner's profile (MemoryUpdateParams). */
  update: 'memory.update',
} as const;

/** Main-window IPC (operator only; the main window's top frame). */
export const BOT_MEMORY_IPC = {
  /** One bot's notes and the owner's profile (MemoryReadRequest → MemoryReadResult). */
  read: 'factory:memory:read',
  /** Remove one entry (MemoryRemoveRequest → MemorySimpleResult). */
  remove: 'factory:memory:remove',
  /** Clear one store (MemoryClearRequest → MemorySimpleResult). */
  clear: 'factory:memory:clear',
  /** One bot's notes history (MemoryHistoryRequest → MemoryHistoryResult). */
  history: 'factory:memory:history',
  /** Undo one change of it (MemoryHistoryUndoRequest → MemoryHistoryUndoResult). */
  historyUndo: 'factory:memory:historyUndo',
} as const;

// Adapted from NousResearch/hermes-agent@146963666 (tools/memory_tool.py, tools/memory_tool_store.py), MIT:
// the two targets, the add/replace/remove actions by a unique substring, the
// notes limit and the "§" entry delimiter below.
export const MEMORY_TARGETS = ['memory', 'user'] as const;
export type MemoryTarget = typeof MEMORY_TARGETS[number];

export const MEMORY_ACTIONS = ['add', 'replace', 'remove'] as const;
export type MemoryAction = typeof MEMORY_ACTIONS[number];

/** The read-only action: the bot's removed notes (target `memory` only). */
export const MEMORY_READ_REMOVED = 'removed';
/** Every action `memory_update` takes. */
export const MEMORY_TOOL_ACTIONS = [...MEMORY_ACTIONS, MEMORY_READ_REMOVED] as const;

export const MEMORY_LIMITS = {
  /** A bot's notes, every entry and delimiter counted. */
  MEMORY_CHARS: 2200,
  /** The owner's profile, the same way. */
  USER_CHARS: 1400,
  /** The substring that finds an entry to replace or remove. */
  MATCH_MAX: 200,
} as const;

/** A bot's removed notes (main/factory/botMemoryRemoved.ts). */
export const REMOVED_NOTES_LIMITS = {
  /** How long a removed note is kept. */
  KEEP_MS: 30 * 24 * 60 * 60_000,
  KEEP_DAYS: 30,
  /** At most this many notes, and the file at most MAX_BYTES; oldest go first. */
  MAX_NOTES: 100,
  MAX_BYTES: 16 * 1024,
  /** A file larger than this is not read. */
  READ_MAX_BYTES: 64 * 1024,
  /** What one `removed` read returns. */
  READ_NOTES: 20,
  READ_CHARS: 1500,
  /** The notes one removed note is remembered to have become. */
  INTO_MAX: 8,
} as const;

/** A bot's notes history (main/factory/botMemoryHistory.ts): one row per
 *  change, holding hashes of the notes it added and removed, never text. */
export const HISTORY_LIMITS = {
  /** How long a row is kept: as long as a removed note's text is. */
  KEEP_MS: REMOVED_NOTES_LIMITS.KEEP_MS,
  /** At most this many rows, and the file at most MAX_BYTES; oldest go first. */
  MAX_ROWS: 200,
  MAX_BYTES: 64 * 1024,
  /** A file larger than this is not read. */
  READ_MAX_BYTES: 128 * 1024,
  /** Notes one side of a row names; past it the side is kept as a count. */
  SIDE_MAX: 24,
} as const;

/** Who made a change:
 *  bot          the bot's own memory_update
 *  owner-words  the bot, in a wake on the owner's own words
 *  card         a change the owner approved on a card
 *  owner        the owner's Remove
 *  tidy         a tidy-up run
 *  undo         the owner's Undo of another row */
export type MemoryHistoryKind = 'bot' | 'owner-words' | 'card' | 'owner' | 'tidy' | 'undo';

/** Why a row cannot be undone:
 *  owner     the owner removed it, and what the owner removes is gone
 *  purged    what it took out was the owner's removal, so it cannot come back
 *  too_many  it named more notes than a row keeps
 *  gone      a note it took out is no longer kept
 *  changed   later changes replaced what it did
 *  unsafe    a note it would put back no longer passes the checks
 *  full      putting it back would overfill the notes */
export type MemoryHistoryBlock = 'owner' | 'purged' | 'too_many' | 'gone' | 'changed' | 'unsafe' | 'full';

/** One row as the owner sees it. `added`, `removed`: the notes' text, where
 *  it is still kept (`unresolved` counts those that are not);
 *  `addedCount`, `removedCount`: a side kept as a count only. */
export interface MemoryHistoryRowView {
  id: string;
  at: number;
  kind: MemoryHistoryKind;
  added: string[];
  removed: string[];
  unresolved: number;
  addedCount?: number;
  removedCount?: number;
  /** undo: the row it undid. */
  of?: string;
  undoable: boolean;
  why?: MemoryHistoryBlock;
}

export interface MemoryHistoryRequest { botId: string; }
/** Newest first. */
export type MemoryHistoryResult = { ok: true; rows: MemoryHistoryRowView[] } | { ok: false; error: string };
export interface MemoryHistoryUndoRequest { botId: string; id: string; }
export type MemoryHistoryUndoResult = { ok: true } | { ok: false; error: string; why?: MemoryHistoryBlock };

/** A removed note as the bot reads it: when it left (ISO time), and whether
 *  the tidy-up or the bot itself took it out. */
export interface RemovedNote {
  at: string;
  by: 'tidy' | 'bot';
  text: string;
}

/** The line between two entries in a store's file. */
export const MEMORY_DELIMITER = '§';

export function memoryLimit(target: MemoryTarget): number {
  return target === 'user' ? MEMORY_LIMITS.USER_CHARS : MEMORY_LIMITS.MEMORY_CHARS;
}

export interface MemoryUpdateParams {
  target: MemoryTarget;
  action: MemoryAction;
  /** add, replace: the entry's new text. */
  text?: string;
  /** replace, remove: a substring that only one entry holds. */
  match?: string;
}

/** A change as main checked it: the entry's text for add and replace, and
 *  the entry it replaces or removes (`old`), as it read then. */
export interface MemoryChange {
  action: MemoryAction;
  text?: string;
  old?: string;
}

/** One store as the bot and the owner see it. */
export interface MemoryView {
  target: MemoryTarget;
  entries: string[];
  /** Characters in use, delimiters counted. */
  used: number;
  limit: number;
}

export type MemoryUpdateResult =
  | ({
    ok: true; action: MemoryAction | typeof MEMORY_READ_REMOVED; message: string; unchanged?: true;
    /** `removed`: the bot's removed notes, newest first. */
    removed?: RemovedNote[];
    /** `user`: the change waits for the owner on an approval card (this
     *  one); the entries are as they stand, without it. */
    pending?: true; approvalId?: string;
  } & MemoryView)
  | {
    ok: false;
    code: 'not_bot' | 'not_started' | 'not_authorized' | 'invalid' | 'unsafe' | 'not_found' | 'ambiguous' | 'over_limit' | 'write_failed';
    message: string;
    /** over_limit, not_found, ambiguous: the store as it stands. */
    entries?: string[];
    used?: number;
    limit?: number;
  };

export interface MemoryReadRequest { botId: string; }
export type MemoryReadResult = { ok: true; memory: MemoryView; user: MemoryView } | { ok: false; error: string };

/** `index` and `text` both name the entry, so a list read before the bot
 *  changed it never removes another one. */
export interface MemoryRemoveRequest { botId: string; target: MemoryTarget; index: number; text: string; }
export interface MemoryClearRequest { botId: string; target: MemoryTarget; }
export type MemorySimpleResult = { ok: true } | { ok: false; error: string };
