import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskLedger } from '../../../daemon/ledger/TaskLedger';
import { installFanoutCallerLedgerNotify } from '../fanoutCallerNotify';
import { ReviewNudgeHolds, fileHoldStore, readHeldLineRecords, type HeldLineRecord, type ReviewNudgeHoldStore } from '../reviewNudgeHold';
import { PrSettleWatch } from '../../metadata/PrSettleWatch';
import type { ChecksGrade } from '../../metadata/prChecksGrade';
import { onPrStatusTurnedOff, setPrStatusEnabled } from '../../metadata/prStatusSetting';

const URL1 = 'https://github.com/acme/app/pull/42';
const URL2 = 'https://github.com/acme/app/pull/43';
const HEAD = 'c'.repeat(40);
const CAP = 30 * 60_000;
const WORKER = { kind: 'worker' as const, workspaceId: 'ws-task' };
const BRAIN = { kind: 'brain' as const, workspaceId: 'ws-parent' };

/** A hand-driven clock shared by the holds and the watch. */
function clockRig() {
  let clock = 0;
  let next = 1;
  const timers: Array<{ at: number; fn: () => void; id: number }> = [];
  const setTimer = (fn: () => void, ms: number) => {
    const id = next++;
    timers.push({ at: clock + ms, fn, id });
    return id;
  };
  const clearTimer = (id: unknown) => {
    const i = timers.findIndex((t) => t.id === id);
    if (i >= 0) timers.splice(i, 1);
  };
  /** Fire the next due timer and let its async work land. */
  const run = async (): Promise<number | null> => {
    timers.sort((a, b) => a.at - b.at);
    const t = timers.shift();
    if (!t) return null;
    clock = t.at;
    t.fn();
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
    return t.at;
  };
  return { now: () => clock, setClock: (ms: number) => { clock = ms; }, setTimer, clearTimer, run, timers };
}

describe('the "ready for review" line waits for the reported PR\'s checks', () => {
  let dir: string;
  let ledger: TaskLedger;
  let c: ReturnType<typeof clockRig>;
  let cap: number;
  let on: boolean;
  let holds: ReviewNudgeHolds;
  let calls: unknown[][];
  let off: () => void;
  let kept: HeldLineRecord[];
  const store: ReviewNudgeHoldStore = { load: () => kept.map((r) => ({ ...r, urls: [...r.urls] })), save: (r) => { kept = r; } };
  const newHolds = () => new ReviewNudgeHolds({ capMs: () => cap, enabled: () => on, store, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-review-hold-'));
    ledger = new TaskLedger({ dir });
    await ledger.register({ id: 'wtask-1', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-parent', title: 'lane' });
    c = clockRig();
    cap = CAP;
    on = true;
    kept = [];
    holds = newHolds();
    calls = [];
    off = installFanoutCallerLedgerNotify(() => false, (...a) => { calls.push(a); }, ledger, holds);
  });
  afterEach(() => {
    off();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const report = (summary: string, expectedRev = 1) =>
    ledger.update({ id: 'wtask-1', status: 'review_requested', actor: WORKER, expectedRev, summary });
  const LINE = ['ws-parent', 'ws-task', 'wtask-1', 'ledger.review_requested', 2];

  it('(a) holds at the transition itself, before any grade exists, and sends on settle', async () => {
    await report(`done: ${URL1}`);
    expect(calls).toEqual([]);
    expect(holds.size()).toBe(1);
    holds.observed('wtask-1', URL1, 'pending');
    expect(calls).toEqual([]);
    holds.observed('wtask-1', URL1, 'settled');
    expect(calls).toEqual([LINE]);
    expect(holds.size()).toBe(0);
    expect(c.timers).toHaveLength(0);
  });

  it('sends at once with no PR, an untrusted host, the wait at 0, or pull request status off', async () => {
    await report('done, no PR');
    expect(calls).toEqual([LINE]);
    calls.length = 0;
    await ledger.update({ id: 'wtask-1', status: 'working', actor: BRAIN, expectedRev: 2 });
    await report('done: https://attacker.example/a/b/pull/1', 3);
    expect(calls).toEqual([['ws-parent', 'ws-task', 'wtask-1', 'ledger.review_requested', 4]]);
    cap = 0;
    await ledger.update({ id: 'wtask-1', status: 'working', actor: BRAIN, expectedRev: 4 });
    await report(`done: ${URL1}`, 5);
    cap = CAP;
    on = false;
    await ledger.update({ id: 'wtask-1', status: 'working', actor: BRAIN, expectedRev: 6 });
    await report(`done: ${URL1}`, 7);
    expect(calls.map((x) => x[4])).toEqual([4, 6, 8]);
    expect(holds.size()).toBe(0);
  });

  it('(b) a repository with no CI: reads with no check in a row release it long before the wait', async () => {
    const watch = new PrSettleWatch({
      read: async (): Promise<ChecksGrade> => ({ grade: 'none', headSha: HEAD }),
      record: async () => true,
      enabled: () => true,
      observe: (taskId, url, verdict) => holds.observed(taskId, url, verdict),
      now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
    });
    await report(`done: ${URL1}`);
    watch.watch('wtask-1', URL1);
    await c.run(); // 0 s
    await c.run(); // 30 s
    expect(calls).toEqual([]);
    const at = await c.run(); // 1 min
    expect(at).toBe(60_000);
    expect(calls).toEqual([LINE]);
    watch.dispose();
  });

  it('a draft with no check releases at the first read', async () => {
    const watch = new PrSettleWatch({
      read: async (): Promise<ChecksGrade> => ({ grade: 'none', headSha: HEAD, draft: true }),
      record: async () => true,
      enabled: () => true,
      observe: (taskId, url, verdict) => holds.observed(taskId, url, verdict),
      now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
    });
    await report(`done: ${URL1}`);
    watch.watch('wtask-1', URL1);
    await c.run();
    expect(calls).toEqual([LINE]);
    expect(watch.size()).toBe(0);
  });

  it('(e) red sends the same line', async () => {
    const reads: ChecksGrade[] = [{ grade: 'pending', headSha: HEAD }, { grade: 'red', headSha: HEAD, failing: ['lint'] }];
    const watch = new PrSettleWatch({
      read: async () => reads.shift() ?? null,
      record: async () => true,
      enabled: () => true,
      observe: (taskId, url, verdict) => holds.observed(taskId, url, verdict),
      now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
    });
    await report(`done: ${URL1}`);
    watch.watch('wtask-1', URL1);
    await c.run();
    expect(calls).toEqual([]);
    await c.run();
    expect(calls).toEqual([LINE]);
  });

  it('a failed first read releases at once; a failed read after a pending one does not', async () => {
    await report(`done: ${URL1} and ${URL2}`);
    holds.observed('wtask-1', URL1, 'pending');
    holds.observed('wtask-1', URL1, 'failed');
    expect(calls).toEqual([]);
    holds.observed('wtask-1', URL2, 'failed');
    expect(calls).toEqual([]);
    holds.observed('wtask-1', URL1, 'settled');
    expect(calls).toEqual([LINE]);
  });

  it('the wait runs out: the line goes, and a later read sends nothing more', async () => {
    await report(`done: ${URL1}`);
    holds.observed('wtask-1', URL1, 'pending');
    const at = await c.run();
    expect(at).toBe(CAP);
    expect(calls).toEqual([LINE]);
    holds.observed('wtask-1', URL1, 'settled');
    expect(calls).toEqual([LINE]);
  });

  it('(c) the brain moves the row during the hold: nothing is sent; a settle and the wait together send once', async () => {
    await report(`done: ${URL1}`);
    await ledger.update({ id: 'wtask-1', status: 'input_required', actor: BRAIN, expectedRev: 2, summary: 'why?' });
    holds.observed('wtask-1', URL1, 'settled');
    expect(calls).toEqual([]);

    await ledger.update({ id: 'wtask-1', status: 'review_requested', actor: WORKER, expectedRev: 3, summary: `fixed: ${URL1}` });
    expect(await c.run()).toBe(CAP);
    holds.observed('wtask-1', URL1, 'settled');
    expect(calls).toEqual([['ws-parent', 'ws-task', 'wtask-1', 'ledger.review_requested', 4]]);
  });

  it('a newer report replaces the hold without sending the old line', async () => {
    await report(`done: ${URL1}`);
    await ledger.update({ id: 'wtask-1', status: 'working', actor: BRAIN, expectedRev: 2 });
    await report(`again: ${URL2}`, 3);
    expect(holds.size()).toBe(1);
    holds.observed('wtask-1', URL1, 'settled');
    expect(calls).toEqual([]);
    holds.observed('wtask-1', URL2, 'settled');
    expect(calls).toEqual([['ws-parent', 'ws-task', 'wtask-1', 'ledger.review_requested', 4]]);
    expect(c.timers).toHaveLength(0);
  });

  it('(d) a start holds again only the lines still held, for the rest of their wait', async () => {
    await report(`done: ${URL1}`);
    expect(kept).toEqual([{ taskId: 'wtask-1', rev: 2, since: 0, urls: [URL1] }]);
    off();
    // A restart 10 min on: a fresh hold set over the same rows and store.
    c.setClock(10 * 60_000);
    c.timers.length = 0;
    holds = newHolds();
    off = installFanoutCallerLedgerNotify(() => false, (...a) => { calls.push(a); }, ledger, holds);
    expect(holds.size()).toBe(1);
    expect(c.timers.map((t) => t.at)).toEqual([CAP]);
    holds.observed('wtask-1', URL1, 'settled');
    expect(calls).toEqual([LINE]);
    expect(kept).toEqual([]);
    // Sent: a further start holds nothing, whatever the grade says.
    await ledger.recordPrGrade('wtask-1', URL1, { prNumber: 42, headSha: HEAD, grade: 'pending', at: 0 });
    off();
    holds = newHolds();
    off = installFanoutCallerLedgerNotify(() => false, (...a) => { calls.push(a); }, ledger, holds);
    expect(holds.size()).toBe(0);
    expect(calls).toEqual([LINE]);
  });

  it('a start after the wait ran out sends the line then; a row that moved on gets nothing', async () => {
    await report(`done: ${URL1}`);
    off();
    c.setClock(CAP + 1);
    holds = newHolds();
    off = installFanoutCallerLedgerNotify(() => false, (...a) => { calls.push(a); }, ledger, holds);
    expect(calls).toEqual([LINE]);
    expect(holds.size()).toBe(0);
    expect(kept).toEqual([]);

    await ledger.update({ id: 'wtask-1', status: 'working', actor: BRAIN, expectedRev: 2 });
    await report(`again: ${URL1}`, 3);
    await ledger.update({ id: 'wtask-1', status: 'input_required', actor: BRAIN, expectedRev: 4, summary: 'why?' });
    off();
    holds = newHolds();
    off = installFanoutCallerLedgerNotify(() => false, (...a) => { calls.push(a); }, ledger, holds);
    expect(holds.size()).toBe(0);
    expect(calls).toEqual([LINE]);
    expect(kept).toEqual([]);
  });

  it('a change of the wait applies to held lines: shorter moves the timer, 0 sends now', async () => {
    await report(`done: ${URL1}`);
    c.setClock(4 * 60_000);
    cap = 10 * 60_000;
    holds.reschedule();
    expect(c.timers.map((t) => t.at)).toEqual([10 * 60_000]);
    cap = 3 * 60_000;
    holds.reschedule();
    expect(calls).toEqual([LINE]);
    expect(holds.size()).toBe(0);
  });

  it('pull request status off: releaseAll sends every held line once', async () => {
    await report(`done: ${URL1}`);
    holds.releaseAll();
    holds.releaseAll();
    expect(calls).toEqual([LINE]);
    expect(kept).toEqual([]);
  });

  it('a report the brain set is not held', async () => {
    await ledger.update({ id: 'wtask-1', status: 'review_requested', actor: BRAIN, expectedRev: 1, summary: `done: ${URL1}` });
    expect(holds.size()).toBe(0);
    expect(kept).toEqual([]);
  });
});

describe('the held line store', () => {
  it('keeps records across a reload and drops what is not shaped', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-review-hold-store-'));
    try {
      const file = path.join(dir, 'holds.json');
      const s = fileHoldStore(() => file);
      expect(s.load()).toEqual([]);
      s.save([{ taskId: 't1', rev: 2, since: 5, urls: [URL1] }]);
      expect(fileHoldStore(() => file).load()).toEqual([{ taskId: 't1', rev: 2, since: 5, urls: [URL1] }]);
      expect(readHeldLineRecords({ holds: [{ taskId: 't1', rev: 'x', since: 1, urls: [URL1] }, { taskId: 't2', rev: 1, since: 1, urls: [] }, null] })).toEqual([]);
      expect(readHeldLineRecords('nope')).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('onPrStatusTurnedOff', () => {
  it('runs on a switch from on to off only', () => {
    let n = 0;
    const off = onPrStatusTurnedOff(() => { n += 1; });
    try {
      setPrStatusEnabled(true);
      setPrStatusEnabled(false);
      setPrStatusEnabled(false);
      setPrStatusEnabled(true);
      expect(n).toBe(1);
    } finally {
      off();
      setPrStatusEnabled(true);
    }
  });
});
