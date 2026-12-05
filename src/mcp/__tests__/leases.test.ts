// The lease tool: what it sends, and how claim waits without a long RPC.
import { describe, it, expect, vi } from 'vitest';
import { runLeaseTool, LEASE_MAX_BLOCK_MS, type LeaseToolDeps } from '../leases';

function deps(answers: unknown[], pty = 'pty-a') {
  const clock = { t: 0 };
  const sendRpc = vi.fn(async () => answers.length > 1 ? answers.shift() : answers[0]);
  const d: LeaseToolDeps = {
    sendRpc: sendRpc as never,
    getSenderPtyId: () => pty,
    sleep: async (ms) => { clock.t += ms; },
    now: () => clock.t,
  };
  return { d, sendRpc, clock };
}

const parse = (r: { content: { text: string }[] }) => JSON.parse(r.content[0].text) as Record<string, unknown>;
const queued = (bootId = 'b1') => ({ ok: true, bootId, granted: false, queued: true, position: 1, holder: { ptyId: 'pty-b', workspaceId: 'ws-b' }, retryAfterMs: 1000 });
const granted = { ok: true, bootId: 'b1', granted: true, rev: 'b1:2' };

describe('lease tool', () => {
  it('claim with no wait tries once and sends its own pane', async () => {
    const { d, sendRpc } = deps([{ ok: true, bootId: 'b1', granted: false, queued: false, holder: null, retryAfterMs: 1000 }]);
    const r = await runLeaseTool({ action: 'claim', name: 'sim', ttl: 60 }, d);
    expect(sendRpc).toHaveBeenCalledTimes(1);
    expect(sendRpc).toHaveBeenCalledWith('lease.claim', { name: 'sim', ttlSec: 60, senderPtyId: 'pty-a' });
    expect(parse(r)).toMatchObject({ granted: false });
  });

  it('claim with wait_timeout polls until granted', async () => {
    const { d, sendRpc } = deps([queued(), queued(), granted]);
    const r = await runLeaseTool({ action: 'claim', name: 'sim', wait_timeout: 600 }, d);
    expect(sendRpc).toHaveBeenCalledTimes(3);
    expect(sendRpc).toHaveBeenCalledWith('lease.claim', { name: 'sim', waitSec: 600, senderPtyId: 'pty-a' });
    expect(parse(r)).toMatchObject({ granted: true, rev: 'b1:2' });
  });

  it('stops waiting in-call at the cap and says it is still queued', async () => {
    const { d, clock } = deps([queued()]);
    const r = await runLeaseTool({ action: 'claim', name: 'sim', wait_timeout: 3600 }, d);
    expect(clock.t).toBe(LEASE_MAX_BLOCK_MS);
    expect(parse(r)).toMatchObject({ granted: false, queued: true });
    expect(parse(r).note).toBeDefined();
  });

  it('sends no waiting claim at or after the deadline', async () => {
    const { d, sendRpc, clock } = deps([queued()]);
    const sentAt: number[] = [];
    sendRpc.mockImplementation(async () => { sentAt.push(clock.t); return queued(); });
    await runLeaseTool({ action: 'claim', name: 'sim', wait_timeout: 7 }, d);
    expect(sentAt.length).toBeGreaterThan(1);
    expect(Math.max(...sentAt)).toBeLessThan(7_000);
    expect(clock.t).toBe(7_000);
  });

  it('refuses claim and release for a call it cannot tie to its pane, before any RPC', async () => {
    const { d, sendRpc } = deps([granted]);
    d.refuseUnattributed = async () => { throw new Error('lease is not available in this Codex session'); };
    expect((await runLeaseTool({ action: 'claim', name: 'sim' }, d)).isError).toBe(true);
    expect((await runLeaseTool({ action: 'release', name: 'sim' }, d)).isError).toBe(true);
    expect(sendRpc).not.toHaveBeenCalled();
    await runLeaseTool({ action: 'list' }, d);
    expect(sendRpc).toHaveBeenCalledWith('lease.list', {});
  });

  it('reports a daemon restart seen mid-wait instead of re-queueing quietly', async () => {
    const { d, sendRpc } = deps([queued('b1'), queued('b2')]);
    const r = await runLeaseTool({ action: 'claim', name: 'sim', wait_timeout: 600 }, d);
    expect(sendRpc).toHaveBeenCalledTimes(2);
    expect(parse(r)).toMatchObject({ daemonRestarted: true, bootId: 'b2' });
  });

  it('release passes rev and force; list needs no pane; a missing name is an error', async () => {
    const { d, sendRpc } = deps([{ ok: true, bootId: 'b1', released: true, previousHolder: { ptyId: 'pty-a', workspaceId: 'ws-a' } }]);
    await runLeaseTool({ action: 'release', name: 'sim', rev: 'b1:1', force: true }, d);
    expect(sendRpc).toHaveBeenCalledWith('lease.release', { name: 'sim', rev: 'b1:1', force: true, senderPtyId: 'pty-a' });
    await runLeaseTool({ action: 'list' }, d);
    expect(sendRpc).toHaveBeenLastCalledWith('lease.list', {});
    expect((await runLeaseTool({ action: 'claim' }, d)).isError).toBe(true);
  });

  it('a refusal comes back as an error result', async () => {
    const { d } = deps([{ ok: false, bootId: 'b1', error: { code: 'NOT_A_PANE', message: 'x' } }]);
    expect((await runLeaseTool({ action: 'claim', name: 'sim', wait_timeout: 60 }, d)).isError).toBe(true);
  });
});
