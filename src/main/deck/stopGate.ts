// ─── Fleet pane predicates — which panes still count as outstanding work ─────
//
// Shared by every reader of the renderer's fleet snapshot that asks "is this
// pane an agent that still needs its orchestrator?" (fan-out nesting, deck
// orphan reconcile, the deck RPCs). Pure and dependency-free so each caller
// applies the same rule.

import type { FleetSnapshotPane } from '../../shared/workspaceMirror';

/** How old a fleet snapshot may be and still be trusted to hold a turn open.
 *  Comfortably above the renderer's push cadence, well below the point where
 *  "running" means "was running when the renderer last got a frame". */
export const DEFAULT_MAX_SNAPSHOT_AGE_MS = 30_000;

/** Pane statuses that mean "this pane still needs the orchestrator". The same
 *  attention set CommanderEventCoalescer treats as non-quiescent. */
function isOutstanding(status: FleetSnapshotPane['agentStatus']): boolean {
  return status === 'running' || status === 'awaiting_input';
}

/**
 * Is this mirror row an AGENT pane — something the orchestrator can actually
 * drive — rather than the human's own shell?
 *
 * `agentName` cannot answer it: the mirror only carries a name for the active
 * pane's active surface, so every background worker reports `null` too. The
 * per-pty `isAgent` flag (surfaceAgent identity, #850) is the one signal that
 * separates them.
 *
 * `undefined` is UNKNOWN, not "shell": a snapshot pushed by a renderer that
 * predates the field must keep the behaviour it shipped with (every
 * running/awaiting_input pane holds the turn) rather than silently disarm both
 * gates. Only an explicit `false` releases a pane.
 */
export function isAgentPane(pane: FleetSnapshotPane): boolean {
  return pane.isAgent !== false;
}

/**
 * The ONE rule both gates share (finding 11): a pane holds the turn open only
 * when it is an agent pane AND its status still needs the orchestrator. A plain
 * zsh the operator typed a command into promotes to `running` off byte activity
 * alone, and counting it made `deck_complete_work` refuse work that was done.
 * Exported so every snapshot reader applies the same rule.
 */
export function isOutstandingWorkerPane(pane: FleetSnapshotPane): boolean {
  return isAgentPane(pane) && isOutstanding(pane.agentStatus);
}
