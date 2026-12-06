// ─── wmux_search_history — the contract between MCP, main and the daemon ────
//
// The MCP tool calls `history.search` on main's pipe. Main resolves the
// caller's workspace from its pane claim alone, picks the panes that belong to
// that workspace (live ones from the workspace mirror, closed ones from the
// panes it saw leave that workspace) and calls `daemon.history.search` with
// those ids. The daemon runs the host search (web/hostSearch.ts) over them.

export const HISTORY_RPC = { search: 'history.search' } as const;
export const DAEMON_HISTORY_SEARCH = 'daemon.history.search';

export type HistoryScope = 'turns' | 'sessions' | 'all';
export const HISTORY_SCOPES: readonly HistoryScope[] = ['turns', 'sessions', 'all'];

export const HISTORY_DEFAULT_LIMIT = 10;
export const HISTORY_MAX_LIMIT = 20;
/** UTF-8 bytes of one search answer's results. */
export const HISTORY_RESULT_BYTES = 64 * 1024;
/** UTF-8 bytes of the text of one turn read by ref. */
export const HISTORY_TURN_BYTES = 32 * 1024;
export const HISTORY_REF_MAX_CHARS = 1024;
/** How long a ref stays readable. A daemon restart also ends it. */
export const HISTORY_REF_TTL_MS = 24 * 60 * 60 * 1000;
/** Longest title and cwd a hit carries (both can come from the pane itself). */
export const HISTORY_TITLE_CHARS = 200;
export const HISTORY_CWD_CHARS = 512;
/**
 * How long a closed pane stays searchable: main's record of the workspace it
 * closed in and the daemon's record of its transcript expire together.
 */
export const HISTORY_CLOSED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Ids main may send in one call. */
export const HISTORY_MAX_LIVE_PANES = 2048;
export const HISTORY_MAX_CLOSED_PANES = 512;

export interface HistoryHit {
  kind: 'turn' | 'session';
  /** Pass to the tool's `ref` to read the whole turn (turn hits only). */
  ref?: string;
  paneId: string;
  title: string;
  agent?: string;
  cwd?: string;
  alive: boolean;
  /** Epoch ms of the turn or the run, when known. */
  at?: number;
  snippet: string;
}

export interface HistorySearchAnswer {
  ok: true;
  mode: 'search';
  results: HistoryHit[];
  /** More hits than returned, a byte cap cut the list, or a pane was not read in full. */
  truncated: boolean;
  searchedPanes: number;
  skippedCount: number;
}

export interface HistoryTurnMessage {
  role: 'user' | 'assistant';
  at?: number;
  text: string;
}

export interface HistoryTurnAnswer {
  ok: true;
  mode: 'turn';
  paneId: string;
  agent?: string;
  alive: boolean;
  messages: HistoryTurnMessage[];
  /** The byte cap cut the text. */
  truncated: boolean;
  /** The turn begins before the part of the transcript that was read. */
  startsEarlier: boolean;
}

export type HistoryErrorCode =
  | 'UNAVAILABLE'
  | 'NOT_A_PANE'
  | 'NOT_AUTHORIZED'
  | 'BAD_REQUEST'
  | 'BUSY'
  | 'STALE_REF'
  | 'NOT_IN_SCOPE';

export interface HistoryError {
  ok: false;
  error: { code: HistoryErrorCode; message: string; retryAfterSec?: number };
}

export type HistoryAnswer = HistorySearchAnswer | HistoryTurnAnswer | HistoryError;

export function historyError(code: HistoryErrorCode, message: string, retryAfterSec?: number): HistoryError {
  return { ok: false, error: { code, message, ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) } };
}
