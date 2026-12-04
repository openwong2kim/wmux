import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  IDLE_RISE_MAX_RECORDS,
  IdleRiseTracker,
  MAX_GAP_MS,
  SETTLE_MS,
  BACKGROUND_RUN_MAX_MS,
  detectIdleRises,
  idleRiseTracker,
  idleRiseReport,
  labelWithoutEmail,
  mergeIdleRises,
  paneUsageAccount,
  trackClaudeProcess,
  trackedQueryHandle,
  type IdleRiseRecord,
  type WorkSpan,
} from '../idleRise';
import type { UsageTrailSample } from '../usageTrail';

const MIN = 60 * 1000;
const H = 60 * MIN;
const T0 = Date.UTC(2026, 11, 3, 0, 0);
const R5 = Math.floor((T0 + 5 * H) / 1000);
const R7 = Math.floor((T0 + 6 * 24 * H) / 1000);

function s(atMin: number, s5: number, s7 = 10, r5 = R5, r7 = R7): UsageTrailSample {
  return { t: T0 + atMin * MIN, s5, r5, s7, r7 };
}

const watchedSince = T0 - H;

function detect(samples: UsageTrailSample[], work: WorkSpan[] = [], account = 'acc-1') {
  return detectIdleRises({ account, samples, work, panes: [], watchedSince });
}

describe('detectIdleRises', () => {
  it('records one rise across an idle span, bracketed by the readings that prove it', () => {
    const out = detect([s(0, 20), s(30, 20), s(60, 24), s(90, 32), s(120, 32)]);
    expect(out).toEqual([{ account: 'acc-1', window: '5h', from: T0 + 30 * MIN, to: T0 + 90 * MIN, points: 12, resetSec: R5, panesOpen: 0 }]);
  });

  it('adds small steps across the span (2 + 2 + 2 ≥ 5)', () => {
    expect(detect([s(0, 10), s(20, 12), s(40, 14), s(60, 16)])).toHaveLength(1);
  });

  it('records nothing for a rise while a pane on that account was running', () => {
    const work: WorkSpan[] = [{ start: T0 + 40 * MIN, end: T0 + 50 * MIN, account: 'acc-1' }];
    expect(detect([s(0, 20), s(30, 20), s(60, 24), s(90, 32)], work)
      .filter((r) => r.window === '5h' && r.from < T0 + 60 * MIN)).toEqual([]);
  });

  it('records nothing within the settle time after a turn ended', () => {
    const work: WorkSpan[] = [{ start: T0 - 30 * MIN, end: T0 + 25 * MIN, account: 'acc-1' }];
    // 25 + 10 min settle reaches past the 30-minute reading.
    expect(detect([s(30, 20), s(40, 30)], work)).toEqual([]);
  });

  it('a running pane on another account does not hold this one', () => {
    const work: WorkSpan[] = [{ start: T0, end: null, account: 'acc-2' }];
    expect(detect([s(0, 20), s(60, 30)], work)).toHaveLength(1);
  });

  it('a running pane whose account is unknown holds every account', () => {
    const work: WorkSpan[] = [{ start: T0 + 20 * MIN, end: T0 + 25 * MIN, account: null }];
    expect(detect([s(0, 20), s(60, 30)], work)).toEqual([]);
  });

  it('a 5h reset dropping to 0 is not a rise', () => {
    const next = R5 + 5 * 3600;
    expect(detect([s(0, 92), s(30, 95), s(60, 0, 10, next), s(90, 3, 10, next)])).toEqual([]);
  });

  it('does not join readings across a gap longer than the limit', () => {
    const gapMin = MAX_GAP_MS / MIN + 1;
    expect(detect([s(0, 20), s(gapMin, 40)])).toEqual([]);
  });

  it('judges nothing from before this process started watching (a restart ends the span)', () => {
    const out = detectIdleRises({ account: 'acc-1', samples: [s(0, 20), s(60, 40)], work: [], panes: [], watchedSince: T0 + 30 * MIN });
    expect(out).toEqual([]);
    // Readings later than start + settle are judged.
    const late = detectIdleRises({ account: 'acc-1', samples: [s(45, 20), s(90, 40)], work: [], panes: [], watchedSince: T0 + 30 * MIN });
    expect(late).toHaveLength(1);
  });

  it('judges the 7d window on its own', () => {
    const out = detect([s(0, 20, 30), s(60, 20, 37)]);
    expect(out.map((r) => [r.window, r.points])).toEqual([['7d', 7]]);
  });

  it('counts the panes on the account that were open in the span', () => {
    const out = detectIdleRises({
      account: 'acc-1', samples: [s(0, 20), s(60, 30)], work: [], watchedSince,
      panes: [
        { account: 'acc-1', open: T0 - H, close: null },
        { account: 'acc-1', open: T0 - 2 * H, close: T0 - H },
        { account: 'acc-2', open: T0, close: null },
      ],
    });
    expect(out[0].panesOpen).toBe(1);
  });
});

describe('mergeIdleRises', () => {
  const rec = (from: number, to: number, points: number): IdleRiseRecord => ({ account: 'a', window: '5h', from, to, points, resetSec: R5, panesOpen: 0 });

  it('updates a growing rise in place instead of adding one', () => {
    expect(mergeIdleRises([rec(1, 5, 6)], [rec(1, 9, 9)])).toEqual([rec(1, 9, 9)]);
  });

  it('keeps the newest records up to the cap', () => {
    const many = Array.from({ length: IDLE_RISE_MAX_RECORDS + 5 }, (_, i) => rec(i * 10, i * 10 + 5, 6));
    const out = mergeIdleRises([], many);
    expect(out).toHaveLength(IDLE_RISE_MAX_RECORDS);
    expect(out[0].to).toBe((IDLE_RISE_MAX_RECORDS + 4) * 10 + 5);
  });
});

describe('IdleRiseTracker', () => {
  function tracker() {
    let now = T0 - 2 * H;
    const t = new IdleRiseTracker(() => now, () => undefined);
    return { t, at: (min: number) => { now = T0 + min * MIN; } };
  }

  it('turns funnel statuses into working spans on the pane account', () => {
    const { t, at } = tracker();
    t.notePaneAccount('p1', 'acc-1');
    at(10); t.noteStatus('p1', 'running', 'Claude Code');
    at(20); t.noteStatus('p1', 'complete', undefined);
    expect(t.workSpans()).toEqual([{ start: T0 + 10 * MIN, end: T0 + 20 * MIN, account: 'acc-1' }]);
  });

  it('ignores the turns of a known non-Claude agent', () => {
    const { t, at } = tracker();
    t.notePaneAccount('p1', 'default');
    at(10); t.noteStatus('p1', 'running', 'Codex');
    expect(t.workSpans()).toEqual([]);
  });

  it('a pane that never got an account is unknown while running', () => {
    const { t, at } = tracker();
    at(10); t.noteStatus('restored', 'running', undefined);
    expect(t.workSpans()).toEqual([{ start: T0 + 10 * MIN, end: null, account: null }]);
  });

  it('a pane moved to another account in place holds every account from then on', () => {
    const { t, at } = tracker();
    t.notePaneAccount('p1', 'acc-1');
    at(10); t.noteStatus('p1', 'running', 'Claude Code');
    at(15); t.notePaneAccountUnknown('p1');
    expect(t.workSpans().map((w) => w.account)).toEqual([null, null]);
  });

  it('records a rise from the trail and updates it as the trail grows', () => {
    const { t, at } = tracker();
    at(120);
    t.noteTrail('acc-1', [s(0, 20), s(60, 26)]);
    t.noteTrail('acc-1', [s(0, 20), s(60, 26), s(90, 31)]);
    expect(t.all()['acc-1']).toEqual([expect.objectContaining({ from: T0, to: T0 + 90 * MIN, points: 11 })]);
  });

  it('keeps an open Claude turn as work when the pane names another agent mid-turn', () => {
    const { t, at } = tracker();
    t.notePaneAccount('p1', 'acc-1');
    at(10); t.noteStatus('p1', 'running', 'Claude Code');
    at(15); t.noteStatus('p1', undefined, 'Codex');
    at(20); t.noteStatus('p1', 'complete', undefined);
    expect(t.workSpans()).toEqual([{ start: T0 + 10 * MIN, end: T0 + 20 * MIN, account: 'acc-1' }]);
  });

  it('stores a rise only once work starting within the settle time could have been seen', () => {
    const { t, at } = tracker();
    t.notePaneAccount('p1', 'acc-1');
    at(62);
    t.noteTrail('acc-1', [s(0, 20), s(60, 26)]);
    expect(t.all()['acc-1']).toBeUndefined();
    // A turn starts 5 minutes after the rise's last reading: its settle covers it.
    at(65); t.noteStatus('p1', 'running', 'Claude Code');
    at(80); t.noteStatus('p1', 'complete', undefined);
    at(120); t.noteTrail('acc-1', [s(0, 20), s(60, 26)]);
    expect(t.all()['acc-1']).toBeUndefined();
  });

  it('closes a background run that never reported its end', () => {
    const { t, at } = tracker();
    at(0);
    t.beginBackgroundRun('stuck');
    at(BACKGROUND_RUN_MAX_MS / MIN + 1);
    expect(t.workSpans()).toEqual([{ start: T0, end: T0 + BACKGROUND_RUN_MAX_MS, account: null }]);
  });
});

describe('background run tracking pairs begin with end on every exit', () => {
  it('a background run holds every account until it ends', () => {
    let now = T0;
    const t = new IdleRiseTracker(() => now, () => undefined);
    const end = t.beginBackgroundRun('x');
    expect(t.workSpans()).toEqual([{ start: T0, end: null, account: null }]);
    now += MIN; end(); end();
    expect(t.workSpans()).toEqual([{ start: T0, end: T0 + MIN, account: null }]);
  });

  it('SDK query handle: ends when iteration throws', async () => {
    let ended = 0;
    async function* failing() { yield 1; throw new Error('boom'); }
    const h = trackedQueryHandle(failing(), () => { ended++; });
    await expect((async () => { for await (const x of h) void x; })()).rejects.toThrow('boom');
    expect(ended).toBe(1);
  });

  it('SDK query handle: ends when the caller leaves early, and on abort', async () => {
    let ended = 0;
    async function* forever() { for (;;) yield 1; }
    const h = trackedQueryHandle(forever(), () => { ended++; });
    for await (const x of h) { void x; break; }
    expect(ended).toBe(1);
    const ac = new AbortController();
    trackedQueryHandle(forever(), () => { ended++; }, ac.signal);
    ac.abort();
    expect(ended).toBe(2);
  });

  it('SDK query handle: other methods still reach the real handle', () => {
    const real = Object.assign((async function* () { /* empty */ })(), { interrupt: function (this: unknown) { return this; } });
    const h = trackedQueryHandle(real, () => undefined);
    expect(h.interrupt()).toBe(real);
  });

  it('A2A worker process: ends on a spawn error', () => {
    const proc = new EventEmitter();
    const open = () => idleRiseTracker.workSpans().filter((w) => w.end === null).length;
    const before = open();
    trackClaudeProcess(proc, 'worker');
    expect(open()).toBe(before + 1);
    proc.emit('error', new Error('ENOENT'));
    expect(open()).toBe(before);
    proc.emit('exit', 1);
    expect(open()).toBe(before);
  });

  it('terminal brain: the turn generator ends its run when it throws', async () => {
    // The adapter wraps its turn as `try { yield* turn } finally { end() }`;
    // the same shape here, failing mid-turn.
    let ended = 0;
    async function* send() {
      const end = () => { ended++; };
      try {
        yield* (async function* () { yield 1; throw new Error('pty died'); })();
      } finally {
        end();
      }
    }
    await expect((async () => { for await (const x of send()) void x; })()).rejects.toThrow('pty died');
    expect(ended).toBe(1);
  });
});

describe('paneUsageAccount', () => {
  const accounts = [{ id: 'acc-1', vendor: 'claude', configDir: '/Users/me/.wmux/accounts/claude-1' }];
  it('maps the default folder, a registered folder, and nothing else', () => {
    expect(paneUsageAccount({}, accounts, '/Users/me/.claude', false)).toBe('default');
    expect(paneUsageAccount({ CLAUDE_CONFIG_DIR: '/Users/me/.claude/' }, accounts, '/Users/me/.claude', false)).toBe('default');
    expect(paneUsageAccount({ CLAUDE_CONFIG_DIR: '/Users/me/.wmux/accounts/claude-1' }, accounts, '/Users/me/.claude', false)).toBe('acc-1');
    expect(paneUsageAccount({ CLAUDE_CONFIG_DIR: '/elsewhere' }, accounts, '/Users/me/.claude', false)).toBeNull();
    expect(paneUsageAccount({}, accounts, '/Users/me/.claude', true)).toBeNull();
  });
});

describe('report', () => {
  it('hides an email in the label and says outside usage is possible', () => {
    const text = idleRiseReport({ account: 'a', window: '5h', from: T0, to: T0 + H, points: 12, resetSec: R5, panesOpen: 2 }, 'Work (me@example.com)', '4.18.0');
    expect(text).not.toContain('me@example.com');
    expect(text).toContain('Rise: 12 percentage points');
    expect(text).toContain('wmux version: 4.18.0');
    expect(text).toContain('outside wmux');
    expect(labelWithoutEmail('a@b.co')).toBe('(email hidden)');
  });
});

void SETTLE_MS;
