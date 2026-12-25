// A program in a Windows pane that starts a child outside its job
// (CREATE_BREAKAWAY_FROM_JOB), through a real PTY on the built core. Windows
// refuses such a start unless the pane's job allows it. Windows only.

import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnTerminalPty, type TerminalPty } from '../terminalPty';
import { RIG_SELF_EXIT_MS, isAlive, startAwaySource } from '../../test-utils/windowsCrashRig';
import { trackedTempDir } from '../../test-utils/trackedTempDir';
import { waitFor } from '../../test-utils/waitFor';

/** Only processes this file started; each is killed by pid in afterEach. */
const started = new Set<number>();
let pty: TerminalPty | undefined;
afterEach(() => {
  try { pty?.kill(); } catch { /* exited */ }
  pty?.dispose?.();
  pty = undefined;
  for (const pid of started) { try { process.kill(pid); } catch { /* gone */ } }
  started.clear();
});

describe.skipIf(process.platform !== 'win32')('A program started outside the pane job', () => {
  it('starts, and goes on when the pane is closed; an ordinary child ends with the pane', async () => {
    const pidFile = path.join(trackedTempDir('wmux-breakaway-'), 'pids');
    const idle = `"${process.execPath}" -e "setTimeout(() => {}, ${RIG_SELF_EXIT_MS})"`;
    const script = [
      startAwaySource(),
      // Detached: a plain child is in node's own kill-on-close job, which would end it with this program.
      `const child = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${RIG_SELF_EXIT_MS})'], { detached: true, stdio: 'ignore' });`,
      `require('fs').writeFileSync(${JSON.stringify(pidFile)}, startAway(${JSON.stringify(idle)}) + ' ' + child.pid);`,
      `setTimeout(() => {}, ${RIG_SELF_EXIT_MS});`,
    ].join('\n');
    const pane = spawnTerminalPty(process.execPath, ['-e', script], { cols: 120, rows: 30, env: process.env }) as TerminalPty;
    pty = pane;
    pane.onData(() => undefined);
    await waitFor(() => fs.existsSync(pidFile) && /^-?\d+ \d+$/.test(fs.readFileSync(pidFile, 'utf8')), 15_000, 'the pane writes its children');
    const [away, child] = fs.readFileSync(pidFile, 'utf8').split(' ').map(Number);
    started.add(child);
    expect(away).toBeGreaterThan(0); // else minus the error code: 5 is access denied
    started.add(away);

    pane.kill();
    pane.dispose?.();
    pty = undefined;
    // The grace is 2 s; the stop runs off Node.
    await waitFor(() => !isAlive(child), 8_000, 'the ordinary child is stopped');
    expect(isAlive(away)).toBe(true);
  }, 40_000);
});
