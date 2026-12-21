// The run history file's name, limits and entry shape: shared by the daemon's
// RunHistoryStore (the only writer) and main's read-only Inbox Catch up read
// (main/history/catchUp.ts). No I/O and no daemon state here.
import type { StoredHandoffFrom } from '../../shared/phonePaneAccount';
import type { TurnFailure } from '../../shared/phoneTurnFailure';

export const RUN_HISTORY_FILE = 'phone-run-history.json';
/** The newest entries kept. */
export const RUN_HISTORY_CAP = 1000;
/** A file past this is refused, not parsed. */
export const RUN_HISTORY_MAX_BYTES = 4 * 1024 * 1024;
/** The longest summary kept (RunHistoryStore cuts there). */
export const RUN_HISTORY_SUMMARY_MAX = 600;

export interface RunHistoryEntry {
  id: string;
  sessionId: string;
  workspace: string;
  agent: string;
  outcome: 'completed' | 'failed' | 'interrupted';
  at: number;
  summary: string;
  /** The pane's phone handoff lineage, when it was created with one. Optional so older files and loaders agree. */
  handoffFrom?: StoredHandoffFrom;
  /** Contract v-next item 1: the typed failure, on `outcome: 'failed'` only. */
  failure?: TurnFailure;
}

/** Whether a stored value has the base shape of an entry (lineage and failure are checked by the reader). */
export function isRunHistoryEntry(e: unknown): e is RunHistoryEntry {
  if (!e || typeof e !== 'object') return false;
  const v = e as Record<string, unknown>;
  return typeof v.id === 'string' && typeof v.sessionId === 'string' &&
    typeof v.workspace === 'string' && typeof v.agent === 'string' && typeof v.summary === 'string' &&
    Number.isFinite(v.at) && ['completed','failed','interrupted'].includes(v.outcome as string);
}
