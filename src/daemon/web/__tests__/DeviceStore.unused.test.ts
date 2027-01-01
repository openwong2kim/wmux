/**
 * A device nobody uses for 90 counted days ends by itself. The store's half:
 * the counter, the one write for counting and ending, and what a restart, a
 * failing disk or an older daemon leaves behind.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DeviceStore, getDeviceStatePath } from '../DeviceStore';
import { DeviceAuditLog } from '../deviceAudit';

const DAY = 24 * 60 * 60_000;
const PUSH = { apnsToken: 'a'.repeat(64), publicKey: Buffer.alloc(32, 1).toString('base64') };
const NONE: ReadonlySet<string> = new Set();

let dir: string;
let clock: number;
let pushEnabled: boolean;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-devices-unused-'));
  clock = Date.UTC(2027, 0, 1, 12);
  pushEnabled = false;
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const open = (): DeviceStore => new DeviceStore({ wmuxDir: dir, now: () => clock, pushEnabled: () => pushEnabled });
const today = (): string => new Date(clock).toISOString().slice(0, 10);
/** `n` counted days; the ids they ended. */
function days(s: DeviceStore, n: number, streaming = NONE): string[] {
  const ended: string[] = [];
  for (let i = 0; i < n; i++) {
    clock += DAY;
    ended.push(...s.checkUnused(streaming, today()));
  }
  return ended;
}
type Disk = { unusedCountedDate?: string; devices: Array<Record<string, unknown>> };
const disk = (): Disk => JSON.parse(fs.readFileSync(getDeviceStatePath(dir), 'utf8')) as Disk;
const rewrite = (change: (state: Disk) => void): void => {
  const state = disk();
  change(state);
  fs.writeFileSync(getDeviceStatePath(dir), JSON.stringify(state));
};
const failWrites = () => vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('disk full'); });

describe('DeviceStore: unused devices', () => {
  it('keeps a device through 90 unused days and ends it on the 91st, for good', async () => {
    const s = open();
    const d = await s.mint({ name: 'Phone' });
    expect(days(s, 90)).toEqual([]);
    expect(s.resolve(d.deviceId, d.deviceSecret)).toMatchObject({ ok: true });
    expect(days(s, 1)).toEqual([d.deviceId]);
    const refused = { ok: false, reason: 'revoked', cause: 'unused' };
    expect(s.resolve(d.deviceId, d.deviceSecret)).toEqual(refused);
    expect(open().resolve(d.deviceId, d.deviceSecret)).toEqual(refused);
    expect(open().list()[0]).toMatchObject({ endedBy: 'unused', revokedAt: clock });
    expect(new DeviceAuditLog(dir).read().filter((e) => e.event === 'revoke')).toEqual([
      expect.objectContaining({ deviceId: d.deviceId, name: 'Phone', actor: 'unused' }),
    ]);
    expect(days(s, 5)).toEqual([]);
  });

  it('counts a record from before the rule from 0, however old it is', async () => {
    const s = open();
    const d = await s.mint({ name: 'Old phone' });
    rewrite((state) => { state.devices[0].lastSeenAt = 1; state.devices[0].createdAt = 1; });
    const later = open();
    expect(days(later, 90)).toEqual([]);
    expect(days(later, 1)).toEqual([d.deviceId]);
  });

  it('a use starts the count again and is on disk at once', async () => {
    const s = open();
    const d = await s.mint({ name: 'Phone' });
    days(s, 90);
    s.touch(d.deviceId);
    clock += 1000;
    s.checkUnused(NONE, today());
    expect(disk().devices[0].unusedDays).toBeUndefined();
    expect(days(s, 90)).toEqual([]);
    // Inside the minute in which lastSeenAt alone would not be written.
    s.touch(d.deviceId);
    expect(open().list()[0].unused).toBeUndefined();
  });

  it('a request the app makes by itself moves lastSeenAt and not the count', async () => {
    const s = open();
    const d = await s.mint({ name: 'Phone' });
    days(s, 90);
    s.touch(d.deviceId, false);
    expect(s.list()[0].lastSeenAt).toBe(clock);
    expect(days(s, 1)).toEqual([d.deviceId]);
  });

  it('a request before the first check after a restart saves a device at its limit', async () => {
    const first = open();
    const d = await first.mint({ name: 'Phone' });
    days(first, 90);
    const second = open();
    expect(second.resolve(d.deviceId, d.deviceSecret)).toMatchObject({ ok: true });
    second.touch(d.deviceId);
    expect(days(second, 1)).toEqual([]);
    expect(days(open(), 89)).toEqual([]);
  });

  it('counts a date once, across restarts', async () => {
    await open().mint({ name: 'Phone' });
    clock += DAY;
    open().checkUnused(NONE, today());
    open().checkUnused(NONE, today());
    expect(disk()).toMatchObject({ unusedCountedDate: today(), devices: [{ unusedDays: 1 }] });
  });

  it('an open stream keeps a device without moving lastSeenAt, and writes only to clear a count', async () => {
    const s = open();
    const d = await s.mint({ name: 'Phone' });
    const seen = s.list()[0].lastSeenAt;
    const streaming = new Set([d.deviceId]);
    expect(days(s, 100, streaming)).toEqual([]);
    expect(s.list()[0].lastSeenAt).toBe(seen);
    const write = vi.spyOn(fs, 'renameSync');
    s.checkUnused(streaming, null);
    s.checkUnused(streaming, today());
    expect(write).not.toHaveBeenCalled();
    days(s, 3);
    write.mockClear();
    s.checkUnused(streaming, null);
    s.checkUnused(streaming, null);
    expect(write).toHaveBeenCalledTimes(1);
    expect(disk().devices[0].unusedDays).toBeUndefined();
  });

  it('writes a cleared count with a clock that went a year ahead and came back', async () => {
    const s = open();
    const d = await s.mint({ name: 'Phone' });
    clock += 365 * DAY;
    s.touch(d.deviceId);
    clock -= 365 * DAY;
    days(s, 5);
    s.checkUnused(new Set([d.deviceId]), null);
    expect(disk().devices[0].unusedDays).toBeUndefined();
    days(s, 5);
    s.touch(d.deviceId);
    expect(disk().devices[0].unusedDays).toBeUndefined();
  });

  it('writes nothing while no device is active', async () => {
    const s = open();
    days(s, 2);
    expect(fs.existsSync(getDeviceStatePath(dir))).toBe(false);
    const d = await s.mint({ name: 'Phone' });
    s.revoke(d.deviceId);
    const write = vi.spyOn(fs, 'renameSync');
    days(s, 2);
    expect(write).not.toHaveBeenCalled();
  });

  it('retries a cleared count that could not be written', async () => {
    const s = open();
    const d = await s.mint({ name: 'Phone' });
    days(s, 90);
    const broken = failWrites();
    s.touch(d.deviceId);
    expect(disk().devices[0].unusedDays).toBe(90);
    broken.mockRestore();
    s.checkUnused(NONE, null);
    expect(disk().devices[0].unusedDays).toBeUndefined();
  });

  it('an end that could not be written refuses the device, is audited once, and lands with a later check', async () => {
    const s = open();
    const d = await s.mint({ name: 'Phone' });
    days(s, 90);
    const broken = failWrites();
    expect(days(s, 1)).toEqual([d.deviceId]);
    expect(s.resolve(d.deviceId, d.deviceSecret)).toMatchObject({ ok: false, cause: 'unused' });
    // Nothing of that day is on disk: a restart now gives the device back, one day short.
    expect(disk().devices[0]).toMatchObject({ unusedDays: 90 });
    expect(disk().devices[0].revokedAt).toBeUndefined();
    expect(open().resolve(d.deviceId, d.deviceSecret)).toMatchObject({ ok: true });
    broken.mockRestore();
    expect(s.checkUnused(NONE, null)).toEqual([]);
    expect(disk().devices[0]).toMatchObject({ endedBy: 'unused', revokedAt: clock });
    expect(new DeviceAuditLog(dir).read().filter((e) => e.event === 'revoke')).toHaveLength(1);
  });

  it('starts the count again after an older daemon rewrote the file, and keeps an end', async () => {
    const s = open();
    const live = await s.mint({ name: 'Live' });
    days(s, 50);
    const gone = await s.mint({ name: 'Gone' });
    s.touch(live.deviceId);
    days(s, 91, new Set([live.deviceId]));
    days(s, 40);
    rewrite((state) => {
      delete state.unusedCountedDate;
      for (const d of state.devices) { delete d.unusedDays; delete d.endedBy; }
    });
    const back = open();
    expect(back.resolve(gone.deviceId, gone.deviceSecret)).toEqual({ ok: false, reason: 'revoked' });
    expect(days(back, 90)).toEqual([]);
    expect(days(back, 1)).toEqual([live.deviceId]);
  });

  it('reads a damaged counter, date or warning as absent', async () => {
    await open().mint({ name: 'Phone' });
    rewrite((state) => {
      state.unusedCountedDate = 'soon';
      Object.assign(state.devices[0], { unusedDays: '400', unusedWarnedAt: -3 });
    });
    const s = open();
    expect(days(s, 90)).toEqual([]);
    expect(disk().devices[0]).toMatchObject({ unusedDays: 90 });
    expect(disk().devices[0].unusedWarnedAt).toBeUndefined();
  });

  describe('a device that gets pushes', () => {
    const hint = (store: DeviceStore, id: string) => store.list().find((d) => d.deviceId === id)?.unused;

    it('ends 14 counted days after the first accepted warning; a repeat does not put that off', async () => {
      pushEnabled = true;
      const s = open();
      const d = await s.mint({ name: 'Phone' });
      expect(s.registerPush(d.deviceId, PUSH)).toEqual({ ok: true });
      days(s, 80);
      expect(hint(s, d.deviceId)).toBeUndefined();
      expect(s.noteUnusedWarning(d.deviceId)).toBe(true);
      expect(hint(s, d.deviceId)).toEqual({ days: 80, daysLeft: 13 });
      const again = open();
      expect(days(again, 5)).toEqual([]);
      expect(again.noteUnusedWarning(d.deviceId)).toBe(true);
      expect(days(again, 8)).toEqual([]);
      expect(days(again, 1)).toEqual([d.deviceId]);
    });

    it('★ unwarned by day 90, it is shown on the Remote page and ends 14 counted days later', async () => {
      pushEnabled = true;
      const s = open();
      const d = await s.mint({ name: 'Phone' });
      s.registerPush(d.deviceId, PUSH);
      days(s, 89);
      expect(hint(s, d.deviceId)).toBeUndefined();
      days(s, 1);
      expect(hint(s, d.deviceId)).toEqual({ days: 90, daysLeft: 13 });
      days(s, 5);
      // Accepted now, or the registration gone: the end stays.
      s.noteUnusedWarning(d.deviceId);
      expect(hint(s, d.deviceId)).toEqual({ days: 95, daysLeft: 8 });
      s.forgetPush(d.deviceId);
      expect(hint(s, d.deviceId)).toEqual({ days: 95, daysLeft: 8 });
      expect(days(open(), 8)).toEqual([]);
      expect(days(open(), 1)).toEqual([d.deviceId]);
    });

    it('needs new warnings after a use', async () => {
      pushEnabled = true;
      const s = open();
      const d = await s.mint({ name: 'Phone' });
      s.registerPush(d.deviceId, PUSH);
      days(s, 80);
      s.noteUnusedWarning(d.deviceId);
      s.touch(d.deviceId);
      expect(days(s, 103)).toEqual([]);
      expect(days(s, 1)).toEqual([d.deviceId]);
    });

    it('★ one kept only by its registration has 14 fresh days, with the hint, once that is gone or push is off', async () => {
      pushEnabled = true;
      const s = open();
      const dropped = await s.mint({ name: 'Dropped' });
      clock += 1;
      const other = await s.mint({ name: 'Other' });
      for (const d of [dropped, other]) s.registerPush(d.deviceId, PUSH);
      days(s, 86);
      s.forgetPush(dropped.deviceId);
      expect(hint(s, dropped.deviceId)).toEqual({ days: 86, daysLeft: 13 });
      expect(hint(s, other.deviceId)).toBeUndefined();
      // The days are on disk: a restart gives no more and no fewer.
      const again = open();
      expect(days(again, 3)).toEqual([]);
      pushEnabled = false;
      expect(hint(again, other.deviceId)).toEqual({ days: 89, daysLeft: 13 });
      expect(days(again, 10)).toEqual([]);
      expect(days(again, 1)).toEqual([dropped.deviceId]);
      expect(days(again, 2)).toEqual([]);
      expect(days(again, 1)).toEqual([other.deviceId]);
    });

    it('one that loses its registration early ends like any other', async () => {
      pushEnabled = true;
      const s = open();
      const d = await s.mint({ name: 'Phone' });
      s.registerPush(d.deviceId, PUSH);
      days(s, 20);
      s.forgetPush(d.deviceId);
      expect(days(s, 70)).toEqual([]);
      expect(days(s, 1)).toEqual([d.deviceId]);
    });

    it('a use clears the fresh days too', async () => {
      pushEnabled = true;
      const s = open();
      const d = await s.mint({ name: 'Phone' });
      s.registerPush(d.deviceId, PUSH);
      days(s, 95);
      s.touch(d.deviceId);
      expect(disk().devices[0].unusedPushAt).toBeUndefined();
    });

    it('★ is to be warned from 14 counted days before its end, once a day until that is noted', async () => {
      pushEnabled = true;
      clock = new Date(2027, 0, 1, 12).getTime();
      const asked: Array<[string, number]> = [];
      const s = new DeviceStore({ wmuxDir: dir, now: () => clock, pushEnabled: () => pushEnabled, warnUnused: (id, n) => { asked.push([id, n]); } });
      const phone = await s.mint({ name: 'Phone' });
      await s.mint({ name: 'No pushes' });
      s.registerPush(phone.deviceId, PUSH);
      days(s, 76);
      expect(asked).toEqual([]);
      days(s, 1);
      expect(asked).toEqual([[phone.deviceId, 77]]);
      // The other checks of that day ask nothing.
      s.checkUnused(NONE, today());
      s.checkUnused(NONE, null);
      expect(asked).toHaveLength(1);
      days(s, 2);
      expect(asked.map(([, n]) => n)).toEqual([77, 78, 79]);
      s.noteUnusedWarning(phone.deviceId); // accepted on day 79, so it ends on day 93
      days(s, 6);
      expect(asked).toHaveLength(3);
      days(s, 2);
      expect(asked.slice(3).map(([, n]) => n)).toEqual([86, 87]);
      s.noteUnusedWarning(phone.deviceId); // the second one; there is no third
      expect(days(s, 5)).not.toContain(phone.deviceId);
      expect(asked.splice(3)).toHaveLength(2);
      // Used, then not again: the next round has its own warning.
      s.touch(phone.deviceId);
      days(s, 77);
      expect(asked.slice(3)).toEqual([[phone.deviceId, 77]]);
    });

    it('★ is warned by day, though its day is counted soon after midnight', async () => {
      pushEnabled = true;
      const warnUnused = vi.fn();
      const s = new DeviceStore({ wmuxDir: dir, now: () => clock, pushEnabled: () => pushEnabled, warnUnused });
      const d = await s.mint({ name: 'Phone' });
      s.registerPush(d.deviceId, PUSH);
      clock = new Date(2027, 0, 1, 0, 30).getTime();
      days(s, 77);
      for (const hour of [1, 8, 21, 23]) {
        clock = new Date(clock).setHours(hour, 0);
        s.checkUnused(NONE, null);
      }
      expect(warnUnused).not.toHaveBeenCalled();
      clock = new Date(clock).setHours(9, 0);
      s.checkUnused(NONE, null);
      s.checkUnused(NONE, null);
      expect(warnUnused).toHaveBeenCalledExactlyOnceWith(d.deviceId, 77);
    });

    it('★ a phone paired again is not warned about its older pairing, which ends as shown on the Remote page', async () => {
      pushEnabled = true;
      clock = new Date(2027, 0, 1, 12).getTime();
      const warnUnused = vi.fn();
      const s = new DeviceStore({ wmuxDir: dir, now: () => clock, pushEnabled: () => pushEnabled, warnUnused });
      const old = await s.mint({ name: 'Phone' });
      s.registerPush(old.deviceId, PUSH);
      clock += 1000;
      const again = await s.mint({ name: 'Phone' });
      s.registerPush(again.deviceId, PUSH);
      const used = new Set([again.deviceId]);
      expect(days(s, 90, used)).toEqual([]);
      expect(warnUnused).not.toHaveBeenCalled();
      expect(hint(s, old.deviceId)).toEqual({ days: 90, daysLeft: 13 });
      expect(days(s, 14, used)).toEqual([old.deviceId]);
      // Without the older one, the phone is warned like any other.
      days(s, 77);
      expect(warnUnused).toHaveBeenCalledExactlyOnceWith(again.deviceId, 77);
    });

    it('is not to be warned while push is off or a stream is open', async () => {
      clock = new Date(2027, 0, 1, 12).getTime();
      const warnUnused = vi.fn();
      const s = new DeviceStore({ wmuxDir: dir, now: () => clock, pushEnabled: () => pushEnabled, warnUnused });
      const d = await s.mint({ name: 'Phone' });
      s.registerPush(d.deviceId, PUSH);
      days(s, 80);
      pushEnabled = true;
      days(s, 1, new Set([d.deviceId]));
      expect(warnUnused).not.toHaveBeenCalled();
    });
  });

  it('says how long is left only in the last 14 days', async () => {
    const s = open();
    await s.mint({ name: 'Phone' });
    days(s, 75);
    expect(s.list()[0].unused).toBeUndefined();
    days(s, 1);
    expect(s.list()[0].unused).toEqual({ days: 76, daysLeft: 14 });
    days(s, 14);
    expect(s.list()[0].unused).toEqual({ days: 90, daysLeft: 0 });
  });
});
