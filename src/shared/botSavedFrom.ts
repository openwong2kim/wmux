// Which connected folders a bot's saved words come from, for the line under
// them in the window (main/factory/savedFrom.ts keeps it). Main-window IPC.

export const SAVED_FROM_IPC = {
  /** SavedFromRequest → SavedFromResult. */
  read: 'factory:saved-from:read',
  /** The owner says these words are not private (SavedFromRequest → NotPrivateResult). */
  notPrivate: 'factory:saved-from:not-private',
  /** Take one such press back (SavedFromUndoRequest → { ok }). */
  undo: 'factory:saved-from:undo',
} as const;

/** Texts one line stands for: a note; a routine's title and prompt; an item's words. */
export const SAVED_FROM_TEXTS_MAX = 8;

export interface SavedFromRequest { botId: string; texts: string[] }
export interface SavedFromUndoRequest { botId: string; undo: string }
/** The folders' names as the bot's settings show them; none: not known which.
 *  null: the words come from no folder, or the owner said they are not private. */
export type SavedFromResult = { ok: true; folders: string[] | null } | { ok: false };
export type NotPrivateResult = { ok: true; undo: string } | { ok: false };

export interface SavedFromBridge {
  read(req: SavedFromRequest): Promise<SavedFromResult>;
  notPrivate(req: SavedFromRequest): Promise<NotPrivateResult>;
  undo(req: SavedFromUndoRequest): Promise<{ ok: boolean }>;
}
