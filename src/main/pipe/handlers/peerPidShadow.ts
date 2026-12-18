// Tying a pipe call's claim to the process that sent it. A call that names a
// pid as its own (a2a.resolve.identity's callerPid and codexCallerPid) is taken
// only from that process, as the OS reports it for the connection
// (shared/peerPid.ts), when its start time still matches the one read at
// accept (shared/processStartTime.ts); or from the MCP broker main spawned,
// which checks the pid of each session it hosts (src/mcp/brokerPeer.ts), on a
// call that carries the stamp main sent that broker (brokerStampHolds).
// Windows reads no peer pid, so claims there are taken as sent.
//
// Every claim not taken is counted by reason for `wmux doctor`
// (identitySummary) and logged once per reason and client. Neither names a pid
// or a path.

import type { RpcContext } from '../../../shared/rpc';
import { processStartTime } from '../../../shared/processStartTime';
import { CLAIM_REFUSALS, type ClaimRefusal, type IdentityClaimsSummary } from '../../../shared/identityClaims';

export type ClaimVerdict =
  | { ok: true; via: 'same' | 'broker' | 'unchecked' }
  | { ok: false; reason: ClaimRefusal };

/** The broker main spawned: its pid and the start time read right after the spawn. */
type BrokerIdentity = { pid: number; startedAt: string | null } | null;

let brokerIdentity: () => BrokerIdentity = () => null;
let brokerUnowned: () => boolean = () => false;
let brokerStampMatches: (stamp: string) => boolean = () => false;
let startTimeOf: (pid: number) => bigint | null = processStartTime;

/** Where the running MCP broker's identity comes from (main's BrokerSupervisor). */
export function setBrokerIdentitySource(source: () => BrokerIdentity): void {
  brokerIdentity = source;
}

/** Whether a stamp is the one main sent the broker it spawned (main's BrokerSupervisor). */
export function setBrokerStampSource(source: (stamp: string) => boolean): void {
  brokerStampMatches = source;
}

/**
 * Whether a request's stamp counts (PipeServer): the connection's peer is the
 * broker main spawned, by pid and the start time recorded at the spawn, and
 * the stamp is the one main sent it. A matching stamp from any other peer
 * does not count.
 */
export function brokerStampHolds(peerPid: number | undefined, peerStartedAt: string | undefined, stamp: unknown): boolean {
  if (typeof stamp !== 'string' || peerPid === undefined || peerStartedAt === undefined) return false;
  const broker = brokerIdentity();
  if (!broker || broker.pid !== peerPid || broker.startedAt === null || broker.startedAt !== peerStartedAt) return false;
  return brokerStampMatches(stamp);
}

/** Whether main stands down for an MCP broker it did not start (main's BrokerSupervisor). */
export function setUnownedBrokerSource(source: () => boolean): void {
  brokerUnowned = source;
}

/** Test seam: the start time reader (shared/processStartTime.ts). */
export function setClaimStartTimeSource(source: (pid: number) => bigint | null): void {
  startTimeOf = source;
}

/** The start time of the process that has `pid` now, as claims are checked against it. */
export function claimStartTime(pid: number): bigint | null {
  return startTimeOf(pid);
}

const refusals = new Map<ClaimRefusal, number>();
let tcpClaims = 0;
let peerRead: IdentityClaimsSummary['peerRead'] | null = null;

// The client name comes from the caller, so the log is capped.
const MAX_LOGGED = 64;
const logged = new Set<string>();

function refuse(
  kind: string,
  reason: ClaimRefusal,
  ctx: RpcContext | undefined,
  log: (line: string) => void,
): ClaimVerdict {
  refusals.set(reason, (refusals.get(reason) ?? 0) + 1);
  const client = JSON.stringify(ctx?.clientName ?? 'unnamed').slice(0, 80);
  const key = `${kind}:${reason}:${client}`;
  if (!logged.has(key) && logged.size < MAX_LOGGED) {
    logged.add(key);
    log(`[peer-pid] ${kind} claim refused (${reason}) for client ${client}; counted in wmux doctor`);
  }
  return { ok: false, reason };
}

/**
 * Whether main takes `claimedPid` as the caller's own process.
 * - macOS, Linux: the connection's peer is that pid and its start time is the
 *   one read at accept, or the peer is the broker main spawned (pid and start
 *   time as recorded at the spawn) and the call carries its stamp; anything
 *   else is refused.
 * - Windows: no peer pid is read, so the claim stands as sent (a call that
 *   came over the TCP fallback is counted).
 */
export function checkClaim(
  kind: string,
  ctx: RpcContext | undefined,
  claimedPid: number,
  opts: { platform?: NodeJS.Platform; log?: (line: string) => void } = {},
): ClaimVerdict {
  const log = opts.log ?? ((line: string) => console.log(line));
  if ((opts.platform ?? process.platform) === 'win32') {
    if (ctx?.viaTcp) tcpClaims += 1;
    return { ok: true, via: 'unchecked' };
  }
  const peer = ctx?.peerPid;
  if (peer === undefined) return refuse(kind, 'no-peer', ctx, log);
  const broker = brokerIdentity();
  if (broker && peer === broker.pid) {
    return broker.startedAt !== null && ctx?.peerStartedAt === broker.startedAt && ctx.brokerStamped === true
      ? { ok: true, via: 'broker' }
      : refuse(kind, 'broker-unverified', ctx, log);
  }
  if (peer !== claimedPid) return refuse(kind, 'other-pid', ctx, log);
  const now = startTimeOf(claimedPid);
  if (ctx?.peerStartedAt === undefined || now === null) return refuse(kind, 'start-unread', ctx, log);
  return String(now) === ctx.peerStartedAt ? { ok: true, via: 'same' } : refuse(kind, 'restarted', ctx, log);
}

/**
 * Whether a claim checkClaim took is still good when it is minted, after the
 * handler's awaits: a claim taken from the process itself needs that pid's
 * start time unchanged since accept, and one taken through the broker needs
 * that broker still to be the one main runs (otherwise it is refused and
 * counted).
 */
export function claimStillHeld(
  kind: string,
  ctx: RpcContext | undefined,
  claimedPid: number,
  verdict: ClaimVerdict,
  log: (line: string) => void = (line) => console.log(line),
): boolean {
  return claimHeldRefusal(kind, ctx, claimedPid, verdict, log) === null;
}

/** As claimStillHeld, giving the reason the claim is not held (null while it is). */
export function claimHeldRefusal(
  kind: string,
  ctx: RpcContext | undefined,
  claimedPid: number,
  verdict: ClaimVerdict,
  log: (line: string) => void = (line) => console.log(line),
): ClaimRefusal | null {
  if (!verdict.ok) return verdict.reason;
  if (verdict.via === 'broker') {
    const broker = brokerIdentity();
    if (broker && broker.pid === ctx?.peerPid && broker.startedAt !== null && broker.startedAt === ctx.peerStartedAt) return null;
    refuse(kind, 'broker-unverified', ctx, log);
    return 'broker-unverified';
  }
  if (verdict.via !== 'same') return null;
  const now = startTimeOf(claimedPid);
  if (now !== null && String(now) === ctx?.peerStartedAt) return null;
  const reason: ClaimRefusal = now === null ? 'start-unread' : 'restarted';
  refuse(kind, reason, ctx, log);
  return reason;
}

/** The pane main's walk finds for a connection's peer process (a2a.rpc's walkPeerPane), once registered. */
let paneOfPeerWalk: ((ctx: RpcContext) => Promise<{ workspaceId: string; ptyId: string } | null>) | null = null;

/** Register (or, null, clear) how main walks a connection's peer process to its pane. */
export function setPaneOfPeer(walk: ((ctx: RpcContext) => Promise<{ workspaceId: string; ptyId: string } | null>) | null): void {
  paneOfPeerWalk = walk;
}

/**
 * The pane the process on the other end of `ctx`'s connection runs in, by
 * main's own walk from its peer pid; null when there is none, or no walk is
 * registered.
 */
export function paneOfPeer(ctx: RpcContext): Promise<{ workspaceId: string; ptyId: string } | null> {
  return paneOfPeerWalk ? paneOfPeerWalk(ctx) : Promise.resolve(null);
}

type ClaimedPaneWalk = (
  kind: string,
  ctx: RpcContext,
  pid: number,
  verdict: ClaimVerdict,
) => Promise<{ workspaceId: string; ptyId: string } | null>;

/** The pane main's walk finds for a claimed pid (a2a.rpc's walkClaimedPane), once registered. */
let paneOfClaimWalk: ClaimedPaneWalk | null = null;

/** Register (or, null, clear) how main walks a claimed caller pid to its pane. */
export function setPaneOfClaim(walk: ClaimedPaneWalk | null): void {
  paneOfClaimWalk = walk;
}

/**
 * The pane the process `pid` runs in, by main's own walk, given checkClaim's
 * verdict for `pid` on this connection. A claim taken from the OS peer
 * (`same`) or taken as sent where no peer is read (`unchecked`, Windows) is
 * walked; a refused claim, or one taken through the broker, gets null, as
 * does any walk that reaches no live pane.
 */
export function paneOfClaim(
  kind: string,
  ctx: RpcContext,
  pid: number,
  verdict: ClaimVerdict,
): Promise<{ workspaceId: string; ptyId: string } | null> {
  return paneOfClaimWalk ? paneOfClaimWalk(kind, ctx, pid, verdict) : Promise.resolve(null);
}

/** main's startup peer read check (selfCheckPeerPid): null where the OS gives none. */
export function notePeerReadCheck(verdict: string | null): void {
  if (verdict === null) peerRead = { state: 'not-read' };
  else if (verdict === 'available') peerRead = { state: 'ok' };
  else peerRead = { state: 'unavailable', reason: verdict.replace(/^unavailable \((.*)\)$/, '$1').slice(0, 120) };
}

/** What `wmux doctor` shows in its identity section. */
export function identitySummary(platform: NodeJS.Platform = process.platform): IdentityClaimsSummary {
  const win = platform === 'win32';
  const counts = Object.fromEntries(CLAIM_REFUSALS.map((r) => [r, refusals.get(r) ?? 0])) as Record<ClaimRefusal, number>;
  return {
    peerRead: win ? { state: 'not-read' } : peerRead ?? { state: 'unknown' },
    startTimes: win ? 'not-read' : startTimeOf(process.pid) === null ? 'unavailable' : 'ok',
    refusals: counts,
    ...(win && { tcpClaims }),
    ...(!win && brokerUnowned() && { brokerNotOurs: true as const }),
  };
}

/** Test seam: forget the counts, the log, and every source. */
export function resetClaimChecks(): void {
  refusals.clear();
  logged.clear();
  tcpClaims = 0;
  peerRead = null;
  brokerIdentity = () => null;
  brokerUnowned = () => false;
  brokerStampMatches = () => false;
  startTimeOf = processStartTime;
}
