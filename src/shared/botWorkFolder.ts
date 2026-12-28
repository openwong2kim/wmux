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

// ── The owner's side ───────────────────────────────────────────────────────

/** Main-window IPC (operator only; the main window's top frame). */
export const BOT_WORK_FOLDER_IPC = {
  /** One bot's work folder and the kept versions of its files
   *  ({ botId } → BotWorkFolderView). */
  read: 'factory:work-folder:read',
  /** Show it in Finder or Explorer, made when there is none yet ({ botId }). */
  open: 'factory:work-folder:open',
  /** Copy the files of a drop on this window into it (BotWorkFolderPutRequest). */
  put: 'factory:work-folder:put',
  /** Copy photos staged on a message into it (BotWorkFolderPhotosRequest). */
  putPhotos: 'factory:work-folder:put-photos',
  /** Put a kept version back ({ botId, id }). */
  restore: 'factory:work-folder:restore',
  /** Where a bot of this name would work ({ name } → BotWorkPreview). */
  preview: 'factory:work-folder:preview',
  /** Where new work folders are made (→ BotWorkRootView). */
  root: 'factory:work-folder:root',
  /** Ask the owner for another place, in the system's own dialog. */
  chooseRoot: 'factory:work-folder:choose-root',
  /** Back to the default place. */
  resetRoot: 'factory:work-folder:reset-root',
  /** The files the bot made (shared/botFilesList.ts BotFilesListRequest → BotFilesList), */
  files: 'factory:work-folder:files',
  /** one of them (BotFileRequest → BotFileReadResult), */
  fileRead: 'factory:work-folder:file-read',
  /** and a file of the folder shown in Finder or Explorer (BotFileRequest). */
  fileReveal: 'factory:work-folder:file-reveal',
} as const;

/** The owner's version of a file, kept before a bot changed it. */
export interface KeptFileView {
  id: string;
  /** Below the work folder. */
  path: string;
  size: number;
  /** When it was kept (epoch ms). */
  at: number;
}

export type BotWorkFolderView =
  | {
      ok: true;
      /** Whether this bot keeps files at all (a Claude SDK bot). */
      available: boolean;
      /** Null: none was needed yet. */
      path: string | null;
      /** `path` for showing: the home folder is `~`. */
      shown?: string;
      /** Newest first; not what a file holds now. */
      kept: KeptFileView[];
    }
  | { ok: false; error: string };

export const FOLDER_PUT_LIMITS = Object.freeze({ FILES: 20, FILE_BYTES: 200 * 1024 * 1024 });

export interface BotWorkFolderPutRequest {
  botId: string;
  /** The drop, as preload registered it (onFileDrop's registerDrop). The
   *  renderer never names a path to copy. */
  token: string;
}

/** The photos staged on a message in the bot's chat, into its folder. */
export interface BotWorkFolderPhotosRequest {
  botId: string;
  paths: string[];
}

export type BotWorkFolderPutResult =
  /** `at`: which of the paths asked for. `more`: files left out beyond those
   *  that are listed. */
  | { ok: true; put: string[]; refused: Array<{ name: string; reason: 'folder' | 'size' | 'count' | 'failed'; at?: number }>; more?: number }
  | { ok: false; error: string };

/** `path` is for showing: the home folder is `~`. */
export type BotWorkPreview = { ok: true; path: string } | { ok: false; error: string };

export type BotWorkRootView =
  | { ok: true; path: string; shown?: string; chosen: boolean }
  /** `resettable`: the saved place cannot be read; Use default mends it. */
  | { ok: false; error: string; resettable?: true };

export type BotWorkFolderSimpleResult = { ok: true } | { ok: false; error: string };
