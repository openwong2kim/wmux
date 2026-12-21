// ─── The Inbox's Catch up rows (shared/inboxCatchUp.ts), as the panel shows them ──
//
// Main gives one turn per pane; this decides what each row says from what the
// renderer holds now: whether the pane is still open (else it is a closed
// pane's run, which cannot be jumped to), its name, and whether it waits on
// the owner right now. Pure.
import type { CatchUpTurn } from '../../../shared/inboxCatchUp';

/** What a row says happened. `needsYou` is live: the pane waits on the owner now. */
export type CatchUpState = 'done' | 'failed' | 'ended' | 'needsYou';

export interface CatchUpRow {
  key: string;
  turn: CatchUpTurn;
  state: CatchUpState;
  /** `<workspace> · <pane name>` for an open pane; null for a closed one. */
  location: string | null;
  closed: boolean;
}

export interface CatchUpLookups {
  /** `<workspace> · <pane name>` of the open pane holding `ptyId`, else null. */
  locate: (ptyId: string) => string | null;
  /** The open pane waits on the owner now (a prompt, or a turn that ended on a question). */
  waiting: (ptyId: string) => boolean;
}

export function catchUpState(turn: Pick<CatchUpTurn, 'outcome'>, open: boolean, waiting: boolean): CatchUpState {
  // A closed pane waits on nobody; an open one that waits is the news.
  if (open && waiting) return 'needsYou';
  if (turn.outcome === 'failed') return 'failed';
  if (turn.outcome === 'interrupted') return 'ended';
  return 'done';
}

export function catchUpRows(turns: readonly CatchUpTurn[], lookups: CatchUpLookups): CatchUpRow[] {
  return turns.map((turn) => {
    const location = lookups.locate(turn.sessionId);
    const open = location !== null;
    return {
      key: `catchup:${turn.id}`,
      turn,
      state: catchUpState(turn, open, open && lookups.waiting(turn.sessionId)),
      location,
      closed: !open,
    };
  });
}

/** A row's title: where the turn ran. A closed pane names its workspace and agent. */
export function catchUpTitle(row: CatchUpRow): string {
  if (row.location) return row.location;
  return [row.turn.workspace.trim(), row.turn.agent.trim()].filter(Boolean).join(' · ');
}

/** Past this many characters the words are clamped and offer Show all. */
export const CATCH_UP_CLAMP_CHARS = 240;
