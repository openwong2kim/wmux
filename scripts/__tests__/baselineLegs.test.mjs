// The Cross-Platform Baseline's legs (.github/workflows/ci-cross-platform-baseline.yml):
// the Linux parts together run what `npm test` runs, once, and both jobs share
// one list of steps.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { jobs } = YAML.parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci-cross-platform-baseline.yml'), 'utf8'));
const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const linux = jobs['baseline-linux'];
const macos = jobs['baseline-macos'];

describe('Cross-Platform Baseline legs', () => {
  it('runs every shard of test:parallel and test:runtime once on Linux, which is what npm test runs', () => {
    expect(scripts.test).toBe('npm run test:parallel && npm run test:runtime');
    const commands = linux.strategy.matrix.include.map((leg) => leg.command);
    const shards = commands.flatMap((c) => /^npm run test:parallel -- --shard=(\d+)\/(\d+)$/.exec(c)?.slice(1).map(Number) ?? []);
    const count = shards[1];
    // Without this, a matrix with no shard at all would leave count undefined and pass.
    expect(count).toBe(2);
    expect(commands.slice().sort()).toEqual([
      ...Array.from({ length: count }, (_, i) => `npm run test:parallel -- --shard=${i + 1}/${count}`),
      'npm run test:runtime',
    ]);
    expect(linux.env.TEST_COMMAND).toBe('${{ matrix.command }}');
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
