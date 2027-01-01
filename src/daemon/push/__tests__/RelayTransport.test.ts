import { afterEach, describe, expect, it, vi } from 'vitest';
import { RELAY_QUEUE_CAP, RELAY_YIELDING_CAP, RelayTransport } from '../RelayTransport';

describe('RelayTransport enablement', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('does not fetch or retry without a URL or with the push kill switch', async () => {
    for (const disabled of ['no-url', 'kill-switch']) {
      vi.stubEnv('WMUX_PUSH', disabled === 'kill-switch' ? '0' : '1');
      const fetchImpl = vi.fn();
      const sleep = vi.fn();
      const log = vi.fn();
      const transport = new RelayTransport({ relay: () => (disabled === 'no-url' ? null : { relayUrl: 'https://relay.example', relaySecret: 'secret' }), fetchImpl, sleep, log });
      expect(transport.enabled).toBe(false);
      expect(await transport.post('/push', {})).toBeNull();
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(sleep).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    }
  });

  it('sends the secret as a bearer and follows no redirect', async () => {
    for (const relayUrl of ['https://relay.example', 'http://localhost:8080', 'http://127.0.0.1:8080', 'http://[::1]:8080']) {
      const fetchImpl = vi.fn(async () => new Response('', { status: 200 }));
      const transport = new RelayTransport({ relay: () => ({ relayUrl, relaySecret: 'secret' }), fetchImpl });
      expect(transport.enabled).toBe(true);
      expect(await transport.post('/push', {})).toBe(200);
      expect(fetchImpl).toHaveBeenCalledWith(`${relayUrl}/push`, expect.objectContaining({
        redirect: 'manual', headers: expect.objectContaining({ authorization: 'Bearer secret' }),
      }));
    }
  });

  it('★ sends the secret only to the address it came with, whatever changes meanwhile', async () => {
    const a = { relayUrl: 'https://a.example', relaySecret: 'secret-a' };
    const b = { relayUrl: 'https://b.example', relaySecret: 'secret-b' };
    for (const next of [b, null, { ...a, relaySecret: 'secret-a2' }]) {
      let relay: typeof a | null = a;
      const sent: string[] = [];
      const transport = new RelayTransport({
        relay: () => relay,
        sleep: async () => { relay = next; },
        fetchImpl: (async (url: string, init: RequestInit) => {
          sent.push(`${url} ${(init.headers as Record<string, string>).authorization}`);
          return new Response('', { status: 503 });
        }) as unknown as typeof fetch,
      });
      await transport.post('/push', {});
      // No second try: it would go to a relay that is no longer the one set.
      expect(sent).toEqual(['https://a.example/push Bearer secret-a']);
      expect(transport.enabled).toBe(next !== null);
      await transport.post('/push', {});
      expect(sent[1]).toBe(next ? `${next.relayUrl}/push Bearer ${next.relaySecret}` : undefined);
    }
  });
});

describe('RelayTransport refusal detail', () => {
  const STAGE = 'x-wmux-relay-stage';
  function refusal(status: number, body: string, stage?: string): Response {
    return new Response(body, { status, headers: stage ? { [STAGE]: stage } : {} });
  }
  function harness(replies: Response[]) {
    const log = vi.fn();
    let i = 0;
    const fetchImpl = vi.fn(async () => replies[Math.min(i++, replies.length - 1)]);
    const transport = new RelayTransport({ relay: () => ({ relayUrl: 'https://relay.example', relaySecret: 'secret' }), fetchImpl, sleep: async () => undefined, log });
    const warns = () => log.mock.calls.filter(([level]) => level === 'warn').map(([, m]) => m as string);
    return { transport, warns };
  }
  async function refuse(h: ReturnType<typeof harness>, subject = 'dev-1'): Promise<number | null> {
    const status = await h.transport.post('/push', { apnsDeviceToken: 'tok-secret' });
    h.transport.noteFailure(subject, status);
    return status;
  }

  it('logs the reason and the stage that refused', async () => {
    const h = harness([refusal(403, JSON.stringify({ ok: false, apnsStatus: 403, reason: 'InvalidProviderToken' }), 'apns')]);
    expect(await refuse(h)).toBe(403);
    expect(h.warns()).toEqual(['[push] relay answered 403 (apns: InvalidProviderToken) for dev-1']);
    expect(h.warns().join('')).not.toContain('tok-secret');
  });

  it('logs a relay-side reason and drops an unknown stage', async () => {
    const h = harness([refusal(400, JSON.stringify({ ok: false, reason: 'bad-json' }), 'elsewhere')]);
    await refuse(h);
    expect(h.warns()).toEqual(['[push] relay answered 400 (bad-json) for dev-1']);
  });

  it('never echoes a reason of the wrong shape', async () => {
    for (const reason of ['Bad Device', 'Bad\nInjected line', 'A'.repeat(65), '-leading', 42, `ab${'0'.repeat(62)}`]) {
      const h = harness([refusal(403, JSON.stringify({ ok: false, reason }), 'apns')]);
      await refuse(h);
      expect(h.warns()).toEqual(['[push] relay answered 403 (apns) for dev-1']);
    }
  });

  it('logs the status alone for a body that is not JSON, too long, or absent', async () => {
    for (const body of ['<html>nope</html>', JSON.stringify({ reason: 'BadDeviceToken', pad: 'x'.repeat(2000) }), '']) {
      const h = harness([refusal(403, body)]);
      expect(await refuse(h)).toBe(403);
      expect(h.warns()).toEqual(['[push] relay answered 403 for dev-1']);
    }
  });

  it('keeps the status, without a retry, when the body stream fails mid-read', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"rea')); },
      pull() { throw new Error('aborted'); },
    });
    const h = harness([new Response(body, { status: 403 })]);
    expect(await refuse(h)).toBe(403);
    expect(h.warns()).toEqual(['[push] relay answered 403 for dev-1']);
  });

  it('logs again when the status repeats with a new reason, but not for a repeat of both', async () => {
    const h = harness([
      refusal(403, JSON.stringify({ reason: 'BadDeviceToken' }), 'apns'),
      refusal(403, JSON.stringify({ reason: 'BadDeviceToken' }), 'apns'),
      refusal(403, JSON.stringify({ reason: 'ExpiredProviderToken' }), 'apns'),
    ]);
    await refuse(h);
    await refuse(h);
    await refuse(h);
    expect(h.warns()).toEqual([
      '[push] relay answered 403 (apns: BadDeviceToken) for dev-1',
      '[push] relay answered 403 (apns: ExpiredProviderToken) for dev-1',
    ]);
  });

  it('does not log again when a repeat status comes without a readable reason', async () => {
    const h = harness([
      refusal(403, JSON.stringify({ reason: 'BadDeviceToken' }), 'apns'),
      refusal(403, 'not json'),
      refusal(403, JSON.stringify({ reason: 'BadDeviceToken' }), 'apns'),
    ]);
    await refuse(h);
    await refuse(h);
    await refuse(h);
    expect(h.warns()).toEqual(['[push] relay answered 403 (apns: BadDeviceToken) for dev-1']);
  });

  it('keeps the detail of the attempt that was returned after a 5xx retry', async () => {
    const h = harness([
      refusal(502, JSON.stringify({ reason: 'apns-timeout' }), 'relay'),
      refusal(403, JSON.stringify({ reason: 'BadDeviceToken' }), 'apns'),
    ]);
    expect(await refuse(h)).toBe(403);
    expect(h.warns()).toEqual(['[push] relay answered 403 (apns: BadDeviceToken) for dev-1']);
  });
});

describe('RelayTransport queue', () => {
  it('★ a yielding entry never evicts another, and holds at most its own cap', async () => {
    const transport = new RelayTransport({ relay: () => ({ relayUrl: 'https://relay.example', relaySecret: 'secret' }), tag: '[push]', noun: 'notification' });
    const ran: string[] = [];
    let unblock: () => void = () => undefined;
    // The first entry is in flight and holds the queue.
    transport.enqueue(() => new Promise<void>((resolve) => { unblock = resolve; }));
    const entry = (name: string) => async () => { ran.push(name); };
    for (let i = 0; i < RELAY_YIELDING_CAP + 2; i++) transport.enqueue(entry(`help-${i}`), { yields: true });
    for (let i = 0; i < RELAY_QUEUE_CAP; i++) transport.enqueue(entry(`approval-${i}`));
    transport.enqueue(entry('help-late'), { yields: true });
    unblock();
    await transport.flush();
    expect(ran.filter((n) => n.startsWith('approval-'))).toHaveLength(RELAY_QUEUE_CAP);
    expect(ran.some((n) => n.startsWith('help-'))).toBe(false);
  });
});
