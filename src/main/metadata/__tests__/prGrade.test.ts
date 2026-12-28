import { describe, expect, it, vi } from 'vitest';
import { gradeChecks } from '../prChecksGrade';
import { PR_SETTLE_NONE_READS, PR_SETTLE_RECORD_TRIES, PR_SETTLE_SCHEDULE_MS, PR_SETTLE_WATCH_MAX, PrSettleWatch, type PrSettleVerdict } from '../PrSettleWatch';
import { reportTexts, startPrGrading, trustedPrHost } from '../prGradeHost';
import { extractPrUrls } from '../../../shared/prDragRef';
import type { ChecksGrade } from '../prChecksGrade';
import type { LedgerEntry, LedgerPrGrade } from '../../../shared/ledger';
import type { PrCheck } from '../../../shared/prReview';

const HEAD = 'c'.repeat(40);
const check = (name: string, bucket: PrCheck['bucket'], isRequired?: boolean): PrCheck => ({ name, workflow: 'ci', bucket, link: '', ...(isRequired === undefined ? {} : { isRequired }) });
const facts = (checks: PrCheck[], over: Partial<{ state: string; checksHeadOid: string | null; checksTruncated: boolean }> = {}) =>
  ({ state: 'OPEN', headRefOid: HEAD, checksHeadOid: HEAD, checks, checksTruncated: false, ...over });

describe('gradeChecks', () => {
  it('grades the required checks when any is required, every check otherwise', () => {
    expect(gradeChecks(facts([check('lint', 'fail', false), check('unit', 'pass', true)])).grade).toBe('green');
    expect(gradeChecks(facts([check('lint', 'fail'), check('unit', 'pass')]))).toEqual({ grade: 'red', headSha: HEAD, failing: ['lint'] });
    expect(gradeChecks(facts([check('unit', 'cancel', true), check('e2e', 'pending', true)])).grade).toBe('red');
    expect(gradeChecks(facts([check('unit', 'pass', true), check('e2e', 'pending', true)])).grade).toBe('pending');
    expect(gradeChecks(facts([check('docs', 'skipping')])).grade).toBe('green');
  });

  it('no check is none, checks of another commit are pending, an unsettled closed PR is closed', () => {
    expect(gradeChecks(facts([])).grade).toBe('none');
    expect(gradeChecks(facts([check('unit', 'pass')], { checksHeadOid: 'd'.repeat(40) })).grade).toBe('pending');
    expect(gradeChecks(facts([check('unit', 'pending')], { state: 'MERGED' })).grade).toBe('closed');
    expect(gradeChecks(facts([check('unit', 'pass')], { state: 'MERGED' })).grade).toBe('green');
  });

  it('a list cut short is never green: red on a failure seen, pending otherwise', () => {
    expect(gradeChecks(facts([check('unit', 'pass')], { checksTruncated: true })).grade).toBe('pending');
    expect(gradeChecks(facts([], { checksTruncated: true })).grade).toBe('pending');
    expect(gradeChecks(facts([check('unit', 'fail')], { checksTruncated: true })).grade).toBe('red');
  });
});

describe('extractPrUrls / reportTexts', () => {
  it('takes whole PR URLs in order, once each, at most the cap', () => {
    const text = 'Opened https://github.com/acme/app/pull/42. See https://github.com/acme/app/pull/42/files and https://github.com/acme/app/pull/7';
    expect(extractPrUrls([text])).toEqual(['https://github.com/acme/app/pull/42', 'https://github.com/acme/app/pull/7']);
    expect(extractPrUrls(['https://github.com/a/b/pull/1 https://github.com/a/b/pull/2'], 1)).toEqual(['https://github.com/a/b/pull/1']);
    expect(extractPrUrls(['http://github.com/a/b/pull/1', undefined])).toEqual([]);
  });

  it('reads the summary and evidence this write supplied: summary, item summaries, outputs and locations', () => {
    const report = { summary: 'done', evidence: { summary: 's', items: [
      { kind: 'command' as const, status: 'passed' as const, summary: 'i1', command: 'gh pr view', output: 'o1' },
      { kind: 'artifact' as const, status: 'verified' as const, summary: 'i2', location: 'l2' },
    ] } };
    expect(reportTexts(report)).toEqual(['done', 's', 'i1', 'o1', 'i2', 'l2']);
    expect(reportTexts(undefined)).toEqual([]);
  });

  it('drops the last word of a summary the ledger cut only, which may be a cut URL', () => {
    const long = `${'x '.repeat(1022)}https://github.com/a/b/pull/12`;
    expect(extractPrUrls(reportTexts({ summary: long, summaryCut: true }))).toEqual([]);
    // Long but whole: its URL counts.
    expect(extractPrUrls(reportTexts({ summary: long }))).toEqual(['https://github.com/a/b/pull/12']);
  });

  it('trusts github.com and the host of the task\'s own repository only', () => {
    const task = { dispatch: { origin: { kind: 'pane' as const }, repoKey: 'ghe.corp.example/acme/app' } };
    expect(trustedPrHost('https://github.com/acme/app/pull/1', {})).toBe(true);
    expect(trustedPrHost('https://ghe.corp.example/acme/app/pull/1', task)).toBe(true);
    expect(trustedPrHost('https://ghe.corp.example/acme/app/pull/1', {})).toBe(false);
    expect(trustedPrHost('https://attacker.example/a/b/pull/1', task)).toBe(false);
  });
});

/** A watch on a hand-driven clock: `run()` fires the next due timer. */
function rig(reads: Array<ChecksGrade | null>, opts: { enabled?: () => boolean; keep?: (taskId: string) => boolean } = {}) {
  let clock = 0;
  const timers: Array<{ at: number; fn: () => void; id: number }> = [];
  let next = 1;
  const recorded: Array<{ taskId: string; url: string; grade: LedgerPrGrade }> = [];
  const observed: Array<{ taskId: string; verdict: PrSettleVerdict; at: number }> = [];
  const read = vi.fn(async () => (reads.length > 1 ? reads.shift()! : reads[0]));
  const watch = new PrSettleWatch({
    read,
    enabled: opts.enabled ?? (() => true),
    observe: (taskId, _url, verdict) => { observed.push({ taskId, verdict, at: clock }); },
    record: async (taskId, url, grade) => {
      recorded.push({ taskId, url, grade });
      return opts.keep ? opts.keep(taskId) : true;
    },
    now: () => clock,
    setTimer: (fn, ms) => {
      const id = next++;
      timers.push({ at: clock + ms, fn, id });
      return id;
    },
    clearTimer: (id) => {
      const i = timers.findIndex((t) => t.id === id);
      if (i >= 0) timers.splice(i, 1);
    },
  });
  const run = async () => {
    timers.sort((a, b) => a.at - b.at);
    const t = timers.shift();
    if (!t) return null;
    clock = t.at;
    t.fn();
    await new Promise((r) => setTimeout(r, 0));
    return t.at;
  };
  return { watch, recorded, observed, read, run, timers };
}

const pending: ChecksGrade = { grade: 'pending', headSha: HEAD };
const URL1 = 'https://github.com/acme/app/pull/42';

describe('PrSettleWatch', () => {
  it('reads on the written schedule and records only a change; still pending at 2 h is unsettled', async () => {
    const r = rig([pending]);
    r.watch.watch('t1', URL1);
    const at: number[] = [];
    for (let i = 0; i < PR_SETTLE_SCHEDULE_MS.length + 2; i++) {
      const fired = await r.run();
      if (fired === null) break;
      at.push(fired);
    }
    expect(at).toEqual([...PR_SETTLE_SCHEDULE_MS]);
    expect(PR_SETTLE_SCHEDULE_MS.at(-1)).toBe(2 * 60 * 60_000);
    expect(r.recorded.map((x) => x.grade.grade)).toEqual(['pending', 'unsettled']);
    expect(r.recorded[0].grade).toMatchObject({ prNumber: 42, headSha: HEAD, at: 0 });
    expect(r.watch.size()).toBe(0);
  });

  it('no check by the last read is none (pending before it); red ends the watch with the names', async () => {
    const none = rig([{ grade: 'none', headSha: HEAD }]);
    none.watch.watch('t1', URL1);
    while ((await none.run()) !== null) { /* drain */ }
    expect(none.recorded.map((x) => x.grade.grade)).toEqual(['pending', 'none']);

    const red = rig([pending, { grade: 'red', headSha: HEAD, failing: ['lint'] }]);
    red.watch.watch('t1', URL1);
    await red.run();
    await red.run();
    expect(red.recorded.map((x) => x.grade)).toEqual([
      expect.objectContaining({ grade: 'pending' }),
      expect.objectContaining({ grade: 'red', failing: ['lint'] }),
    ]);
    expect(red.timers).toHaveLength(0);
  });

  it('one watch per PR: a second task joins it and gets the last grade at once; a gone task is dropped', async () => {
    const r = rig([pending], { keep: (id) => id !== 'gone' });
    r.watch.watch('t1', URL1);
    await r.run();
    r.watch.watch('t2', URL1);
    r.watch.watch('gone', URL1);
    await new Promise((res) => setTimeout(res, 0));
    expect(r.watch.size()).toBe(1);
    expect(r.recorded.map((x) => x.taskId)).toEqual(['t1', 't2', 'gone']);
    expect(r.read).toHaveBeenCalledTimes(1);
  });

  it('past the cap a PR is read once, and an unsettled reading is recorded as unsettled', async () => {
    const r = rig([pending]);
    for (let i = 1; i <= PR_SETTLE_WATCH_MAX + 1; i++) r.watch.watch(`t${i}`, `https://github.com/acme/app/pull/${i}`);
    for (let i = 0; i < PR_SETTLE_WATCH_MAX + 1; i++) await r.run();
    const over = r.recorded.find((x) => x.url.endsWith(`/${PR_SETTLE_WATCH_MAX + 1}`));
    expect(over?.grade.grade).toBe('unsettled');
    expect(r.watch.size()).toBe(PR_SETTLE_WATCH_MAX);
  });

  it('switched off: nothing is started, and a running watch ends at its next read without recording', async () => {
    let on = true;
    const r = rig([pending], { enabled: () => on });
    r.watch.watch('t1', URL1);
    await r.run();
    on = false;
    await r.run();
    expect(r.recorded).toHaveLength(1);
    expect(r.watch.size()).toBe(0);
    r.watch.watch('t2', URL1);
    expect(r.watch.size()).toBe(0);
  });

  it('a failed read records nothing and tries again at the next step; dispose clears the timers', async () => {
    const r = rig([null]);
    r.watch.watch('t1', URL1);
    await r.run();
    expect(r.recorded).toHaveLength(0);
    expect(r.timers).toHaveLength(1);
    r.watch.dispose();
    expect(r.timers).toHaveLength(0);
  });
});

describe('startPrGrading', () => {
  const row = (over: Partial<LedgerEntry> = {}): LedgerEntry => ({
    id: 'wtask-1', taskWorkspaceId: 'ws-t', ownerWorkspaceId: 'ws-o', title: 'Fix login', status: 'review_requested',
    rev: 2, updatedAt: 0, updatedBy: { kind: 'worker', workspaceId: 'ws-t' }, ...over,
  } as LedgerEntry);

  it('grades the PRs of a report only, records them, sends a red one to the Inbox and tells the Bots page', async () => {
    let listener: ((t: { entry: LedgerEntry; to: LedgerEntry['status']; summary?: string; report?: { summary?: string } }) => void) | null = null;
    const recordPrGrade = vi.fn(async () => ({ entry: row({ dispatch: { origin: { kind: 'bot', botId: 'b1' } } }), changed: true }));
    const red = vi.fn();
    const botTaskChanged = vi.fn();
    const laneFacts = vi.fn(async () => ({ ok: true as const, value: { ...facts([check('lint', 'fail')]), number: 42 } as never }));
    const stop = startPrGrading({
      onTransition: (fn) => { listener = fn; return () => { listener = null; }; },
      recordPrGrade, laneFacts, enabled: () => true, red, botTaskChanged, notRed: vi.fn(), rows: () => [],
    });
    listener!({ entry: row(), to: 'working', report: { summary: `${URL1}` } });
    // A report that supplied nothing: the row's older summary is not read.
    listener!({ entry: row(), to: 'review_requested', summary: `PR ${URL1}`, report: {} });
    listener!({ entry: row(), to: 'review_requested', report: { summary: 'PR https://attacker.example/a/b/pull/1' } });
    expect(laneFacts).not.toHaveBeenCalled();
    listener!({ entry: row(), to: 'review_requested', report: { summary: `PR ${URL1}` } });
    await vi.waitFor(() => expect(red).toHaveBeenCalledWith({ url: URL1, prNumber: 42, headSha: HEAD, failing: ['lint'], taskTitle: 'Fix login' }), { timeout: 5_000 });
    expect(laneFacts).toHaveBeenCalledWith('github.com/acme/app', 42);
    expect(recordPrGrade).toHaveBeenCalledWith('wtask-1', URL1, expect.objectContaining({ grade: 'red' }));
    expect(botTaskChanged).toHaveBeenCalled();
    stop();
    expect(listener).toBeNull();
  });

  it.each([true, false])('a merged PR keeps its red grade and has no to-do (grade changed: %s)', async (changed) => {
    let listener: ((t: { entry: LedgerEntry; to: LedgerEntry['status']; report?: { summary?: string } }) => void) | null = null;
    const red = vi.fn();
    const notRed = vi.fn();
    const recordPrGrade = vi.fn(async () => ({ entry: row(), changed }));
    const laneFacts = vi.fn(async () => ({ ok: true as const, value: { ...facts([check('lint', 'fail')], { state: 'MERGED' }), number: 42 } as never }));
    const stop = startPrGrading({
      onTransition: (fn) => { listener = fn; return () => undefined; },
      recordPrGrade, laneFacts, enabled: () => true, red, botTaskChanged: vi.fn(), notRed, rows: () => [],
    });
    listener!({ entry: row(), to: 'completed', report: { summary: URL1 } });
    await vi.waitFor(() => expect(notRed).toHaveBeenCalledWith(URL1), { timeout: 5_000 });
    expect(recordPrGrade).toHaveBeenCalledWith('wtask-1', URL1, expect.objectContaining({ grade: 'red' }));
    expect(red).not.toHaveBeenCalled();
    stop();
  });

  it('a later grade that is not red takes the red to-do off; a start re-arms pending grades within 2 h only', async () => {
    const notRed = vi.fn();
    const laneFacts = vi.fn(async () => ({ ok: true as const, value: { ...facts([check('unit', 'pass')]), number: 42 } as never }));
    const pend = (at: number) => ({ [URL1]: { prNumber: 42, headSha: HEAD, grade: 'pending' as const, at } });
    const stop = startPrGrading({
      onTransition: () => () => undefined,
      recordPrGrade: vi.fn(async () => ({ entry: row(), changed: true })),
      laneFacts, enabled: () => true, red: vi.fn(), botTaskChanged: vi.fn(), notRed,
      now: () => 3 * 60 * 60_000,
      rows: () => [row({ id: 'wtask-1', prGrades: pend(2 * 60 * 60_000) }), row({ id: 'wtask-2', prGrades: pend(0) })],
    });
    await vi.waitFor(() => expect(notRed).toHaveBeenCalledWith(URL1), { timeout: 5_000 });
    expect(laneFacts).toHaveBeenCalledTimes(1);
    stop();
  });

  it('a grade the ledger already held (a repeat) does not bring a dismissed to-do back', async () => {
    let listener: ((t: { entry: LedgerEntry; to: LedgerEntry['status']; report?: { summary?: string } }) => void) | null = null;
    const red = vi.fn();
    const recordPrGrade = vi.fn(async () => ({ entry: row(), changed: false }));
    const laneFacts = vi.fn(async () => ({ ok: true as const, value: { ...facts([check('lint', 'fail')]), number: 42 } as never }));
    const stop = startPrGrading({
      onTransition: (fn) => { listener = fn; return () => undefined; },
      recordPrGrade, laneFacts, enabled: () => true, red, botTaskChanged: vi.fn(), notRed: vi.fn(), rows: () => [],
    });
    listener!({ entry: row(), to: 'completed', report: { summary: URL1 } });
    await vi.waitFor(() => expect(recordPrGrade).toHaveBeenCalled(), { timeout: 5_000 });
    expect(red).not.toHaveBeenCalled();
    stop();
  });
});

describe('PrSettleWatch observe (the review line hold)', () => {
  it('no check a few reads in a row settles and is graded none; the watch goes on, and a check that starts grades it again', async () => {
    const r = rig([{ grade: 'none', headSha: HEAD }, { grade: 'none', headSha: HEAD }, { grade: 'none', headSha: HEAD }, pending, { grade: 'green', headSha: HEAD }]);
    r.watch.watch('t1', URL1);
    for (let i = 0; i < PR_SETTLE_NONE_READS; i++) await r.run();
    expect(r.observed.map((x) => x.verdict)).toEqual(['pending', 'pending', 'settled']);
    expect(r.observed.at(-1)?.at).toBe(PR_SETTLE_SCHEDULE_MS[PR_SETTLE_NONE_READS - 1]);
    expect(r.recorded.map((x) => x.grade.grade)).toEqual(['pending', 'none']);
    expect(r.watch.size()).toBe(1);
    await r.run();
    await r.run();
    expect(r.recorded.map((x) => x.grade.grade)).toEqual(['pending', 'none', 'pending', 'green']);
    expect(r.watch.size()).toBe(0);
  });

  it('a draft with no check is final at once: none is kept and the watch ends', async () => {
    const r = rig([{ grade: 'none', headSha: HEAD, draft: true }]);
    r.watch.watch('t1', URL1);
    await r.run();
    expect(r.recorded.map((x) => x.grade.grade)).toEqual(['none']);
    expect(r.observed.map((x) => x.verdict)).toEqual(['settled']);
    expect(r.watch.size()).toBe(0);
  });

  it('a failed read is failed, a pending one pending, red settled; a joining task is told the last verdict', async () => {
    const r = rig([null, pending, pending, { grade: 'red', headSha: HEAD, failing: ['lint'] }]);
    r.watch.watch('t1', URL1);
    await r.run();
    await r.run();
    r.watch.watch('t2', URL1);
    expect(r.observed.map((x) => `${x.taskId}:${x.verdict}`)).toEqual(['t1:failed', 't1:pending']);
    await Promise.resolve();
    expect(r.observed.map((x) => `${x.taskId}:${x.verdict}`)).toEqual(['t1:failed', 't1:pending', 't2:pending']);
    await r.run();
    await r.run();
    expect(r.observed.slice(-2).map((x) => `${x.taskId}:${x.verdict}`)).toEqual(['t1:settled', 't2:settled']);
  });

  it('the same task reporting again is told the last verdict', async () => {
    const r = rig([{ grade: 'none', headSha: HEAD }]);
    r.watch.watch('t1', URL1);
    for (let i = 0; i < PR_SETTLE_NONE_READS; i++) await r.run();
    expect(r.observed.at(-1)?.verdict).toBe('settled');
    r.watch.watch('t1', URL1);
    await Promise.resolve();
    expect(r.observed.map((x) => x.verdict)).toEqual(['pending', 'pending', 'settled', 'settled']);
  });

  it('a draft is flagged by gradeChecks', () => {
    expect(gradeChecks({ ...facts([]), isDraft: true })).toEqual({ grade: 'none', headSha: HEAD, draft: true });
    expect(gradeChecks({ ...facts([]), isDraft: false })).toEqual({ grade: 'none', headSha: HEAD });
  });
});

describe('PrSettleWatch resume, last read and retries', () => {
  it('a resumed watch runs the rest of its schedule only', async () => {
    const r = rig([pending]);
    // First pending 115 min ago: one read at 120 min, then unsettled.
    r.watch.watch('t1', URL1, -115 * 60_000);
    const fired: number[] = [];
    let at: number | null;
    while ((at = await r.run()) !== null) fired.push(at);
    expect(fired).toEqual([5 * 60_000]);
    expect(r.recorded.map((x) => x.grade.grade)).toEqual(['unsettled']);
  });

  it('a failed last read after a pending grade records unsettled', async () => {
    const reads: Array<ChecksGrade | null> = [pending, ...Array(PR_SETTLE_SCHEDULE_MS.length - 2).fill(pending), null, null];
    const r = rig(reads);
    r.watch.watch('t1', URL1);
    while ((await r.run()) !== null) { /* drain */ }
    expect(r.recorded.map((x) => x.grade.grade)).toEqual(['pending', 'unsettled']);
  });

  it('a grade the ledger failed to keep is tried again, then given up', async () => {
    let clock = 0;
    const timers: Array<{ at: number; fn: () => void }> = [];
    const record = vi.fn(async () => { throw new Error('disk full'); });
    const watch = new PrSettleWatch({
      read: async () => ({ grade: 'red', headSha: HEAD, failing: ['lint'] }),
      record, enabled: () => true, now: () => clock,
      setTimer: (fn, ms) => { const t = { at: clock + ms, fn }; timers.push(t); return t; },
      clearTimer: (t) => { timers.splice(timers.indexOf(t as never), 1); },
    });
    watch.watch('t1', URL1);
    for (let i = 0; i < 6 && timers.length > 0; i++) {
      timers.sort((a, b) => a.at - b.at);
      const t = timers.shift()!;
      clock = t.at;
      t.fn();
      await new Promise((res) => setTimeout(res, 0));
      await new Promise((res) => setTimeout(res, 0));
    }
    expect(record).toHaveBeenCalledTimes(PR_SETTLE_RECORD_TRIES);
    expect(timers).toHaveLength(0);
  });
});
