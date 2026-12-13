// ─── A failing required check on a pane's PR, as an Inbox to-do ─────────────
//
// main keeps them (main/metadata/PrCiTodos.ts) from the metadata poll's PR
// status; the Inbox lists them under Needs you until the checks go green, the
// PR closes or no pane shows it any more.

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
  /** The pane whose checkout shows the PR (the first one, when several do). */
  ptyId: string;
  /** When the failure was first seen on this head. */
  at: number;
}

export const prCiTodoKey = (url: string, headSha: string): string => `${url}@${headSha}`;
