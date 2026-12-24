// The Cross-Platform Baseline's legs (.github/workflows/ci-cross-platform-baseline.yml):
// what each runs, and that both jobs share one list of steps. That no lane runs
// twice is ciLanesOnce.test.mjs's.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { jobs } = YAML.parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci-cross-platform-baseline.yml'), 'utf8'));
const linux = jobs['baseline-linux'];
const macos = jobs['baseline-macos'];

describe('Cross-Platform Baseline legs', () => {
  it('runs on Linux what no other Linux job does, on the Node of ci.yml', () => {
    expect(linux.strategy.matrix.include.map((leg) => leg.command)).toEqual(['npm run test:linux', 'npm run test:runtime']);
    expect(linux.env.TEST_COMMAND).toBe('${{ matrix.command }}');
    const ci = YAML.parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')).jobs.validate;
    expect(linux.env.NODE_VERSION).toBe(ci.steps.find((s) => s.id === 'node').with['node-version']);
    expect(macos.env.NODE_VERSION).toBe('22');
    expect(linux.steps.find((s) => s.uses?.startsWith('actions/setup-node@')).with['node-version']).toBe('${{ env.NODE_VERSION }}');
  });

  it('fails on Linux when the terminal core is missing, instead of skipping its tests', () => {
    expect(linux.env.WMUX_REQUIRE_RUST_CORE).toBe('1');
    expect(linux.env.WMUX_TERMINAL_CORE_MODULE).toBe('${{ github.workspace }}/core/wmux-term/dist/native-core/index.cjs');
  });

  it('runs all of npm test on macOS, with the same steps', () => {
    expect(macos.env.TEST_COMMAND).toBe('npm test');
    expect(macos.steps).toEqual(linux.steps);
    expect(linux.steps.filter((s) => s.run === '${{ env.TEST_COMMAND }}')).toHaveLength(1);
  });

  it('runs macOS on pushes to main and by hand, not on pull requests, where Linux runs', () => {
    const workflow = YAML.parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci-cross-platform-baseline.yml'), 'utf8'));
    expect(Object.keys(workflow.on)).toEqual(['push', 'pull_request', 'workflow_dispatch']);
    expect(workflow.on.push.branches).toEqual(['main']);
    expect(macos.if).toBe("github.event_name != 'pull_request'");
    expect(linux.if).toBe("github.event_name != 'pull_request' || github.event.pull_request.draft == false");
  });

  it('gives every leg its own artifact names', () => {
    const reports = [...linux.strategy.matrix.include.map((leg) => leg.report), macos.env.REPORT];
    expect(new Set(reports).size).toBe(reports.length);
    // upload-artifact refuses a slash.
    for (const report of reports) expect(report).toMatch(/^[\w.-]+$/);
    const names = linux.steps.filter((s) => s.uses?.startsWith('actions/upload-artifact@')).map((s) => s.with.name);
    expect(names).toEqual(['test-report-baseline-${{ env.REPORT }}', 'test-report-retries-baseline-${{ env.REPORT }}']);
  });
});
