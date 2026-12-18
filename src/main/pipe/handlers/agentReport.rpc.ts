// ─── agent.report — a custom agent's own state report (experimental) ────────
//
// `wmux agent report --state working` run by a custom agent, or by a process
// under it, sets that agent's state in its pane, as OSC 7501 printed to the
// pane would. Main finds the pane and forwards the report to the daemon's
// `daemon.agent.report`, which applies it only while a custom agent is live in
// that pane and the caller is that agent or runs under it
// (shared/agentSelfReport.ts lists the daemon's checks).
//
// What main does, in order (a refusal names its reason; nothing is applied):
//   1. Params carry `callerPid` (the CLI's own pid) and `report`, nothing
//      else: there is no pane, pty or workspace argument, and an env hint is
//      never read. Any other key is `invalid-report`.
//   2. The report is well formed (normalizeSelfReport): `invalid-report`.
//   3. `callerPid` is taken as the caller's own process: on macOS and Linux
//      only when it is the connection's peer, as the OS reports it, with the
//      start time read at accept (`peer: 'same'`); on Windows, which reads no
//      peer, as sent (`peer: 'unchecked'`). A refused claim, a call through
//      the MCP broker, or a missing pid is `unverified-caller`.
//   4. The pane is main's own walk from that pid up to a live pane shell. No
//      pane, or a pane the daemon does not host: `no-session`.
//   5. The daemon decides the rest. A daemon without the method:
//      `daemon-too-old`.

import type { RpcRouter } from '../RpcRouter';
import type { RpcContext } from '../../../shared/rpc';
import type { DaemonClient } from '../../DaemonClient';
import {
  DAEMON_AGENT_REPORT_METHOD,
  normalizeSelfReport,
  type DaemonAgentReportParams,
  type SelfReportPeer,
  type SelfReportReason,
} from '../../../shared/agentSelfReport';
import { isDaemonPtyId } from '../../pty/pidMap';
import { checkClaim, paneOfClaim, type ClaimVerdict } from './peerPidShadow';

/** Every reason `agent.report` can refuse with: the daemon's, plus one of main's own. */
export type AgentReportReason = SelfReportReason | 'daemon-too-old';

export interface AgentReportResult {
  applied: boolean;
  reason?: AgentReportReason;
  /** With `stale-seq`: the baseline the report was compared with. */
  lastSeq?: number;
  /** Whether program-status reports drive the pane now; only when the daemon answered. */
  driving?: boolean;
}

const PARAM_KEYS = new Set(['callerPid', 'report']);

export interface AgentReportDeps {
  getDaemonClient: () => DaemonClient | null;
  /** Test seams; production uses peerPidShadow. */
  checkClaim?: (kind: string, ctx: RpcContext | undefined, pid: number) => ClaimVerdict;
  paneOfClaim?: typeof paneOfClaim;
}

/** The connection's start time for the caller, as a number the daemon can key its ancestry cache by. */
function startedAtOf(ctx: RpcContext | undefined): number | undefined {
  const raw = ctx?.peerStartedAt;
  if (typeof raw !== 'string' || !/^\d{1,16}$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

function refused(reason: AgentReportReason): AgentReportResult {
  return { applied: false, reason };
}

/** The daemon's answer, kept to the result's fields. */
function fromDaemon(raw: unknown): AgentReportResult {
  const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const out: AgentReportResult = { applied: r.applied === true };
  if (typeof r.reason === 'string') out.reason = r.reason as AgentReportReason;
  if (typeof r.lastSeq === 'number') out.lastSeq = r.lastSeq;
  if (typeof r.driving === 'boolean') out.driving = r.driving;
  return out;
}

export async function handleAgentReport(
  deps: AgentReportDeps,
  params: Record<string, unknown>,
  ctx: RpcContext | undefined,
): Promise<AgentReportResult> {
  const p = (typeof params === 'object' && params !== null ? params : {}) as Record<string, unknown>;
  if (Object.keys(p).some((k) => !PARAM_KEYS.has(k))) return refused('invalid-report');
  const normalized = normalizeSelfReport(p.report);
  if (!normalized.ok) return refused('invalid-report');

  const callerPid = p.callerPid;
  if (typeof callerPid !== 'number' || !Number.isSafeInteger(callerPid) || callerPid <= 0) return refused('unverified-caller');
  const verdict = (deps.checkClaim ?? checkClaim)('agentReport', ctx, callerPid);
  if (!verdict.ok || verdict.via === 'broker') return refused('unverified-caller');
  const peer: SelfReportPeer = verdict.via;

  const pane = ctx ? await (deps.paneOfClaim ?? paneOfClaim)('agentReport', ctx, callerPid, verdict).catch(() => null) : null;
  if (!pane || !isDaemonPtyId(pane.ptyId)) return refused('no-session');
  const client = deps.getDaemonClient();
  if (!client) throw new Error('the wmux background service is not connected');

  const forward: DaemonAgentReportParams = {
    sessionId: pane.ptyId,
    callerPid,
    peer,
    report: normalized.report,
  };
  const startedAt = peer === 'same' ? startedAtOf(ctx) : undefined;
  if (startedAt !== undefined) forward.callerStartedAt = startedAt;
  try {
    return fromDaemon(await client.rpc(DAEMON_AGENT_REPORT_METHOD, forward as unknown as Record<string, unknown>));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('Unknown method')) return refused('daemon-too-old');
    throw err;
  }
}

export function registerAgentReportRpc(router: RpcRouter, deps: AgentReportDeps): void {
  router.register('agent.report', (params, ctx) => handleAgentReport(deps, params as Record<string, unknown>, ctx));
}
