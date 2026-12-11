// SignPath signing in release.yml under the release-signing policy.
//
// The SignPath Foundation requires a hand approval for every release signing
// request, so each signing step must wait long enough for a person to approve
// it: the action's own 600-second default would fail a release whose request
// sat a few minutes. And under release-signing the installer, like the helper
// and the native hook bridge, must be signed by our release certificate,
// pinned by thumbprint.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RELEASE = fs
  .readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.github', 'workflows', 'release.yml'),
    'utf8',
  )
  .replace(/\r\n/g, '\n');

const BUILD = RELEASE.slice(RELEASE.indexOf('\n  build:\n'), RELEASE.indexOf('\n  winget:\n'));

/** The text of one step, up to the next. */
function step(text, name) {
  const start = text.indexOf(`- name: ${name}\n`);
  expect(start, `step "${name}"`).toBeGreaterThanOrEqual(0);
  const next = text.indexOf('\n      - ', start + 1);
  return text.slice(start, next === -1 ? undefined : next);
}

const SIGN_STEPS = [
  'Sign computer-use helper via SignPath',
  'Sign native hook bridge via SignPath',
  'Sign Setup.exe via SignPath',
];

describe('release.yml SignPath signing', () => {
  it('every signing step waits for a hand approval, longer than the action default', () => {
    const wait = BUILD.match(/^ {6}SIGNPATH_WAIT_SECONDS: '(\d+)'$/m);
    expect(wait, 'SIGNPATH_WAIT_SECONDS in the build job env').not.toBeNull();
    expect(Number(wait[1])).toBeGreaterThanOrEqual(3600);
    const signSteps = [...BUILD.matchAll(/uses: signpath\/github-action-submit-signing-request@/g)];
    expect(signSteps.length).toBe(SIGN_STEPS.length);
    for (const name of SIGN_STEPS) {
      const text = step(BUILD, name);
      expect(text, name).toContain('wait-for-completion: true');
      expect(text, name).toContain('wait-for-completion-timeout-in-seconds: ${{ env.SIGNPATH_WAIT_SECONDS }}');
    }
  });

  it('under release-signing the installer must be Valid and signed by the pinned release certificate', () => {
    const replace = step(BUILD, 'Replace unsigned Setup.exe with the signed one');
    expect(replace).toContain('EXPECTED_THUMBPRINT: ${{ vars.SIGNPATH_RELEASE_SIGNER_THUMBPRINT }}');
    const gate = replace.slice(replace.indexOf("if ($env:SIGNING_POLICY_SLUG -eq 'release-signing') {"));
    expect(gate.length).toBeLessThan(replace.length);
    expect(gate).toMatch(/if \(\$sig\.Status -ne 'Valid'\) \{ Write-Error [^\n]*; exit 1 \}/);
    expect(gate).toMatch(
      /if \(-not \$env:EXPECTED_THUMBPRINT -or \$sig\.SignerCertificate\.Thumbprint -ne \$env:EXPECTED_THUMBPRINT\.ToUpper\(\)\) \{\n\s*Write-Error [^\n]*; exit 1/,
    );
  });
});
