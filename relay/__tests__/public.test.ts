import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import worker, { resetRelayStateForTests, type RelayEnv } from '../src/index';
import { BAD_TOKENS_PER_ADDRESS, BAD_TOKEN_WINDOW_MS, BadTokenPause, PAUSE_MS, senderOf, type RateLimiter } from '../src/limits';
import { RECEIPT_RENEW_SECONDS, RECEIPT_TTL_SECONDS, signReceipt } from '../src/receipt';

const RECEIPT_SECRET = 'receipt-secret-for-tests-0123456789ab';
const CIPHERTEXT = Buffer.from('SEALED-ENVELOPE-DO-NOT-LOG').toString('base64');
const START = 1_800_000_000_000;
const token = (n: number): string => n.toString(16).padStart(64, '0');

let apns: Pick<RelayEnv, 'APNS_KEY_P8' | 'APNS_KEY_ID' | 'APNS_TEAM_ID' | 'APNS_TOPIC'>;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const der = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
  apns = {
    APNS_KEY_P8: `-----BEGIN PRIVATE KEY-----\n${der}\n-----END PRIVATE KEY-----\n`,
    APNS_KEY_ID: 'ABCD123456',
    APNS_TEAM_ID: 'TEAM123456',
    APNS_TOPIC: 'com.wmux.app',
  };
});

/** Counts like Cloudflare's: a refused call does not add to the count. */
function limiter(limit: number): RateLimiter & { keys: Map<string, number> } {
  const keys = new Map<string, number>();
  return {
    keys,
    limit: async ({ key }) => {
      const used = keys.get(key) ?? 0;
      if (used >= limit) return { success: false };
      keys.set(key, used + 1);
      return { success: true };
    },
  };
}

function publicEnv(over: Partial<RelayEnv> = {}): RelayEnv {
  return {
    ...apns,
    RELAY_ACCESS: 'public',
    RELAY_RECEIPT_SECRET: RECEIPT_SECRET,
    TOKEN_LIMIT: limiter(30),
    ADDRESS_LIMIT: limiter(20),
    NETWORK_LIMIT: limiter(60),
    TOTAL_LIMIT: limiter(600),
    ...over,
  };
}

/** What Apple answers, per token; counts what reached it. */
function stubApns(reply: (deviceToken: string) => { status: number; reason?: string } = () => ({ status: 200 })): string[] {
  const reached: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const deviceToken = String(url).split('/').pop() ?? '';
    reached.push(deviceToken);
    const { status, reason } = reply(deviceToken);
    return new Response(reason ? JSON.stringify({ reason }) : '', { status });
  }));
  return reached;
}
const badToken = () => ({ status: 400, reason: 'BadDeviceToken' });

interface Answer {
  status: number;
  stage: string | null;
  retryAfter: string | null;
  body: { ok: boolean; reason?: string; receipt?: string };
}

async function send(
  env: RelayEnv,
  over: Record<string, unknown> = {},
  opts: { ip?: string; route?: string; headers?: Record<string, string> } = {},
): Promise<Answer> {
  const res = await worker.fetch(
    new Request(`https://relay.example${opts.route ?? '/push'}`, {
      method: 'POST',
      headers: { 'cf-connecting-ip': opts.ip ?? '203.0.113.7', ...opts.headers },
      body: JSON.stringify({ apnsDeviceToken: token(1), ciphertext: CIPHERTEXT, ...over }),
    }),
    env,
  );
  return {
    status: res.status,
    stage: res.headers.get('x-wmux-relay-stage'),
    retryAfter: res.headers.get('retry-after'),
    body: await res.json() as Answer['body'],
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  resetRelayStateForTests();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('who may send', () => {
  it('★ the default configuration is private, and only [env.public] is public', () => {
    const text = fs.readFileSync(path.join(__dirname, '..', 'wrangler.toml'), 'utf8')
      .split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
    const [, ...rest] = text.split('[env.public]');
    expect(rest).toHaveLength(1);
    expect(text.split('[env.public]')[0]).not.toMatch(/RELAY_ACCESS|ratelimits/);
    expect(rest[0]).toContain('RELAY_ACCESS = "public"');
    for (const name of ['TOKEN_LIMIT', 'ADDRESS_LIMIT', 'NETWORK_LIMIT', 'TOTAL_LIMIT']) expect(rest[0]).toContain(`name = "${name}"`);
    // Every variant turns Cloudflare's request log off.
    expect(text.match(/invocation_logs = false/g)).toHaveLength(3);
  });

  it('serves without a secret when public', async () => {
    const reached = stubApns();
    expect(await send(publicEnv())).toMatchObject({ status: 200, stage: 'apns', body: { ok: true } });
    expect(reached).toEqual([token(1)]);
  });

  it('★ refuses to serve publicly with a shared secret set, or with anything missing', async () => {
    const reached = stubApns();
    for (const over of [
      { RELAY_SHARED_SECRET: 'mine' },
      { RELAY_RECEIPT_SECRET: undefined },
      { RELAY_RECEIPT_SECRET: 'short' },
      { TOKEN_LIMIT: undefined },
      { ADDRESS_LIMIT: undefined },
      { NETWORK_LIMIT: undefined },
      { TOTAL_LIMIT: undefined },
      { APNS_KEY_ID: '' },
      { APNS_ENV: 'sandbox' },
      { RELAY_ACCESS: 'Public' },
      { RELAY_ACCESS: 'open' },
    ]) {
      const res = await send(publicEnv(over), {}, { headers: { authorization: 'Bearer mine' } });
      expect(res).toMatchObject({ status: 500, stage: 'relay', body: { ok: false, reason: 'relay-misconfigured' } });
    }
    expect(reached).toEqual([]);
  });

  it('a private relay gives no receipt and applies no limit', async () => {
    stubApns();
    const env: RelayEnv = { ...apns, RELAY_SHARED_SECRET: 's', RELAY_RECEIPT_SECRET: RECEIPT_SECRET, ADDRESS_LIMIT: limiter(0) };
    const res = await send(env, {}, { headers: { authorization: 'Bearer s' } });
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('receipt');
  });

  it('offers sealed production pushes only', async () => {
    const reached = stubApns();
    expect(await send(publicEnv(), {}, { route: '/live' })).toMatchObject({ status: 403, stage: 'relay', body: { reason: 'live-not-offered' } });
    expect(await send(publicEnv(), { apnsEnvironment: 'development' })).toMatchObject({ status: 400, stage: 'relay', body: { reason: 'stage-not-offered' } });
    expect(reached).toEqual([]);
    expect((await send(publicEnv(), { apnsEnvironment: 'production' })).status).toBe(200);
  });

  it('★ an ended relay says so on both routes, without any key, and never as a 410', async () => {
    const reached = stubApns();
    for (const route of ['/push', '/live']) {
      expect(await send({ RELAY_ACCESS: 'ended' } as RelayEnv, {}, { route })).toEqual({
        status: 403, stage: 'relay', retryAfter: null, body: { ok: false, reason: 'service-ended' },
      });
    }
    expect(reached).toEqual([]);
  });
});

describe('limits', () => {
  it('refuses a sender past its allowance before Apple hears of it', async () => {
    const reached = stubApns();
    const env = publicEnv({ ADDRESS_LIMIT: limiter(2) });
    await send(env, { apnsDeviceToken: token(1) });
    await send(env, { apnsDeviceToken: token(2) });
    expect(await send(env, { apnsDeviceToken: token(3) })).toMatchObject({
      status: 429, stage: 'relay', retryAfter: '60', body: { ok: false, reason: 'rate-limited' },
    });
    expect(await send(env, { apnsDeviceToken: token(3) }, { ip: '203.0.113.8' })).toMatchObject({ status: 200 });
    expect(reached).toHaveLength(3);
  });

  it('one device token has its own limit, whoever sends, and its key is not the token', async () => {
    stubApns();
    const tokenLimit = limiter(1);
    const env = publicEnv({ TOKEN_LIMIT: tokenLimit });
    await send(env, { apnsDeviceToken: 'AB'.repeat(32) }, { ip: '203.0.113.1' });
    expect(await send(env, { apnsDeviceToken: 'ab'.repeat(32) }, { ip: '203.0.113.2' })).toMatchObject({ status: 429 });
    expect([...tokenLimit.keys.keys()].join()).not.toMatch(/(ab){32}/i);
  });

  it('★ many /64 with tokens Apple refuses stop at the cap', async () => {
    const reached = stubApns(badToken);
    // One /48: its own limit, and a pause, hold it well below that limit.
    const env = publicEnv();
    for (let n = 0; n < 200; n++) await send(env, { apnsDeviceToken: token(n) }, { ip: `2001:db8:1:${n.toString(16)}::1` });
    expect(reached).toHaveLength(15);

    // Many /48s: the total.
    reached.length = 0;
    resetRelayStateForTests();
    const spread = publicEnv({ TOTAL_LIMIT: limiter(40) });
    for (let n = 0; n < 200; n++) await send(spread, { apnsDeviceToken: token(n) }, { ip: `2001:db8:${n.toString(16)}::1` });
    expect(reached).toHaveLength(40);
  });

  it('pauses a sender whose tokens Apple keeps refusing, for ten minutes', async () => {
    const reached = stubApns((t) => (t === token(99) ? { status: 200 } : badToken()));
    const env = publicEnv();
    for (let n = 0; n < BAD_TOKENS_PER_ADDRESS; n++) await send(env, { apnsDeviceToken: token(n) });
    expect(await send(env, { apnsDeviceToken: token(99) })).toMatchObject({
      status: 429, stage: 'relay', retryAfter: '600', body: { ok: false, reason: 'paused' },
    });
    expect((await send(env, { apnsDeviceToken: token(99) }, { ip: '203.0.113.8' })).status).toBe(200);
    vi.setSystemTime(START + PAUSE_MS);
    expect((await send(env, { apnsDeviceToken: token(99) })).status).toBe(200);
    expect(reached).toHaveLength(BAD_TOKENS_PER_ADDRESS + 2);
  });

  it('a 410, or a fault of the request, does not count toward a pause', async () => {
    for (const reply of [{ status: 410, reason: 'Unregistered' }, { status: 400, reason: 'BadCollapseId' }, { status: 403, reason: 'InvalidProviderToken' }]) {
      resetRelayStateForTests();
      const reached = stubApns(() => reply);
      const env = publicEnv();
      for (let n = 0; n < 10; n++) expect((await send(env, { apnsDeviceToken: token(n) })).status).toBe(reply.status);
      expect(reached.length).toBeGreaterThanOrEqual(10);
    }
  });

  it('a limiter that fails refuses a new sender and lets a known one through', async () => {
    stubApns();
    const broken: RateLimiter = { limit: async () => { throw new Error('down'); } };
    const env = publicEnv({ TOKEN_LIMIT: broken, ADDRESS_LIMIT: broken, TOTAL_LIMIT: broken });
    expect((await send(env)).status).toBe(429);
    expect((await send(env, { receipt: await signReceipt(RECEIPT_SECRET, token(1), START) })).status).toBe(200);
  });
});

describe('BadTokenPause', () => {
  const a = senderOf('203.0.113.7');

  it('a refusal that comes in after the window does not end a running pause', () => {
    const pause = new BadTokenPause();
    for (let n = 1; n < BAD_TOKENS_PER_ADDRESS; n++) pause.note(a, START);
    pause.note(a, START + BAD_TOKEN_WINDOW_MS - 1);
    pause.note(a, START + BAD_TOKEN_WINDOW_MS);
    expect(pause.secondsLeft(a, START + BAD_TOKEN_WINDOW_MS)).toBe(PAUSE_MS / 1000);
  });

  it('forgets senders that are not paused before one that is', () => {
    const pause = new BadTokenPause();
    for (let n = 0; n < BAD_TOKENS_PER_ADDRESS; n++) pause.note(a, START);
    for (let n = 0; n < 1500; n++) pause.note(senderOf(`2001:db8:${n.toString(16)}::1`), START + 1);
    expect(pause.secondsLeft(a, START + 1)).toBeGreaterThan(0);
  });
});

describe('receipts', () => {
  it('★ comes with the first push Apple accepts, and again only when half its life is over', async () => {
    stubApns();
    const env = publicEnv();
    const { receipt } = (await send(env)).body;
    expect(receipt).toMatch(/^v1\.\d{10}\.[A-Za-z0-9_-]{43}$/);
    expect(Number(receipt?.split('.')[1])).toBe(START / 1000 + RECEIPT_TTL_SECONDS);

    expect((await send(env, { receipt })).body).not.toHaveProperty('receipt');
    vi.setSystemTime(START + (RECEIPT_TTL_SECONDS - RECEIPT_RENEW_SECONDS) * 1000);
    expect((await send(env, { receipt })).body).not.toHaveProperty('receipt');
    vi.setSystemTime(Date.now() + 1000);
    const next = (await send(env, { receipt })).body.receipt;
    expect(next).toBeDefined();
    expect(next).not.toBe(receipt);
  });

  it('comes with no refusal', async () => {
    stubApns(badToken);
    expect((await send(publicEnv())).body).not.toHaveProperty('receipt');
  });

  it('★ a paused address, or one past every limit for new senders, still passes with one', async () => {
    const reached = stubApns((t) => (t === token(1) ? { status: 200 } : badToken()));
    const env = publicEnv();
    const { receipt } = (await send(env)).body;
    for (let n = 10; n < 10 + BAD_TOKENS_PER_ADDRESS; n++) await send(env, { apnsDeviceToken: token(n) });
    expect((await send(env)).body.reason).toBe('paused');
    expect((await send(env, { receipt })).status).toBe(200);

    const full = publicEnv({ ADDRESS_LIMIT: limiter(0), NETWORK_LIMIT: limiter(0), TOTAL_LIMIT: limiter(0) });
    expect((await send(full, { receipt }, { ip: '2001:db8::1' })).status).toBe(200);
    expect(reached.filter((t) => t === token(1))).toHaveLength(3);
  });

  it('keeps the limit per device token, and requests without one do not use it up', async () => {
    stubApns();
    const env = publicEnv({ TOKEN_LIMIT: limiter(2) });
    const receipt = await signReceipt(RECEIPT_SECRET, token(1), START);
    for (let n = 0; n < 3; n++) await send(env);
    expect((await send(env, { receipt })).status).toBe(200);
    expect((await send(env, { receipt })).status).toBe(200);
    expect(await send(env, { receipt })).toMatchObject({ status: 429, body: { reason: 'rate-limited' } });
  });

  it('★ a forged, expired or other token\'s receipt counts as none', async () => {
    const reached = stubApns();
    const good = await signReceipt(RECEIPT_SECRET, token(1), START);
    const [v, expiry, mac] = good.split('.');
    const env = publicEnv({ ADDRESS_LIMIT: limiter(0) });
    expect((await send(env, { receipt: good })).status).toBe(200);
    for (const receipt of [
      await signReceipt('another-secret-0123456789-0123456789', token(1), START),
      await signReceipt(RECEIPT_SECRET, token(2), START),
      await signReceipt(RECEIPT_SECRET, token(1), START - RECEIPT_TTL_SECONDS * 1000),
      `${v}.${Number(expiry) + 1}.${mac}`,
      `v2.${expiry}.${mac}`,
      `${good}x`,
      good.slice(0, -1),
      '',
      42,
      { receipt: good },
    ]) {
      expect(await send(env, { receipt })).toMatchObject({ status: 429, body: { reason: 'rate-limited' } });
    }
    expect(reached).toHaveLength(1);
  });

  it('is the same for a token written in capitals', async () => {
    stubApns();
    const receipt = await signReceipt(RECEIPT_SECRET, 'AB'.repeat(32), START);
    expect((await send(publicEnv({ ADDRESS_LIMIT: limiter(0) }), { apnsDeviceToken: 'ab'.repeat(32), receipt })).status).toBe(200);
  });
});

describe('what reaches the log', () => {
  it('★ no token, address, receipt or ciphertext, whatever happens', async () => {
    const log = vi.mocked(console.log);
    const env = publicEnv({ ADDRESS_LIMIT: limiter(7) });
    stubApns((t) => (t === token(1) ? { status: 200 } : badToken()));
    const { receipt } = (await send(env)).body;
    await send(env, { receipt });
    for (let n = 10; n < 18; n++) await send(env, { apnsDeviceToken: token(n), receipt });
    await send(env, { apnsEnvironment: 'development' });
    await send(publicEnv({ RELAY_SHARED_SECRET: 'mine' }));
    const text = JSON.stringify(log.mock.calls);
    expect(text).toContain('paused');
    expect(text).toContain('public-with-RELAY_SHARED_SECRET');
    for (const secret of [token(1), '203.0.113.7', String(receipt).slice(14), CIPHERTEXT, RECEIPT_SECRET, 'mine"']) expect(text).not.toContain(secret);
  });
});

describe('senderOf', () => {
  it('counts an IPv6 sender by /64 and /48, and IPv4 by address', () => {
    for (const [ip, sender] of [
      ['203.0.113.7', { address: '203.0.113.7' }],
      ['::ffff:203.0.113.7', { address: '203.0.113.7' }],
      ['2001:db8:1:2:3:4:5:6', { address: '2001:db8:1:2::/64', network: '2001:db8:1::/48' }],
      ['2001:DB8:1:2::9', { address: '2001:db8:1:2::/64', network: '2001:db8:1::/48' }],
      ['2001:db8::', { address: '2001:db8:0:0::/64', network: '2001:db8:0::/48' }],
      ['::1', { address: '0:0:0:0::/64', network: '0:0:0::/48' }],
      ['1::2::3', { address: 'unknown' }],
      ['1:2:3', { address: 'unknown' }],
      ['nonsense', { address: 'unknown' }],
      ['', { address: 'unknown' }],
      [null, { address: 'unknown' }],
    ] as const) {
      expect(senderOf(ip)).toEqual(sender);
    }
  });
});
