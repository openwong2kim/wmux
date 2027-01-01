import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { WebTerminalServer } from '../WebTerminalServer';
import { DeviceStore } from '../DeviceStore';
import { UNUSED_CHECK_MS } from '../unusedDevices';
import type { DaemonSessionManager } from '../../DaemonSessionManager';

/** The unused-device rule over HTTP: what counts as use, and that an end cuts everything at once. */

const DAY = 24 * 60 * 60_000;

/** The parts of the server a test drives or fills by hand. */
interface Inside {
  checkUnusedDevices(): void;
  pendingStreams: Set<unknown>;
  browserStreams: { reserve(...args: unknown[]): { cancel(): void } };
}

describe('unused devices over HTTP', () => {
  let dir: string;
  let clock: number;
  let store: DeviceStore;
  let server: WebTerminalServer;
  let inside: Inside;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-web-unused-'));
    clock = new Date(2027, 0, 1, 12).getTime();
    store = new DeviceStore({ wmuxDir: dir, now: () => clock });
    const sessionManager = Object.assign(new EventEmitter(), {
      getSession: () => undefined,
      listLiveSessions: () => [],
    }) as unknown as DaemonSessionManager;
    server = new WebTerminalServer({
      sessionManager, devices: store, log: () => { /* silent */ }, assetsDir: os.tmpdir(), now: () => clock,
    });
    inside = server as unknown as Inside;
    await server.start({ port: 0, host: '127.0.0.1', allowInput: true, allowUpload: false, allowTranscript: true });
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const pair = async () => {
    const d = await store.mint({ name: 'Phone', allowInput: true });
    return { id: d.deviceId, headers: { Authorization: `Bearer ${d.deviceId}.${d.deviceSecret}` } };
  };
  const call = (route: string, init: RequestInit) => fetch(`http://127.0.0.1:${server.status().port}${route}`, init);
  const config = (headers: Record<string, string>) => call('/api/config', { headers });
  /** `n` days of half an hour served, through the server's own check. */
  const serve = (n: number): void => {
    for (let i = 0; i < n; i++) {
      clock += DAY - 3 * UNUSED_CHECK_MS;
      inside.checkUnusedDevices();
      for (let c = 0; c < 3; c++) { clock += UNUSED_CHECK_MS; inside.checkUnusedDevices(); }
    }
  };
  const activeIds = () => store.list().filter((d) => d.revokedAt === undefined).map((d) => d.deviceId);

  it('ends a device whose app only registered by itself for 91 days', async () => {
    const phone = await pair();
    const register = async () => {
      const post = (route: string, body: unknown) => call(route, {
        method: 'POST', headers: { ...phone.headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      expect((await post('/api/live-activity-registration', { pushToStartToken: 'b'.repeat(64) })).status).toBe(200);
      expect((await post('/api/push-registration', { apnsToken: 'a'.repeat(64), publicKey: Buffer.alloc(32, 1).toString('base64') })).status).toBe(200);
    };
    serve(45);
    await register();
    serve(45);
    await register();
    expect(activeIds()).toEqual([phone.id]);
    serve(1);
    const refused = await config(phone.headers);
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ error: 'unauthorized', reason: 'revoked', cause: 'unused' });
  });

  it('one answer to an approval in between keeps it', async () => {
    const phone = await pair();
    serve(45);
    await call('/api/approvals/none', { method: 'POST', headers: phone.headers, body: '{}' });
    serve(90);
    expect(activeIds()).toEqual([phone.id]);
  });

  it('a request just before the check saves the device, one just after is refused', async () => {
    const before = await pair();
    const after = await pair();
    serve(90);
    expect((await config(before.headers)).status).toBe(200);
    serve(1);
    expect((await config(before.headers)).status).toBe(200);
    expect((await config(after.headers)).status).toBe(401);
  });

  it('an end closes the streams and tickets of that device, as a revoke does', async () => {
    const phone = await pair();
    const { ticket } = await (await call('/api/stream-ticket', { method: 'POST', headers: phone.headers })).json() as { ticket: string };
    const stream = await call('/api/events', { headers: { ...phone.headers, Accept: 'text/event-stream' } });
    const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
    // While the stream is open nothing ends it, so the end is the store's word here.
    serve(100);
    expect(activeIds()).toEqual([phone.id]);
    const streaming = server.liveDeviceIds.bind(server);
    server.liveDeviceIds = () => new Set();
    serve(91);
    server.liveDeviceIds = streaming;
    expect(activeIds()).toEqual([]);
    let done = false;
    while (!done) done = (await reader.read()).done;
    expect(server.liveDeviceIds().size).toBe(0);
    const reopened = await call(`/api/events?ticket=${ticket}`, { headers: { Accept: 'text/event-stream' } });
    expect(reopened.status).toBe(401);
  });

  it('only a browser stream, or only a stream being prepared, is use', async () => {
    const browsing = await pair();
    const waiting = await pair();
    const neither = await pair();
    const desktop = { ownerId: 'main', onOwnerLost: () => undefined, request: async () => ({}), supports: () => true };
    const held = inside.browserStreams.reserve(
      desktop, 'w1', 's1', { principalKey: `device:${browsing.id}`, operator: false, deviceId: browsing.id }, { maxFps: 5 },
    );
    const pending = { principal: { kind: 'device', deviceId: waiting.id, allowInput: false } };
    inside.pendingStreams.add(pending);
    serve(100);
    expect(activeIds().sort()).toEqual([browsing.id, waiting.id].sort());
    expect(activeIds()).not.toContain(neither.id);
    held.cancel();
    inside.pendingStreams.delete(pending);
  });
});
