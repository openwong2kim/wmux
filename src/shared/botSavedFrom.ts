// Which connected folders a bot's saved words come from, for the line under
// them in the window (main/factory/savedFrom.ts keeps it). Main-window IPC.

export const SAVED_FROM_IPC = {
  /** SavedFromRequest → SavedFromResult. */
  read: 'factory:saved-from:read',
  /** The owner says these words are not private, or takes it back
   *  (SavedFromSetRequest → { ok }). */
  set: 'factory:saved-from:set',
  /** What of a bot's saved words, its notes left out, is from a folder
   *  ({ botId } → SavedElsewhere[]). */
  elsewhere: 'factory:saved-from:elsewhere',
} as const;

/** Texts one line stands for: a note; a routine's title and prompt; an item's words. */
export const SAVED_FROM_TEXTS_MAX = 8;

export interface SavedFromRequest { botId: string; texts: string[] }
export interface SavedFromSetRequest extends SavedFromRequest { private: boolean }
/** `title` is empty for the job. */
export interface SavedElsewhere { kind: 'job' | 'routine' | 'item'; title: string; texts: string[] }
/** The folders' names as the bot's settings show them; none: not known which.
 *  null: the words come from no folder, or the owner said they are not private. */
export type SavedFromResult = { ok: true; folders: string[] | null } | { ok: false };

export interface SavedFromBridge {
  read(req: SavedFromRequest): Promise<SavedFromResult>;
  set(req: SavedFromSetRequest): Promise<{ ok: boolean }>;
  elsewhere(botId: string): Promise<SavedElsewhere[]>;
}
