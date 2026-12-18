// ─── Command Deck — Workspace Teardown (WMX-05) ─────────────────────────────
//
// Tears down all Deck-owned state when a workspace is removed from wmux:
//   1. Active work request (deckWorkStore) — archived first (deck-work.archive.json),
//      then cleared and surfaced to onStrandedWork. If the archive write fails
//      the record is KEPT, never deleted unarchived.
//   2. Autonomy settings (deckAutonomyStore) — deletes the workspace entry
//   3. Pending / resolved decisions (deckDecisionStore)
// The retired brain stores (schedules, loops, commander sessions) are left on
// disk, unread.
//
// Invariants:
//   - Idempotent: safe to run multiple times, missing records are fine.
//   - Isolated: touches ONLY keys/schedules belonging to the target workspace;
//     any other workspace's entries remain intact.
//   - Fail-closed & resilient: each store operation runs in its own try/catch,
//     logs exactly one line per store, and never throws.
//   - Refuses empty or non-string workspace IDs.

import {
  type ActiveDeckWork,
  archiveDeckWork,
  clearActiveDeckWork,
  loadActiveDeckWork,
} from './deckWorkStore';
import { deleteWorkspaceAutonomy } from './deckAutonomyStore';
import {
  loadWorkspaceDecision,
  clearWorkspaceDecisions,
} from './deckDecisionStore';

const WORKSPACE_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;

export interface TeardownReport {
  workspaceId: string;
  workCleared: boolean;
  /** The active work record was copied into the archive before it was cleared. */
  workArchived: boolean;
  strandedWork: ActiveDeckWork | null;
  autonomyDeleted: boolean;
  decisionCleared: boolean;
}

export interface TeardownOptions {
  dir?: string;
  /** Archive the active work record before clearing it (default true). The
   *  startup reconcile archives on its own and passes false. */
  archiveActiveWork?: boolean;
  onStrandedWork?: (work: ActiveDeckWork) => void;
  log?: (line: string) => void;
}

/**
 * Tear down all Deck JSON store state for a single workspace.
 * Idempotent, never throws, logs exactly one line per store, and returns
 * a report detailing what was cleaned up.
 */
export async function teardownWorkspaceDeckState(
  workspaceId: string,
  opts?: TeardownOptions,
): Promise<TeardownReport> {
  const emptyReport: TeardownReport = {
    workspaceId: typeof workspaceId === 'string' ? workspaceId : '',
    workCleared: false,
    workArchived: false,
    strandedWork: null,
    autonomyDeleted: false,
    decisionCleared: false,
  };

  if (typeof workspaceId !== 'string' || !workspaceId.trim() || !WORKSPACE_ID_RE.test(workspaceId.trim())) {
    return emptyReport;
  }

  const id = workspaceId.trim();
  const dir = opts?.dir;
  const log = opts?.log ?? ((line: string) => {
    // eslint-disable-next-line no-console
    console.log(`[deck:teardown] ${line}`);
  });

  const report: TeardownReport = {
    workspaceId: id,
    workCleared: false,
    workArchived: false,
    strandedWork: null,
    autonomyDeleted: false,
    decisionCleared: false,
  };

  // 1. Work Store: archive, then clear active work and notify stranded work
  try {
    let keepWork = false;
    if (opts?.archiveActiveWork !== false) {
      const current = loadActiveDeckWork(id, dir);
      if (current) {
        try {
          archiveDeckWork(current, dir);
          report.workArchived = true;
        } catch (err) {
          keepWork = true;
          log(`[work] kept active work ${current.id} for ${id}: archiving it failed: ${String(err)}`);
        }
      }
    }
    const stranded = keepWork ? null : clearActiveDeckWork(id, dir);
    if (stranded) {
      report.workCleared = true;
      report.strandedWork = stranded;
      if (opts?.onStrandedWork) {
        try {
          opts.onStrandedWork(stranded);
        } catch (err) {
          // notification callback must not break teardown
        }
      }
      log(`[work] ${report.workArchived ? 'archived and ' : ''}cleared active work ${stranded.id} for ${id}`);
    } else if (!keepWork) {
      log(`[work] no active work found for ${id}`);
    }
  } catch (err) {
    log(`[work] failed to clear active work for ${id}: ${String(err)}`);
  }

  // 2. Autonomy Store: delete workspace autonomy entry
  try {
    const deleted = await deleteWorkspaceAutonomy(id, dir);
    if (deleted) {
      report.autonomyDeleted = true;
      log(`[autonomy] deleted autonomy entry for ${id}`);
    } else {
      log(`[autonomy] no autonomy entry found for ${id}`);
    }
  } catch (err) {
    log(`[autonomy] failed to delete autonomy for ${id}: ${String(err)}`);
  }

  // 3. Decision Store: clear pending / resolved decision
  try {
    const dec = loadWorkspaceDecision(id, dir);
    await clearWorkspaceDecisions(id, dir);
    if (dec) {
      report.decisionCleared = true;
      log(`[decision] cleared decision ${dec.id} for ${id}`);
    } else {
      log(`[decision] no decision found for ${id}`);
    }
  } catch (err) {
    log(`[decision] failed to clear decision for ${id}: ${String(err)}`);
  }

  return report;
}
