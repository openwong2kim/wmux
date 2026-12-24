// ci.yml's macOS job: "first-run e2e (macos-15)" is a required check, and it
// waits for a hosted macOS runner once. It must not pass without the e2e, except
// on a pull request that cannot change the app (ciAppChanged.test.mjs).
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { jobs } = YAML.parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8'));
const macos = jobs['first-run-e2e-macos'];
const APP = "needs.changes.outputs.app != 'false'";
const index = (name) => macos.steps.findIndex((s) => s.name === name);

describe('first-run e2e (macos-15)', () => {
  it('is the only macOS job in ci.yml and waits for the `changes` job alone', () => {
    const onMacos = Object.entries(jobs).filter(([, job]) => JSON.stringify([job['runs-on'], job.strategy ?? {}]).includes('macos'));
    expect(onMacos.map(([id]) => id)).toEqual(['first-run-e2e-macos']);
    expect(macos.needs).toBe('changes');
  });

  it('reports its name through a one-entry matrix, so a draft leaves no skipped check under it', () => {
    expect(macos.name).toBe('first-run e2e (${{ matrix.os }})');
    expect(macos.strategy.matrix.include.map((leg) => leg.os)).toEqual(['macos-15']);
    // !cancelled(): a `changes` job that failed must not skip it either.
    expect(macos.if).toBe("${{ !cancelled() && (github.event_name != 'pull_request' || github.event.pull_request.draft == false) }}");
  });

  it('builds the core, packages and runs the e2e, and no step or job may fail quietly', () => {
    const core = index('Build the terminal core');
    expect(macos.steps[core]).toMatchObject({ if: `${APP} && runner.os == 'macOS'`, uses: './.github/actions/terminal-core' });
    expect(index('Install dependencies')).toBeLessThan(core);
    expect(core).toBeLessThan(index('Package'));
    expect(index('Package')).toBeLessThan(index('First-run scenario'));
    expect(macos.steps[index('Download the terminal core')].if).toBe(`${APP} && runner.os != 'macOS'`);
    for (const name of ['Package', 'Release bundle has no fake agent', 'First-run scenario']) expect(macos.steps[index(name)].if).toBe(APP);
    expect(macos['continue-on-error']).toBeUndefined();
    expect(macos.steps.filter((s) => s['continue-on-error'])).toEqual([]);
  });
});
