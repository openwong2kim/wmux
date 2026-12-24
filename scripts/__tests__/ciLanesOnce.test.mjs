// Each test lane runs once per system, on a pull request and on a push to
// main: twice takes runners every other job then waits for, and none is a test
// that no longer runs. Read from the workflows as GitHub would: every job and
// step whose `if` holds for the event, on the system it asks for.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIR = path.join(ROOT, '.github', 'workflows');
const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const load = (name) => YAML.parse(fs.readFileSync(path.join(DIR, name), 'utf8'));
const ALL = fs.readdirSync(DIR).filter((name) => name.endsWith('.yml'));

/** What each way to run a whole lane covers. `core`: the unit files that load the terminal core. */
const LANES = {
  'npm run test:unit': ['unit', 'core'],
  'npm run test:integration': ['integration'],
  'npm run test:parallel': ['unit', 'core', 'integration'],
  'npm run test:linux': ['core', 'integration'],
  'npm run test:runtime': ['runtime'],
  'npm test': ['unit', 'core', 'integration', 'runtime'],
  'npx vitest run --config vitest.rust-engine.config.ts': ['daemon'],
};

/** A GitHub expression, evaluated: these workflows use only what JavaScript shares, and a few functions. */
function evaluate(expression, context) {
  const js = String(expression).replace(/^\$\{\{([\s\S]*)\}\}$/, '$1').replace(/([^=!])==([^=])/g, '$1===$2')
    // A property of something absent is empty, not an error.
    .replace(/\.(?=[a-zA-Z_])/g, '?.').replace(/\?\.([\w-]*-[\w-]*)/g, '?.["$1"]');
  const names = { ...context, always: () => true, cancelled: () => false, failure: () => false, success: () => true, format: (s, ...a) => s.replace(/\{(\d)\}/g, (_, i) => a[i]) };
  return new Function(...Object.keys(names), `return (${js});`)(...Object.values(names));
}
const fill = (text, context) => String(text).replace(/\$\{\{([\s\S]*?)\}\}/g, (_, e) => evaluate(e, context) ?? '');
const holds = (condition, context) => condition === undefined || Boolean(evaluate(condition, context));

function legsOf(job) {
  const matrix = job.strategy?.matrix;
  if (!matrix) return [{}];
  const { include = [], ...axes } = matrix;
  const names = Object.keys(axes);
  if (names.length === 0) return include;
  return names.reduce((legs, name) => legs.flatMap((leg) => axes[name].map((value) => ({ ...leg, [name]: value }))), [{}]);
}

const SYSTEM = { ubuntu: 'Linux', windows: 'Windows', macos: 'macOS' };

/** Every whole-lane run of one event: { lane, system, shard, of, job }. */
function laneRuns(github, workflows = ALL.map((name) => [name, load(name)])) {
  const runs = [];
  const visit = (name, doc, outer) => {
    for (const [id, job] of Object.entries(doc.jobs)) {
      // `needs`: the path filters answered that everything is affected.
      const needs = new Proxy({}, { get: () => ({ outputs: new Proxy({}, { get: () => 'true' }), result: 'success' }) });
      const base = { github, needs, vars: {}, secrets: {}, inputs: {}, env: { ...doc.env, ...job.env } };
      if (!holds(job.if, base)) continue;
      if (job.uses) {
        visit(path.basename(job.uses), load(path.basename(job.uses)), `${outer}${name}/`);
        continue;
      }
      for (const matrix of legsOf(job)) {
        const system = fill(job['runs-on'], { ...base, matrix });
        const context = { ...base, matrix, runner: { os: SYSTEM[system.split('-')[0]] } };
        context.env = Object.fromEntries(Object.entries({ ...doc.env, ...job.env }).map(([k, v]) => [k, /secrets|vars|steps/.test(v) ? '' : fill(v, context)]));
        for (const step of job.steps) {
          if (!step.run || !/\bvitest run\b|\bnpm (?:run )?test\b/.test(step.run + (step.run.includes('TEST_COMMAND') ? context.env.TEST_COMMAND : ''))) continue;
          const steps = new Proxy({}, { get: () => ({ outputs: {} }) });
          if (!holds(step.if, { ...context, steps })) continue;
          for (const line of fill(step.run, context).split('\n')) {
            const command = Object.keys(LANES).sort((a, b) => b.length - a.length).find((c) => line.includes(c) && !new RegExp(`${c}:`).test(line));
            const files = line.includes('vitest run') && /\S+\.test\.|\$\{suites/.test(line);
            if (!command) {
              // Naming its files is a check of its own; anything else that starts vitest must be known here.
              if (/\bvitest run\b/.test(line) && !files) throw new Error(`${name}: which lane is "${line.trim()}"?`);
              continue;
            }
            const [, shard = '1', of = '1'] = /--shard=(\d+)\/(\d+)/.exec(line) ?? [];
            for (const lane of LANES[command]) runs.push({ lane, system, shard: Number(shard), of: Number(of), job: `${outer}${name}/${id}` });
          }
        }
      }
    }
  };
  for (const [name, doc] of workflows) {
    const trigger = doc.on?.[github.event_name];
    if (!(github.event_name in (doc.on ?? {}))) continue;
    const branches = trigger?.branches;
    if (branches && !branches.includes(github.event_name === 'push' ? github.ref_name : github.base_ref)) continue;
    visit(name, doc, '');
  }
  return runs;
}

/** lane -> system -> the job that runs all of it; throws when one runs twice or in part. */
function table(runs) {
  const out = {};
  for (const { lane, system } of runs) {
    const same = runs.filter((r) => r.lane === lane && r.system === system);
    const jobs = [...new Set(same.map((r) => r.job))];
    if (jobs.length > 1) throw new Error(`${lane} runs ${jobs.length} times on ${system}: ${jobs.join(', ')}`);
    const shards = same.map((r) => r.shard).sort((a, b) => a - b);
    const want = Array.from({ length: same[0].of }, (_, i) => i + 1);
    if (shards.join() !== want.join()) throw new Error(`${lane} on ${system}: shards ${shards.join()} of ${same[0].of} in ${jobs[0]}`);
    (out[lane] ??= {})[system] = jobs[0];
  }
  return out;
}

const pullRequest = (base = 'main') => ({ event_name: 'pull_request', ref: 'refs/pull/1/merge', base_ref: base, event: { pull_request: { draft: false, number: 1 } } });
const PUSH = { event_name: 'push', ref: 'refs/heads/main', ref_name: 'main', base_ref: '', event: {} };
const CI = 'ci.yml';
const BASELINE = 'ci-cross-platform-baseline.yml';

describe('each lane runs once per system', () => {
  it('on a pull request onto main', () => {
    expect(table(laneRuns(pullRequest()))).toEqual({
      // Windows only when a pull request touches what every suite loads (windows.yml's paths).
      unit: { 'ubuntu-latest': `${CI}/validate`, 'windows-latest': 'windows.yml/windows' },
      core: { 'ubuntu-latest': `${CI}/validate`, 'ubuntu-22.04': `${BASELINE}/baseline-linux`, 'windows-latest': 'windows.yml/windows' },
      integration: { 'windows-latest': `${CI}/integration`, 'ubuntu-22.04': `${BASELINE}/baseline-linux` },
      runtime: { 'ubuntu-22.04': `${BASELINE}/baseline-linux` },
    });
  });

  it('on a push to main', () => {
    const macos = { 'macos-15': `${BASELINE}/baseline-macos` };
    expect(table(laneRuns(PUSH))).toEqual({
      unit: { 'ubuntu-latest': `${CI}/validate`, 'windows-latest': 'windows.yml/windows', ...macos },
      core: { 'ubuntu-latest': `${CI}/validate`, 'ubuntu-22.04': `${BASELINE}/baseline-linux`, 'windows-latest': 'windows.yml/windows', ...macos },
      integration: { 'windows-latest': `${CI}/integration`, 'ubuntu-22.04': `${BASELINE}/baseline-linux`, ...macos },
      runtime: { 'windows-latest': 'runtime.yml/validate-runtime', 'ubuntu-22.04': `${BASELINE}/baseline-linux`, ...macos },
    });
  });

  it('on a stacked pull request the daemon tests keep their Linux run: the Baseline does not run there', () => {
    const got = table(laneRuns(pullRequest('feat/below')));
    expect(got.daemon).toEqual({ 'ubuntu-22.04': 'native-terminal-core.yml/rust-engine-daemon.yml/linux-rust-daemon' });
    expect(got.integration).toEqual({ 'windows-latest': `${CI}/integration` });
  });

  it('every night, all of it on Windows, and the daemon tests on Linux', () => {
    const got = table(laneRuns({ event_name: 'schedule', ref: 'refs/heads/main', base_ref: '', event: {} }));
    for (const lane of ['unit', 'core', 'integration']) expect(got[lane]['windows-latest']).toBe('windows.yml/windows');
    expect(got.runtime['windows-latest']).toBe('runtime.yml/validate-runtime');
    expect(got.daemon).toEqual({ 'ubuntu-22.04': 'rust-engine-nightly.yml/rust-engine-daemon.yml/linux-rust-daemon' });
  });

  it('sees a second run and a missing shard', () => {
    const run = { lane: 'unit', system: 'x', shard: 1, of: 1, job: 'a' };
    expect(() => table([run, { ...run, job: 'b' }])).toThrow('unit runs 2 times on x: a, b');
    expect(() => table([{ ...run, of: 2 }])).toThrow('shards 1 of 2');
  });

  it('the lanes above are what the scripts run', () => {
    expect(scripts.test).toBe('npm run test:parallel && npm run test:runtime');
    expect(scripts['test:unit']).toBe('vitest run --project unit');
    expect(scripts['test:integration']).toBe('vitest run --project integration');
    expect(scripts['test:linux']).toBe('vitest run --config vitest.linux.config.ts');
    expect(scripts['test:runtime']).toBe('vitest run --config vitest.runtime.config.ts');
    expect(scripts['test:parallel'].startsWith('vitest run --exclude "**/*.runtime.test.ts"')).toBe(true);
  });
});
