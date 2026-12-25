// Pure-logic tests for scripts/perf-startup-trend.mjs: the check that sees a
// cold start getting slower a little at a time.
import { describe, it, expect } from 'vitest';
import { blessTable, describeTrend, judgeTrend, parseHistory, TREND_WINDOW } from '../perf-startup-trend.mjs';

const A = 'CPU A';
const B = 'CPU B';
const table = { blessedAt: '2026-01-01T00:00:00Z', cpus: { [A]: { bestMs: 1000 }, [B]: { bestMs: 2000 } } };
const run = (i, cpu, ms) => ({ ts: new Date(Date.UTC(2026, 0, 2, 0, i)).toISOString(), commit: `c${i}`, cpu, coldFirstPtyDataBestMs: ms });
// Alternating CPUs, each start `factor` times its own baseline.
const series = (n, factor, from = 0) => Array.from({ length: n }, (_, i) => {
  const cpu = i % 2 ? B : A;
  return run(from + i, cpu, table.cpus[cpu].bestMs * factor);
});

describe('judgeTrend', () => {
  it('passes at the baseline, whichever CPUs the runs landed on', () => {
    expect(judgeTrend(series(TREND_WINDOW, 1), table)).toMatchObject({ status: 'ok', ratio: 1 });
    const onlySlowCpu = Array.from({ length: TREND_WINDOW }, (_, i) => run(i, B, 2000));
    expect(judgeTrend(onlySlowCpu, table).status).toBe('ok');
  });

  it('goes red on a creep no single run would show', () => {
    expect(judgeTrend(series(TREND_WINDOW, 1.07), table).status).toBe('ok');
    const slow = judgeTrend(series(TREND_WINDOW, 1.1), table);
    expect(slow.status).toBe('slow');
    expect(describeTrend(slow)).toContain('+10.0%');
  });

  it('is not moved by a few bad runners', () => {
    const rows = series(TREND_WINDOW, 1);
    for (const i of [2, 7, 11, 19]) rows[i].coldFirstPtyDataBestMs *= 3;
    expect(judgeTrend(rows, table).status).toBe('ok');
  });

  it('reads the last window only, so a fix turns it green again', () => {
    const rows = [...series(TREND_WINDOW, 1.3), ...series(TREND_WINDOW, 1, TREND_WINDOW)];
    expect(judgeTrend(rows, table).status).toBe('ok');
    expect(judgeTrend(rows.slice(0, TREND_WINDOW), table).status).toBe('slow');
  });

  it('waits for a full window, and counts neither runs from before the table nor unknown CPUs', () => {
    expect(judgeTrend(series(TREND_WINDOW - 1, 2), table).status).toBe('too-few');
    expect(judgeTrend(series(TREND_WINDOW, 2), { ...table, blessedAt: '2026-06-01T00:00:00Z' })).toMatchObject({ status: 'too-few', runs: 0 });
    expect(judgeTrend(series(TREND_WINDOW, 2).map((r) => ({ ...r, cpu: 'CPU C' })), table)).toMatchObject({ status: 'too-few', runs: 0 });
    expect(judgeTrend(series(TREND_WINDOW, 2), undefined).status).toBe('too-few');
  });

  it('says when a gain should be kept', () => {
    expect(judgeTrend(series(TREND_WINDOW, 0.85), table).status).toBe('fast');
  });
});

describe('parseHistory', () => {
  it('skips lines without a CPU or a cold start, and broken ones', () => {
    const text = [
      JSON.stringify({ ts: 'x', commit: 'old', coldFirstPtyDataBestMs: 1000 }),
      '{ not json',
      '',
      JSON.stringify(run(1, A, null)),
      JSON.stringify(run(2, A, 1000)),
    ].join('\n');
    expect(parseHistory(text).map((r) => r.commit)).toEqual(['c2']);
  });
});

describe('blessTable', () => {
  it('takes each CPU\'s median and leaves out one seen too rarely', () => {
    const rows = [...Array.from({ length: 11 }, (_, i) => run(i, A, 1000 + i * 10)), run(20, B, 2000)];
    const t = blessTable(rows, { now: 'now' });
    expect(t).toEqual({ blessedAt: 'now', from: 'c0', to: 'c20', cpus: { [A]: { bestMs: 1050, runs: 11 } } });
  });

  it('reads from the date it is given', () => {
    const rows = [...Array.from({ length: 12 }, (_, i) => run(i, A, 5000)), ...Array.from({ length: 12 }, (_, i) => run(30 + i, A, 1000))];
    expect(blessTable(rows, { since: rows[12].ts }).cpus[A].bestMs).toBe(1000);
  });
});
