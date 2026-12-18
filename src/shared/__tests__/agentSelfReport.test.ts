// The out-of-band agent self-report: its JSON contract (the OSC 7501 limits,
// no `app`, no child `id`, seq in 1..MAX_SAFE) and the daemon handler's
// checks, in order, with the ancestry cache and the per-session rate limit.
import { describe, expect, it, vi } from 'vitest';
import {
  normalizeSelfReport,
  SelfReportGate,
  SELF_REPORT_RATE_LIMIT,
  type AncestryVerdict,
  type SelfReport,
  type SelfReportPane,
  type SelfReportPeer,
} from '../agentSelfReport';
import { parseProgramStatus } from '../../daemon/programStatus';

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

describe('normalizeSelfReport', () => {
  it('accepts each state and keeps kind, progress, title, msg and seq', () => {
    for (const state of ['idle', 'working', 'done', 'blocked', 'error'] as const) {
      expect(normalizeSelfReport({ state })).toEqual({ ok: true, report: { state } });
    }
    expect(normalizeSelfReport({ state: 'blocked', kind: 'permission', progress: 40, title: 'T', msg: 'M', seq: 7 }))
      .toEqual({ ok: true, report: { state: 'blocked', kind: 'permission', progress: 40, title: 'T', msg: 'M', seq: 7 } });
  });

  it('refuses an `app` or a child `id`, and any other key', () => {
    expect(normalizeSelfReport({ state: 'idle', app: 'codex' })).toMatchObject({ ok: false, reason: 'invalid-report' });
    expect(normalizeSelfReport({ state: 'idle', id: 'sub/1' })).toMatchObject({ ok: false, reason: 'invalid-report' });
    expect(normalizeSelfReport({ state: 'idle', session: 'abc' })).toMatchObject({ ok: false, reason: 'invalid-report' });
  });

  it('refuses a missing or unknown state, `clear`, and a non-object', () => {
    for (const bad of [{}, { state: 'busy' }, { state: 'clear' }, null, [], 'state=idle', 3]) {
      expect(normalizeSelfReport(bad)).toMatchObject({ ok: false, reason: 'invalid-report' });
    }
  });

  it('holds kind and progress to their values', () => {
    expect(normalizeSelfReport({ state: 'blocked', kind: 'other' }).ok).toBe(false);
    for (const progress of [-1, 101, 2.5, '50', Number.NaN]) {
      expect(normalizeSelfReport({ state: 'working', progress }).ok).toBe(false);
    }
    expect(normalizeSelfReport({ state: 'working', progress: 0 })).toEqual({ ok: true, report: { state: 'working', progress: 0 } });
    expect(normalizeSelfReport({ state: 'working', progress: 100 })).toEqual({ ok: true, report: { state: 'working', progress: 100 } });
  });

  it('drops a kind off `blocked` and a progress off `working` / `blocked`, as OSC 7501 does', () => {
    expect(normalizeSelfReport({ state: 'idle', kind: 'question', progress: 10 })).toEqual({ ok: true, report: { state: 'idle' } });
  });

  it('holds title and msg to the decoded byte limits, with no control character', () => {
    expect(normalizeSelfReport({ state: 'idle', title: 'a'.repeat(192) }).ok).toBe(true);
    expect(normalizeSelfReport({ state: 'idle', title: 'a'.repeat(193) }).ok).toBe(false);
    expect(normalizeSelfReport({ state: 'idle', title: 'é'.repeat(97) }).ok).toBe(false); // 194 bytes
    expect(normalizeSelfReport({ state: 'idle', msg: 'a'.repeat(2048) }).ok).toBe(true);
    expect(normalizeSelfReport({ state: 'idle', msg: 'a'.repeat(2049) }).ok).toBe(false);
    expect(normalizeSelfReport({ state: 'idle', title: 'a\nb' }).ok).toBe(false);
    expect(normalizeSelfReport({ state: 'idle', msg: 'a\u009bb' }).ok).toBe(false);
    expect(normalizeSelfReport({ state: 'idle', title: 5 }).ok).toBe(false);
    expect(normalizeSelfReport({ state: 'idle', title: 'a\u202eb\u200bc' })).toEqual({ ok: true, report: { state: 'idle', title: 'abc' } });
  });

  it('keeps seq in 1..MAX_SAFE_INTEGER', () => {
    expect(normalizeSelfReport({ state: 'idle', seq: 1 }).ok).toBe(true);
    expect(normalizeSelfReport({ state: 'idle', seq: Number.MAX_SAFE_INTEGER }).ok).toBe(true);
    for (const seq of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '5', Number.POSITIVE_INFINITY]) {
      expect(normalizeSelfReport({ state: 'idle', seq }).ok).toBe(false);
    }
  });

  it('gives what parseProgramStatus gives for the same values', () => {
    const cases: Array<{ osc: string; json: Record<string, unknown> }> = [
      { osc: 'state=working:progress=55', json: { state: 'working', progress: 55 } },
      { osc: 'state=blocked:kind=auth:progress=3', json: { state: 'blocked', kind: 'auth', progress: 3 } },
      { osc: 'state=idle:kind=question:progress=3', json: { state: 'idle', kind: 'question', progress: 3 } },
      { osc: `state=done:title=${b64('Build \u200bdone')}:msg=${b64('All 12 passed')}`, json: { state: 'done', title: 'Build \u200bdone', msg: 'All 12 passed' } },
      { osc: 'state=error', json: { state: 'error' } },
    ];
    for (const { osc, json } of cases) {
      const normalized = normalizeSelfReport(json);
      expect(normalized.ok).toBe(true);
      expect(normalized.ok && normalized.report).toEqual(parseProgramStatus(osc));
    }
    // Over the limit either way.
    expect(parseProgramStatus(`state=idle:title=${b64('a'.repeat(193))}`)).toBeNull();
    expect(normalizeSelfReport({ state: 'idle', title: 'a'.repeat(193) }).ok).toBe(false);
  });
});

/** A pane that records what reached it. */
function fakePane(): SelfReportPane & { applied: Array<{ report: SelfReport; peer: SelfReportPeer }> } {
  const applied: Array<{ report: SelfReport; peer: SelfReportPeer }> = [];
  return {
    applied,
    applySelfReport: (report, { peer }) => {
      applied.push({ report, peer });
      return { applied: true, driving: true };
    },
    isProgramStatusDriving: () => applied.length > 0,
  };
}

const AGENT = 500;

function setup(overrides: { registry?: boolean; agentPid?: number | undefined; tree?: Record<number, AncestryVerdict> } = {}) {
  const pane = fakePane();
  const state = {
    registry: overrides.registry ?? false,
    agentPid: 'agentPid' in overrides ? overrides.agentPid : AGENT,
    tree: overrides.tree ?? { 501: 'ancestor', 900: 'not-ancestor', 777: 'uncertain' } as Record<number, AncestryVerdict>,
    now: 1_000_000,
  };
  const ancestry = vi.fn(async (callerPid: number, agentPid: number): Promise<AncestryVerdict> =>
    callerPid === agentPid ? 'ancestor' : state.tree[callerPid] ?? 'not-ancestor');
  const gate = new SelfReportGate({
    pane: (id) => (id === 'pty-a' ? pane : undefined),
    registryAgentAlive: () => state.registry,
    customAgentPid: () => state.agentPid,
    ancestry,
    now: () => state.now,
  });
  const call = (extra: Record<string, unknown> = {}) =>
    gate.handle({ sessionId: 'pty-a', callerPid: 501, callerStartedAt: 42, peer: 'same', report: { state: 'working' }, ...extra });
  return { gate, pane, state, ancestry, call };
}

describe('SelfReportGate', () => {
  it('applies a report from the custom agent\'s subprocess', async () => {
    const { pane, call } = setup();
    await expect(call()).resolves.toEqual({ applied: true, driving: true });
    expect(pane.applied).toEqual([{ report: { state: 'working' }, peer: 'same' }]);
  });

  it('refuses a malformed report and an unknown session before anything else', async () => {
    const { pane, ancestry, call } = setup();
    expect(await call({ report: { state: 'idle', app: 'x' } })).toMatchObject({ applied: false, reason: 'invalid-report' });
    expect(await call({ sessionId: 'pty-b' })).toMatchObject({ applied: false, reason: 'no-session' });
    expect(pane.applied).toEqual([]);
    expect(ancestry).not.toHaveBeenCalled();
  });

  it('a malformed report gives the pane\'s own driving state', async () => {
    const { call } = setup();
    await call();
    expect(await call({ report: { state: 'nope' } })).toEqual({ applied: false, reason: 'invalid-report', driving: true });
  });

  it('refuses a caller main did not check: no pid, or no peer verdict (an env hint alone)', async () => {
    const { pane, call } = setup();
    expect(await call({ callerPid: undefined })).toMatchObject({ applied: false, reason: 'unverified-caller' });
    expect(await call({ peer: undefined })).toMatchObject({ applied: false, reason: 'unverified-caller' });
    expect(await call({ peer: 'env' })).toMatchObject({ applied: false, reason: 'unverified-caller' });
    expect(await call({ callerPid: -3 })).toMatchObject({ applied: false, reason: 'unverified-caller' });
    expect(pane.applied).toEqual([]);
  });

  it('refuses a pane whose agent is a registry agent', async () => {
    const { pane, call } = setup({ registry: true });
    expect(await call()).toMatchObject({ applied: false, reason: 'registry-agent' });
    const noLabel = setup({ registry: true, agentPid: undefined });
    expect(await noLabel.call()).toMatchObject({ applied: false, reason: 'registry-agent' });
    expect(pane.applied).toEqual([]);
  });

  it('answers not-tracked-yet until the tracker names the custom agent, then applies the retry', async () => {
    const { pane, state, call } = setup({ agentPid: undefined });
    expect(await call()).toMatchObject({ applied: false, reason: 'not-tracked-yet' });
    expect(pane.applied).toEqual([]);
    state.agentPid = AGENT;
    expect(await call()).toMatchObject({ applied: true });
    expect(pane.applied).toHaveLength(1);
  });

  it('refuses a process outside the agent\'s tree, and one whose ancestry is uncertain', async () => {
    const { pane, call } = setup();
    expect(await call({ callerPid: 900 })).toMatchObject({ applied: false, reason: 'not-ancestor' });
    expect(await call({ callerPid: 777 })).toMatchObject({ applied: false, reason: 'ancestry-uncertain' });
    expect(pane.applied).toEqual([]);
  });

  it('accepts the agent process itself', async () => {
    const { call } = setup();
    expect(await call({ callerPid: AGENT })).toMatchObject({ applied: true });
  });

  it('refuses a report whose agent ended while the table was read', async () => {
    const { pane, state, ancestry, call } = setup();
    ancestry.mockImplementationOnce(async () => {
      state.agentPid = 600;
      return 'ancestor';
    });
    expect(await call()).toMatchObject({ applied: false, reason: 'not-tracked-yet' });
    expect(pane.applied).toEqual([]);
  });

  it('reads ancestry once per (pid, start time), and again for a reused pid with a new start time', async () => {
    const { ancestry, call } = setup();
    await call();
    await call();
    expect(ancestry).toHaveBeenCalledTimes(1);
    await call({ callerStartedAt: 43 });
    expect(ancestry).toHaveBeenCalledTimes(2);
    // A refusal is kept too, so a repeated caller outside the tree costs one read.
    await call({ callerPid: 900 });
    await call({ callerPid: 900 });
    expect(ancestry).toHaveBeenCalledTimes(3);
  });

  it('never keeps an uncertain verdict or one for a caller with no start time', async () => {
    const { ancestry, call } = setup();
    await call({ callerPid: 777 });
    await call({ callerPid: 777 });
    expect(ancestry).toHaveBeenCalledTimes(2);
    await call({ callerStartedAt: undefined });
    await call({ callerStartedAt: undefined });
    expect(ancestry).toHaveBeenCalledTimes(4);
  });

  it('drops its ancestry cache when the custom agent changes', async () => {
    const { state, ancestry, call } = setup();
    await call();
    state.agentPid = 600;
    state.tree[501] = 'not-ancestor';
    expect(await call()).toMatchObject({ applied: false, reason: 'not-ancestor' });
    expect(ancestry).toHaveBeenCalledTimes(2);
  });

  it('refuses reports past the per-session rate limit until the window moves on', async () => {
    const { state, call } = setup();
    for (let i = 0; i < SELF_REPORT_RATE_LIMIT; i++) expect(await call()).toMatchObject({ applied: true });
    expect(await call()).toMatchObject({ applied: false, reason: 'rate-limited' });
    state.now += 1_000;
    expect(await call()).toMatchObject({ applied: true });
  });

  it('charges the rate limit before the process table is read, so a burst of new callers costs a bounded number of reads', async () => {
    const { ancestry, call } = setup();
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => call({ callerPid: 2_000 + i, callerStartedAt: undefined })));
    expect(results.filter((r) => r.reason === 'rate-limited')).toHaveLength(50 - SELF_REPORT_RATE_LIMIT);
    expect(ancestry).toHaveBeenCalledTimes(SELF_REPORT_RATE_LIMIT);
  });

  it('a caller with the daemon token and a caller pid under the pane\'s agent is applied as a checked report', async () => {
    // The daemon trusts main's `peer`; a direct caller that sends `same` is
    // applied within the program-status bounds. One naming a process outside
    // the agent's tree is not.
    const { pane, call } = setup();
    expect(await call({ callerPid: 501, peer: 'same', callerStartedAt: undefined })).toMatchObject({ applied: true });
    expect(pane.applied.at(-1)?.peer).toBe('same');
    expect(await call({ callerPid: 900, peer: 'same', callerStartedAt: undefined })).toMatchObject({ applied: false, reason: 'not-ancestor' });
  });

  it('passes `unchecked` through to the pane', async () => {
    const { pane, call } = setup();
    await call({ peer: 'unchecked' });
    expect(pane.applied.at(-1)?.peer).toBe('unchecked');
  });

  it('counts each outcome by reason', async () => {
    const { gate, call } = setup();
    await call();
    await call({ callerPid: 900 });
    await call({ peer: undefined });
    await call({ report: {} });
    expect(gate.counters()).toMatchObject({ applied: 1, 'not-ancestor': 1, 'unverified-caller': 1, 'invalid-report': 1, 'rate-limited': 0 });
  });
});
