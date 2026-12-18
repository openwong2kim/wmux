// agent.report (experimental): main checks the caller's pid, finds the pane by
// its own walk, and forwards the report to the daemon with how it checked the
// pid. These pin what main accepts and refuses, and what it forwards.
// @wmux-lane unit
// win32 appears only as checkClaim's explicit `platform` option and every
// process read is injected, so the host OS cannot change a result.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleAgentReport, type AgentReportDeps } from '../agentReport.rpc';
import { checkClaim, resetClaimChecks, setClaimStartTimeSource, type ClaimVerdict } from '../peerPidShadow';
import { DAEMON_AGENT_REPORT_METHOD } from '../../../../shared/agentSelfReport';
import { RpcRouter } from '../../RpcRouter';
import { WMUX_CLI_CLIENT_NAME, type RpcContext } from '../../../../shared/rpc';
import { exitCodeFor } from '../../../../cli/commands/agentReport';
import type { DaemonClient } from '../../../DaemonClient';

const CALLER = 4242;
const PANE = { workspaceId: 'ws-a', ptyId: 'daemon-a' };

function client(answer: () => Promise<unknown> = () => Promise.resolve({ applied: true, driving: true })) {
  const rpc = vi.fn((_method: string, _params: Record<string, unknown>) => answer());
  return { rpc, client: { rpc } as unknown as DaemonClient };
}

function deps(over: Partial<AgentReportDeps> & { verdict?: ClaimVerdict } = {}) {
  const daemon = client();
  const paneOfClaim = vi.fn(() => Promise.resolve(PANE as { workspaceId: string; ptyId: string } | null));
  const d: AgentReportDeps = {
    getDaemonClient: () => daemon.client,
    checkClaim: () => over.verdict ?? { ok: true, via: 'same' },
    paneOfClaim,
    ...over,
  };
  return { d, daemon, paneOfClaim };
}

const ctx: RpcContext = { origin: 'local', peerPid: CALLER, peerStartedAt: '1797623801285123' } as RpcContext;

afterEach(() => resetClaimChecks());

describe('agent.report forwards a verified caller', () => {
  it('forwards the walked pane, the pid, its start time and peer same', async () => {
    const { d, daemon, paneOfClaim } = deps();
    const r = await handleAgentReport(d, { callerPid: CALLER, report: { state: 'working', seq: 5 } }, ctx);
    expect(r).toEqual({ applied: true, driving: true });
    expect(paneOfClaim).toHaveBeenCalledWith('agentReport', ctx, CALLER, { ok: true, via: 'same' });
    expect(daemon.rpc).toHaveBeenCalledWith(DAEMON_AGENT_REPORT_METHOD, {
      sessionId: 'daemon-a',
      callerPid: CALLER,
      callerStartedAt: 1797623801285123,
      peer: 'same',
      report: { state: 'working', seq: 5 },
    });
  });

  it('forwards an unchecked claim (Windows) as peer unchecked, with no start time', async () => {
    const { d, daemon } = deps({ verdict: { ok: true, via: 'unchecked' } });
    await handleAgentReport(d, { callerPid: CALLER, report: { state: 'idle' } }, { origin: 'local' } as RpcContext);
    expect(daemon.rpc.mock.calls[0][1]).toEqual({ sessionId: 'daemon-a', callerPid: CALLER, peer: 'unchecked', report: { state: 'idle' } });
  });

  it('on win32 the real claim check takes the pid as sent and forwards unchecked', async () => {
    const { d, daemon } = deps({ checkClaim: (k, c, p) => checkClaim(k, c, p, { platform: 'win32', log: () => undefined }) });
    await handleAgentReport(d, { callerPid: CALLER, report: { state: 'idle' } }, { origin: 'local' } as RpcContext);
    expect(daemon.rpc.mock.calls[0][1]).toMatchObject({ peer: 'unchecked' });
  });

  it('passes the daemon answer back, stale-seq with its baseline included', async () => {
    const daemon = client(() => Promise.resolve({ applied: false, reason: 'stale-seq', lastSeq: 9, driving: true, extra: 1 }));
    const { d } = deps({ getDaemonClient: () => daemon.client });
    const r = await handleAgentReport(d, { callerPid: CALLER, report: { state: 'idle', seq: 4 } }, ctx);
    expect(r).toEqual({ applied: false, reason: 'stale-seq', lastSeq: 9, driving: true });
  });
});

describe('agent.report refuses before the daemon', () => {
  it.each([
    ['a pane target', { ptyId: 'daemon-b' }],
    ['a workspace target', { workspaceId: 'ws-b' }],
    ['a pane hint', { senderPtyId: 'daemon-b' }],
  ])('refuses %s as invalid-report, without walking', async (_name, extra) => {
    const { d, daemon, paneOfClaim } = deps();
    const r = await handleAgentReport(d, { callerPid: CALLER, report: { state: 'idle' }, ...extra }, ctx);
    expect(r).toEqual({ applied: false, reason: 'invalid-report' });
    expect(paneOfClaim).not.toHaveBeenCalled();
    expect(daemon.rpc).not.toHaveBeenCalled();
  });

  it.each([
    ['clear', { state: 'clear' }],
    ['an app', { state: 'idle', app: 'x' }],
    ['a child id', { state: 'idle', id: 'c' }],
    ['seq 0', { state: 'idle', seq: 0 }],
    ['no report', undefined],
  ])('refuses %s as invalid-report', async (_name, report) => {
    const { d, daemon } = deps();
    expect(await handleAgentReport(d, { callerPid: CALLER, report }, ctx)).toEqual({ applied: false, reason: 'invalid-report' });
    expect(daemon.rpc).not.toHaveBeenCalled();
  });

  it.each([
    ['a refused claim', { ok: false, reason: 'other-pid' } as ClaimVerdict],
    ['a claim through the MCP broker', { ok: true, via: 'broker' } as ClaimVerdict],
  ])('refuses %s as unverified-caller', async (_name, verdict) => {
    const { d, daemon, paneOfClaim } = deps({ verdict });
    expect(await handleAgentReport(d, { callerPid: CALLER, report: { state: 'idle' } }, ctx)).toEqual({ applied: false, reason: 'unverified-caller' });
    expect(paneOfClaim).not.toHaveBeenCalled();
    expect(daemon.rpc).not.toHaveBeenCalled();
  });

  it('refuses a missing or invalid callerPid as unverified-caller', async () => {
    const { d } = deps();
    for (const callerPid of [undefined, 0, -1, 1.5, '4242']) {
      expect(await handleAgentReport(d, { callerPid, report: { state: 'idle' } }, ctx)).toEqual({ applied: false, reason: 'unverified-caller' });
    }
  });

  it('refuses a caller whose pid is not the connection peer (only an env hint to go on), with the real check', async () => {
    setClaimStartTimeSource(() => 1n);
    const { d, daemon } = deps({ checkClaim: (k, c, p) => checkClaim(k, c, p, { platform: 'linux', log: () => undefined }) });
    const other = { origin: 'local', peerPid: 777, peerStartedAt: '1' } as RpcContext;
    expect(await handleAgentReport(d, { callerPid: CALLER, report: { state: 'idle' } }, other)).toEqual({ applied: false, reason: 'unverified-caller' });
    const none = { origin: 'local' } as RpcContext;
    expect(await handleAgentReport(d, { callerPid: CALLER, report: { state: 'idle' } }, none)).toEqual({ applied: false, reason: 'unverified-caller' });
    expect(daemon.rpc).not.toHaveBeenCalled();
  });

  it('accepts the connection peer itself with the real check', async () => {
    setClaimStartTimeSource(() => 77n);
    const { d, daemon } = deps({ checkClaim: (k, c, p) => checkClaim(k, c, p, { platform: 'linux', log: () => undefined }) });
    const own = { origin: 'local', peerPid: CALLER, peerStartedAt: '77' } as RpcContext;
    await handleAgentReport(d, { callerPid: CALLER, report: { state: 'idle' } }, own);
    expect(daemon.rpc.mock.calls[0][1]).toMatchObject({ peer: 'same', callerStartedAt: 77 });
  });

  it('refuses a caller outside any pane, or in a pane the daemon does not host, as no-session', async () => {
    for (const pane of [null, { workspaceId: 'ws-a', ptyId: 'local-1' }]) {
      const { d, daemon } = deps({ paneOfClaim: () => Promise.resolve(pane) });
      expect(await handleAgentReport(d, { callerPid: CALLER, report: { state: 'idle' } }, ctx)).toEqual({ applied: false, reason: 'no-session' });
      expect(daemon.rpc).not.toHaveBeenCalled();
    }
  });

  it('a walk that throws is no-session', async () => {
    const { d } = deps({ paneOfClaim: () => Promise.reject(new Error('snapshot')) });
    expect(await handleAgentReport(d, { callerPid: CALLER, report: { state: 'idle' } }, ctx)).toEqual({ applied: false, reason: 'no-session' });
  });
});

describe('agent.report compatibility', () => {
  it('maps a daemon without the method to daemon-too-old', async () => {
    const daemon = client(() => Promise.reject(new Error(`Unknown method: ${DAEMON_AGENT_REPORT_METHOD}`)));
    const { d } = deps({ getDaemonClient: () => daemon.client });
    const r = await handleAgentReport(d, { callerPid: CALLER, report: { state: 'idle' } }, ctx);
    expect(r).toEqual({ applied: false, reason: 'daemon-too-old' });
    expect(exitCodeFor({ id: '1', ok: true, result: r })).toBe(3);
  });

  it('passes any other daemon failure on as an error', async () => {
    const daemon = client(() => Promise.reject(new Error('RPC timeout')));
    const { d } = deps({ getDaemonClient: () => daemon.client });
    await expect(handleAgentReport(d, { callerPid: CALLER, report: { state: 'idle' } }, ctx)).rejects.toThrow('RPC timeout');
    const none = deps({ getDaemonClient: () => null });
    await expect(handleAgentReport(none.d, { callerPid: CALLER, report: { state: 'idle' } }, ctx)).rejects.toThrow('not connected');
  });

  it('a main without agent.report answers the CLI with Unknown method, which the CLI exits 3 on', async () => {
    const router = new RpcRouter();
    const res = await router.dispatch(
      { id: '1', method: 'agent.report', params: { callerPid: CALLER, report: { state: 'idle' } }, clientName: WMUX_CLI_CLIENT_NAME },
      { externalWire: true },
    );
    expect(res.ok).toBe(false);
    expect(exitCodeFor(res)).toBe(3);
  });
});
