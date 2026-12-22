// The "Rerun abandoned macOS core" workflow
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
const CORE = 'native core (macos-15)';
const E2E = 'first-run e2e (macos-15)';
const green = [job('checks', 'success'), job('validate (1/2)', 'success'), job('first-run e2e (windows-latest)', 'success')];

describe('decide', () => {
  it('reruns when the macOS core was cancelled with no step run and only its e2e failed after it', () => {
    expect(decide(1, [...green, job(CORE, 'cancelled', []), job(E2E, 'failure')])).toMatchObject({ rerun: true });
  });

  it('reruns for a startup failure or an abandoned core whose steps never completed', () => {
    expect(decide(1, [...green, job(CORE, 'startup_failure', []), job(E2E, 'failure')]).rerun).toBe(true);
    expect(decide(1, [...green, job(CORE, 'abandoned', [step('queued', null)]), job(E2E, 'failure')]).rerun).toBe(true);
  });

  it('does not rerun when another job failed for a real reason', () => {
    expect(decide(1, [...green, job('validate (2/2)', 'failure'), job(CORE, 'cancelled', []), job(E2E, 'failure')])).toMatchObject({ rerun: false, why: expect.stringContaining('validate (2/2)') });
  });

  it('reruns a second attempt that lost its macOS runner again, but not a third', () => {
    expect(decide(2, [...green, job(CORE, 'cancelled', []), job(E2E, 'failure')]).rerun).toBe(true);
    expect(decide(3, [...green, job(CORE, 'cancelled', []), job(E2E, 'failure')])).toMatchObject({ rerun: false, why: expect.stringContaining('attempt 3') });
  });

  it('reruns when the macOS e2e itself was abandoned after its core passed', () => {
    expect(decide(1, [...green, job(CORE, 'success'), job(E2E, 'cancelled', [])]).rerun).toBe(true);
    expect(decide(1, [...green, job(CORE, 'success'), job(E2E, 'cancelled', [step()])]).rerun).toBe(false);
  });

  it('reruns a Cross-Platform Baseline run whose macOS leg was abandoned before any step', () => {
    const baseline = ['tests 1/2', 'tests 2/2', 'runtime'].map((part) => job(`Baseline (ubuntu-22.04, ${part})`, 'success'));
    expect(decide(1, [...baseline, job('Baseline (macos-15)', 'cancelled', [])]).rerun).toBe(true);
    expect(decide(1, [...baseline, job('Baseline (macos-15)', 'failure')]).rerun).toBe(false);
    expect(decide(1, [...baseline, job('Baseline (macos-15)', 'cancelled', [step()])]).rerun).toBe(false);
  });

  it('does not rerun for an abandoned job that is not a macOS one', () => {
    expect(decide(1, [...green, job('validate (2/2)', 'cancelled', [])]).rerun).toBe(false);
  });

  it('does not rerun the macOS e2e failing on its own while its core passed', () => {
    expect(decide(1, [...green, job(CORE, 'success'), job(E2E, 'failure')]).rerun).toBe(false);
  });

  it('does not rerun when the macOS core failed itself, or ran steps before it stopped', () => {
    expect(decide(1, [...green, job(CORE, 'failure'), job(E2E, 'failure')]).rerun).toBe(false);
    expect(decide(1, [...green, job(CORE, 'cancelled', [step()]), job(E2E, 'failure')]).rerun).toBe(false);
  });

  it('does not rerun a run without the macOS core job', () => {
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

describe('the workflow', () => {
  it('runs after CI, the Cross-Platform Baseline or Native hooks completes, on a failed first or second attempt', () => {
    expect(doc.on).toEqual({ workflow_run: { workflows: ['CI', 'CI Cross-Platform Baseline', 'Native hooks'], types: ['completed'] } });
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
    expect(ci).toContain(`name: ${CORE}`);
    expect(ci).toContain('first-run e2e (${{ matrix.os }})');
    expect(ci).toMatch(/^name: CI$/m);
    const baseline = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci-cross-platform-baseline.yml'), 'utf8');
    expect(baseline).toMatch(/^name: CI Cross-Platform Baseline$/m);
    expect(YAML.parse(baseline).jobs['baseline-macos']).toMatchObject({ name: 'Baseline (macos-15)', 'runs-on': 'macos-15' });
    const hooks = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'native-hooks.yml'), 'utf8');
    expect(hooks).toMatch(/^name: Native hooks$/m);
    expect(hooks).toContain('name: native-hooks (${{ matrix.name }})');
    expect(hooks).toContain('{ os: macos-15, name: macos-arm64 }');
  });
});
