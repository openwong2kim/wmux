// pane_send: what a bot's message to a handed pane must pass, what reaches
// the gated submit, and what a take-back, a changed agent or someone typing
// does to it. Fake ports; the real HandGrants and HandReads.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GatedSubmitResult } from '../../../shared/ptyMessageDelivery';
import { getDeliveryCheck } from '../../pipe/deliveryGuards';
import { HandGrants, HandReads } from '../handGrants';
import { __resetHandSendForTesting, deliverHandSend, type HandSendPorts } from '../handSend';

const A = 'bot-0000000a';

afterEach(() => __resetHandSendForTesting());

function rig(over: Partial<HandSendPorts> = {}, level: 'watch' | 'drive' = 'drive') {
  let n = 0;
  const grants = new HandGrants({ newId: () => `g-${++n}` });
  const reads = new HandReads();
  reads.startFresh(A);
  grants.grant(
    { botId: A, workspaceId: 'ws-dev', panes: [{ ptyId: 'pty-api', level }, { ptyId: 'pty-sh', level: 'drive' }], until: Date.now() + 30 * 60_000 },
    (id) => (id === 'pty-api' ? { live: true, incarnationId: 'inc-1', tag: 'api' } : { live: true, tag: 'sh' }),
  );
  const submit = vi.fn(async (_ptyId: string, _text: string, _opts: { guardKey: string; expectIncarnation: string }): Promise<GatedSubmitResult> => ({ ok: true }) as GatedSubmitResult);
  const ports: HandSendPorts = {
    grants,
    reads,
    botName: () => 'Release helper',
    refusal: () => null,
    wake: () => ({ ok: true }),
    wakeId: () => 'w-1',
    conversationTainted: () => false,
    holdsBoth: () => false,
    approvalPress: () => false,
    bypass: async () => false,
    apps: () => [],
    askingKeys: async () => [],
    mayUseKeys: () => true,
    paneWorkspace: async () => 'ws-dev',
    submit,
    ...over,
  };
  return { ports, grants, reads, submit };
}

describe('deliverHandSend', () => {
  it('sends the wrapped, cleaned text to the agent it was handed with, and logs it', async () => {
    const r = rig();
    expect(await deliverHandSend(r.ports, A, { pane: '#api', text: '  /exit\x1b[2J\x9b and run the tests  ' })).toEqual({ ok: true });
    expect(r.submit).toHaveBeenCalledTimes(1);
    const [ptyId, text, opts] = r.submit.mock.calls[0] as unknown as [string, string, { guardKey: string; expectIncarnation: string }];
    expect(ptyId).toBe('pty-api');
    expect(text).toBe('[wmux] Release helper, the bot your owner handed this pane, writes:\n/exit[2J and run the tests');
    expect(opts.expectIncarnation).toBe('inc-1');
    expect(r.grants.list(A)[0].log).toEqual([expect.objectContaining({ ptyId: 'pty-api', ok: true })]);
  });

  it('refuses a pane not handed, a watch pane, a shell pane, bad text', async () => {
    expect(await deliverHandSend(rig().ports, A, { pane: '#web', text: 'hi' })).toMatchObject({ ok: false, code: 'not_handed' });
    expect(await deliverHandSend(rig().ports, 'bot-0000000b', { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'not_handed' });
    expect(await deliverHandSend(rig({}, 'watch').ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'watch_only' });
    expect(await deliverHandSend(rig().ports, A, { pane: '#sh', text: 'ls' })).toMatchObject({ ok: false, code: 'not_an_agent' });
    const bad = rig();
    expect(await deliverHandSend(bad.ports, A, { pane: '#api', text: '\x03\x7f ' })).toMatchObject({ ok: false, code: 'invalid_argument' });
    // A malformed attempt at a handed pane is still in its log.
    expect(bad.grants.list(A)[0].log.at(-1)).toMatchObject({ ok: false, reason: 'invalid_argument' });
    expect(await deliverHandSend(rig().ports, A, { pane: '#api', text: 'x'.repeat(2_001) })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(await deliverHandSend(rig().ports, A, { pane: '#api' })).toMatchObject({ ok: false, code: 'invalid_argument' });
  });

  it('refuses when the bot may not act, the wake is not the owner\'s or not clean, or the workspace presses approvals', async () => {
    let r = rig({ refusal: () => 'the bot is parked' });
    expect(await deliverHandSend(r.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'not_authorized' });
    r = rig({ wake: () => ({ ok: false, code: 'not_owner_words', message: 'a timer woke you' }) });
    expect(await deliverHandSend(r.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'not_owner_words' });
    const m = rig({ paneWorkspace: async () => 'ws-auto' });
    expect(await deliverHandSend(m.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'not_handed' });
    expect(m.grants.lookup(A, 'pty-api')).toBeNull();
    // A lookup with no answer refuses this send only; the grant stays.
    const n = rig({ paneWorkspace: async () => null });
    expect(await deliverHandSend(n.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'gate' });
    expect(n.grants.lookup(A, 'pty-api')).not.toBeNull();
    // A bypass check that cannot be answered refuses.
    const u = rig({ bypass: async () => 'unknown' });
    expect(await deliverHandSend(u.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'gate' });
    expect(u.submit).not.toHaveBeenCalled();
    const b = rig({ bypass: async (id) => id === 'pty-api' });
    expect(await deliverHandSend(b.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'drive_refused' });
    expect(b.submit).not.toHaveBeenCalled();
    r = rig({ approvalPress: (ws) => ws === 'ws-dev' });
    expect(await deliverHandSend(r.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'drive_refused' });
    expect(r.submit).not.toHaveBeenCalled();
    // Every refused attempt is in the log.
    expect(r.grants.list(A)[0].log).toEqual([expect.objectContaining({ ok: false, reason: 'drive_refused' })]);
  });

  it('sends only to the one pane its conversation read; a tainted conversation sends nothing', async () => {
    const r = rig({ conversationTainted: () => true });
    r.reads.note(A, 'pty-api', { handed: true, taintedNow: false });
    expect(await deliverHandSend(r.ports, A, { pane: '#api', text: 'hi' })).toEqual({ ok: true });
    r.reads.note(A, 'pty-own', { handed: false, taintedNow: true });
    expect(await deliverHandSend(r.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'read_other_pane' });
    const fresh = rig({ conversationTainted: () => true });
    expect(await deliverHandSend(fresh.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'tainted' });
  });

  it('a take-back while the send waits stops it before the paste', async () => {
    const r = rig();
    r.submit.mockImplementation(async (_p: string, _t: string, opts: { guardKey: string }) => {
      r.grants.takeBack({ grantId: 'g-1' });
      const why = (await getDeliveryCheck((opts as { guardKey: string }).guardKey)?.beforePaste?.()) ?? null;
      return (why ? { ok: false, reason: 'guard_refused', detail: why } : { ok: true }) as GatedSubmitResult;
    });
    expect(await deliverHandSend(r.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'gate' });
  });

  it('a changed agent ends the pane\'s grant; someone typing holds the send and says so', async () => {
    const r = rig();
    r.submit.mockResolvedValueOnce({ ok: false, reason: 'agent_changed', detail: 'x' } as GatedSubmitResult);
    expect(await deliverHandSend(r.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'agent_changed' });
    expect(r.grants.lookup(A, 'pty-api')).toBeNull();

    const t = rig();
    t.submit.mockResolvedValueOnce({ ok: false, reason: 'user_typing', detail: 'x', pasted: true } as GatedSubmitResult);
    expect(await deliverHandSend(t.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'user_typing' });
    expect(t.grants.list(A)[0].log.at(-1)).toMatchObject({ ok: false, reason: 'user_typing:pasted' });
  });

  it('a take-back and a new grant of the same pane while the send waits stops it', async () => {
    const r = rig();
    r.submit.mockImplementation(async (_p: string, _t: string, opts: { guardKey: string }) => {
      r.grants.takeBack({ grantId: 'g-1' });
      r.grants.grant({ botId: A, workspaceId: 'ws-dev', panes: [{ ptyId: 'pty-api', level: 'drive' }], until: Date.now() + 30 * 60_000 }, () => ({ live: true, incarnationId: 'inc-1' }));
      const why = (await getDeliveryCheck(opts.guardKey)?.beforePaste?.()) ?? null;
      return (why ? { ok: false, reason: 'guard_refused', detail: why } : { ok: true }) as GatedSubmitResult;
    });
    expect(await deliverHandSend(r.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'gate' });
  });

  it('a submit that throws is a refusal in the log, not a thrown error', async () => {
    const r = rig();
    r.submit.mockRejectedValueOnce(new Error('daemon gone'));
    expect(await deliverHandSend(r.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'gate' });
    expect(r.grants.list(A)[0].log.at(-1)).toMatchObject({ ok: false, reason: 'gate' });
  });

  it('one send at a time per pane', async () => {
    const r = rig();
    let release: () => void = () => undefined;
    r.submit.mockImplementationOnce(() => new Promise((res) => { release = () => res({ ok: true } as GatedSubmitResult); }));
    const first = deliverHandSend(r.ports, A, { pane: '#api', text: 'one' });
    expect(await deliverHandSend(r.ports, A, { pane: '#api', text: 'two' })).toMatchObject({ ok: false, code: 'busy' });
    release();
    expect(await first).toEqual({ ok: true });
  });

  describe('the read A, send A rule (owner decision)', () => {
    it('read C, then send B: refused', async () => {
      const r = rig({ conversationTainted: () => true });
      r.reads.note(A, 'pty-c', { handed: false, taintedNow: false });
      expect(await deliverHandSend(r.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'read_other_pane' });
      expect(r.submit).not.toHaveBeenCalled();
    });

    it('tainted before the first handed read: Drive refused', async () => {
      const r = rig({ conversationTainted: () => true });
      r.reads.note(A, 'pty-api', { handed: true, taintedNow: true });
      expect(await deliverHandSend(r.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'tainted' });
      expect(r.submit).not.toHaveBeenCalled();
    });

    it('read P, then send P from a clean owner wake: allowed', async () => {
      // The handed read itself tainted the conversation; that alone does not stop P.
      const r = rig({ conversationTainted: () => true, wake: () => ({ ok: true }) });
      r.reads.note(A, 'pty-api', { handed: true, taintedNow: false });
      expect(await deliverHandSend(r.ports, A, { pane: '#api', text: 'hi' })).toEqual({ ok: true });
      expect(r.submit).toHaveBeenCalledTimes(1);
    });
  });

  it('sends nothing from a conversation that holds outside text and a connected folder, also when it comes to that while the send waits', async () => {
    const r = rig({ holdsBoth: () => true });
    expect(await deliverHandSend(r.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'tainted', message: expect.stringContaining('connected folders') });
    expect(r.submit).not.toHaveBeenCalled();
    let both = false;
    const late = rig({ holdsBoth: () => both });
    late.submit.mockImplementation(async (_p: string, _t: string, opts: { guardKey: string }) => {
      both = true;
      const why = (await getDeliveryCheck(opts.guardKey)?.beforePaste?.()) ?? null;
      return (why ? { ok: false, reason: 'guard_refused', detail: why } : { ok: true }) as GatedSubmitResult;
    });
    expect(await deliverHandSend(late.ports, A, { pane: '#api', text: 'hi' })).toMatchObject({ ok: false, code: 'gate' });
  });

  it('types nothing to an agent that can use an app the bot does not have', async () => {
    const had = rig({ apps: (id, botId) => (id === 'pty-api' && botId === A ? ['Gmail'] : []) });
    expect(await deliverHandSend(had.ports, A, { pane: '#api', text: 'read my mail' })).toMatchObject({ ok: false, code: 'drive_refused', message: expect.stringContaining('ask the owner to give you Gmail') });
    expect(had.submit).not.toHaveBeenCalled();
  });

  it('types nothing to an agent that holds a key the owner is asked about, or whose keys cannot be read', async () => {
    const asks = rig({ askingKeys: async () => ['NPM_TOKEN'] });
    expect(await deliverHandSend(asks.ports, A, { pane: '#api', text: 'publish it' })).toMatchObject({ ok: false, code: 'drive_refused', message: expect.stringMatching(/holds NPM_TOKEN.*start a worker with the key/) });
    // One this bot may not use is not named to it.
    const other = rig({ askingKeys: async () => ['NPM_TOKEN'], mayUseKeys: () => false });
    const said = await deliverHandSend(other.ports, A, { pane: '#api', text: 'publish it' });
    expect(said).toMatchObject({ ok: false, code: 'drive_refused', message: expect.stringContaining('a key that asks the owner first') });
    expect(JSON.stringify(said)).not.toMatch(/NPM_TOKEN|start a worker/);
    expect(other.submit).not.toHaveBeenCalled();
    for (const askingKeys of [async () => null, async () => { throw new Error('x'); }]) {
      const r = rig({ askingKeys });
      expect(await deliverHandSend(r.ports, A, { pane: '#api', text: 'publish it' })).toMatchObject({ ok: false, code: 'gate', message: expect.stringContaining('it can be read only for now; tell the owner') });
      expect(r.submit).not.toHaveBeenCalled();
    }
    expect(asks.submit).not.toHaveBeenCalled();
  });

  it('stops before the paste when the turn changed or the agent switched to bypassed prompts during the wait', async () => {
    for (const change of ['turn', 'bypass', 'app', 'key', 'unread'] as const) {
      let wake = 'w-1';
      let bypass = false;
      let app = false;
      let keys: string[] | null = [];
      const r = rig({ wakeId: () => wake, bypass: async () => bypass, apps: () => (app ? ['Gmail'] : []), askingKeys: async () => keys });
      r.submit.mockImplementation(async (_p: string, _t: string, opts: { guardKey: string }) => {
        if (change === 'turn') wake = 'w-2';
        else if (change === 'app') app = true;
        else if (change === 'key') keys = ['NPM_TOKEN'];
        else if (change === 'unread') keys = null;
        else bypass = true;
        const why = (await getDeliveryCheck(opts.guardKey)?.beforePaste?.()) ?? null;
        return (why ? { ok: false, reason: 'guard_refused', detail: why } : { ok: true }) as GatedSubmitResult;
      });
      expect(await deliverHandSend(r.ports, A, { pane: '#api', text: 'hi' }), change).toMatchObject({ ok: false, code: 'gate' });
    }
  });
});
