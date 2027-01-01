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
  const sentAt: number[] = [];
  const pending: Array<Promise<void>> = [];
  const schedule = vi.fn();
  let answer = reply;
  const relay = { on: true };
  const store: DeviceStore = new DeviceStore({
    wmuxDir: dir, now: () => clock, pushEnabled: () => relay.on,
    warnUnused: (id, days) => { pending.push(sendUnusedWarning({ sender, note: (d) => store.noteUnusedWarning(d), computer: () => 'Studio.local', log: () => undefined }, id, days)); },
  });
  const sender = new PushSender({
    relay: () => (relay.on ? { relayUrl: 'https://relay.example', relaySecret: 's' } : null),
    targets: () => store.pushTargets(),
    forgetPush: (id) => store.forgetPush(id),
    now: () => clock, sleep: async () => undefined, schedule,
    fetchImpl: (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)) as Record<string, string>);
      sentAt.push(clock);
      return answer();
    }) as unknown as typeof fetch,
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
  /** What the phone reads in the n-th push. */
  const opened = (n: number) => openPushEnvelope({
    devicePrivateKey: keys.privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32),
    deviceId: d.deviceId,
    envelope: decodePushEnvelopeFromRelay(sent[n].ciphertext),
    now: sentAt[n],
  });
  return { store, sent, opened, relay, schedule, days, id: d.deviceId, answers: (next: () => Response) => { answer = next; } };
}

describe('the warning before an unused phone ends', () => {
  it('says which computer, how long, and what keeps the access', () => {
    expect(buildUnusedWarningPayload('Studio.local', 77)).toEqual({
      title: 'wmux on Studio',
      body: 'This phone has not opened wmux for 77 days. Open it while it is connected to this computer to keep its access.',
      kind: 'unused_warning',
    });
  });

  const dayOf = (p: Awaited<ReturnType<typeof phone>>): number | undefined => p.store.list().find((d) => d.deviceId === p.id)?.unused?.days;

  it('★ goes to that phone 14 and 7 counted days before its end, and no third time', async () => {
    const p = await phone(apple(200));
    expect(await p.days(76)).toEqual([]);
    expect(p.sent).toHaveLength(0);
    await p.days(1);
    expect(p.sent).toHaveLength(1);
    expect(p.sent[0]).toMatchObject({ apnsDeviceToken: 'a'.repeat(64), collapseId: expect.stringMatching(/^unused-[0-9a-f]{16}$/) });
    expect(p.sent[0].collapseId).not.toContain(p.id.slice(0, 8));
    expect(p.opened(0)).toEqual(buildUnusedWarningPayload('Studio', 77));
    await p.days(6);
    expect(p.sent).toHaveLength(1);
    await p.days(1);
    expect(p.sent).toHaveLength(2);
    expect(p.opened(1)).toEqual(buildUnusedWarningPayload('Studio', 84));
    expect(p.sent[1].collapseId).toBe(p.sent[0].collapseId);
    expect(await p.days(6)).toEqual([]);
    expect(p.sent).toHaveLength(2);
    expect(await p.days(1)).toEqual([p.id]);
  });

  it('★ is not noted unless Apple accepted it: refused each day, then accepted late, the end stays on day 104', async () => {
    const p = await phone(apple(429, 'relay'));
    expect(await p.days(77)).toEqual([]);
    expect(p.sent).toHaveLength(1);
    // A busy relay is not asked again by itself, and a 200 that is not Apple's word is no acceptance.
    expect(p.schedule).not.toHaveBeenCalled();
    p.answers(() => new Response('', { status: 200 }));
    await p.days(12);
    expect(p.sent).toHaveLength(13);
    expect(dayOf(p)).toBeUndefined();
    await p.days(11); // day 100, in the last 7
    expect(dayOf(p)).toBe(100);
    p.answers(apple(200));
    await p.days(1);
    expect(p.opened(p.sent.length - 1)).toEqual(buildUnusedWarningPayload('Studio', 101));
    const sent = p.sent.length;
    expect(await p.days(2)).toEqual([]);
    expect(p.sent).toHaveLength(sent);
    expect(await p.days(1)).toEqual([p.id]);
  });

  it('★ the second one refused is sent again each day, and the end does not move', async () => {
    const p = await phone(apple(200));
    await p.days(77);
    p.answers(apple(429, 'relay'));
    await p.days(9); // refused on 84, 85 and 86
    expect(p.sent).toHaveLength(4);
    p.answers(apple(200));
    expect(await p.days(4)).toEqual([]);
    expect(p.sent).toHaveLength(5);
    expect(await p.days(1)).toEqual([p.id]);
  });

  it('★ a phone used between the two starts again, with both warnings', async () => {
    const p = await phone(apple(200));
    await p.days(80);
    p.store.touch(p.id);
    await p.days(76);
    expect(p.sent).toHaveLength(1);
    expect(await p.days(14)).toEqual([]);
    expect(p.sent).toHaveLength(3);
    expect(await p.days(1)).toEqual([p.id]);
  });

  it('★ with the relay switched off between the two there is no second one, unless it comes back in time', async () => {
    for (const back of [false, true]) {
      const p = await phone(apple(200));
      await p.days(80);
      p.relay.on = false;
      await p.days(6);
      expect(dayOf(p)).toBe(86);
      p.relay.on = back;
      expect(await p.days(4)).toEqual([]);
      expect(p.sent).toHaveLength(back ? 2 : 1);
      expect(await p.days(1)).toEqual([p.id]);
      fs.rmSync(path.join(dir, 'devices.json'));
    }
  });

  it('★ a clock a year ahead and back costs the dates it showed, and sends nothing twice', async () => {
    const p = await phone(apple(200));
    await p.days(78);
    clock += 365 * DAY;
    await p.days(1);
    clock -= 365 * DAY;
    await p.days(1); // day 80
    expect(p.sent).toHaveLength(1);
    await p.days(4);
    expect(p.sent).toHaveLength(2);
    clock += 365 * DAY;
    await p.days(1);
    clock -= 365 * DAY;
    expect(await p.days(5)).toEqual([]);
    expect(p.sent).toHaveLength(2);
    expect(await p.days(1)).toEqual([p.id]);
  });

  it('a phone whose token is gone has 14 days from then', async () => {
    const p = await phone(apple(429, 'relay'));
    await p.days(85);
    p.answers(apple(410));
    await p.days(1);
    expect(p.store.pushTargets().map((t) => t.deviceId)).not.toContain(p.id);
    expect(await p.days(13)).toEqual([]);
    expect(await p.days(1)).toEqual([p.id]);
  });
});
