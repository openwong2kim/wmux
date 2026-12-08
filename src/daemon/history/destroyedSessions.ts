/**
 * Panes closed while this daemon ran, kept so wmux_search_history can still
 * read their turns: closing a pane destroys its session, and with it the
 * binding that names its transcript.
 *
 * In memory only, never persisted: a daemon restart forgets every record. The
 * newest HISTORY_MAX_CLOSED_PANES are kept, each for HISTORY_CLOSED_TTL_MS (the
 * same lifetime as main's record of the workspace a pane closed in). Only a
 * session with a transcript binding is recorded, and never a brain pane.
 *
 * A read never goes past the transcript's size at the close.
 *
 * Nothing but the history search reads a record, and it reads one only for a
 * pane id main sent as closed in the caller's workspace. The transcript path
 * and the environment kept for its containment check never leave this module
 * except through the reader that opens the file.
 */
import type { ResumeBinding } from '../../shared/agentResume';
import { HISTORY_CLOSED_TTL_MS, HISTORY_MAX_CLOSED_PANES } from '../../shared/historySearch';
import type { SearchPane } from '../web/hostSearch';
import { cwdLeafOf } from '../web/hostSearchSources';

/** The environment keys the transcript readers consult to locate and contain a file. */
const TRANSCRIPT_ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'HERMES_HOME', 'HOME', 'LOCALAPPDATA'] as const;

export interface DestroyedSession {
  sessionId: string;
  /** Epoch ms the pane was created. */
  createdAt: number;
  agent?: string;
  cwd?: string;
  binding: ResumeBinding;
  /**
   * The transcript's size when the pane closed. Reads stop here: the same
   * agent session resumed in another pane, maybe another workspace, writes
   * on into the same file, and those turns are not this pane's.
   */
  size: number;
  /** Only TRANSCRIPT_ENV_KEYS, for the reader's containment check. */
  env: Record<string, string>;
  /** Epoch ms it was destroyed. */
  at: number;
}

export function transcriptEnv(env: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of TRANSCRIPT_ENV_KEYS) {
    const value = env?.[key];
    if (typeof value === 'string' && value) out[key] = value;
  }
  return out;
}

export class DestroyedSessions {
  private readonly records = new Map<string, DestroyedSession>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly cap = HISTORY_MAX_CLOSED_PANES,
    private readonly ttlMs = HISTORY_CLOSED_TTL_MS,
  ) {}

  record(entry: DestroyedSession): void {
    this.records.delete(entry.sessionId);
    this.records.set(entry.sessionId, entry);
    while (this.records.size > this.cap) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
  }

  /** The record for `sessionId`, unless it expired; `createdAt`, when given, must match. */
  get(sessionId: string, createdAt?: number): DestroyedSession | undefined {
    const entry = this.records.get(sessionId);
    if (!entry) return undefined;
    if (this.now() - entry.at > this.ttlMs) {
      this.records.delete(sessionId);
      return undefined;
    }
    if (createdAt !== undefined && entry.createdAt !== createdAt) return undefined;
    return entry;
  }

  /** Every record still within its lifetime. */
  *entries(): Iterable<DestroyedSession> {
    const cutoff = this.now() - this.ttlMs;
    for (const entry of [...this.records.values()]) {
      if (entry.at < cutoff) { this.records.delete(entry.sessionId); continue; }
      yield entry;
    }
  }

  /** A new session took this id: the old pane's record no longer names it. */
  drop(sessionId: string): void {
    this.records.delete(sessionId);
  }

  get size(): number { return this.records.size; }
}

/** A destroyed pane as the search sees it. */
export function destroyedSearchPane(entry: DestroyedSession): SearchPane {
  return {
    sessionId: entry.sessionId,
    ...(entry.agent ? { agent: entry.agent } : {}),
    ...(entry.cwd ? { cwd: entry.cwd } : {}),
    ...cwdLeafOf(entry.cwd),
    alive: false,
    recency: entry.at,
    createdAt: entry.createdAt,
  };
}
