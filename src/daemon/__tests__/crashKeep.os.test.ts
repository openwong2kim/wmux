// The crash rig itself (#3776), on real processes: a fake daemon in a
// kill-on-close job opens a real ConPTY pane through the built core
// (WMUX_TERMINAL_CORE_MODULE, as on CI), and the pane starts a GUI program of
// our own and a detached windowless one. Ending the fake daemon abruptly
// shows what a daemon crash does today. Windows only; skipped where the core
// is not built.

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { trackedTempDir } from '../../test-utils/trackedTempDir';
import { waitFor } from '../../test-utils/waitFor';
import { RIG_SELF_EXIT_MS, buildGuiStub, consoleHostsOf, isAlive, peSubsystem, startFakeDaemon } from '../../test-utils/windowsCrashRig';

const ready = process.platform === 'win32' && !!process.env.WMUX_TERMINAL_CORE_MODULE;

/** Only processes this file started; each is killed by pid in afterEach. */
const started = new Set<number>();
afterEach(() => {
  for (const pid of started) { try { process.kill(pid); } catch { /* gone */ } }
  started.clear();
});
const record = (pid: number) => { started.add(pid); };

/** The pane's program: starts the GUI stub and a windowless node, both detached, writes their pids, then idles. */
function paneScript(guiStub: string, pidFile: string): string {
  return [
    "const { spawn } = require('child_process');",
    "const fs = require('fs');",
    // Detached: a plain child is in node's own kill-on-close job, which would end it with this program.
    `const gui = spawn(${JSON.stringify(guiStub)}, ['${RIG_SELF_EXIT_MS}'], { detached: true, stdio: 'ignore' });`,
    `const bg = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${RIG_SELF_EXIT_MS})'], { detached: true, stdio: 'ignore' });`,
    `fs.writeFileSync(${JSON.stringify(pidFile)}, gui.pid + ' ' + bg.pid);`,
    `setTimeout(() => {}, ${RIG_SELF_EXIT_MS});`,
  ].join('\n');
}

describe.skipIf(!ready)('Windows crash rig', () => {
  let guiStub = '';
  beforeAll(() => {
    guiStub = buildGuiStub(trackedTempDir('wmux-crash-rig-', { until: 'file' }));
  }, 60_000);

  it('builds a GUI-subsystem program', () => {
    expect(peSubsystem(guiStub)).toBe(2);
  });

  it('a crashed fake daemon ends its pane, its console host and what the pane started', async () => {
    const pidFile = path.join(trackedTempDir('wmux-crash-pane-'), 'pids');
    const d = await startFakeDaemon(process.execPath, ['-e', paneScript(guiStub, pidFile)], record);
    expect(d.job).toBe('joined');
    await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').includes(' '), 15_000, 'the pane writes its children');
    const [gui, bg] = fs.readFileSync(pidFile, 'utf8').split(' ').map(Number);
    record(gui);
    record(bg);
    const hosts = consoleHostsOf(d.daemon);
    hosts.forEach(record);
    expect(hosts.length).toBeGreaterThan(0);
    expect([d.shell, gui, bg, ...hosts].every(isAlive)).toBe(true);

    d.crash();
    await waitFor(() => ![d.daemon, d.shell, bg, ...hosts].some(isAlive), 10_000, 'the job ends the pane with the fake daemon');
    // Today's behaviour (#3776): the GUI program ends too. The fix keeps it running.
    await waitFor(() => !isAlive(gui), 10_000, 'today the GUI program ends with the fake daemon');
  }, 60_000);
});
