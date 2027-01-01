import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodePushEnvelopeFromRelay, openPushEnvelope } from '../../../shared/push/pushEnvelope';
import { DeviceStore } from '../../web/DeviceStore';
import { PushSender } from '../PushSender';
import { buildUnusedWarningPayload, sendUnusedWarning } from '../unusedPushWarning';

const DAY = 24 * 60 * 60_000;
let dir: string;
let clock: number;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-unused-push-')); clock = new Date(2027, 0, 1, 12).getTime(); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const apple = (status: number, stage = 'apns') => (): Response => new Response('{}', { status, headers: { 'x-wmux-relay-stage': stage } });

/** The real store and sender, with a relay that answers as told. */
async function phone(reply: () => Response) {
  const sent: Array<Record<string, string>> = [];
  const pending: Array<Promise<void>> = [];
  const schedule = vi.fn();
  let answer = reply;
  const store: DeviceStore = new DeviceStore({
    wmuxDir: dir, now: () => clock, pushEnabled: () => true,
    warnUnused: (id, days) => { pending.push(sendUnusedWarning({ sender, note: (d) => store.noteUnusedWarning(d), computer: () => 'Studio.local', log: () => undefined }, id, days)); },
  });
  const sender = new PushSender({
    relay: () => ({ relayUrl: 'https://relay.example', relaySecret: 's' }),
    targets: () => store.pushTargets(),
    forgetPush: (id) => store.forgetPush(id),
    now: () => clock, sleep: async () => undefined, schedule,
    fetchImpl: (async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body)) as Record<string, string>); return answer(); }) as unknown as typeof fetch,
  });
  const keys = crypto.generateKeyPairSync('x25519');
  const d = await store.mint({ name: 'Phone' });
  const other = await store.mint({ name: 'Other' });
  const publicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
  store.registerPush(d.deviceId, { apnsToken: 'a'.repeat(64), publicKey });
  store.registerPush(other.deviceId, { apnsToken: 'b'.repeat(64), publicKey });
  /** `n` counted days on which the other phone is in use; the ids they ended. */
  const days = async (n: number): Promise<string[]> => {
    const ended: string[] = [];
    for (let i = 0; i < n; i++) {
      clock += DAY;
      ended.push(...store.checkUnused(new Set([other.deviceId]), new Date(clock).toISOString().slice(0, 10)));
      await Promise.all(pending.splice(0));
    }
    return ended;
  };
  return { store, sent, schedule, days, id: d.deviceId, keys, answers: (next: () => Response) => { answer = next; } };
}

describe('the warning before an unused phone ends', () => {
  it('says which computer, how long, and what keeps the access', () => {
    expect(buildUnusedWarningPayload('Studio.local', 77)).toEqual({
      title: 'wmux on Studio',
      body: 'This phone has not opened wmux for 77 days. Open it while it is connected to this computer to keep its access.',
      kind: 'unused_warning',
    });
  });

  it('★ goes to that phone once, and it ends 14 counted days after', async () => {
    const p = await phone(apple(200));
    expect(await p.days(76)).toEqual([]);
    expect(p.sent).toHaveLength(0);
    expect(await p.days(14)).toEqual([]);
    expect(p.sent).toHaveLength(1);
    expect(p.sent[0]).toMatchObject({ apnsDeviceToken: 'a'.repeat(64), collapseId: expect.stringMatching(/^unused-[0-9a-f]{16}$/) });
    expect(p.sent[0].collapseId).not.toContain(p.id.slice(0, 8));
    const opened = openPushEnvelope({
      devicePrivateKey: p.keys.privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32),
      deviceId: p.id,
      envelope: decodePushEnvelopeFromRelay(p.sent[0].ciphertext),
      now: clock - 13 * DAY,
    });
    expect(opened).toEqual(buildUnusedWarningPayload('Studio', 77));
    expect(await p.days(1)).toEqual([p.id]);
  });

  it('★ is not noted unless Apple accepted it: it is sent again the next counted day, and the phone stays', async () => {
    const p = await phone(apple(503));
    expect(await p.days(95)).toEqual([]);
    const tries = p.sent.length;
    expect(tries).toBeGreaterThan(18);
    // A 200 that is not Apple's word is no acceptance either, and a busy relay is not asked again by itself.
    p.answers(() => new Response('', { status: 200 }));
    await p.days(1);
    p.answers(apple(429, 'relay'));
    await p.days(1);
    expect(p.schedule).not.toHaveBeenCalled();
    expect(p.store.list().find((d) => d.deviceId === p.id)?.unused).toBeUndefined();
    p.answers(apple(200));
    expect(await p.days(14)).toEqual([]);
    expect(await p.days(1)).toEqual([p.id]);
  });

  it('a phone whose token is gone has 14 days from then', async () => {
    const p = await phone(apple(410));
    expect(await p.days(77)).toEqual([]);
    expect(p.store.pushTargets().map((t) => t.deviceId)).not.toContain(p.id);
    expect(await p.days(13)).toEqual([]);
    expect(await p.days(1)).toEqual([p.id]);
  });
});
