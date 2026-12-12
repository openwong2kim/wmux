// @vitest-environment jsdom
//
// Fleet's preview of a parked pane (a background workspace, or one under a
// rail page, Fleet included) must not show the screen the pane had when it was
// parked: its output waits unparsed in the scheduler, so the buffer is behind.
// A pane with output queued, or dirty, reads the daemon; a settled one reads its
// own buffer; and the buffer is still the answer when the daemon has nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from '@xterm/headless';

vi.mock('../../hooks/useTerminal', () => ({ terminalRegistry: new Map() }));

import { terminalRegistry } from '../../hooks/useTerminal';
import { tailForPtyOrDaemon } from '../terminalTail';
import {
  markTerminalDirty,
  writeTerminalOutput,
  __resetTerminalOutputSchedulerForTests,
} from '../../terminal/terminalOutputScheduler';

const registry = terminalRegistry as unknown as Map<string, Terminal>;
const readText = vi.fn();
let term: Terminal;

const settle = () => new Promise<void>((resolve) => term.write('', resolve));

beforeEach(async () => {
  __resetTerminalOutputSchedulerForTests();
  term = new Terminal({ cols: 40, rows: 6, allowProposedApi: true });
  registry.set('pty-1', term);
  term.write('$ npm test\r\nold line\r\n');
  await settle();
  readText.mockReset();
  readText.mockResolvedValue({ success: true, rows: [{ text: '$ npm test', wrapped: false }, { text: 'new line', wrapped: false }] });
  (window as unknown as { electronAPI: unknown }).electronAPI = { pty: { readText } };
});

afterEach(() => {
  __resetTerminalOutputSchedulerForTests();
  registry.clear();
  term.dispose();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('tailForPtyOrDaemon on a parked pane', () => {
  it('a settled pane reads its own buffer', async () => {
    expect(await tailForPtyOrDaemon('pty-1', 3)).toEqual(['$ npm test', 'old line']);
    expect(readText).not.toHaveBeenCalled();
  });

  it('a pane with parked output reads the daemon', async () => {
    writeTerminalOutput(term, 'new line\r\n', { foreground: false, retainWhenHidden: true });
    expect(await tailForPtyOrDaemon('pty-1', 3)).toEqual(['$ npm test', 'new line']);
    expect(readText).toHaveBeenCalledWith('pty-1', { scrollback: 12, tail: true });
  });

  it('a dirty pane reads the daemon', async () => {
    markTerminalDirty(term);
    expect(await tailForPtyOrDaemon('pty-1', 3)).toEqual(['$ npm test', 'new line']);
  });

  it('falls back to the buffer when the daemon has nothing (local mode, a failed or empty read)', async () => {
    writeTerminalOutput(term, 'new line\r\n', { foreground: false, retainWhenHidden: true });
    readText.mockResolvedValueOnce({ success: false, code: 'not-daemon' });
    expect(await tailForPtyOrDaemon('pty-1', 3)).toEqual(['$ npm test', 'old line']);
    readText.mockRejectedValueOnce(new Error('boom'));
    expect(await tailForPtyOrDaemon('pty-1', 3)).toEqual(['$ npm test', 'old line']);
    readText.mockResolvedValueOnce({ success: true, rows: [] });
    expect(await tailForPtyOrDaemon('pty-1', 3)).toEqual(['$ npm test', 'old line']);
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    expect(await tailForPtyOrDaemon('pty-1', 3)).toEqual(['$ npm test', 'old line']);
  });
});
