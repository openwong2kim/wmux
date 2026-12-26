// Cold start over many main runs (bench-history), judged per CPU.
//
// The per-run gate in perf-compare.mjs has to leave room for one runner's bad
// day, so a change that adds 100 ms passes it, and so did a dozen of them in a
// row: a start took 1.39 s in 3.37.0 and 1.99 s in 4.20.0, measured on one
// machine, and no run ever went red. Noise is what forces that room, and noise
// averages out: over 538 main runs the median of 20 runs in a row, each divided
// by its CPU's baseline, never moved more than 5% from 1. So the check here is
// on that median, and its limit can be 8%.
//
//   node scripts/perf-startup-trend.mjs --history <ndjson> --baseline <json>
//     Exit 0: within the limit, or not enough runs yet. Exit 1: slower.
//     Exit 2: usage or an unreadable file.
//   node scripts/perf-startup-trend.mjs --history <ndjson> --bless <json> [--since <ISO date>]
//     Rebuilds the baseline's per-CPU table from the trend. See
//     "Baseline update policy" in bench/README.md before using it.
//
// Runs only on pushes to main (perf.yml): a pull request has one run, not 20.
//
// NOTE: intentionally no shebang line (same repo gotcha as perf-compare.mjs).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPath } from './perf-compare.mjs';

export const TREND_WINDOW = 20;
export const TREND_RATIO = 1.08;
/** A CPU seen fewer times than this gets no entry of its own. */
export const MIN_RUNS_PER_CPU = 10;

const isMs = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;

export function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length === 0 ? null : s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** The trend's lines that name their CPU and have a cold start, oldest first. */
export function parseHistory(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; } // one bad line must not blind the check
    if (typeof r?.cpu === 'string' && r.cpu && isMs(r.coldFirstPtyDataBestMs)) rows.push(r);
  }
  return rows;
}

/**
 * `status`: 'ok' | 'slow' | 'fast' | 'too-few'. `ratio` is the median over the
 * last TREND_WINDOW runs of (this run's start / its CPU's baseline). Runs from
 * before the table was blessed are left out: they say nothing about the code
 * since. A CPU that is not in the table is left out too.
 */
export function judgeTrend(rows, byCpu, { window = TREND_WINDOW, limit = TREND_RATIO } = {}) {
  const cpus = byCpu?.cpus ?? {};
  const from = Date.parse(byCpu?.blessedAt ?? '') || 0;
  const usable = rows.filter((r) => Object.hasOwn(cpus, r.cpu) && isMs(cpus[r.cpu]?.bestMs) && !(Date.parse(r.ts) < from));
  const last = usable.slice(-window);
  if (last.length < window) return { status: 'too-few', ratio: null, runs: last.length, first: null, last: null };
  const ratio = median(last.map((r) => r.coldFirstPtyDataBestMs / cpus[r.cpu].bestMs));
  const status = ratio > limit ? 'slow' : ratio < 1 / limit ? 'fast' : 'ok';
  return { status, ratio, runs: last.length, first: last[0].commit ?? null, last: last.at(-1).commit ?? null };
}

/** The per-CPU table for the baseline file, from the trend. */
export function blessTable(rows, { since = null, now = new Date().toISOString() } = {}) {
  const used = since ? rows.filter((r) => Date.parse(r.ts) >= Date.parse(since)) : rows;
  const groups = new Map();
  for (const r of used) groups.set(r.cpu, [...(groups.get(r.cpu) ?? []), r]);
  const cpus = {};
  for (const [cpu, list] of [...groups].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (list.length < MIN_RUNS_PER_CPU) continue;
    cpus[cpu] = { bestMs: Math.round(median(list.map((r) => r.coldFirstPtyDataBestMs))), runs: list.length };
  }
  return {
    blessedAt: now,
    from: used[0]?.commit ?? null,
    to: used.at(-1)?.commit ?? null,
    cpus,
  };
}

const pct = (ratio) => `${ratio >= 1 ? '+' : ''}${((ratio - 1) * 100).toFixed(1)}%`;

export function describeTrend(v) {
  if (v.status === 'too-few') return `Cold start trend: ${v.runs} of ${TREND_WINDOW} runs since the baseline, nothing to judge yet.`;
  const span = `median of the last ${v.runs} main runs (${v.first}..${v.last}), each against its own CPU's baseline`;
  if (v.status === 'slow') {
    return `Cold start got slower: ${pct(v.ratio)}, limit ${pct(TREND_RATIO)} (${span}). `
      + 'No single run has to be red for this. `medianMarks` in the perf artifacts says which phase grew; '
      + 'see "Cold start trend" in bench/README.md.';
  }
  if (v.status === 'fast') return `Cold start got faster: ${pct(v.ratio)} (${span}). Consider re-blessing coldStartByCpu so the gain is kept.`;
  return `Cold start trend: ${pct(v.ratio)}, limit ${pct(TREND_RATIO)} (${span}).`;
}

function parseArgs(argv) {
  const args = { history: null, baseline: null, bless: null, since: null, summary: null };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    if (!Object.hasOwn(args, key) || argv[i + 1] === undefined) return null;
    args[key] = argv[++i];
  }
  return args.history && (args.baseline || args.bless) ? args : null;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    process.stderr.write('usage: perf-startup-trend.mjs --history <ndjson> (--baseline <json> [--summary <md>] | --bless <json> [--since <date>])\n');
    return 2;
  }
  let rows;
  let file;
  try {
    rows = parseHistory(fs.readFileSync(args.history, 'utf8'));
    file = JSON.parse(fs.readFileSync(args.bless ?? args.baseline, 'utf8'));
  } catch (err) {
    process.stderr.write(`error: ${err.message}\n`);
    return 2;
  }
  if (args.bless) {
    const table = blessTable(rows, { since: args.since });
    if (Object.keys(table.cpus).length === 0) {
      process.stderr.write(`error: no CPU has ${MIN_RUNS_PER_CPU} runs in that range; the table is unchanged\n`);
      return 2;
    }
    fs.writeFileSync(args.bless, JSON.stringify({ ...file, coldStartByCpu: table }, null, 2) + '\n', 'utf8');
    process.stdout.write(`${JSON.stringify(table, null, 2)}\n`);
    return 0;
  }
  const verdict = judgeTrend(rows, getPath(file, 'coldStartByCpu'));
  const text = describeTrend(verdict);
  if (verdict.status === 'slow') process.stdout.write(`::error::${text}\n`);
  else if (verdict.status === 'fast') process.stdout.write(`::notice::${text}\n`);
  else process.stdout.write(`${text}\n`);
  if (args.summary) {
    try { fs.appendFileSync(args.summary, `\n### Cold start trend\n\n${text}\n`, 'utf8'); } catch { /* the verdict does not depend on the summary */ }
  }
  return verdict.status === 'slow' ? 1 : 0;
}

if (process.argv[1] && fs.existsSync(process.argv[1])
    && fs.realpathSync.native(path.resolve(process.argv[1])).toLowerCase() === fs.realpathSync.native(fileURLToPath(import.meta.url)).toLowerCase()) {
  process.exit(main());
}
