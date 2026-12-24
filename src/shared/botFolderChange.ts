// ─── A bot proposes changes in the owner's connected folders ───────────────
//
// The bot never writes in a connected folder (botConnectedFolder.ts). It
// proposes: new files, taken from its work folder, and moves of files that are
// there. The owner decides on one card; main applies (main/factory/
// folderChanges.ts). Nothing that is there is ever changed or overwritten, and
// nothing is deleted.

export const FOLDER_CHANGE_LIMITS = Object.freeze({
  STEPS: 50,
  /** One new file, and all of a proposal's together. */
  FILE_BYTES: 100 * 1024 * 1024,
  BYTES: 500 * 1024 * 1024,
  PATH: 1000,
  REASON: 300,
  /** A proposal nobody decided on. */
  PENDING_MS: 7 * 24 * 3_600_000,
  /** Undo, and the record of what was done. */
  KEEP_MS: 30 * 24 * 3_600_000,
});

export interface FolderProposeParams {
  /** In order; `to` is a whole path in a connected folder, or a folder there
   *  that ends with `/` (the file keeps its name). `put`: a file of the bot's
   *  work folder. `move`: a file in a connected folder. */
  steps: Array<{ put: string; to: string } | { move: string; to: string }>;
  /** Why, in the bot's words. */
  reason?: string;
}

/** `pending` waits for the owner. `stopped`: it did not come to its end, and
 *  the owner chooses Finish or Put back. `refused`: something had changed since
 *  it was proposed, and nothing was done. */
export type FolderChangeState = 'pending' | 'denied' | 'expired' | 'replaced' | 'refused' | 'applying' | 'stopped' | 'applied' | 'undoing' | 'undone';

export interface FolderChangeStepView {
  op: 'put' | 'move';
  /** Whole paths; of a `put`, `from` is below the work folder. */
  from: string;
  to: string;
  size: number;
  done: boolean;
  /** Why it is not as it should be, after an Undo or a stop. */
  why?: string;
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
  /** What an approval names: of exactly these steps and contents. */
  hash: string;
  /** Why it stopped or was refused. */
  message?: string;
}

export type FolderChangeResult = { ok: true; change: FolderChangeView } | { ok: false; error: string };
