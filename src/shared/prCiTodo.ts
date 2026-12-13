// ─── A failing required check on a pane's PR, as an Inbox to-do ─────────────
//
// main keeps them (main/metadata/PrCiTodos.ts) from the metadata poll's PR
// status; the Inbox lists them under Needs you until the checks go green, the
// PR closes or no pane shows it any more. A PR whose nudges are paused
// (PrFixCycles) stays until you resume them or dismiss it, and so does a PR
// a task's report named that main graded red.

/** The most failing check names one to-do carries. */
export const PR_CI_TODO_CHECKS_MAX = 20;

export interface PrCiTodo {
  /** One per PR head: `<pr url>@<head commit>`. */
  key: string;
  prNumber: number;
  url: string;
  headSha: string;
  /** The required checks failing on the head, by name. */
  failing: string[];
  /** The pane whose checkout shows the PR (the first one, when several do);
   *  empty for a PR whose nudges are paused and that no pane shows. */
  ptyId: string;
  /** When the failure was first seen on this head. */
  at: number;
  /** Red heads in a row on this PR (main/metadata/PrFixCycles.ts), when counted. */
  cycles?: number;
  /** The fix-cycle cap was reached: the agent is no longer nudged, and the
   *  to-do stays until you resume the nudges or dismiss it. */
  nudgesPaused?: boolean;
  /** Listed because main graded the PR red after a task's report named it
   *  (main/metadata/prGradeHost.ts): that task's title. No pane; Dismiss
   *  takes it off. */
  reportedBy?: string;
}

export const prCiTodoKey = (url: string, headSha: string): string => `${url}@${headSha}`;
