// The "Gate" workflow (.github/workflows/gate.yml): scripts/verify.sh on a
// GitHub runner, started by hand. Its shape, and that it stays in step with
// ci.yml, whose node_modules cache it reads.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const WORKFLOWS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.github', 'workflows');
const read = (name) => fs.readFileSync(path.join(WORKFLOWS, name), 'utf8').replace(/\r\n/g, '\n');
const text = read('gate.yml');
const doc = YAML.parse(text);
const job = doc.jobs.verify;
const step = (steps, name) => steps.find((s) => s.name === name);

describe('the gate workflow', () => {
  it('runs only when started by hand, on ubuntu unless told otherwise', () => {
    expect(Object.keys(doc.on)).toEqual(['workflow_dispatch']);
    const { os } = doc.on.workflow_dispatch.inputs;
    expect(os).toMatchObject({ type: 'choice', default: 'ubuntu-latest' });
    expect(os.options).toContain('ubuntu-latest');
    expect(job['runs-on']).toBe('${{ inputs.os }}');
  });

  it('reads the code and nothing else, and has a time limit', () => {
    expect(doc.permissions).toEqual({ contents: 'read' });
    expect(Object.values(doc.jobs).some((j) => j.permissions)).toBe(false);
    expect(text).not.toMatch(/secrets\./);
    expect(job['timeout-minutes']).toBeLessThanOrEqual(75);
  });

  it('keeps one run per branch and runner', () => {
    expect(doc.concurrency).toEqual({ group: 'gate-${{ github.ref }}-${{ inputs.os }}', 'cancel-in-progress': true });
  });

  it('runs verify.sh last, on the whole history, against the core it has just built', () => {
    expect(job.steps[0].with['fetch-depth']).toBe(0);
    expect(job.env.WMUX_TERMINAL_CORE_MODULE).toBe('${{ github.workspace }}/dist/wmux-native/index.cjs');
    const last = job.steps.at(-1);
    expect(last.run).toBe('bash scripts/verify.sh');
    expect(last['continue-on-error']).toBeUndefined();
    expect(job.steps.at(-3).uses).toBe('./.github/actions/terminal-core');
  });

  it('builds the daemon bundle, and says so: without it two runtime suites skip and read as passed', () => {
    expect(job.steps.at(-2).run).toBe('npm run build:daemon');
    expect(job.steps.at(-1).env).toEqual({ WMUX_REQUIRE_DAEMON_BUNDLE: '1' });
  });

  it("looks for node_modules under ci.yml's cache key, with the same Node", () => {
    const { steps } = YAML.parse(read('ci.yml')).jobs.checks;
    const node = (list) => list.find((s) => s.id === 'node').with['node-version'];
    expect(step(job.steps, 'Restore node_modules').with).toEqual(step(steps, 'Restore node_modules').with);
    expect(node(job.steps)).toBe(node(steps));
  });
});
