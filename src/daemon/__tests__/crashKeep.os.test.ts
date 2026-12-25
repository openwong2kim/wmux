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
import { RIG_SELF_EXIT_MS, buildGuiStub, childrenOf, isAlive, parentOf, peSubsystem, startAwaySource, startFakeDaemon } from '../../test-utils/windowsCrashRig';

const ready = process.platform === 'win32' && !!process.env.WMUX_TERMINAL_CORE_MODULE;
const reaperExe = process.env.WMUX_NATIVE_HOOKS_BIN;

/** Only processes this file started; each is killed by pid in afterEach. */
const started = new Set<number>();
afterEach(() => {
  for (const pid of started) { try { process.kill(pid); } catch { /* gone */ } }
  started.clear();
});
const record = (pid: number) => { started.add(pid); };

/**
 * The pane's program: starts the GUI stub and a windowless node, both
 * detached, and a ping attached to the pane's console; writes the pids of the
 * first two and of the cmd.exe that started the ping, then idles.
 */
function paneScript(guiStub: string, pidFile: string): string {
  return [
    "const { spawn } = require('child_process');",
    "const fs = require('fs');",
    // Detached: a plain child is in node's own kill-on-close job, which would end it with this program.
    `const gui = spawn(${JSON.stringify(guiStub)}, ['${RIG_SELF_EXIT_MS}'], { detached: true, stdio: 'ignore' });`,
    `const bg = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${RIG_SELF_EXIT_MS})'], { detached: true, stdio: 'ignore' });`,
    // cmd.exe is in node's job, but that job lets its children's children leave it
    // silently: the ping stays in the pane's job only, on the pane's console.
    "const con = spawn('cmd.exe', ['/d', '/c', 'start', '/b', 'ping', '-n', '120', '127.0.0.1'], { stdio: 'ignore' });",
    `fs.writeFileSync(${JSON.stringify(pidFile)}, gui.pid + ' ' + bg.pid + ' ' + con.pid);`,
    `setTimeout(() => {}, ${RIG_SELF_EXIT_MS});`,
  ].join('\n');
}

describe.skipIf(!ready)('Windows daemon crash', () => {
  let guiStub = '';
  beforeAll(() => {
    guiStub = buildGuiStub(trackedTempDir('wmux-crash-rig-', { until: 'file' }));
  }, 60_000);

  /** A fake daemon whose pane started the GUI stub, a windowless program and a console program. */
  async function startPane(opts: { reaperExe?: string; noBreakaway?: boolean } = {}) {
    const pidFile = path.join(trackedTempDir('wmux-crash-pane-'), 'pids');
    const d = await startFakeDaemon(process.execPath, ['-e', paneScript(guiStub, pidFile)], record, opts);
    expect(d.job).toBe('joined');
    // Read at spawn: the reaper's crash stop recognises the pane's console by it.
    expect(d.hostAtSpawn).toBeTruthy();
    await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').split(' ').length === 3, 15_000, 'the pane writes its children');
    const [gui, bg, cmd] = fs.readFileSync(pidFile, 'utf8').split(' ').map(Number);
    record(gui);
    record(bg);
    let con = 0;
    await waitFor(() => { con = childrenOf(cmd).find((c) => c.name.toLowerCase() === 'ping.exe')?.pid ?? 0; return con > 0; }, 15_000, 'the console program starts');
    record(con);
    expect([d.shell, gui, bg, con].every(isAlive)).toBe(true);
    return { d, gui, bg, con };
  }

  it('builds a GUI-subsystem program', () => {
    expect(peSubsystem(guiStub)).toBe(2);
  });

  it('a crashed fake daemon ends its pane, its console host and what the pane started', async () => {
    const { d, gui, bg, con } = await startPane();
    // When the class-49 read becomes valid, and whose child the host is, matter to the reaper's crash stop.
    console.info(`[crash-rig] daemon ${d.daemon}, console host at spawn ${d.hostAtSpawn}, after ${d.host}, host parent ${JSON.stringify(parentOf(d.host ?? 0))}`);
    expect(d.host).toBeTruthy();
    expect(isAlive(d.host ?? 0)).toBe(true);
    d.crash();
    await waitFor(() => ![d.daemon, d.shell, bg, con, d.host ?? 0].some(isAlive), 10_000, 'the job ends the pane with the fake daemon');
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

    it('a crash keeps the GUI program, stops the shell, the windowless and the console program, and the reaper exits', async () => {
      const { d, gui, bg, con } = await startPane({ reaperExe });
      d.crash();
      await waitFor(() => !isAlive(d.reaper?.pid ?? 0), 15_000, 'the reaper stops the pane and exits');
      await waitFor(() => ![d.shell, bg, con].some(isAlive), 10_000, 'the shell, the windowless and the console program are stopped');
      await deliberateSleep(1_000, 'a job closed with its limit set would have ended the GUI program by now');
      expect(isAlive(gui)).toBe(true);
    }, 60_000);

    // The close event of the pane's console would have ended the console program.
    it('with keep on, a crash ends the shell and the console program, and keeps the GUI and the windowless one', async () => {
      const { d, gui, bg, con } = await startPane({ reaperExe });
      await d.command('keep');
      d.crash();
      await waitFor(() => !isAlive(d.reaper?.pid ?? 0), 15_000, 'the reaper stops the pane and exits');
      await waitFor(() => ![d.shell, con].some(isAlive), 10_000, 'the shell and the console program are ended');
      await deliberateSleep(1_000, 'a stop that kept nothing would have ended them by now');
      expect([gui, bg].every(isAlive)).toBe(true);
    }, 60_000);

    it('a crash keeps a program started outside the pane job', async () => {
      const pidFile = path.join(trackedTempDir('wmux-crash-away-'), 'pids');
      const idle = `"${process.execPath}" -e "setTimeout(() => {}, ${RIG_SELF_EXIT_MS})"`;
      const script = [
        startAwaySource(),
        `const bg = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${RIG_SELF_EXIT_MS})'], { detached: true, stdio: 'ignore' });`,
        `require('fs').writeFileSync(${JSON.stringify(pidFile)}, startAway(${JSON.stringify(idle)}) + ' ' + bg.pid);`,
        `setTimeout(() => {}, ${RIG_SELF_EXIT_MS});`,
      ].join('\n');
      const d = await startFakeDaemon(process.execPath, ['-e', script], record, { reaperExe });
      await waitFor(() => fs.existsSync(pidFile) && /^-?\d+ \d+$/.test(fs.readFileSync(pidFile, 'utf8')), 15_000, 'the pane writes its children');
      const [away, bg] = fs.readFileSync(pidFile, 'utf8').split(' ').map(Number);
      record(bg);
      expect(away).toBeGreaterThan(0); // else minus the error code: 5 is access denied
      record(away);
      d.crash();
      await waitFor(() => !isAlive(d.reaper?.pid ?? 0), 15_000, 'the reaper stops the pane and exits');
      await waitFor(() => ![d.shell, bg].some(isAlive), 10_000, 'the shell and its ordinary child are stopped');
      expect(isAlive(away)).toBe(true);
    }, 60_000);

    it('a reaper that stops reading is replaced without holding up the daemon, and the new one keeps the pane', async () => {
      const { d, gui, bg } = await startPane({ reaperExe });
      const before = d.reaper?.pid ?? 0;
      // 20000 messages, far past the pipe: none may wait on the suspended reaper.
      expect(Number(await d.command('stall'))).toBeLessThan(5_000);
      const stalled = Date.now();
      // Read only: the replacement must come from the reaper's watcher, after its backoff (1 s).
      let after = 0;
      for (let waited = 0; (after === 0 || after === before || !isAlive(after)) && waited < 15_000; waited += 100) {
        await deliberateSleep(100, 'the watcher starts another reaper after its backoff');
        after = Number(await d.command('reaper'));
      }
      record(after);
      expect(after).not.toBe(0);
      expect(after).not.toBe(before);
      // The reaper was ended partway through the flood, so allow for the flood's own time.
      expect(Date.now() - stalled).toBeGreaterThanOrEqual(500);
      expect(isAlive(before)).toBe(false);
      d.crash();
      await waitFor(() => !isAlive(after), 15_000, 'the new reaper stops the pane and exits');
      await waitFor(() => !isAlive(bg), 10_000, 'the windowless program is stopped');
      expect(isAlive(gui)).toBe(true);
    }, 60_000);

    it('in a daemon job that refuses breakaway, the pane still opens, and a crash ends everything as before', async () => {
      const { d, gui, bg, con } = await startPane({ reaperExe, noBreakaway: true });
      expect(d.shellInDaemonJob).toBe(true);
      expect(d.reaper?.brokeAway).toBe(false);
      d.crash();
      await waitFor(() => ![d.reaper?.pid ?? 0, d.shell, gui, bg, con].some(isAlive), 10_000, 'the daemon job ends everything in it');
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
