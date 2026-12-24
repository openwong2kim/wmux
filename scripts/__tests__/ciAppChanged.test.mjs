// ci.yml's `changes` job: the first-run e2e, a required check on a Windows and a
// macOS runner, passes on Linux without running only when no changed file is
// one the packaged app is built from.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { jobs } = YAML.parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8'));
const [filter] = jobs.changes.steps;
const NOT_APP = new RegExp(filter.env.NOT_APP);
const E2E = new RegExp(filter.env.E2E);
const skips = (file) => NOT_APP.test(file) && !E2E.test(file);
const legs = [jobs['first-run-e2e'], jobs['first-run-e2e-macos']];

describe("ci.yml's changes job", () => {
  it.each([
    'docs/SECURITY.md', 'docs/api/reference.md', 'changelog.d/3961.md', 'README.md', 'CHANGELOG.md',
    'src/main/pty/__tests__/shareReader.os.test.ts', 'src/daemon/__tests__/fixtures/x.json', 'src/renderer/a.test.tsx',
    'scripts/__tests__/ciAppChanged.test.mjs', 'integrations/claude/__tests__/fixtures/a.json',
    '.github/workflows/release.yml', '.github/dependabot.yml',
  ])('needs no e2e for %s', (file) => {
    expect(skips(file)).toBe(true);
  });

  it.each([
    'src/main/index.ts', 'src/test-utils/waitFor.ts', 'package.json', 'package-lock.json', 'forge.config.ts', 'LICENSE',
    'THIRD_PARTY_NOTICES', 'scripts/e2e-first-run.mjs', 'scripts/fixtures/fake-agents/claude', 'patches/x.patch',
    // Packaged, or compiled into a crate.
    'examples/plugins/office/README.md', 'core/wmux-term/vendor/vte/README.md', 'examples/plugins/office/__tests__/x.js',
    // What the e2e jobs are made of.
    '.github/workflows/ci.yml', '.github/actions/terminal-core/action.yml',
    // In a folder the package takes whole.
    'src/main/pty/shell-hooks/__tests__/fixture.sh', 'src/main/pty/shell-hooks/x.test.ts',
    // Looks like one on the list, and is not.
    'src/docs/x.ts', 'src/main/my.test.ts.bak', 'src/main/not__tests__/x.ts', 'src/main/changelog.d/x.ts',
  ])('runs it for %s', (file) => {
    expect(skips(file)).toBe(false);
  });

  it('packages nothing it calls no part of the app', () => {
    const forge = fs.readFileSync(path.join(ROOT, 'forge.config.ts'), 'utf8').replace(/\r\n/g, '\n');
    const resources = [...(/extraResource: \[(.*)\],\n/.exec(forge)?.[1] ?? '').matchAll(/'\.\/([^']+)'/g)].map((m) => m[1]);
    expect(resources).toContain('examples/plugins/office');
    const inside = (file) => [file, `${file}/x`, `${file}/__tests__/x`, `${file}/x.test.ts`];
    expect(resources.filter((file) => inside(file).some(skips))).toEqual([]);
  });

  it('counts a moved file under both names, and asks for the e2e when the list is not complete', () => {
    expect(filter.run).toContain('.previous_filename');
    // The count, and still the base and the commit this run was started for.
    expect(filter.run).toContain('[ "$now" = "$((listed)) $BASE $HEAD_SHA" ]');
    // Not a pull request, or one onto another branch than main: moved to main
    // later, it would keep a check its new file list has not earned.
    expect(filter.run).toContain('if [ "$EVENT" != "pull_request" ] || [ "$BASE" != "$DEFAULT_BRANCH" ]; then echo "app=true"');
    expect(filter.env.BASE).toBe('${{ github.event.pull_request.base.ref }}');
  });

  it('decides runner and steps of both legs, and no answer means they run', () => {
    for (const leg of legs) {
      expect([leg.needs].flat()).toContain('changes');
      expect(leg.if).toMatch(/^\$\{\{ !cancelled\(\) && /);
      expect(leg['runs-on']).toBe("${{ needs.changes.outputs.app == 'false' && 'ubuntu-latest' || matrix.os }}");
      const last = leg.steps.at(-1);
      expect(last.if).toBe("needs.changes.outputs.app == 'false'");
      for (const step of leg.steps.slice(0, -1)) expect(step.if, step.name ?? step.uses).toMatch(/^needs\.changes\.outputs\.app != 'false'( && |$)/);
    }
  });
});
