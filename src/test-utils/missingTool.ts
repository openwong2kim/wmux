import { execFileSync } from 'node:child_process';
import { TestRunner } from 'vitest';
import { loadNativeTerminalCore } from '../shared/nativeTerminalCore';

/** Why a test that starts a real terminal cannot run here, or null when it can. */
export function coreMissing(): string | null {
  try {
    loadNativeTerminalCore('pty-v1');
    return null;
  } catch {
    return 'no terminal core: run `npm run build:terminal-core` and set WMUX_TERMINAL_CORE_MODULE';
  }
}

/** Why a test of code that needs git `major.minor` or later cannot run here, or null when it can. */
export function gitMissing([major, minor]: readonly [number, number, ...number[]]): string | null {
  const found = execFileSync('git', ['--version'], { encoding: 'utf8' }).trim();
  const [, a, b] = /(\d+)\.(\d+)/.exec(found) ?? [];
  return Number(a) > major || (Number(a) === major && Number(b) >= minor) ? null : `${found}, older than ${major}.${minor}`;
}

/** Why a test that locks a file or folder with chmod proves nothing here, or null when it does. */
export function ignoresFileModes(): string | null {
  return process.getuid?.() === 0 ? 'running as root, whom file modes do not stop' : null;
}

const logged = new Set<string>();

/**
 * Skips the running test when something it needs is missing, and says what.
 * Call it from a test or a beforeEach. On GitHub Actions everything is promised
 * (the workflows install or build it), and a gate must not pass on tests that
 * did not run (scripts/verify.sh sets WMUX_REQUIRE_TEST_TOOLS): in both it fails
 * the test instead, as a skip would read as green.
 */
export function skipWithout(missing: string | null): void {
  if (!missing) return;
  if (process.env.GITHUB_ACTIONS === 'true' || process.env.WMUX_REQUIRE_TEST_TOOLS === '1') {
    throw new Error(`this test must run here, but: ${missing}`);
  }
  // The default reporter does not print a skip's note: once per file.
  if (!logged.has(missing)) console.log(`skipped (${missing})`);
  logged.add(missing);
  TestRunner.getCurrentTest()!.context.skip(missing);
}
