// Test-only writer of a brain-origin decision: no `origin`, `general` thread,
// last writer wins. Production no longer raises one, but records of this
// shape from older versions are still on disk, so the live readers (reconcile,
// teardown, the UI hydrate) keep being tested against it.

import {
  clearDecision,
  loadWorkspaceDecision,
  raiseDecisionIfFree,
  type WorkspaceDecision,
} from '../../deckDecisionStore';

export async function raiseDecision(
  workspaceId: string,
  args: { question: string; options?: string[]; context?: string },
  dir?: string,
): Promise<WorkspaceDecision | null> {
  if (!args.question.trim()) return null;
  // Last writer wins, like the removed production writer: replace whatever the
  // `general` thread holds. Clear only when something is there, so a raise
  // into an empty slot is exactly one store write.
  if (loadWorkspaceDecision(workspaceId, dir)) await clearDecision(workspaceId, dir);
  return raiseDecisionIfFree(workspaceId, args, dir);
}
