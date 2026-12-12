// A Windows pane's stop on real processes (#3768), through a real PTY on the
// built core (WMUX_TERMINAL_CORE_MODULE, as on CI): the pane's program starts
// a GUI program (notepad) and a detached windowless one. Whether the pane is
// closed or its program exits on its own, the GUI program is left running and
// the windowless one is stopped. Windows only; skipped where the core lacks
// pane-stop-v1.

import { describe, it, expect, afterEach } from 'vitest';
import { loadNativeTerminalCore } from '../nativeTerminalCore';
import { spawnTerminalPty, type TerminalPty } from '../terminalPty';
import { waitFor, deliberateSleep } from '../../test-utils/waitFor';

const setKeep = (() => {
  if (process.platform !== 'win32') return null;
  try { return loadNativeTerminalCore('pane-stop-v1').setPaneCloseKeep ?? null; } catch { return null; }
})();

/** Only processes this file started; each is killed by pid in afterEach. */
const started = new Set<number>();
let spawned: TerminalPty[] = [];
afterEach(() => {
  for (const pty of spawned) { try { pty.kill(); } catch { /* exited */ } pty.dispose?.(); }
  spawned = [];
  for (const pid of started) { try { process.kill(pid); } catch { /* gone */ } }
  started.clear();
});

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** The pane's program: starts notepad and a detached windowless node, prints both pids, then idles or exits. */
function paneScript(exitAfterMs: number | null): string {
  return [
    "const { spawn } = require('child_process');",
    // Detached: a plain child is in node's own kill-on-close job, which would end it with this program.
    "const gui = spawn('notepad.exe', [], { detached: true, stdio: 'ignore' });",
    "const bg = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { detached: true, stdio: 'ignore' });",
    "setTimeout(() => process.stdout.write('PIDS ' + gui.pid + ' ' + bg.pid + ' END\\r\\n'), 300);",
    exitAfterMs === null ? 'setInterval(() => {}, 1e6);' : `setTimeout(() => process.exit(0), ${exitAfterMs});`,
  ].join('\n');
}

async function startPane(exitAfterMs: number | null): Promise<{ pty: TerminalPty; gui: number; bg: number; exited: Promise<void> }> {
  const pty = spawnTerminalPty(process.execPath, ['-e', paneScript(exitAfterMs)], { cols: 120, rows: 30, env: process.env }) as TerminalPty;
  spawned.push(pty);
  let out = '';
  pty.onData((text) => { out += text; });
  const exited = new Promise<void>((resolve) => pty.onExit(() => resolve()));
  // ConPTY may add CSI sequences to the line.
  const csi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, 'g');
  const read = (): number[] | null => {
    const m = /PIDS (\d+) (\d+) END/.exec(out.replace(csi, ''));
    return m ? [Number(m[1]), Number(m[2])] : null;
  };
  await waitFor(() => read() !== null, 15_000, 'the pane prints its children');
  const [gui, bg] = read() ?? [0, 0];
  started.add(gui);
  started.add(bg);
  return { pty, gui, bg, exited };
}

describe.skipIf(!setKeep)('Windows pane stop on real processes', () => {
  it('a close stops the windowless program and leaves the GUI program running', async () => {
    const { pty, gui, bg } = await startPane(null);
    expect(isAlive(gui) && isAlive(bg)).toBe(true);
    pty.kill();
    pty.dispose?.();
    // The grace is 2 s; the stop runs off Node.
    await waitFor(() => !isAlive(bg), 8_000, 'the detached windowless program is stopped');
    expect(isAlive(gui)).toBe(true);
  }, 30_000);

  it('a program that exits on its own leaves the GUI program running too', async () => {
    const { gui, bg, exited } = await startPane(1500);
    await exited;
    await waitFor(() => !isAlive(bg), 8_000, 'the detached windowless program is stopped');
    expect(isAlive(gui)).toBe(true);
  }, 30_000);

  it('with keep on, a close ends only the pane program', async () => {
    setKeep?.(true);
    try {
      const { pty, gui, bg } = await startPane(null);
      pty.kill();
      pty.dispose?.();
      await deliberateSleep(3_000, 'past the 2 s grace: a stop that kept nothing would have ended bg by now');
      expect(isAlive(bg)).toBe(true);
      expect(isAlive(gui)).toBe(true);
    } finally {
      setKeep?.(false);
    }
  }, 30_000);
});
