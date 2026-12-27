// ─── What a bot asked its worker ───────────────────────────────────────────
//
// The words a bot gave a task when it started it, shown on top of the
// worker's panel (main/factory/taskAsks.ts keeps them, renderer/components/
// Bots/WorkerAsked.tsx draws them). For the owner's window alone (main-window
// IPC): no bot, worker, guest, plugin or phone reads them.

export const TASK_ASKED_IPC = { read: 'factory:task-asked:read' } as const;

/** Characters kept; longer words are cut, and the panel says so. */
export const TASK_ASKED_MAX = 20_000;

export type TaskAsked =
  | {
      ok: true;
      text: string;
      /** It was longer than TASK_ASKED_MAX. */
      cut?: true;
      /** The bot wrote to the worker again since. */
      later?: true;
    }
  /** Nothing is kept: a task of before this, or one that was given no words. */
  | { ok: false };
