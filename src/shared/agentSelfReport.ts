/**
 * Agent self-report (experimental): a custom agent's process, or one running
 * under it, reports the agent's state out of band, through the daemon's
 * `daemon.agent.report` method, instead of printing OSC 7501 to the pane. The
 * report feeds the same program-status store and events OSC 7501 does
 * (DaemonPTYBridge.applySelfReport), with stricter rules for dialogs.
 *
 * What is accepted, in this order (every refusal names its reason, and a
 * refused report changes nothing):
 *   - a well-formed report (normalizeSelfReport): `invalid-report`;
 *   - a live session: `no-session`;
 *   - a caller pid that main verified (`peer: 'same'`) or could not check
 *     (`peer: 'unchecked'`): `unverified-caller`;
 *   - the process tracker has named an agent in the pane: `not-tracked-yet`
 *     (retryable: the tracker names a new agent within seconds);
 *   - that agent is one of the operator's custom agents, not a registry
 *     agent (those have hooks and OSC 7501): `registry-agent`;
 *   - at most SELF_REPORT_RATE_LIMIT reports a second per session:
 *     `rate-limited` (charged before the process table is read, so it bounds
 *     those reads too);
 *   - the caller is the custom agent's process or runs under it:
 *     `not-ancestor`, or `ancestry-uncertain` where the process table cannot
 *     tell (Windows, a parent and child started in the same millisecond);
 *   - a `seq` above the last one applied: `stale-seq`.
 *
 * `seq` only orders one reporter's reports (see ProgramStatusStore.admitSeq).
 */
import {
  PROGRAM_BLOCKED_KINDS,
  PROGRAM_STATES,
  cleanProgramText,
  type ProgramBlockedKind,
  type ProgramState,
} from '../daemon/programStatus';

export { SELF_REPORT_SEQ_BASELINE_MS, SELF_REPORT_STALE_RUN_LIMIT } from '../daemon/programStatus';

/** The daemon method, a token-only string method outside the RpcMethod union. */
export const DAEMON_AGENT_REPORT_METHOD = 'daemon.agent.report';

export interface SelfReport {
  state: ProgramState;
  /** Only with `blocked`. */
  kind?: ProgramBlockedKind;
  /** 0..100, only with `working` or `blocked`. */
  progress?: number;
  title?: string;
  msg?: string;
  /** 1..MAX_SAFE_INTEGER; epoch milliseconds are recommended. */
  seq?: number;
}

/** How main checked the caller's pid: the OS peer matched it, or it could not be read (Windows). */
export type SelfReportPeer = 'same' | 'unchecked';

export const SELF_REPORT_REASONS = [
  'invalid-report',
  'no-session',
  'unverified-caller',
  'not-tracked-yet',
  'registry-agent',
  'not-ancestor',
  'ancestry-uncertain',
  'rate-limited',
  'stale-seq',
] as const;
export type SelfReportReason = typeof SELF_REPORT_REASONS[number];

export interface SelfReportResult {
  applied: boolean;
  reason?: SelfReportReason;
  /** With `stale-seq`: the baseline the report was compared with. */
  lastSeq?: number;
  /** Whether program-status reports drive the pane now. */
  driving: boolean;
}

export type AncestryVerdict = 'ancestor' | 'not-ancestor' | 'uncertain';

/** Reports per session per window, over SELF_REPORT_RATE_WINDOW_MS. */
export const SELF_REPORT_RATE_LIMIT = 20;
export const SELF_REPORT_RATE_WINDOW_MS = 1_000;
/** Ancestry verdicts kept per session (per caller pid and start time). */
const ANCESTRY_CACHE_MAX = 64;

const REPORT_KEYS = new Set(['state', 'kind', 'progress', 'title', 'msg', 'seq']);

/**
 * A report from JSON, or why it is refused. It takes the OSC 7501 report's
 * fields with the same limits, as plain JSON values, and nothing else: no
 * `app` (the agent is named by its definition) and no child `id`. A `kind`
 * on a state other than `blocked`, or a `progress` on one other than
 * `working` / `blocked`, is dropped, as OSC 7501 drops it.
 */
export function normalizeSelfReport(json: unknown): { ok: true; report: SelfReport } | { ok: false; reason: 'invalid-report'; detail: string } {
  const refuse = (detail: string) => ({ ok: false as const, reason: 'invalid-report' as const, detail });
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return refuse('not an object');
  const raw = json as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!REPORT_KEYS.has(key)) return refuse(`${key} is not accepted`);
  }
  const state = raw.state;
  if (typeof state !== 'string' || !PROGRAM_STATES.has(state)) return refuse('state');
  const report: SelfReport = { state: state as ProgramState };
  if (raw.kind !== undefined) {
    if (typeof raw.kind !== 'string' || !PROGRAM_BLOCKED_KINDS.has(raw.kind)) return refuse('kind');
    if (state === 'blocked') report.kind = raw.kind as ProgramBlockedKind;
  }
  if (raw.progress !== undefined) {
    const p = raw.progress;
    if (typeof p !== 'number' || !Number.isInteger(p) || p < 0 || p > 100) return refuse('progress');
    if (state === 'working' || state === 'blocked') report.progress = p;
  }
  for (const key of ['title', 'msg'] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return refuse(key);
    const text = cleanProgramText(value, key);
    if (text === null) return refuse(key);
    report[key] = text;
  }
  if (raw.seq !== undefined) {
    const seq = raw.seq;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) return refuse('seq');
    report.seq = seq;
  }
  return { ok: true, report };
}

/** `daemon.agent.report` params, as main forwards them. */
export interface DaemonAgentReportParams {
  /** The pane session main resolved from the caller's pid. */
  sessionId: string;
  callerPid: number;
  /** The caller's start time as main read it; keys the ancestry cache. */
  callerStartedAt?: number;
  peer: SelfReportPeer;
  report: unknown;
}

/** The pane surface the gate applies a report through (DaemonPTYBridge). */
export interface SelfReportPane {
  applySelfReport(report: SelfReport, options: { peer: SelfReportPeer }): SelfReportResult;
  isProgramStatusDriving(): boolean;
}

export interface SelfReportGateDeps {
  /** The live session's pane, or undefined. */
  pane(sessionId: string): SelfReportPane | undefined;
  /** A registry agent the tracker names is alive in the pane. */
  registryAgentAlive(sessionId: string): boolean;
  /** The pid of the custom agent the tracker watches alive in the pane. */
  customAgentPid(sessionId: string): number | undefined;
  /** Whether `callerPid` is `agentPid` or runs under it. */
  ancestry(callerPid: number, agentPid: number): Promise<AncestryVerdict>;
  now?: () => number;
}

export type SelfReportCounters = Record<'applied' | SelfReportReason, number>;

/**
 * The `daemon.agent.report` handler's checks, in order, with the ancestry
 * cache, the per-session rate limit and the counters `wmux doctor` reads.
 */
export class SelfReportGate {
  private readonly ancestryCache = new Map<string, { agentPid: number; verdicts: Map<string, AncestryVerdict> }>();
  private readonly rate = new Map<string, { windowStart: number; count: number }>();
  private readonly tally: SelfReportCounters = {
    applied: 0,
    ...Object.fromEntries(SELF_REPORT_REASONS.map((r) => [r, 0])) as Record<SelfReportReason, number>,
  };

  constructor(private readonly deps: SelfReportGateDeps) {}

  async handle(params: unknown): Promise<SelfReportResult> {
    const result = await this.check(params);
    this.tally[result.applied ? 'applied' : result.reason ?? 'invalid-report'] += 1;
    return result;
  }

  /** Counts by outcome since the daemon started. */
  counters(): SelfReportCounters {
    return { ...this.tally };
  }

  /** The session ended or its custom agent did: its cache and window go. */
  forgetSession(sessionId: string): void {
    this.ancestryCache.delete(sessionId);
    this.rate.delete(sessionId);
  }

  private async check(params: unknown): Promise<SelfReportResult> {
    const p = (typeof params === 'object' && params !== null ? params : {}) as Partial<Record<keyof DaemonAgentReportParams, unknown>>;
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId : '';
    const pane = sessionId ? this.deps.pane(sessionId) : undefined;
    const normalized = normalizeSelfReport(p.report);
    if (!normalized.ok) return { applied: false, reason: 'invalid-report', driving: pane?.isProgramStatusDriving() ?? false };
    if (!pane) return { applied: false, reason: 'no-session', driving: false };
    const refuse = (reason: SelfReportReason): SelfReportResult => ({ applied: false, reason, driving: pane.isProgramStatusDriving() });
    const callerPid = p.callerPid;
    const peer = p.peer;
    if (typeof callerPid !== 'number' || !Number.isSafeInteger(callerPid) || callerPid <= 0
      || (peer !== 'same' && peer !== 'unchecked')) return refuse('unverified-caller');
    const agentPid = this.deps.customAgentPid(sessionId);
    if (this.deps.registryAgentAlive(sessionId)) return refuse('registry-agent');
    if (agentPid === undefined) return refuse('not-tracked-yet');
    if (!this.admitRate(sessionId)) return refuse('rate-limited');
    const startedAt = typeof p.callerStartedAt === 'number' && Number.isFinite(p.callerStartedAt) ? p.callerStartedAt : undefined;
    const verdict = await this.ancestry(sessionId, callerPid, startedAt, agentPid);
    // The agent ended or was replaced while the table was read.
    if (this.deps.customAgentPid(sessionId) !== agentPid || this.deps.registryAgentAlive(sessionId)) return refuse('not-tracked-yet');
    if (verdict === 'not-ancestor') return refuse('not-ancestor');
    if (verdict === 'uncertain') return refuse('ancestry-uncertain');
    return pane.applySelfReport(normalized.report, { peer });
  }

  /** The verdict for (callerPid, start time) under this agent, read once and kept while the agent lives. */
  private async ancestry(sessionId: string, callerPid: number, startedAt: number | undefined, agentPid: number): Promise<AncestryVerdict> {
    let entry = this.ancestryCache.get(sessionId);
    if (entry && entry.agentPid !== agentPid) {
      this.ancestryCache.delete(sessionId);
      entry = undefined;
    }
    const key = startedAt === undefined ? undefined : `${callerPid}:${startedAt}`;
    const known = key === undefined ? undefined : entry?.verdicts.get(key);
    if (known) return known;
    const verdict = await this.deps.ancestry(callerPid, agentPid);
    // Uncertain is never kept: a later table may tell. Nor is a caller with no start time: its pid may be reused.
    if (key === undefined || verdict === 'uncertain' || this.deps.customAgentPid(sessionId) !== agentPid) return verdict;
    let current = this.ancestryCache.get(sessionId);
    if (!current || current.agentPid !== agentPid) {
      current = { agentPid, verdicts: new Map() };
      this.ancestryCache.set(sessionId, current);
    }
    if (current.verdicts.size >= ANCESTRY_CACHE_MAX) {
      const oldest = current.verdicts.keys().next().value;
      if (oldest !== undefined) current.verdicts.delete(oldest);
    }
    current.verdicts.set(key, verdict);
    return verdict;
  }

  private admitRate(sessionId: string): boolean {
    const now = (this.deps.now ?? Date.now)();
    const w = this.rate.get(sessionId);
    if (!w || now - w.windowStart >= SELF_REPORT_RATE_WINDOW_MS || now < w.windowStart) {
      this.rate.set(sessionId, { windowStart: now, count: 1 });
      return true;
    }
    if (w.count >= SELF_REPORT_RATE_LIMIT) return false;
    w.count += 1;
    return true;
  }
}
