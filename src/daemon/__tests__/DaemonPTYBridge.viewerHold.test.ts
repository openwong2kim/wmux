// A viewer hold (SessionPipe, PIPE_HOLD_MAX_MS) stops a pane's output for at
// most one deadline, and takes no new hold before the client drains, which
// takes output reaching it. The silence a hold makes is therefore shorter
// than the byte silence the bridge reads as idle: a submit whose first
// output (here, the program's own "working" report) sits behind a hold is
// not ended as an Enter the program never turned into work.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { IPty } from 'node-pty';
import { DaemonPTYBridge } from '../DaemonPTYBridge';
import { RingBuffer } from '../RingBuffer';
import { PromptEventLog } from '../PromptEventLog';
import { PIPE_HOLD_MAX_MS } from '../SessionPipe';
import { ActivityMonitor } from '../../main/pty/ActivityMonitor';
import { CODEX_0163_SESSION } from './fixtures/codexProgramStatus';

/** The byte silence the bridge reads as idle (ActivityMonitor's own constant). */
const IDLE_DELAY_MS = (ActivityMonitor as unknown as { IDLE_DELAY_MS: number }).IDLE_DELAY_MS;

const BANNER = '\x1b[9;1H│ >_ OpenAI Codex (v0.163.0)            │\r\n';
const CODEX_MODES = '\x1b[?2004h\x1b[?1049h';
const report = (body: string) => `\x1b]7501;${body}\x1b\\`;

describe('DaemonPTYBridge and a held gap', () => {
  let bridge: DaemonPTYBridge;
  let feed: (data: string) => void;

  beforeEach(() => {
    vi.useFakeTimers();
    let dataHandler: ((data: string) => void) | null = null;
    const pty = {
      onData: (cb: (data: string) => void) => { dataHandler = cb; return { dispose: () => { dataHandler = null; } }; },
      onExit: () => ({ dispose: () => undefined }),
    } as unknown as IPty;
    feed = (data) => { dataHandler?.(data); vi.advanceTimersByTime(0); };
    bridge = new DaemonPTYBridge();
    bridge.setupDataForwarding(pty, new RingBuffer(65536), 'sess-1', new PromptEventLog());
    bridge.noteAgentProcess({ slug: 'codex', alive: true });
    feed(CODEX_MODES + BANNER);
    let clock = 0;
    for (const r of CODEX_0163_SESSION.filter((x) => x.step === 'boot')) {
      if (r.at > clock) vi.advanceTimersByTime(r.at - clock);
      clock = Math.max(clock, r.at);
      feed(r.bytes);
    }
    vi.advanceTimersByTime(10_000);
  });

  afterEach(() => {
    bridge.cleanup();
    vi.useRealTimers();
  });

  it('a submit whose working report waited out a hold stays a running turn', () => {
    bridge.noteInput('\r');
    feed('\x1b[20;1H› ');
    vi.advanceTimersByTime(PIPE_HOLD_MAX_MS); // held: nothing is read
    feed(report('state=working:app=codex'));
    expect(bridge.isTurnOpen()).toBe(true);
    expect(bridge.getAgentStatus()).toBe('running');
  });

  it('output let through between deadline-long holds keeps the turn open past the idle window', () => {
    bridge.noteInput('\r');
    feed('\x1b[20;1H› ');
    // Hold, let go at the deadline, a chunk reaches the pane, hold again: past the idle window.
    for (let i = 0; i < Math.ceil((IDLE_DELAY_MS + 3_000) / PIPE_HOLD_MAX_MS); i++) {
      vi.advanceTimersByTime(PIPE_HOLD_MAX_MS);
      feed(`\x1b[21;1Hworking ${i}`);
    }
    expect(bridge.isTurnOpen()).toBe(true);
  });

  it('the deadline is well inside the idle window', () => {
    expect(typeof IDLE_DELAY_MS).toBe('number');
    expect(PIPE_HOLD_MAX_MS * 4).toBeLessThanOrEqual(IDLE_DELAY_MS);
  });
});
