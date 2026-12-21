// ─── The Inbox's Catch up view (shared/inboxCatchUp.ts) ─────────────────────
//
// CATCHUP_LIST reads the daemon's run history read-only (main/history/
// catchUp.ts); CATCHUP_MARK_SEEN saves the "seen up to" marker. Main window
// only: the agents' words are the owner's, so no other frame, pipe method,
// MCP tool or bot reaches them here.

import type { BrowserWindow } from 'electron';
import { getWmuxDir } from '../../../daemon/config';
import { parseCatchUpSeen, type CatchUpListResult, type CatchUpMarkResult } from '../../../shared/inboxCatchUp';
import { listCatchUp, writeSeen } from '../../history/catchUp';
import { isMainWindowSender } from '../mainWindowSender';

const NOT_OPERATOR = { ok: false as const, code: 'refused' as const, message: 'Only the wmux window can do this.' };

export interface CatchUpHandlerDeps {
  wmuxDir: () => string;
  now: () => number;
}

type Ev = { sender?: unknown; senderFrame?: unknown };

export function createCatchUpHandlers(getWindow: () => BrowserWindow | null, over: Partial<CatchUpHandlerDeps> = {}) {
  const deps: CatchUpHandlerDeps = { wmuxDir: getWmuxDir, now: Date.now, ...over };
  return {
    list: async (e: Ev): Promise<CatchUpListResult> => {
      if (!isMainWindowSender(e, getWindow())) return NOT_OPERATOR;
      return listCatchUp(deps.wmuxDir(), deps.now());
    },
    markSeen: async (e: Ev, req: unknown): Promise<CatchUpMarkResult> => {
      if (!isMainWindowSender(e, getWindow())) return NOT_OPERATOR;
      const seen = parseCatchUpSeen(req);
      if (!seen) return { ok: false, code: 'invalid_argument', message: 'A marker is an entry id and its time.' };
      try {
        writeSeen(deps.wmuxDir(), seen, deps.now());
        return { ok: true };
      } catch (err) {
        return { ok: false, code: 'unavailable', message: `The marker could not be saved (${(err as Error).message}).` };
      }
    },
  };
}
