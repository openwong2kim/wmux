// The "Rerun abandoned macOS jobs" workflow
// (.github/workflows/rerun-abandoned-macos.yml): its decision function, taken
// from the workflow's own script, and the workflow's shape (trigger, token
// scope, no checkout, the job names it relies on).
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'rerun-abandoned-macos.yml');
const text = fs.readFileSync(WORKFLOW, 'utf8').replace(/\r\n/g, '\n');
const doc = YAML.parse(text);
const script = doc.jobs.rerun.steps[0].run;
const source = script.slice(script.indexOf('// decide:start'), script.indexOf('// decide:end'));
const { decide, superseded, newestFrom } = new Function(`${source}\nreturn { decide, superseded, newestFrom };`)();

const step = (status = 'completed', conclusion = 'success') => ({ name: 'step', status, conclusion });
const job = (name, conclusion, steps = [step()]) => ({ name, status: 'completed', conclusion, steps });
const E2E = 'first-run e2e (macos-15)';
const green = [job('checks', 'success'), job('validate (1/2)', 'success'), job('first-run e2e (windows-latest)', 'success')];

describe('decide', () => {
  it('reruns when the macOS e2e was cancelled with no step run', () => {
    expect(decide(1, [...green, job(E2E, 'cancelled', [])])).toMatchObject({ rerun: true, why: expect.stringContaining(E2E) });
  });

  it('reruns for a startup failure or an abandoned e2e whose steps never completed', () => {
    expect(decide(1, [...green, job(E2E, 'startup_failure', [])]).rerun).toBe(true);
    expect(decide(1, [...green, job(E2E, 'abandoned', [step('queued', null)])]).rerun).toBe(true);
  });

  it('does not rerun when another job failed for a real reason', () => {
    expect(decide(1, [...green, job('validate (2/2)', 'failure'), job(E2E, 'cancelled', [])])).toMatchObject({ rerun: false, why: expect.stringContaining('validate (2/2)') });
  });

  it('reruns a second attempt that lost its macOS runner again, but not a third', () => {
    expect(decide(2, [...green, job(E2E, 'cancelled', [])]).rerun).toBe(true);
    expect(decide(3, [...green, job(E2E, 'cancelled', [])])).toMatchObject({ rerun: false, why: expect.stringContaining('attempt 3') });
  });

  it('reruns a Cross-Platform Baseline run whose macOS leg was abandoned before any step', () => {
    const baseline = ['tests', 'runtime'].map((part) => job(`Baseline (ubuntu-22.04, ${part})`, 'success'));
    expect(decide(1, [...baseline, job('Baseline (macos-15)', 'cancelled', [])]).rerun).toBe(true);
    expect(decide(1, [...baseline, job('Baseline (macos-15)', 'failure')]).rerun).toBe(false);
    expect(decide(1, [...baseline, job('Baseline (macos-15)', 'cancelled', [step()])]).rerun).toBe(false);
  });

  it('does not rerun for an abandoned job that is not a macOS one', () => {
    expect(decide(1, [...green, job('validate (2/2)', 'cancelled', [])]).rerun).toBe(false);
  });

  it('does not rerun when the macOS e2e failed itself (its core build included), or ran steps before it stopped', () => {
    expect(decide(1, [...green, job(E2E, 'failure')]).rerun).toBe(false);
    expect(decide(1, [...green, job(E2E, 'cancelled', [step()])]).rerun).toBe(false);
  });

  it('does not rerun a run in which every job passed', () => {
    expect(decide(1, green).rerun).toBe(false);
  });

  it('reruns a Native hooks run whose macOS leg was abandoned before any step', () => {
    const hooks = [job('changes', 'success'), job('native-hooks (windows-x64)', 'success'), job('native-hooks (linux-x64)', 'success'), job('native-hooks (linux-arm64)', 'success')];
    expect(decide(1, [...hooks, job('native-hooks (macos-arm64)', 'cancelled', [])]).rerun).toBe(true);
    expect(decide(1, [...hooks, job('native-hooks (macos-arm64)', 'failure')]).rerun).toBe(false);
    expect(decide(1, [...hooks.slice(0, 3), job('native-hooks (linux-arm64)', 'failure'), job('native-hooks (macos-arm64)', 'cancelled', [])])).toMatchObject({ rerun: false, why: expect.stringContaining('linux-arm64') });
  });
});

describe('superseded', () => {
  const run = (id, event = 'pull_request') => ({ id, event });

  it('holds a pull request run back once a newer run of its workflow exists on the branch', () => {
    expect(superseded(run(1), run(2))).toBe(true);
    expect(superseded(run(1), run(1))).toBe(false);
    expect(superseded(run(1, 'workflow_dispatch'), run(2, 'workflow_dispatch'))).toBe(true);
  });

  it('never holds back a push run, whose commit has a concurrency group of its own', () => {
    expect(superseded(run(1, 'push'), run(2, 'push'))).toBe(false);
  });

  it('holds back a Baseline run on main once a newer commit has one: its macOS leg would take the waiting place back', () => {
    const baseline = (id) => ({ ...run(id, 'push'), path: '.github/workflows/ci-cross-platform-baseline.yml' });
    expect(superseded(baseline(1), baseline(2))).toBe(true);
    expect(superseded(baseline(2), baseline(2))).toBe(false);
    expect(superseded({ ...run(1, 'push'), path: '.github/workflows/ci.yml' }, run(2, 'push'))).toBe(false);
    // The path it knows is the workflow whose macOS leg shares the group.
    const { concurrency } = YAML.parse(fs.readFileSync(path.join(ROOT, baseline(1).path), 'utf8')).jobs['baseline-macos'];
    expect(concurrency.group).toContain("github.event_name == 'push' && 'main'");
  });

  it('does not hold back a run when the newest run cannot be read', () => {
    expect(superseded(run(1), undefined)).toBe(false);
  });
});

describe('newestFrom', () => {
  const run = (id, repo) => ({ id, head_repository: { full_name: repo } });

  it('skips newer runs from a fork branch of the same name', () => {
    const runs = [run(3, 'someone/wmux'), run(2, 'openwong2kim/wmux'), run(1, 'openwong2kim/wmux')];
    expect(newestFrom(runs, 'openwong2kim/wmux').id).toBe(2);
    expect(newestFrom(runs, 'someone/wmux').id).toBe(3);
  });

  it('finds nothing when the page has no run from that repository, so the next page is read', () => {
    expect(newestFrom([run(3, 'someone/wmux')], 'openwong2kim/wmux')).toBeUndefined();
    expect(newestFrom([], 'openwong2kim/wmux')).toBeUndefined();
  });
});

describe('api', () => {
  const apiSource = script.slice(script.indexOf('// api:start'), script.indexOf('// api:end'));
  const ok = (body) => ({ ok: true, status: 200, json: async () => body });
  const refused = (status) => ({ ok: false, status });
  /** The script's own `api`, against these answers (an Error is thrown), with its pauses recorded instead of waited. */
  function apiWith(answers) {
    const pauses = [];
    const methods = [];
    const signals = [];
    const fetch = async (_url, init) => {
      methods.push(init.method ?? 'GET');
      signals.push(init.signal);
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    };
    const setTimeout = (resolve, ms) => { pauses.push(ms); resolve(); };
    const api = new Function('fetch', 'setTimeout', 'console', `${apiSource}\nreturn api;`)(fetch, setTimeout, { log: () => undefined });
    return { api, pauses, methods, signals };
  }

  it('asks again after a 5xx or a lost connection, with a pause before each try', async () => {
    const { api, pauses } = apiWith([refused(502), new TypeError('fetch failed'), ok({ total_count: 1 })]);
    await expect(api('/jobs')).resolves.toEqual({ total_count: 1 });
    expect(pauses).toEqual([5_000, 15_000]);
  });

  it('gives every try a time limit of its own, and all of them fit into the job', async () => {
    const { api, signals } = apiWith([new DOMException('timed out', 'TimeoutError'), ok({})]);
    await expect(api('/jobs')).resolves.toEqual({});
    expect(signals).toHaveLength(2);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
    expect(signals[0]).not.toBe(signals[1]);
    const tryMs = Number(/TRY_MS = ([\d_]+)/.exec(apiSource)[1].replaceAll('_', ''));
    expect(3 * tryMs + 20_000).toBeLessThan(doc.jobs.rerun['timeout-minutes'] * 60_000);
  });

  it('gives up after the third 5xx and names it', async () => {
    const { api, methods } = apiWith([refused(502), refused(503), refused(500), ok({})]);
    await expect(api('/jobs')).rejects.toThrow('GET /jobs: 500');
    expect(methods).toHaveLength(3);
  });

  it('does not ask again after a 4xx', async () => {
    const { api, pauses } = apiWith([refused(404), ok({})]);
    await expect(api('/jobs')).rejects.toThrow('GET /jobs: 404');
    expect(pauses).toEqual([]);
  });

  it('sends the rerun request once: by a second try a newer run may have started', async () => {
    const { api, methods } = apiWith([refused(502), { ok: true, status: 201 }]);
    await expect(api('/rerun-failed-jobs', { method: 'POST' })).rejects.toThrow('POST /rerun-failed-jobs: 502');
    expect(methods).toEqual(['POST']);
  });
});

describe('the workflow', () => {
  it('runs after each workflow with a macOS job on pull requests completes, on a failed first or second attempt', () => {
    expect(doc.on).toEqual({ workflow_run: { workflows: ['CI', 'CI Cross-Platform Baseline', 'Native hooks', 'Native terminal core', 'Chrome pipe probe'], types: ['completed'] } });
    expect(doc.jobs.rerun.if).toContain("github.event.workflow_run.conclusion == 'failure'");
    expect(doc.jobs.rerun.if).toContain('github.event.workflow_run.run_attempt <= 2');
  });

  it('asks for actions: write and nothing else, and checks out nothing', () => {
    expect(doc.permissions).toEqual({ actions: 'write' });
    expect(doc.jobs.rerun.permissions).toEqual({ actions: 'write' });
    expect(text).not.toMatch(/uses:\s*actions\/checkout/);
    expect(text).not.toMatch(/secrets\./);
    expect(doc.jobs.rerun.steps).toHaveLength(1);
  });

  it('reads the run again right before the rerun and sends it only while the run is on the attempt it judged', () => {
    const before = script.indexOf('rerun-failed-jobs');
    const recheck = script.indexOf('now.run_attempt !== attempt');
    expect(recheck).toBeGreaterThan(0);
    expect(recheck).toBeLessThan(before);
    expect(script.match(/rerun-failed-jobs/g)).toHaveLength(1);
  });

  it('checks for a newer run before the rerun, and reads the run again when the rerun request is refused', () => {
    const before = script.indexOf('rerun-failed-jobs');
    expect(script.indexOf('superseded(now, newest)')).toBeGreaterThan(0);
    expect(script.indexOf('superseded(now, newest)')).toBeLessThan(before);
    expect(script.indexOf('newestFrom(runs, repo)')).toBeGreaterThan(0);
    expect(script.indexOf('newestFrom(runs, repo)')).toBeLessThan(script.indexOf('superseded(now, newest)'));
    expect(script.indexOf("newest == null && !listEnded")).toBeGreaterThan(0);
    expect(script.indexOf("newest == null && !listEnded")).toBeLessThan(before);
    const refused = script.slice(before);
    expect(refused).toContain('catch (err)');
    expect(refused).toContain('if (after.run_attempt === attempt) throw err;');
  });

  it('names jobs that exist in CI', () => {
    const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    expect(YAML.parse(ci).jobs['first-run-e2e-macos']).toMatchObject({
      name: 'first-run e2e (${{ matrix.os }})',
      'runs-on': "${{ needs.changes.outputs.app == 'false' && 'ubuntu-latest' || matrix.os }}",
      strategy: { matrix: { include: [{ os: 'macos-15' }] } },
    });
    expect(ci).toMatch(/^name: CI$/m);
    const baseline = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci-cross-platform-baseline.yml'), 'utf8');
    expect(baseline).toMatch(/^name: CI Cross-Platform Baseline$/m);
    expect(YAML.parse(baseline).jobs['baseline-macos']).toMatchObject({ name: 'Baseline (macos-15)', 'runs-on': 'macos-15' });
    const hooks = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'native-hooks.yml'), 'utf8');
    expect(hooks).toMatch(/^name: Native hooks$/m);
    expect(hooks).toContain('name: native-hooks (${{ matrix.name }})');
    expect(hooks).toContain('{ os: macos-15, name: macos-arm64 }');
  });

  // fail-fast would cancel the other legs with the abandoned one, and a run
  // with those is not rerun. Neither runs on a push, so a rerun can always meet
  // a newer run of its group, which `superseded` looks for.
  it.each([
    ['native-terminal-core.yml', 'Native terminal core', 'native-terminal', undefined],
    ['chrome-pipe-probe.yml', 'Chrome pipe probe', 'probe', 'probe (${{ matrix.os }})'],
  ])('names a job that exists in %s, whose other legs outlive a lost macOS runner', (file, name, id, jobName) => {
    const workflow = YAML.parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', file), 'utf8'));
    expect(workflow.name).toBe(name);
    expect(workflow.jobs[id].name).toBe(jobName);
    expect(workflow.jobs[id]).toMatchObject({ 'runs-on': '${{ matrix.os }}', strategy: { 'fail-fast': false } });
    expect(workflow.jobs[id].strategy.matrix.os).toContain('macos-15');
    expect(Object.keys(workflow.on)).not.toContain('push');
    const passed = job(`${id} (ubuntu-22.04)`, 'success');
    expect(decide(1, [passed, job(`${id} (macos-15)`, 'cancelled', [])]).rerun).toBe(true);
    expect(decide(1, [passed, job(`${id} (macos-15)`, 'failure')]).rerun).toBe(false);
  });
});
