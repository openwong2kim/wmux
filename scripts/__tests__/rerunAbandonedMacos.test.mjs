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
const decide = new Function(`${source}\nreturn decide;`)();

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

  it('does not rerun a second attempt', () => {
    expect(decide(2, [...green, job(CORE, 'cancelled', []), job(E2E, 'failure')])).toMatchObject({ rerun: false, why: 'not the first attempt' });
  });

  it('does not rerun when the macOS core failed itself, or ran steps before it stopped', () => {
    expect(decide(1, [...green, job(CORE, 'failure'), job(E2E, 'failure')]).rerun).toBe(false);
    expect(decide(1, [...green, job(CORE, 'cancelled', [step()]), job(E2E, 'failure')]).rerun).toBe(false);
  });

  it('does not rerun a run without the macOS core job', () => {
    expect(decide(1, green).rerun).toBe(false);
  });
});

describe('the workflow', () => {
  it('runs after CI completes, on a failed first attempt only', () => {
    expect(doc.on).toEqual({ workflow_run: { workflows: ['CI'], types: ['completed'] } });
    expect(doc.jobs.rerun.if).toContain("github.event.workflow_run.conclusion == 'failure'");
    expect(doc.jobs.rerun.if).toContain('github.event.workflow_run.run_attempt == 1');
  });

  it('asks for actions: write and nothing else, and checks out nothing', () => {
    expect(doc.permissions).toEqual({ actions: 'write' });
    expect(doc.jobs.rerun.permissions).toEqual({ actions: 'write' });
    expect(text).not.toMatch(/uses:\s*actions\/checkout/);
    expect(text).not.toMatch(/secrets\./);
    expect(doc.jobs.rerun.steps).toHaveLength(1);
  });

  it('reads the run again right before the rerun and sends it only while the run is on its first attempt', () => {
    const before = script.indexOf('rerun-failed-jobs');
    const recheck = script.indexOf('now.run_attempt !== 1');
    expect(recheck).toBeGreaterThan(0);
    expect(recheck).toBeLessThan(before);
    expect(script.match(/rerun-failed-jobs/g)).toHaveLength(1);
  });

  it('names jobs that exist in CI', () => {
    const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    expect(ci).toContain(`name: ${CORE}`);
    expect(ci).toContain('first-run e2e (${{ matrix.os }})');
    expect(ci).toMatch(/^name: CI$/m);
  });
});
