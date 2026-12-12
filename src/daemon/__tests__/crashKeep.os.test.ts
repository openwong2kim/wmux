// A daemon crash on real processes (#3776): a fake daemon in a kill-on-close
// job opens a real ConPTY pane through the built core
// (WMUX_TERMINAL_CORE_MODULE, as on CI), and the pane starts a GUI program of
// our own and a detached windowless one. The fake daemon is then ended
// abruptly: without the pane reaper the pane's job ends everything; with it
// (wmux-native, named by WMUX_NATIVE_HOOKS_BIN as in the native-hooks
// workflow) the pane is stopped as a close stops it. Windows only; skipped
// where the core or the binary is not built.

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { trackedTempDir } from '../../test-utils/trackedTempDir';
import { waitFor, deliberateSleep } from '../../test-utils/waitFor';
import { RIG_SELF_EXIT_MS, buildGuiStub, isAlive, parentOf, peSubsystem, startFakeDaemon } from '../../test-utils/windowsCrashRig';

const ready = process.platform === 'win32' && !!process.env.WMUX_TERMINAL_CORE_MODULE;
const reaperExe = process.env.WMUX_NATIVE_HOOKS_BIN;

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

describe.skipIf(!ready)('Windows daemon crash', () => {
  let guiStub = '';
  beforeAll(() => {
    guiStub = buildGuiStub(trackedTempDir('wmux-crash-rig-', { until: 'file' }));
  }, 60_000);

  /** A fake daemon whose pane started the GUI stub and a windowless program. */
  async function startPane(opts: { reaperExe?: string } = {}) {
    const pidFile = path.join(trackedTempDir('wmux-crash-pane-'), 'pids');
    const d = await startFakeDaemon(process.execPath, ['-e', paneScript(guiStub, pidFile)], record, opts);
    expect(d.job).toBe('joined');
    await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').includes(' '), 15_000, 'the pane writes its children');
    const [gui, bg] = fs.readFileSync(pidFile, 'utf8').split(' ').map(Number);
    record(gui);
    record(bg);
    expect([d.shell, gui, bg].every(isAlive)).toBe(true);
    return { d, gui, bg };
  }

  it('builds a GUI-subsystem program', () => {
    expect(peSubsystem(guiStub)).toBe(2);
  });

  it('a crashed fake daemon ends its pane, its console host and what the pane started', async () => {
    const { d, gui, bg } = await startPane();
    // When the class-49 read becomes valid, and whose child the host is, matter to the reaper's crash stop.
    console.info(`[crash-rig] daemon ${d.daemon}, console host at spawn ${d.hostAtSpawn}, after ${d.host}, host parent ${JSON.stringify(parentOf(d.host ?? 0))}`);
    expect(d.host).toBeTruthy();
    expect(isAlive(d.host ?? 0)).toBe(true);
    d.crash();
    await waitFor(() => ![d.daemon, d.shell, bg, d.host ?? 0].some(isAlive), 10_000, 'the job ends the pane with the fake daemon');
    // Without the reaper nothing holds the pane's job: the GUI program ends too.
    await waitFor(() => !isAlive(gui), 10_000, 'without a reaper the GUI program ends with the fake daemon');
  }, 60_000);

  describe.skipIf(!reaperExe)('with the pane reaper', () => {
    it('starts it, and the pane shell, outside the daemon job', async () => {
      const { d } = await startPane({ reaperExe });
      expect(d.shellInDaemonJob).toBe(false);
      // A job above the daemon (the runner's, a desktop session's) may take it back; only the daemon's own matters.
      console.info(`[crash-rig] reaper ${JSON.stringify(d.reaper)}`);
      expect(d.reaper?.brokeAway).toBe(true);
      expect(d.reaper?.inDaemonJob).toBe(false);
      expect(isAlive(d.reaper?.pid ?? 0)).toBe(true);
    }, 60_000);

    it('a crash keeps the GUI program, stops the shell and the windowless program, and the reaper exits', async () => {
      const { d, gui, bg } = await startPane({ reaperExe });
      d.crash();
      await waitFor(() => !isAlive(d.reaper?.pid ?? 0), 15_000, 'the reaper stops the pane and exits');
      await waitFor(() => ![d.shell, bg].some(isAlive), 10_000, 'the shell and the windowless program are stopped');
      await deliberateSleep(1_000, 'a job closed with its limit set would have ended the GUI program by now');
      expect(isAlive(gui)).toBe(true);
    }, 60_000);

    it('after a disarm, a crash keeps what the pane started and the reaper exits', async () => {
      const { d, gui, bg } = await startPane({ reaperExe });
      await d.disarm();
      await waitFor(() => !isAlive(d.reaper?.pid ?? 0), 10_000, 'the disarmed reaper exits');
      d.crash();
      await waitFor(() => !isAlive(d.daemon), 10_000, 'the fake daemon ends');
      await deliberateSleep(2_000, 'a job limit left set would have ended them by now');
      expect(isAlive(gui)).toBe(true);
      expect(isAlive(bg)).toBe(true);
    }, 60_000);
  });
});
