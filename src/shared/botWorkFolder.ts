// ─── A bot's work folder: the tool that moves files in it ──────────────────
//
// Contract of `folder_move` (src/mcp/botWorkFolder.ts) and main's handler
// (main/pipe/handlers/workFolder.rpc.ts, main/factory/botFolderMove.ts). A bot
// moves, renames and sorts files in its work folder with it, on every system,
// without a command. Main runs it: nothing is ever overwritten, and what goes
// goes to the computer's Trash.

export const FOLDER_RPC = { move: 'folder.move' } as const;

export const FOLDER_MOVE_LIMITS = Object.freeze({
  /** Moves and files for the Trash in one call. */
  ITEMS: 100,
  PATH: 1000,
});

export interface FolderMoveParams {
  /** In order. `to` is the whole new path; a folder that is there, or a path
   *  that ends with `/`, takes the file under its own name. */
  moves?: Array<{ from: string; to: string }>;
  trash?: string[];
}

export type FolderMoveResult = (
  | { ok: true }
  /** It stopped at the first item that could not be done. */
  | { ok: false; code: 'not_authorized' | 'invalid_argument' | 'not_started' | 'stopped'; message: string }
) & {
  /** What was done, below the work folder. */
  moved?: Array<{ from: string; to: string }>;
  trashed?: string[];
};
