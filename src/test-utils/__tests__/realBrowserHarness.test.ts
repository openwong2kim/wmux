import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODES, requiredOnThisRunner } from '../realBrowserHarness';
import { chromeForRuntimeSuite } from '../runtimeChrome';
import { skipWithout } from '../missingTool';

// What keeps a skip from hiding a loss in our CI: on GitHub Actions a missing
// Chrome, git or terminal core fails; on anybody else's machine it skips, also
// with CI set, as containers and coding agents do.
const headless = MODES[0];

afterEach(() => vi.unstubAllEnvs());

describe('a test whose browser or tool is missing', () => {
  it('fails on GitHub Actions', () => {
    vi.stubEnv('GITHUB_ACTIONS', 'true');
    vi.stubEnv('CHROME_PATH', '/nowhere/chrome');
    expect(requiredOnThisRunner(headless)).toBe(true);
    expect(() => chromeForRuntimeSuite()).toThrow('CHROME_PATH names no file');
    expect(() => skipWithout('no such tool')).toThrow('no such tool');
  });

  it('a missing tool also fails in the gate (scripts/verify.sh)', () => {
    vi.stubEnv('GITHUB_ACTIONS', undefined);
    vi.stubEnv('WMUX_REQUIRE_TEST_TOOLS', '1');
    expect(() => skipWithout('no such tool')).toThrow('no such tool');
  });

  it('skips elsewhere, also with CI set', () => {
    vi.stubEnv('GITHUB_ACTIONS', undefined);
    vi.stubEnv('CI', '1');
    vi.stubEnv('CHROME_PATH', '/nowhere/chrome');
    expect(MODES.some((mode) => requiredOnThisRunner(mode))).toBe(false);
    expect(chromeForRuntimeSuite()).toBeUndefined();
  });
});
