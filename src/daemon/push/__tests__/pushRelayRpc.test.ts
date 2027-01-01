import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PUSH_RELAY_RPC, type PushRelayChange, type PushRelayStatus, type PushTestAnswer } from '../../../shared/pushRelay';
import { PushRelayState } from '../PushRelayState';
import { PUSH_QUEUE_CAP, PushSender, type PushTarget } from '../PushSender';
import { RelaySettings } from '../RelaySettings';
import { registerPushRelayRpc } from '../pushRelayRpc';

const MINE = 'https://mine.example';
const SECRET = 'a-secret-nobody-may-see-again';

const phone = (deviceId: string): PushTarget => {
  const raw = crypto.generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  return { deviceId, name: `${deviceId}'s iPhone`, push: { apnsToken: crypto.createHash('sha256').update(deviceId).digest('hex'), publicKey: raw.toString('base64') } };
};
const answer = (status: number, stage?: string, reason?: string) => (): Response =>
  new Response(JSON.stringify({ ok: status === 200, reason }), { status, headers: stage ? { 'x-wmux-relay-stage': stage } : {} });

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-relay-rpc-')); });
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function daemon(replies: Array<() => Response>, targets: PushTarget[] = [phone('mina')]) {
  const logs: string[] = [];
  const onChanged = vi.fn();
  const sent: Array<{ url: string; auth: string }> = [];
  let held: Promise<void> | null = null;
  const log = (_l: string, m: string): void => { logs.push(m); };
  const settings = new RelaySettings({ dir, env: process.env, log, scheduleHarden: () => undefined });
  const state = new PushRelayState({ dir, log, scheduleHarden: () => undefined });
  const sender = new PushSender({
    relay: () => settings.current(),
    state,
    targets: () => targets,
    forgetPush: () => undefined,
    log,
    sleep: async () => undefined,
    schedule: () => { throw new Error('a test is not sent again later'); },
    fetchImpl: (async (url: string, init: RequestInit) => {
      sent.push({ url, auth: (init.headers as Record<string, string>).authorization });
      await held;
      return (replies.length > 1 ? replies.shift()! : replies[0])();
    }) as unknown as typeof fetch,
  });
  const handlers = new Map<string, (params: Record<string, unknown>) => Promise<unknown>>();
  registerPushRelayRpc({
    onRpc: (method, handler) => handlers.set(method, handler),
    settings,
    sender,
    phones: () => targets.map(({ deviceId, name }) => ({ deviceId, name })),
    onChanged,
  });
  const call = <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => handlers.get(method)!(params) as Promise<T>;
  return {
    logs, sent, call, state, sender, onChanged,
    hold: () => { let go = (): void => undefined; held = new Promise((r) => { go = r; }); return go; },
    test: () => call<PushTestAnswer>(PUSH_RELAY_RPC.test),
    save: (params: Record<string, unknown>) => call<PushRelayChange>(PUSH_RELAY_RPC.save, params),
  };
}

describe('the app\'s calls about the push relay', () => {
  it('★ no answer, state or log line holds the secret', async () => {
    const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const d = daemon([answer(401, 'relay', 'unauthorized'), answer(200, 'apns')]);
    const answers: unknown[] = [
      await d.save({ relayUrl: MINE, relaySecret: SECRET }),
      await d.call(PUSH_RELAY_RPC.status),
      await d.test(),
      await d.test(),
      await d.save({ relayUrl: 'https://other.example' }),
      await d.save({ relayUrl: 'nowhere', relaySecret: SECRET }),
      await d.save({ relayUrl: MINE, relaySecret: `${SECRET} ${SECRET}` }),
      await d.call(PUSH_RELAY_RPC.setOn, { on: false }),
      await d.call(PUSH_RELAY_RPC.status),
    ];
    // It was used, so the looks below would find it.
    expect(d.sent).toEqual([1, 2].map(() => ({ url: `${MINE}/push`, auth: `Bearer ${SECRET}` })));
    expect(d.logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(answers)).not.toContain(SECRET);
    expect(d.logs.join('\n')).not.toContain(SECRET);
    expect(JSON.stringify(consoles.map((c) => c.mock.calls))).not.toContain(SECRET);
    // One file holds it.
    expect(fs.readdirSync(dir).filter((n) => fs.readFileSync(path.join(dir, n), 'utf8').includes(SECRET))).toEqual(['push-relay.json']);
  });

  it('a saved relay is used at once, and a switch off holds at once', async () => {
    const d = daemon([answer(200, 'apns')]);
    expect(await d.call<PushRelayStatus>(PUSH_RELAY_RPC.status)).toEqual({ off: 'no-relay', source: null, relayUrl: null, on: true, killSwitch: false });
    expect(await d.test()).toMatchObject({ results: null });
    expect(await d.save({ relayUrl: MINE, relaySecret: SECRET })).toMatchObject({ ok: true, status: { off: null, source: 'settings', relayUrl: MINE } });
    expect(await d.sender.deliver({ title: 't', body: 'b' })).toEqual([{ deviceId: 'mina', result: 'delivered' }]);
    expect(await d.call(PUSH_RELAY_RPC.setOn, { on: false })).toMatchObject({ ok: true, status: { off: 'switched-off' } });
    expect(await d.sender.deliver({ title: 't', body: 'b' })).toBeNull();
    await expect(d.call(PUSH_RELAY_RPC.setOn, { on: 'yes' })).rejects.toThrow();
    expect(await d.call(PUSH_RELAY_RPC.remove)).toMatchObject({ ok: true, status: { off: 'no-relay' } });
    expect(d.sent).toHaveLength(1);
    // The lock screen looks again after each change, and after none that was refused.
    expect(d.onChanged).toHaveBeenCalledTimes(3);
    await d.save({ relayUrl: 'nowhere', relaySecret: SECRET });
    expect(d.onChanged).toHaveBeenCalledTimes(3);
  });

  it('★ WMUX_PUSH=0 goes before all of it', async () => {
    const d = daemon([answer(200, 'apns')]);
    await d.save({ relayUrl: MINE, relaySecret: SECRET });
    vi.stubEnv('WMUX_PUSH', '0');
    expect(await d.call<PushRelayStatus>(PUSH_RELAY_RPC.status)).toMatchObject({ killSwitch: true });
    expect(await d.test()).toMatchObject({ results: null });
    expect(d.sent).toHaveLength(0);
  });
});

describe('the test', () => {
  it('has one result per phone, with who refused and why', async () => {
    const d = daemon([answer(200, 'apns'), answer(403, 'apns', 'BadEnvironmentKeyInToken'), answer(200)], [phone('mina'), phone('joon'), phone('ara')]);
    await d.save({ relayUrl: MINE, relaySecret: SECRET });
    expect((await d.test()).results).toEqual([
      { deviceId: 'mina', name: "mina's iPhone", result: 'delivered' },
      { deviceId: 'joon', name: "joon's iPhone", result: 'failed', status: 403, stage: 'apns', reason: 'BadEnvironmentKeyInToken' },
      { deviceId: 'ara', name: "ara's iPhone", result: 'failed', status: 200 },
    ]);
  });

  it('★ tries a token that is held back once, and a success lifts the hold', async () => {
    const d = daemon([answer(400, 'apns', 'BadDeviceToken'), answer(400, 'apns', 'BadDeviceToken'), answer(200, 'apns')]);
    await d.save({ relayUrl: MINE, relaySecret: SECRET });
    const push = () => d.sender.deliver({ title: 't', body: 'b' });
    expect(await push()).toMatchObject([{ result: 'refused' }]);
    expect(await push()).toEqual([{ deviceId: 'mina', result: 'waiting' }]);

    expect((await d.test()).results).toMatchObject([{ result: 'refused', reason: 'BadDeviceToken' }]);
    expect(await push()).toEqual([{ deviceId: 'mina', result: 'waiting' }]); // still held
    expect(d.sent).toHaveLength(2);

    expect((await d.test()).results).toMatchObject([{ result: 'delivered' }]);
    expect(await push()).toEqual([{ deviceId: 'mina', result: 'delivered' }]);
    expect(d.sent).toHaveLength(4);
  });

  it('asks a relay again that said its service has ended', async () => {
    const d = daemon([answer(410, 'relay', 'service-ended'), answer(200, 'apns')]);
    await d.save({ relayUrl: MINE, relaySecret: SECRET });
    expect((await d.test()).results).toMatchObject([{ result: 'ended' }]);
    expect(await d.sender.deliver({ title: 't', body: 'b' })).toEqual([{ deviceId: 'mina', result: 'ended' }]);
    expect((await d.test()).results).toMatchObject([{ result: 'delivered' }]);
    expect(d.sender.serviceEndedSince).toBeNull();
  });

  it('a busy relay is the answer, not a second try later', async () => {
    const d = daemon([answer(429, 'relay', 'rate-limited')]);
    await d.save({ relayUrl: MINE, relaySecret: SECRET });
    expect((await d.test()).results).toMatchObject([{ result: 'failed', status: 429 }]);
  });

  it('a second press joins the test under way; the next one is a new test', async () => {
    const d = daemon([answer(200, 'apns')]);
    await d.save({ relayUrl: MINE, relaySecret: SECRET });
    const go = d.hold();
    const [first, second] = [d.test(), d.test()];
    go();
    expect(await second).toBe(await first);
    expect(d.sent).toHaveLength(1);
    await d.test();
    expect(d.sent).toHaveLength(2);
  });

  it('★ after a change it is a new test, not the one still asking the old relay', async () => {
    const d = daemon([answer(401, 'relay', 'unauthorized'), answer(200, 'apns')]);
    await d.save({ relayUrl: MINE, relaySecret: 'wrong' });
    const go = d.hold();
    const first = d.test();
    await d.save({ relayUrl: MINE, relaySecret: SECRET });
    const second = d.test();
    go();
    expect((await first).results).toMatchObject([{ status: 401 }]);
    expect((await second).results).toEqual([{ deviceId: 'mina', name: "mina's iPhone", result: 'delivered' }]);
    expect(d.sent.map((s) => s.auth)).toEqual(['Bearer wrong', `Bearer ${SECRET}`]);
  });

  it('asks once: a person waits for the answer', async () => {
    const d = daemon([() => { throw new Error('no answer'); }]);
    await d.save({ relayUrl: MINE, relaySecret: SECRET });
    expect((await d.test()).results).toEqual([{ deviceId: 'mina', name: "mina's iPhone", result: 'failed', status: null }]);
    expect(d.sent).toHaveLength(1);
  });

  it('★ goes before what waits, and a full queue does not cost it its place', async () => {
    const d = daemon([answer(200, 'apns')]);
    await d.save({ relayUrl: MINE, relaySecret: SECRET });
    const go = d.hold();
    const order: string[] = [];
    const inFlight = d.sender.deliver({ title: 't', body: 'b' }).then(() => order.push('in flight'));
    const waiting = Array.from({ length: PUSH_QUEUE_CAP + 2 }, () => d.sender.deliver({ title: 't', body: 'b' }).then((r) => { if (r) order.push('waiting'); }));
    const test = d.test().then(({ results }) => order.push(`test ${results?.[0].result}`));
    go();
    await Promise.all([inFlight, test, ...waiting]);
    expect(order.slice(0, 3)).toEqual(['in flight', 'test delivered', 'waiting']);
  });

  it('is empty with no phone registered', async () => {
    const d = daemon([answer(200, 'apns')], []);
    await d.save({ relayUrl: MINE, relaySecret: SECRET });
    expect((await d.test()).results).toEqual([]);
    expect(d.sent).toHaveLength(0);
  });
});
