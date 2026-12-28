// Ctrl+C in a Windows pane, through a real PTY on the built core. The daemon
// is started detached, in a new process group, so Windows sets its "ignore
// Ctrl+C" flag, and every process it creates inherits it unless the spawn
// clears it. This file sets that flag on its own process, as the detached
// start does, and checks that a program in the pane still stops. Windows only.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { spawnTerminalPty, type TerminalPty } from '../terminalPty';
import { waitFor } from '../../test-utils/waitFor';

const onWindows = process.platform === 'win32';
const PING = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'ping.exe');

/** SetConsoleCtrlHandler(NULL, ignore): only toggles this process's flag. */
function setIgnoreCtrlC(ignore: boolean): void {
  const koffi = createRequire(path.resolve('package.json'))('koffi') as {
    load(name: string): { func(name: string, result: string, args: string[]): (handler: null, add: number) => number };
  };
  const set = koffi.load('kernel32.dll').func('SetConsoleCtrlHandler', 'int', ['void *', 'int']);
  if (set(null, ignore ? 1 : 0) === 0) throw new Error('SetConsoleCtrlHandler failed');
}

describe.skipIf(!onWindows)('Ctrl+C in a pane of a daemon that ignores it', () => {
  let pty: TerminalPty | undefined;

  beforeEach(() => setIgnoreCtrlC(true));
  afterEach(() => {
    setIgnoreCtrlC(false);
    try { pty?.kill(); } catch { /* exited */ }
    pty?.dispose?.();
    pty = undefined;
  });

  it('stops the running program', async () => {
    const pane = spawnTerminalPty(PING, ['-n', '60', '127.0.0.1'], { cols: 120, rows: 30, env: process.env }) as TerminalPty;
    pty = pane;
    let out = '';
    let exited = false;
    pane.onData((text) => { out += text; });
    pane.onExit(() => { exited = true; });
    // The first reply: ping has a console and is past its own startup.
    await waitFor(() => /TTL=/i.test(out), 15_000, 'the first ping reply');
    expect(exited).toBe(false);

    pane.write('\x03');
    // Left alone, ping runs for a minute.
    await waitFor(() => exited, 10_000, 'ping stops on Ctrl+C');
  }, 40_000);
});
