import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';

import { PUSH_REFUSAL_HOLD_MS, PUSH_SERVICE_ENDED_RECHECK_MS, PushRelayState } from '../PushRelayState';
import {
  PushSender,
  PUSH_QUEUE_CAP,
  type PushSenderDeps,
  type PushTarget,
} from '../PushSender';
import {
  decodePushEnvelopeFromRelay,
  openPushEnvelope,
  rawFromPublicKey,
  type PushPayload,
} from '../../../shared/push/pushEnvelope';

const RELAY = 'https://relay.example';
const SECRET = 'relay-shared-secret';

function device(deviceId: string): { target: PushTarget; privateKey: Buffer } {
  const pair = generateKeyPairSync('x25519');
  const jwk = pair.privateKey.export({ format: 'jwk' }) as { d: string };
  return {
    target: {
      deviceId,
      name: deviceId,
      push: {
        apnsToken: 'a'.repeat(64),
        publicKey: rawFromPublicKey(pair.publicKey).toString('base64'),
      },
    },
    privateKey: Buffer.from(jwk.d, 'base64url'),
  };
}

/** The relay's answer, with the stage header that says who gave it. */
function answer(status: number, stage?: 'relay' | 'apns', reason?: string): () => Response {
  return () => new Response(JSON.stringify({ ok: false, ...(reason ? { reason } : {}) }), {
    status,
    headers: stage ? { 'x-wmux-relay-stage': stage } : {},
  });
}

/** The same device after the phone registered another token. */
function withToken(target: PushTarget, apnsToken: string): PushTarget {
  return { ...target, push: { ...target.push, apnsToken } };
}

interface Harness {
  sender: PushSender;
  calls: Array<{ url: string; init: RequestInit }>;
  forgotten: string[];
  logs: string[];
  setTargets: (t: PushTarget[]) => void;
  /** Move the clock. */
  pass: (ms: number) => void;
  /** Second tries waiting for their time, run with `run`. */
  later: Array<{ ms: number; run: () => void }>;
  bodies: () => Array<Record<string, string>>;
}

const START = 1753420800000;

function makeSender(
  replies: Array<number | 'throw' | (() => Response)>,
  targets: PushTarget[],
  over: { relay?: PushSenderDeps['relay']; state?: PushRelayState; stillWanted?: (p: PushPayload) => boolean } = {},
): Harness {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const forgotten: string[] = [];
  const logs: string[] = [];
  let current = targets;
  let i = 0;
  const clock = { now: START };
  const later: Harness['later'] = [];

  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const reply = replies[Math.min(i, replies.length - 1)];
    i += 1;
    if (reply === 'throw') throw new Error('network down');
    if (typeof reply === 'function') return reply();
    // What the relay sends with Apple's yes; any other bare status has no header.
    return new Response('', { status: reply, headers: reply === 200 ? { 'x-wmux-relay-stage': 'apns' } : {} });
  }) as unknown as typeof fetch;

  const sender = new PushSender({
    relay: () => (over.relay ? over.relay() : { relayUrl: RELAY, relaySecret: SECRET }),
    targets: () => current,
    forgetPush: (id) => forgotten.push(id),
    log: (_l, m) => logs.push(m),
    now: () => clock.now,
    fetchImpl,
    sleep: async () => undefined,
    schedule: (run, ms) => later.push({ ms, run }),
    ...(over.state ? { state: over.state } : {}),
    ...(over.stillWanted ? { stillWanted: over.stillWanted } : {}),
  });

  return {
    sender, calls, forgotten, logs, later,
    setTargets: (t) => { current = t; },
    pass: (ms) => { clock.now += ms; },
    bodies: () => calls.map((c) => JSON.parse(String(c.init.body)) as Record<string, string>),
  };
}

beforeEach(() => {
  delete process.env.WMUX_PUSH;
});
afterEach(() => {
  delete process.env.WMUX_PUSH;
  vi.restoreAllMocks();
});

describe('PushSender — enablement', () => {
  it('is inert without a relay configured, rather than erroring per notification', () => {
    const h = makeSender([200], [device('d1').target], { relay: () => null });
    expect(h.sender.enabled).toBe(false);
    h.sender.notify({ title: 't', body: 'b' });
    expect(h.calls).toHaveLength(0);
  });

  it('sends no Authorization header to a relay that needs no secret', async () => {
    const h = makeSender([200], [device('d1').target], { relay: () => ({ relayUrl: RELAY }) });
    expect(h.sender.enabled).toBe(true);
    h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();
    expect(Object.keys(h.calls[0].init.headers as Record<string, string>)).toEqual(['content-type']);
  });

  it('WMUX_PUSH=0 is a kill switch', async () => {
    const h = makeSender([200], [device('d1').target]);
    process.env.WMUX_PUSH = '0';
    expect(h.sender.enabled).toBe(false);
    h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();
    expect(h.calls).toHaveLength(0);
  });
});

describe('PushSender — sealing', () => {
  it('★ forwards the device APNs stage, and omits it when the device named none', async () => {
    // The relay picks the Apple host from this. Two builds of the app on one
    // tailnet used to take turns breaking each other's push because the relay
    // had one answer for the whole deployment.
    const d = device('d1');
    const staged = {
      ...d.target,
      push: { ...d.target.push, apnsEnvironment: 'development' as const },
    };
    const h = makeSender([200, 200], [staged, device('d2').target]);
    h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();

    const bodies = h.calls.map((c) => JSON.parse(String(c.init.body)) as Record<string, unknown>);
    expect(bodies[0].apnsEnvironment).toBe('development');
    // Absent stays absent — the relay must not have a stage guessed for it here.
    expect(bodies[1]).not.toHaveProperty('apnsEnvironment');
  });

  it('★ what leaves is opaque: the relay sees no title or body', async () => {
    const d = device('d1');
    const h = makeSender([200], [d.target]);
    h.sender.notify({ title: 'Approval needed', body: 'rm -rf ./build', approvalId: 'ap_1' });
    await h.sender.flush();

    expect(h.calls).toHaveLength(1);
    const sent = JSON.parse(String(h.calls[0].init.body)) as Record<string, string>;
    const raw = JSON.stringify(sent);
    expect(raw).not.toContain('Approval needed');
    expect(raw).not.toContain('rm -rf');
    expect(raw).not.toContain('ap_1');

    // …and only the intended phone can read it back.
    const env = decodePushEnvelopeFromRelay(sent.ciphertext);
    expect(env).not.toBeNull();
    expect(
      openPushEnvelope({
        devicePrivateKey: d.privateKey,
        deviceId: 'd1',
        envelope: env,
        now: 1753420800000,
      }),
    ).toEqual({ title: 'Approval needed', body: 'rm -rf ./build', approvalId: 'ap_1' });
  });

  it('seals separately per device, and one bad key does not stop the others', async () => {
    const good = device('good');
    const bad: PushTarget = {
      deviceId: 'bad',
      name: 'bad',
      push: { apnsToken: 'b'.repeat(64), publicKey: Buffer.alloc(32).toString('base64') },
    };
    const h = makeSender([200], [bad, good.target]);
    h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();

    // The all-zero key cannot be sealed to; the healthy device still got one.
    expect(h.calls).toHaveLength(1);
    expect(h.logs.some((l) => l.includes('could not seal for bad'))).toBe(true);
    // The failure names the device and never the payload.
    expect(h.logs.join('\n')).not.toContain('title');
  });

  it('sends the pinned host, a bearer secret, and refuses to follow redirects', async () => {
    const h = makeSender([200], [device('d1').target]);
    h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();

    expect(h.calls[0].url).toBe(`${RELAY}/push`);
    const headers = h.calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${SECRET}`);
    // A redirect off the pinned host would carry the bearer secret with it.
    expect(h.calls[0].init.redirect).toBe('manual');
  });
});

describe('PushSender — capability gate', () => {
  it('★ a push that requires a capability reaches only devices that registered it', async () => {
    const capable = device('capable');
    capable.target.push.capabilities = ['botApprovalPush'];
    const old = device('old');
    const other = device('other');
    other.target.push.capabilities = ['somethingElse'];
    const h = makeSender([200], [capable.target, old.target, other.target]);

    h.sender.notify({ title: 't', body: 'b' }, { collapseId: 'bot-apr-x', requires: 'botApprovalPush' });
    await h.sender.flush();
    const tokens = h.calls.map((c) => JSON.parse(String(c.init.body)) as { ciphertext: string });
    expect(tokens).toHaveLength(1);
    expect(decodePushEnvelopeFromRelay(tokens[0].ciphertext)?.deviceId).toBe('capable');

    // Without `requires`, every device hears it, as before.
    h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();
    expect(h.calls).toHaveLength(4);
  });

  it('★ a device list narrows it to those devices, and an empty one reaches nobody', async () => {
    const a = device('a');
    const b = device('b');
    a.target.push.capabilities = ['browserHelpPush'];
    b.target.push.capabilities = ['browserHelpPush'];
    const h = makeSender([200], [a.target, b.target]);
    h.sender.notify({ title: 't', body: 'b' }, { requires: 'browserHelpPush', deviceIds: ['b', 'gone'] });
    await h.sender.flush();
    const sent = h.calls.map((c) => decodePushEnvelopeFromRelay((JSON.parse(String(c.init.body)) as { ciphertext: string }).ciphertext)?.deviceId);
    expect(sent).toEqual(['b']);
    h.sender.notify({ title: 't', body: 'b' }, { requires: 'browserHelpPush', deviceIds: [] });
    await h.sender.flush();
    expect(h.calls).toHaveLength(1);
  });
});

describe('PushSender — failure handling', () => {
  it('retries once on a transport failure', async () => {
    const h = makeSender(['throw', 200], [device('d1').target]);
    h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();
    expect(h.calls).toHaveLength(2);
  });

  it('retries once on a 5xx, and only once', async () => {
    const h = makeSender([500, 500], [device('d1').target]);
    h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();
    expect(h.calls).toHaveLength(2);
  });

  it('★ does not retry a 4xx', async () => {
    // A refused secret or a rejected token does not get better by being sent
    // again, and hammering the relay with it is what its rate limit exists for.
    const h = makeSender([401], [device('d1').target]);
    h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();
    expect(h.calls).toHaveLength(1);
  });

  it('★ prunes a token Apple reported dead', async () => {
    const h = makeSender([answer(410, 'apns', 'Unregistered')], [device('d1').target]);
    h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();
    expect(h.forgotten).toEqual(['d1']);
    // 410 is a verdict, not a transport failure — no retry.
    expect(h.calls).toHaveLength(1);
  });

  it('★ keeps the phone on a 410 that did not come from Apple', async () => {
    for (const reply of [answer(410, 'relay', 'gone'), answer(410), 410]) {
      const h = makeSender([reply], [device('d1').target]);
      h.sender.notify({ title: 't', body: 'b' });
      await h.sender.flush();
      expect(h.forgotten).toEqual([]);
      expect(h.logs.some((l) => l.includes('relay answered 410'))).toBe(true);
    }
  });

  it('★ keeps the phone when it registered a new token while the 410 was on its way', async () => {
    const d1 = device('d1').target;
    const h: Harness = makeSender([
      () => {
        h.setTargets([withToken(d1, 'c'.repeat(64))]);
        return answer(410, 'apns', 'Unregistered')();
      },
      200,
    ], [d1]);
    expect(await h.sender.deliver({ title: 't', body: 'b' })).toMatchObject([{ result: 'failed', status: 410 }]);
    expect(h.forgotten).toEqual([]);
    expect(await h.sender.deliver({ title: 't', body: 'b' })).toEqual([{ deviceId: 'd1', result: 'delivered' }]);
  });

  it('a throwing send does not wedge the queue', async () => {
    const h = makeSender(['throw', 'throw', 200], [device('d1').target]);
    h.sender.notify({ title: 'first', body: 'b' });
    h.sender.notify({ title: 'second', body: 'b' });
    await h.sender.flush();
    // Both notifications were attempted despite the first failing outright.
    expect(h.calls.length).toBeGreaterThanOrEqual(3);
  });
});

describe('PushSender — a broken pipeline is visible', () => {
  it('★ reports a terminal failure instead of swallowing it', async () => {
    // Handling only 200 and 410 left a misconfigured relay secret completely
    // silent — the only symptom would be a user noticing notifications that
    // never arrive, which is the least debuggable signal there is.
    const h = makeSender([401], [device('d1').target]);
    h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();

    expect(h.logs.some((l) => l.includes('relay answered 401'))).toBe(true);
    expect(h.logs.some((l) => l.includes('1/1 notification(s) were not delivered'))).toBe(true);
    // Never the payload.
    expect(h.logs.join(String.fromCharCode(10))).not.toContain('title');
  });

  it('names the reason and stage the relay gave, never the device token', async () => {
    const h = makeSender([
      () => new Response(JSON.stringify({ ok: false, apnsStatus: 400, reason: 'BadDeviceToken' }), {
        status: 400,
        headers: { 'x-wmux-relay-stage': 'apns' },
      }),
    ], [device('d1').target]);
    h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();
    expect(h.logs).toContain('[push] relay answered 400 (apns: BadDeviceToken) for d1');
    expect(h.logs.join(String.fromCharCode(10))).not.toContain('a'.repeat(64));
  });

  it('reports a relay that never answers', async () => {
    const h = makeSender(['throw'], [device('d1').target]);
    h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();
    expect(h.logs.some((l) => l.includes('no response from the relay'))).toBe(true);
  });

  it('logs a steady outage once, not once per notification', async () => {
    const h = makeSender([500], [device('d1').target]);
    for (let i = 0; i < 4; i++) h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();
    // The per-status line appears once; the per-send summary still counts each.
    expect(h.logs.filter((l) => l.includes('relay answered 500'))).toHaveLength(1);
    expect(h.logs.filter((l) => l.includes('were not delivered')).length).toBeGreaterThan(1);
  });

  it('says so when the relay recovers', async () => {
    const h = makeSender([500, 500, 200], [device('d1').target]);
    h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();
    h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();
    expect(h.logs.some((l) => l.includes('relay is answering again'))).toBe(true);
  });
});

describe('PushSender — a token Apple refuses', () => {
  const send = async (h: Harness): Promise<number> => {
    h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();
    return h.calls.length;
  };
  const refusal = answer(400, 'apns', 'BadDeviceToken');

  it('★ gets one more try after a day, and waits again when refused again', async () => {
    for (const reason of ['BadDeviceToken', 'DeviceTokenNotForTopic']) {
      const h = makeSender([answer(400, 'apns', reason)], [device('d1').target]);
      expect(await send(h)).toBe(1);
      h.pass(PUSH_REFUSAL_HOLD_MS - 1);
      expect(await send(h)).toBe(1);
      // The registration stays: only the phone can replace it.
      expect(h.forgotten).toEqual([]);
      h.pass(1);
      expect(await send(h)).toBe(2);
      expect(await send(h)).toBe(2);
    }
  });

  it('★ registering the same token again does not lift it', async () => {
    const d1 = device('d1').target;
    const h = makeSender([refusal, 200], [d1]);
    await send(h);
    h.setTargets([{ ...d1, push: { ...d1.push, publicKey: device('d1').target.push.publicKey } }]);
    expect(await send(h)).toBe(1);
  });

  it('another token or another stage is tried at once', async () => {
    const d1 = device('d1').target;
    const h = makeSender([refusal, 200], [d1]);
    await send(h);
    h.setTargets([withToken(d1, 'c'.repeat(64))]);
    expect(await send(h)).toBe(2);
    h.setTargets([{ ...d1, push: { ...d1.push, apnsEnvironment: 'production' } }]);
    expect(await send(h)).toBe(3);
    h.setTargets([d1]);
    expect(await send(h)).toBe(3);
  });

  it('a push accepted after a day clears it', async () => {
    const h = makeSender([refusal, 200], [device('d1').target]);
    await send(h);
    h.pass(PUSH_REFUSAL_HOLD_MS);
    expect(await send(h)).toBe(2);
    expect(await send(h)).toBe(3);
  });

  it('another relay does not inherit it', async () => {
    const d1 = device('d1').target;
    const state = new PushRelayState({ now: () => START });
    await send(makeSender([refusal], [d1], { state }));
    expect(await send(makeSender([200], [d1], { state }))).toBe(0);
    expect(await send(makeSender([200], [d1], { state, relay: () => ({ relayUrl: 'https://other.example', relaySecret: SECRET }) }))).toBe(1);
  });

  it('does not hold the other phones', async () => {
    const d1 = device('d1').target;
    const d2 = withToken(device('d2').target, 'b'.repeat(64));
    const h = makeSender([answer(400, 'apns', 'BadDeviceToken'), 200], [d1, d2]);
    await send(h);
    await send(h);
    const tokens = h.calls.map((c) => (JSON.parse(String(c.init.body)) as { apnsDeviceToken: string }).apnsDeviceToken[0]);
    expect(tokens).toEqual(['a', 'b', 'b']);
  });

  it('★ any other refusal is not about the phone, and the next notification is sent', async () => {
    for (const reply of [
      answer(400, 'relay', 'bad-device-token'),
      answer(400, 'relay', 'BadDeviceToken'),
      answer(400, undefined, 'BadDeviceToken'),
      answer(400, 'apns', 'BadCollapseId'),
      answer(403, 'apns', 'InvalidProviderToken'),
      answer(429, 'apns', 'TooManyRequests'),
      answer(400, 'apns'),
      401,
      500,
      'throw' as const,
    ]) {
      const h = makeSender([reply], [device('d1').target]);
      const first = await send(h);
      expect(await send(h)).toBe(first * 2);
    }
  });

  it('says once that it waits for the phone, never the token', async () => {
    const h = makeSender([refusal], [device('d1').target]);
    await send(h);
    await send(h);
    expect(h.logs.filter((l) => l.includes('Apple refused the token of d1'))).toHaveLength(1);
    expect(h.logs.join('\n')).not.toContain('a'.repeat(64));
  });
});

describe('PushSender — the result of a send', () => {
  const payload = { title: 't', body: 'b' };

  it('★ says what became of it for each device', async () => {
    const unsealable: PushTarget = {
      deviceId: 'unsealable',
      name: 'unsealable',
      push: { apnsToken: 'b'.repeat(64), publicKey: Buffer.alloc(32).toString('base64') },
    };
    const names = ['ok', 'gone', 'refused', 'limited'];
    const h = makeSender([
      200,
      answer(410, 'apns', 'Unregistered'),
      answer(400, 'apns', 'BadDeviceToken'),
      answer(429, 'relay', 'rate-limited'),
    ], [...names.map((n, i) => withToken(device(n).target, String(i).repeat(64))), unsealable]);

    expect(await h.sender.deliver(payload)).toEqual([
      { deviceId: 'ok', result: 'delivered' },
      { deviceId: 'gone', result: 'forgotten', status: 410, stage: 'apns', reason: 'Unregistered' },
      { deviceId: 'refused', result: 'refused', status: 400, stage: 'apns', reason: 'BadDeviceToken' },
      { deviceId: 'limited', result: 'failed', status: 429, stage: 'relay', reason: 'rate-limited', retrying: true },
      { deviceId: 'unsealable', result: 'unsealable' },
    ]);
  });

  it('a phone whose token was refused reads as waiting, and nothing is sent', async () => {
    const h = makeSender([answer(400, 'apns', 'BadDeviceToken')], [device('d1').target]);
    await h.sender.deliver(payload);
    expect(await h.sender.deliver(payload)).toEqual([{ deviceId: 'd1', result: 'waiting' }]);
    expect(h.calls).toHaveLength(1);
  });

  it('a relay that never answered has no status', async () => {
    const h = makeSender(['throw'], [device('d1').target]);
    expect(await h.sender.deliver(payload)).toEqual([{ deviceId: 'd1', result: 'failed', status: null }]);
  });

  it('narrows like notify does, and is empty when nobody is registered', async () => {
    const h = makeSender([200], [device('d1').target, device('d2').target]);
    expect(await h.sender.deliver(payload, { deviceIds: ['d2'] })).toEqual([{ deviceId: 'd2', result: 'delivered' }]);
    h.setTargets([]);
    expect(await h.sender.deliver(payload)).toEqual([]);
  });

  it('is null when push is off', async () => {
    const h = makeSender([200], [device('d1').target], { relay: () => null });
    expect(await h.sender.deliver(payload)).toBeNull();
  });

  it('★ settles with null when a full queue drops it', async () => {
    const h = makeSender([200], [device('d1').target]);
    h.sender.notify(payload); // in flight, so the rest wait
    const oldest = h.sender.deliver(payload);
    for (let i = 0; i < PUSH_QUEUE_CAP; i++) h.sender.notify(payload);
    const yielding = h.sender.deliver(payload, { yields: true }); // refused: the queue is full
    expect(await oldest).toBeNull();
    expect(await yielding).toBeNull();
    await h.sender.flush();
  });

  it('settles with null, and the queue goes on, when the send itself throws', async () => {
    const h = makeSender([200], [device('d1').target]);
    const broken = new PushSender({
      relay: () => ({ relayUrl: RELAY, relaySecret: SECRET }),
      targets: () => { throw new Error('roster unreadable'); },
      forgetPush: () => undefined,
      log: (_l, m) => h.logs.push(m),
    });
    expect(await broken.deliver(payload)).toBeNull();
    await broken.flush();
    expect(h.logs).toContain('[push] send failed: roster unreadable');
  });
});

describe('PushSender — a busy relay', () => {
  const payload = { title: 't', body: 'b' };
  const limited = (retryAfter?: string) => () => new Response(JSON.stringify({ ok: false, reason: 'rate-limited' }), {
    status: 429,
    headers: { 'x-wmux-relay-stage': 'relay', ...(retryAfter ? { 'retry-after': retryAfter } : {}) },
  });
  const runLater = async (h: Harness): Promise<void> => {
    for (const { ms, run } of h.later.splice(0)) {
      h.pass(ms);
      run();
    }
    await h.sender.flush();
  };

  it('★ tries once more after the time the relay names, and only once', async () => {
    const h = makeSender([limited('90')], [device('d1').target]);
    await h.sender.deliver(payload);
    expect(h.later.map((l) => l.ms)).toEqual([90_000]);
    await runLater(h);
    expect(h.calls).toHaveLength(2);
    expect(h.later).toEqual([]);
  });

  it('waits a minute when it names none, and not at all past the life of an envelope', async () => {
    const named = makeSender([limited()], [device('d1').target]);
    await named.sender.deliver(payload);
    expect(named.later.map((l) => l.ms)).toEqual([60_000]);

    const long = makeSender([limited('600')], [device('d1').target]);
    expect(await long.sender.deliver(payload)).toEqual([
      { deviceId: 'd1', result: 'failed', status: 429, stage: 'relay', reason: 'rate-limited' },
    ]);
    expect(long.later).toEqual([]);
  });

  it('the second try goes to the phones that missed it, all of them', async () => {
    const h = makeSender([200, limited(), limited(), 200], [device('a').target, device('b').target, device('c').target]);
    await h.sender.deliver(payload, { collapseId: 'ap-1' });
    await runLater(h);
    const to = h.bodies().map((b) => decodePushEnvelopeFromRelay(b.ciphertext)?.deviceId);
    expect(to).toEqual(['a', 'b', 'c', 'b', 'c']);
    // Sealed again, so the phone does not read it as stale.
    expect(decodePushEnvelopeFromRelay(h.bodies()[3].ciphertext)?.ts).toBe(START + 60_000);
  });

  it('★ is given up when a later push has the same label', async () => {
    for (const late of [false, true]) {
      const h = makeSender([limited(), 200], [device('d1').target]);
      const first = h.sender.deliver(payload, { collapseId: 'ap-1' });
      // Queued behind the first before it was refused, or after.
      if (!late) h.sender.notify({ title: 'Approval resolved', body: 'b' }, { collapseId: 'ap-1' });
      await first;
      if (late) h.sender.notify({ title: 'Approval resolved', body: 'b' }, { collapseId: 'ap-1' });
      await h.sender.flush();
      expect(h.calls).toHaveLength(2);
      await runLater(h);
      expect(h.calls).toHaveLength(2);
    }
  });

  it('★ stays when the later push did not reach that phone', async () => {
    const h = makeSender([limited(), 'throw', 'throw', 200], [device('d1').target]);
    await h.sender.deliver(payload, { collapseId: 'ap-1' });
    await h.sender.deliver(payload, { collapseId: 'ap-1' });
    await runLater(h);
    expect(h.calls).toHaveLength(4);
  });

  it('a later push to another phone does not take it from this one', async () => {
    const h = makeSender([limited(), 200], [device('a').target, device('b').target]);
    await h.sender.deliver(payload, { collapseId: 'ap-1', deviceIds: ['a'] });
    await h.sender.deliver(payload, { collapseId: 'ap-1', deviceIds: ['b'] });
    await runLater(h);
    expect(h.calls).toHaveLength(3);
  });

  it('★ is given up when its time comes too late, or nobody waits any more', async () => {
    const slept = makeSender([limited(), 200], [device('d1').target]);
    await slept.sender.deliver(payload);
    slept.pass(8 * 3_600_000);
    await runLater(slept);
    expect(slept.calls).toHaveLength(1);

    let wanted = true;
    const answered = makeSender([limited(), 200], [device('d1').target], { stillWanted: () => wanted });
    await answered.sender.deliver(payload);
    wanted = false;
    await runLater(answered);
    expect(answered.calls).toHaveLength(1);
  });

  it('never takes the place of a waiting notification', async () => {
    const h = makeSender([limited(), 200], [device('d1').target]);
    await h.sender.deliver(payload);
    await h.sender.flush();
    // One in flight, and a full queue behind it.
    for (let n = 0; n <= PUSH_QUEUE_CAP; n++) h.sender.notify(payload);
    await runLater(h);
    expect(h.calls).toHaveLength(1 + 1 + PUSH_QUEUE_CAP);
    expect(h.logs.some((l) => l.includes('queue full'))).toBe(false);
  });

  it('a 429 from Apple, or from something before the relay, is not tried again', async () => {
    for (const reply of [answer(429, 'apns', 'TooManyRequests'), 429]) {
      const h = makeSender([reply], [device('d1').target]);
      await h.sender.deliver(payload);
      expect(h.later).toEqual([]);
    }
  });
});

describe('PushSender — a 200 that is not Apple\'s', () => {
  it('★ is not a delivery, and changes nothing that is known', async () => {
    const state = new PushRelayState({ now: () => START });
    const d1 = device('d1').target;
    const page = () => new Response('<html>hello</html>', { status: 200 });
    const h = makeSender([page], [d1], { state });
    expect(await h.sender.deliver({ title: 't', body: 'b' })).toEqual([{ deviceId: 'd1', result: 'failed', status: 200 }]);
    expect(h.logs.some((l) => l.includes('relay answered 200'))).toBe(true);
    state.noteServiceEnded(RELAY);
    expect(state.serviceEndedSince(RELAY)).toBe(START);
  });
});

describe('PushSender — receipts', () => {
  const payload = { title: 't', body: 'b' };
  const accepted = (receipt?: unknown) => () => new Response(JSON.stringify({ ok: true, apnsStatus: 200, receipt }), {
    status: 200,
    headers: { 'x-wmux-relay-stage': 'apns' },
  });
  const R1 = `v1.1801526400.${'x'.repeat(43)}`;
  const R2 = `v1.1801526401.${'y'.repeat(43)}`;

  it('★ goes along with the next push to that token, and the newest one wins', async () => {
    const h = makeSender([accepted(R1), accepted(), accepted(R2), accepted()], [device('d1').target]);
    for (let n = 0; n < 4; n++) await h.sender.deliver(payload);
    expect(h.bodies().map((b) => b.receipt)).toEqual([undefined, R1, R1, R2]);
  });

  it('★ is never used for another token, stage or relay', async () => {
    const d1 = device('d1').target;
    const state = new PushRelayState({ now: () => START });
    const h = makeSender([accepted(R1), accepted()], [d1], { state });
    await h.sender.deliver(payload);
    h.setTargets([withToken(d1, 'c'.repeat(64))]);
    await h.sender.deliver(payload);
    h.setTargets([{ ...d1, push: { ...d1.push, apnsEnvironment: 'production' } }]);
    await h.sender.deliver(payload);
    expect(h.bodies().every((b) => !('receipt' in b))).toBe(true);

    const other = makeSender([accepted()], [d1], { state, relay: () => ({ relayUrl: 'https://other.example', relaySecret: SECRET }) });
    await other.sender.deliver(payload);
    expect(other.bodies()[0]).not.toHaveProperty('receipt');
  });

  it('ignores one of the wrong shape, and one that came with a refusal', async () => {
    for (const first of [accepted('has space in it here'), accepted(42), accepted('short'), accepted('x'.repeat(257)),
      () => new Response(JSON.stringify({ ok: false, reason: 'BadCollapseId', receipt: R1 }), { status: 400, headers: { 'x-wmux-relay-stage': 'apns' } })]) {
      const h = makeSender([first, accepted()], [device('d1').target]);
      await h.sender.deliver(payload);
      await h.sender.deliver(payload);
      expect(h.bodies()[1]).not.toHaveProperty('receipt');
    }
  });
});

describe('PushSender — the relay says its service has ended', () => {
  const payload = { title: 't', body: 'b' };
  const ended = answer(403, 'relay', 'service-ended');

  it('★ stops for every phone, asks once a day, and says since when', async () => {
    const h = makeSender([ended], [device('d1').target, withToken(device('d2').target, 'b'.repeat(64))]);
    expect(h.sender.serviceEndedSince).toBeNull();
    expect(await h.sender.deliver(payload)).toEqual([
      { deviceId: 'd1', result: 'ended', status: 403, stage: 'relay', reason: 'service-ended' },
      { deviceId: 'd2', result: 'ended' },
    ]);
    expect(h.sender.serviceEndedSince).toBe(START);
    h.pass(PUSH_SERVICE_ENDED_RECHECK_MS - 1);
    await h.sender.deliver(payload);
    expect(h.calls).toHaveLength(1);
    h.pass(1);
    await h.sender.deliver(payload);
    expect(h.calls).toHaveLength(2);
    expect(h.sender.serviceEndedSince).toBe(START);
    expect(h.forgotten).toEqual([]);
    expect(h.logs.filter((l) => l.includes('service has ended'))).toHaveLength(1);
  });

  it('starts again with any other answer of the relay', async () => {
    for (const reply of [200, answer(429, 'relay', 'rate-limited'), answer(400, 'apns', 'BadDeviceToken')]) {
      const h = makeSender([ended, reply], [device('d1').target]);
      await h.sender.deliver(payload);
      h.pass(PUSH_SERVICE_ENDED_RECHECK_MS);
      await h.sender.deliver(payload);
      expect(h.sender.serviceEndedSince).toBeNull();
    }
  });

  it('a relay that is gone, or a page in its place, is asked once a day too', async () => {
    for (const reply of ['throw' as const, 404, () => new Response('<html>for sale</html>', { status: 200 })]) {
      const h = makeSender([ended, reply], [device('d1').target]);
      await h.sender.deliver(payload);
      h.pass(PUSH_SERVICE_ENDED_RECHECK_MS);
      await h.sender.deliver(payload);
      const asked = h.calls.length;
      await h.sender.deliver(payload);
      expect(h.calls).toHaveLength(asked);
      expect(h.sender.serviceEndedSince).toBe(START);
    }
  });

  it('only the relay itself can say so', async () => {
    for (const stage of ['apns' as const, undefined]) {
      const h = makeSender([answer(403, stage, 'service-ended')], [device('d1').target]);
      await h.sender.deliver(payload);
      expect(h.sender.serviceEndedSince).toBeNull();
    }
  });
});

describe('PushSender — queue', () => {
  it('★ a send queued the moment the one before it settles goes out', async () => {
    const h = makeSender([200], [device('d1').target]);
    const once = async () => h.sender.deliver({ title: 't', body: 'b' });
    await once();
    expect(await h.sender.deliver({ title: 't', body: 'b' })).toEqual([{ deviceId: 'd1', result: 'delivered' }]);
    expect(h.calls).toHaveLength(2);
  });

  it('★ drops OLDEST past the cap, because the newest is the one still worth answering', async () => {
    const h = makeSender([200], [device('d1').target]);
    // Nothing drains while we enqueue synchronously.
    for (let i = 0; i < PUSH_QUEUE_CAP + 5; i++) {
      h.sender.notify({ title: `n${i}`, body: 'b' });
    }
    await h.sender.flush();
    expect(h.calls.length).toBeLessThanOrEqual(PUSH_QUEUE_CAP + 1);
    expect(h.logs.some((l) => l.includes('queue full'))).toBe(true);
  });

  it('re-reads the target list per send, so a revoke lands immediately', async () => {
    const h = makeSender([200], [device('d1').target]);
    h.sender.notify({ title: 't', body: 'b' });
    await h.sender.flush();
    expect(h.calls).toHaveLength(1);

    h.setTargets([]);
    h.sender.notify({ title: 't2', body: 'b' });
    await h.sender.flush();
    // No target, no request — the roster is the authority, not a cached copy.
    expect(h.calls).toHaveLength(1);
  });
});
