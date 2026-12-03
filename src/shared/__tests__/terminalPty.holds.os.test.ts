// Output holds kept by the native transport (`transport-holds-v1`): a real PTY
// on the built core (WMUX_TERMINAL_CORE_MODULE, as on CI), with a program that
// writes as fast as it can. Skipped where the core or the capability is missing.

import { describe, it, expect, afterEach } from 'vitest';
import { loadNativeTerminalCore } from '../nativeTerminalCore';
import { spawnTerminalPty, type TerminalPty } from '../terminalPty';
import { waitFor, deliberateSleep } from '../../test-utils/waitFor';

const core = (() => {
  try { return loadNativeTerminalCore('transport-holds-v1'); } catch { return null; }
})();

/** Writes 64 KiB blocks for as long as the terminal takes them. */
const FLOOD = 'const b = Buffer.alloc(65536, 120); (function w() { process.stdout.write(b, w); })();';
/** Writes 4 KiB, which the PTY's buffers hold whole, and exits. */
const SHORT = 'process.stdout.write(Buffer.alloc(4096, 121), () => process.exit(0));';

let spawned: TerminalPty[] = [];
afterEach(() => {
  for (const pty of spawned) { try { pty.kill(); } catch { /* exited */ } pty.dispose?.(); }
  spawned = [];
});

function spawn(script: string): TerminalPty {
  const pty = spawnTerminalPty(process.execPath, ['-e', script], { cols: 120, rows: 30, env: process.env }) as TerminalPty;
  spawned.push(pty);
  return pty;
}

/** Resolves once the reader's wait is growing: a wait is under way. */
async function waitForReaderWaiting(pty: TerminalPty): Promise<void> {
  let last = pty.readerBlockedMs ?? 0;
  await waitFor(() => {
    const now = pty.readerBlockedMs ?? 0;
    const growing = now > last;
    last = now;
    return growing;
  }, 10_000, 'the reader waits on a full channel');
}

describe.skipIf(!core)('output holds in the native transport', () => {
  it('delivers nothing while held, counts the reader\'s wait, and delivers again on release', async () => {
    const pty = spawn(FLOOD);
    let bytes = 0;
    pty.onData(text => { bytes += text.length; });
    await waitFor(() => bytes > 0, 10_000);
    pty.hold?.('viewer:test');
    expect(pty.outputHeld).toBe(true);
    // Measure from a reader already waiting: ConPTY repaints at its own pace, so filling the
    // channel can take a while there. A read already under way may still land before that.
    await waitForReaderWaiting(pty);
    const heldAt = bytes;
    const waitedAt = pty.readerBlockedMs ?? 0;
    await deliberateSleep(400, 'negative check: nothing arrives while held, and the reader waits the whole span');
    expect(bytes).toBe(heldAt);
    expect((pty.readerBlockedMs ?? 0) - waitedAt).toBeGreaterThanOrEqual(300);
    pty.release?.('viewer:test');
    expect(pty.outputHeld).toBe(false);
    await waitFor(() => bytes > heldAt, 10_000);
  });

  it('a release of another reason leaves the hold, and XON leaves a viewer\'s hold', async () => {
    const pty = spawn(FLOOD);
    let bytes = 0;
    pty.onData(text => { bytes += text.length; });
    await waitFor(() => bytes > 0, 10_000);
    pty.hold?.('viewer:new');
    pty.pause();
    pty.release?.('viewer:old');
    pty.resume();
    await deliberateSleep(50, 'negative check: settle any read in flight before the held span');
    const heldAt = bytes;
    await deliberateSleep(200, 'negative check: the remaining reason still holds');
    expect(pty.outputHeld).toBe(true);
    expect(bytes).toBe(heldAt);
    pty.release?.('viewer:new');
    await waitFor(() => bytes > heldAt, 10_000);
  });

  it('the child\'s exit clears every hold: its output and its exit arrive', async () => {
    const pty = spawn(SHORT);
    pty.hold?.('viewer:test');
    pty.pause();
    let text = '';
    pty.onData(data => { text += data; });
    const exited = new Promise<number>(resolve => pty.onExit(({ exitCode }) => resolve(exitCode)));
    expect(await exited).toBe(0);
    // ConPTY repaints rather than passing bytes through, so Windows checks the output arrived, not its count.
    if (process.platform === 'win32') expect(text).toMatch(/y{100}/);
    else expect(text.replace(/[^y]/g, '')).toHaveLength(4096);
    expect(pty.outputHeld).toBe(false);
  });

  it('a child that dies while its reader waits on a held, full channel still delivers its exit', async () => {
    const pty = spawn(FLOOD);
    let bytes = 0;
    pty.onData(text => { bytes += text.length; });
    await waitFor(() => bytes > 0, 10_000);
    pty.hold?.('viewer:test');
    pty.pause();
    await waitForReaderWaiting(pty);
    const heldAt = bytes;
    const exited = new Promise<void>(resolve => pty.onExit(() => resolve()));
    // Windows takes no signal: kill() there ends the process outright.
    if (process.platform === 'win32') pty.kill();
    else pty.kill('SIGKILL');
    await exited;
    // The exit cleared both reasons: what the reader held was read before the exit.
    expect(pty.outputHeld).toBe(false);
    expect(bytes).toBeGreaterThan(heldAt);
  });

  it('takes no hold once disposed', () => {
    const pty = spawn(SHORT);
    pty.dispose?.();
    pty.hold?.('viewer:test');
    expect(pty.outputHeld).toBe(false);
  });
});
