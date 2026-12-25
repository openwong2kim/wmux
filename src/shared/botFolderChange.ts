// ─── A bot proposes changes in the owner's connected folders ───────────────
//
// The bot never writes in a connected folder (botConnectedFolder.ts). It
// proposes: new files, taken from its work folder, moves of files that are
// there, and files for the system's Trash. The owner decides on one card; main applies (main/factory/
// folderChanges.ts). Nothing that is there is ever changed or overwritten, and
// nothing is deleted: where a drive has no Trash, the file stays.

/** Where it was measured that a file the Trash does not take is not lost: only
 *  there files of connected folders go to the Trash. */
export const trashesInFolders = (platform: string): boolean => platform === 'darwin' || platform === 'win32';

export const FOLDER_CHANGE_LIMITS = Object.freeze({
  STEPS: 50,
  /** One new file, and all of a proposal's together. */
  FILE_BYTES: 100 * 1024 * 1024,
  BYTES: 500 * 1024 * 1024,
  /** What one proposal puts into the Trash. */
  TRASH_BYTES: 1024 * 1024 * 1024,
  PATH: 1000,
  REASON: 300,
  /** A proposal nobody decided on. */
  PENDING_MS: 7 * 24 * 3_600_000,
  /** Undo, and the record of what was done. */
  KEEP_MS: 30 * 24 * 3_600_000,
});

/** A larger file is known by its size and date, and no copy of it is kept. */
export const APPLIER_BIG_MB = 200;

export const FOLDER_CHANGE_RPC = { propose: 'folder.propose' } as const;

export interface FolderProposeParams {
  /** In order; `to` is a whole path in a connected folder, or a folder there
   *  that ends with `/` (the file keeps its name). `put`: a file of the bot's
   *  work folder. `move`: a file in a connected folder. `trash`: a file there
   *  that goes to the Trash. */
  steps: Array<{ put: string; to: string } | { move: string; to: string } | { trash: string }>;
  /** Why, in the bot's words. */
  reason?: string;
}

/** `pending` waits for the owner. `stopped`: it did not come to its end, and
 *  the owner chooses Finish or Put back. `refused`: something had changed since
 *  it was proposed, and nothing was done. */
export type FolderChangeState = 'pending' | 'denied' | 'expired' | 'replaced' | 'refused' | 'applying' | 'stopped' | 'applied' | 'undoing' | 'undone';

/** Why something was not done, for the owner's window to word: `name` is the
 *  file or folder it is about, when that is not the step's own; `at` the file
 *  of the step where the change stopped or was refused. */
export interface FolderChangeReason { code: string; name?: string; at?: string }

export interface FolderChangeStepView {
  op: 'put' | 'move' | 'trash';
  /** Whole paths; of a `put`, `from` is below the work folder; of a `trash`,
   *  both are where the file is. */
  from: string;
  to: string;
  /** The folders of both for showing: the home folder is `~`. */
  fromFolder: string;
  toFolder: string;
  size: number;
  /** Its folder is not there yet. */
  newFolder: boolean;
  /** The file carries outside text. */
  outside: boolean;
  /** A double click on it runs a program or opens a page. */
  runs: boolean;
  /** What is there already with a name that looks like the new one: like the
   *  file's, or, for a new folder, like that folder's. */
  alike?: string;
  /** There are more names there than were compared. */
  moreNames?: true;
  done: boolean;
  /** Of a `trash`: gone from its place, and wmux may not look into the Trash.
   *  `copy`: a copy is kept for Undo; `gone`: the owner had it deleted. */
  unseen?: 'copy' | 'gone';
  /** Why it is not as it should be, after an Undo or a stop: in English, and its
   *  code. */
  why?: string;
  whyCode?: FolderChangeReason;
}

export interface FolderChangeView {
  id: string;
  botId: string;
  at: number;
  state: FolderChangeState;
  steps: FolderChangeStepView[];
  /** The bot's words. */
  reason?: string;
  /** Proposed in a conversation that had taken in outside text, or by a
   *  routine. */
  outside: boolean;
  /** Which of the two. */
  why?: 'text' | 'routine' | 'both';
  /** What an approval names: of exactly these steps and contents. */
  hash: string;
  /** Why it stopped or was refused, or what an Undo left. */
  message?: string;
  messageCode?: FolderChangeReason;
  /** Where the steps of a stopped one can go on. */
  canFinish: boolean;
  /** A file for the Trash is in a folder that is synced: it goes elsewhere too. */
  synced?: true;
  /** Until when it can be undone. */
  undoUntil?: number;
}

/** What `folder_propose` answers the bot. */
export type FolderProposeResult = { ok: true; id: string; steps: number; message: string } | { ok: false; code: string; message: string };

/** The owner's window alone; a change is named by its id. */
export const BOT_FOLDER_CHANGE_IPC = {
  /** ({ id } → FolderChangeAnswer) */
  get: 'factory:folder-change:get',
  /** ({ id, hash }), what the card showed. */
  approve: 'factory:folder-change:approve',
  deny: 'factory:folder-change:deny',
  finish: 'factory:folder-change:finish',
  /** Put back, and Undo. */
  putBack: 'factory:folder-change:put-back',
  /** Delete the copies that are kept for Undo ({ id }). */
  release: 'factory:folder-change:release',
  /** Show the file of one step in its folder ({ id, step }). */
  show: 'factory:folder-change:show',
  /** What stopped, was taken back in part, or cannot be read, of every bot,
   *  removed ones too (→ FolderChangeOpen). */
  open: 'factory:folder-change:open',
  /** The owner has seen that a record cannot be read ({ id }). */
  dismiss: 'factory:folder-change:dismiss',
} as const;

/** `gone`: there is no such change (any more). */
export type FolderChangeAnswer = { ok: true; change: FolderChangeView } | { ok: false; error: string; code?: string; gone?: true };
export type FolderChangeOpen = { ok: true; changes: Array<FolderChangeView & { bot: string | null }>; unreadable: Array<{ id: string; path: string }> } | { ok: false; error: string };


export type FolderChangeResult = { ok: true; change: FolderChangeView } | { ok: false; error: string; code?: string };
