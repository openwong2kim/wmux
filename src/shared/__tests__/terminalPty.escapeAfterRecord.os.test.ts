// Escape in a Windows pane that was sent a key record (an approval answered
// with Escape), through a real ConPTY on the built core. ConPTY then holds a
// lone ESC back until the next key, so the program must still get it at once.
// Windows only.

import { afterEach, describe, expect, it } from 'vitest';
import { spawnTerminalPty, type TerminalPty } from '../terminalPty';
import { ESCAPE_WIN32 } from '../win32InputKeys';
import { deliberateSleep, waitFor } from '../../test-utils/waitFor';

const PROGRAM = "process.stdin.setRawMode(true); process.stdin.on('data', (d) => console.log('<' + [...d].join(' ') + '>')); console.log('READY')";

describe.skipIf(process.platform !== 'win32')('Escape after a key record', () => {
  let pty: TerminalPty | undefined;
  afterEach(() => {
    try { pty?.kill(); } catch { /* exited */ }
    pty?.dispose?.();
    pty = undefined;
  });

  it.each([['the bundled ConPTY', true], ['the ConPTY of Windows', false]])('reaches the program alone, on %s', async (_name, useConptyDll) => {
    const pane = spawnTerminalPty(process.execPath, ['-e', PROGRAM], { cols: 120, rows: 30, env: process.env, useConptyDll }) as TerminalPty;
    pty = pane;
    let out = '';
    pane.onData((text) => { out += text; });
    await waitFor(() => out.includes('READY'), 15_000, 'the program reads keys');
    const escapes = () => out.split('<27>').length - 1;
    pane.write('\x1b');
    await waitFor(() => escapes() === 1, 5_000, 'Escape before any record');
    pane.write(ESCAPE_WIN32);
    await waitFor(() => escapes() === 2, 5_000, 'the record');
    pane.write('\x1b');
    await waitFor(() => escapes() === 3, 5_000, 'Escape after the record');
    pane.write('a');
    await waitFor(() => out.includes('<97>'), 5_000, 'the next key, on its own');
    pane.write('\x1b[A');
    await waitFor(() => out.includes('<27 91 65>'), 5_000, 'an arrow key as before');
    await deliberateSleep(300, 'a second Escape would show by now');
    expect(escapes()).toBe(3);
  }, 60_000);
});
