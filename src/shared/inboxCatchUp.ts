// ─── The Inbox's Catch up view: finished turns since the owner last looked ──
//
// The source is the daemon's run history (daemon/history/RunHistoryStore.ts),
// which main reads read-only (main/history/catchUp.ts). Main keeps one thing
// of its own: the "seen up to" marker, the newest entry the owner was shown,
// and when they last looked (<wmuxDir>/inbox-catch-up.json). Main window only (CATCHUP_LIST,
// CATCHUP_MARK_SEEN): no pipe method, MCP tool or phone route reaches it.
//
// What a row quotes is the agent's own last message as the store kept it
// (whitespace flattened, cut at RUN_HISTORY_SUMMARY_MAX). The daemon's fixed
// lines ("Task finished", "Turn failed", …) are not the agent's words, and
// come back as `text: null`.

export type CatchUpOutcome = 'completed' | 'failed' | 'interrupted';

/** The newest entry the owner was shown: its id, and its time for when the id has rotated out. */
export interface CatchUpSeen {
  id: string;
  at: number;
}

/** One pane's newest new turn. */
export interface CatchUpTurn {
  /** The run history entry's id. */
  id: string;
  /** The daemon session (the pane's pty id). */
  sessionId: string;
  /** The workspace's name (else id) when the pane was spawned. */
  workspace: string;
  agent: string;
  outcome: CatchUpOutcome;
  at: number;
  /** The agent's own last message, or null when the turn carried none. */
  text: string | null;
  /** A failed turn's provider text, when there was one. */
  failureMessage?: string;
  /** New turns of the same pane before this one. */
  earlier: number;
}

export type CatchUpListResult =
  | {
    ok: true;
    /** One per pane, newest first, at most CATCH_UP_LIMITS.ROWS. */
    turns: CatchUpTurn[];
    /** Panes with new turns past the cap. */
    more: number;
    /** The marker before this read (null: never opened). */
    seen: CatchUpSeen | null;
    /** When the owner last opened Catch up (epoch ms; null: never). */
    lookedAt: number | null;
    /** The marker to save once shown: the newest new entry, else the saved one (null: none). */
    newest: CatchUpSeen | null;
  }
  | { ok: false; code: 'refused' | 'unavailable'; message: string };

export type CatchUpMarkResult = { ok: true } | { ok: false; code: 'refused' | 'invalid_argument' | 'unavailable'; message: string };

export const CATCH_UP_LIMITS = {
  /** Panes listed at most. */
  ROWS: 100,
  /** The first open ever looks back this far. */
  FIRST_LOOK_MS: 24 * 60 * 60 * 1000,
  /** An entry id: RunHistoryStore's sha256 hex. */
  ID_MAX: 128,
} as const;

/** The daemon's fixed turn-end lines (daemon/hooks/HookIngest.ts): never the agent's words. */
export const CATCH_UP_FIXED_LINES: ReadonlySet<string> = new Set([
  'Task finished',
  'Subagent finished',
  'Awaiting input',
  'Waiting on background agents',
  'Turn failed',
  'Turn failed (API error)',
  'The pane ended before an authoritative completion signal.',
]);

export interface CatchUpSourceEntry {
  id: string;
  sessionId: string;
  workspace: string;
  agent: string;
  outcome: CatchUpOutcome;
  at: number;
  summary: string;
  failure?: { message?: string };
}

/**
 * The words a turn's row quotes: the agent's own last message, only on a
 * completed turn and never one of the daemon's fixed lines. A summary at the
 * store's cap was cut there, so it ends with an ellipsis. Pure.
 */
export function catchUpText(entry: Pick<CatchUpSourceEntry, 'outcome' | 'summary'>, cap: number): string | null {
  if (entry.outcome !== 'completed') return null;
  const text = entry.summary.trim();
  if (!text || CATCH_UP_FIXED_LINES.has(text)) return null;
  return entry.summary.length >= cap ? `${text}…` : text;
}

/**
 * The new turns since `seen`, one per pane (its newest, with how many came
 * before it), newest first, cut at CATCH_UP_LIMITS.ROWS. `entries` is the
 * store's order (oldest first), which is the order turns ended in even when
 * a late delivery was stamped with an earlier time; so "new" is what follows
 * the seen id, and only when that id has rotated out is it the time. With no
 * marker it is the last FIRST_LOOK_MS. Pure.
 */
export function selectCatchUp(
  entries: readonly CatchUpSourceEntry[],
  seen: CatchUpSeen | null,
  now: number,
  cap: number,
): { turns: CatchUpTurn[]; more: number; newest: CatchUpSeen | null } {
  let fresh: readonly CatchUpSourceEntry[];
  if (!seen) fresh = entries.filter((e) => e.at >= now - CATCH_UP_LIMITS.FIRST_LOOK_MS);
  else {
    let index = -1;
    for (let i = entries.length - 1; i >= 0; i--) if (entries[i].id === seen.id) { index = i; break; }
    fresh = index >= 0 ? entries.slice(index + 1) : entries.filter((e) => e.at > seen.at);
  }
  const byPane = new Map<string, CatchUpTurn>();
  // Newest first: the first entry met for a pane is the one its row shows.
  for (let i = fresh.length - 1; i >= 0; i--) {
    const e = fresh[i];
    const held = byPane.get(e.sessionId);
    if (held) { held.earlier += 1; continue; }
    const failureMessage = e.outcome === 'failed' ? e.failure?.message?.trim() : undefined;
    byPane.set(e.sessionId, {
      id: e.id, sessionId: e.sessionId, workspace: e.workspace, agent: e.agent, outcome: e.outcome, at: e.at,
      text: catchUpText(e, cap), ...(failureMessage ? { failureMessage } : {}), earlier: 0,
    });
  }
  const all = [...byPane.values()];
  // The marker only moves forward: with nothing new it stays where it was,
  // so an older backup read while the file is torn cannot move it back.
  const last = fresh.length > 0 ? fresh[fresh.length - 1] : seen ? null : entries[entries.length - 1];
  return {
    turns: all.slice(0, CATCH_UP_LIMITS.ROWS),
    more: Math.max(0, all.length - CATCH_UP_LIMITS.ROWS),
    newest: last ? { id: last.id, at: last.at } : seen,
  };
}

/** A marker as the renderer sends it, or null when malformed. Pure. */
export function parseCatchUpSeen(raw: unknown): CatchUpSeen | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.id !== 'string' || !v.id || v.id.length > CATCH_UP_LIMITS.ID_MAX) return null;
  if (typeof v.at !== 'number' || !Number.isFinite(v.at)) return null;
  return { id: v.id, at: v.at };
}
