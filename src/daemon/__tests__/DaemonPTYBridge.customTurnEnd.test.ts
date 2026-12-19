// The daemon's customTurnEnd stamp: a custom agent's own report that closes a
// turn (OSC 7501 or the self-report RPC) is marked on its `agent` event, so
// main can publish it as `agent.lifecycle` `source:'program'`. Settles with no
// turn behind them, registry agents and heuristic turn ends are never marked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IPty } from 'node-pty';
import { DaemonPTYBridge } from '../DaemonPTYBridge';
import { RingBuffer } from '../RingBuffer';
import { PromptEventLog } from '../PromptEventLog';
import type { SelfReport } from '../../shared/agentSelfReport';

const osc = (body: string) => `\x1b]7501;${body}\x1b\\`;
const title = (t: string) => `\x1b]0;${t}\x07`;

interface AgentEv { status: string; agent: string; customTurnEnd?: { name: string; via: string } }

function makeFakePty(): { pty: IPty; feed: (data: string) => void } {
  let dataHandler: ((data: string) => void) | null = null;
  const pty = {
    onData: (cb: (data: string) => void) => {
      dataHandler = cb;
      return { dispose: () => { dataHandler = null; } };
    },
    onExit: () => ({ dispose: () => undefined }),
    write: () => undefined,
  } as unknown as IPty;
  return { pty, feed: (data: string) => { dataHandler?.(data); vi.advanceTimersByTime(0); } };
}

let bridge: DaemonPTYBridge;
let feed: (data: string) => void;
let custom: { name: string; titleSpinner: boolean } | undefined;
let events: AgentEv[];
const send = (report: SelfReport, peer: 'same' | 'unchecked' = 'same') => bridge.applySelfReport(report, { peer });
const stamped = () => events.filter((e) => e.customTurnEnd);

/** A pane running the custom agent Tern. `submitted`: a first prompt was typed
 *  and answered with output (the turn the reports then end). */
function start(opts: { submitted: boolean; titleSpinner?: boolean } = { submitted: true }): void {
  bridge = new DaemonPTYBridge();
  const fake = makeFakePty();
  feed = fake.feed;
  custom = { name: 'Tern', titleSpinner: opts.titleSpinner ?? false };
  bridge.setupDataForwarding(fake.pty, new RingBuffer(65536), 'sess-1', new PromptEventLog());
  bridge.setCustomAgentSource(() => custom);
  feed('$ ');
  vi.advanceTimersByTime(6_000);
  if (opts.submitted) {
    bridge.noteInput('first task\r');
    feed('working on it\r\n');
    vi.advanceTimersByTime(7_000);
  }
  events = [];
  bridge.on('agent', (e: { event: AgentEv }) => events.push(e.event));
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  bridge.cleanup();
  vi.useRealTimers();
});

describe('customTurnEnd stamp', () => {
  it('a self-report working → done is stamped once, via rpc', () => {
    start();
    send({ state: 'working' });
    send({ state: 'done' });
    expect(events.at(-1)).toMatchObject({ status: 'complete', customTurnEnd: { name: 'Tern', via: 'rpc' } });
    expect(stamped()).toHaveLength(1);
  });

  it('an OSC 7501 working → done from a custom agent is stamped, via osc', () => {
    start();
    feed(osc('state=working'));
    vi.advanceTimersByTime(1_000);
    feed(osc('state=done'));
    expect(events.at(-1)).toMatchObject({ status: 'complete', customTurnEnd: { name: 'Tern', via: 'osc' } });
    expect(stamped()).toHaveLength(1);
  });

  it('done → idle with no turn between is not stamped a second time, though it still settles', () => {
    start();
    send({ state: 'working' });
    send({ state: 'done' });
    send({ state: 'idle' });
    expect(events.at(-1)).toMatchObject({ status: 'waiting' });
    expect(events.at(-1)?.customTurnEnd).toBeUndefined();
    expect(stamped()).toHaveLength(1);
  });

  it('a done-only reporter: its first turn after launch is a boot episode; a later turn still open is stamped', () => {
    start();
    expect(bridge.isTurnOpen()).toBe(true);
    send({ state: 'done' });
    expect(stamped()).toEqual([]);
    // Without `working`, a program pane ends a submit once its output goes
    // quiet; a done past the repeat grace and before then ends the turn.
    bridge.noteInput('second task\r');
    feed('working on the second task\r\n');
    vi.advanceTimersByTime(3_000);
    expect(bridge.isTurnOpen()).toBe(true);
    send({ state: 'done' });
    expect(events.at(-1)).toMatchObject({ status: 'complete', customTurnEnd: { name: 'Tern', via: 'rpc' } });
    expect(stamped()).toHaveLength(1);
  });

  it('a bare done during boot (no turn yet) is not stamped', () => {
    start({ submitted: false });
    expect(bridge.isTurnOpen()).toBe(false);
    send({ state: 'done' });
    expect(events.at(-1)).toMatchObject({ status: 'complete' });
    expect(stamped()).toEqual([]);
  });

  it('a done after boot output with no submit is not stamped: no turn opened', () => {
    start({ submitted: false });
    for (let i = 0; i < 20; i++) {
      feed(`line ${i} of the agent's own work\r\n`);
      vi.advanceTimersByTime(200);
    }
    vi.advanceTimersByTime(20_000);
    expect(bridge.isTurnOpen()).toBe(false);
    send({ state: 'done' });
    expect(events.at(-1)).toMatchObject({ status: 'complete' });
    expect(stamped()).toEqual([]);
  });

  it('a done after a byte-only boot paint (launched from the shell, no submit) is not stamped', () => {
    start({ submitted: false });
    // The shell starts the agent (OSC 133 C), and the agent paints its boot screen.
    feed('\x1b]133;C\x07');
    for (let i = 0; i < 8; i++) {
      feed(`${'boot paint '.repeat(40)}\r\n`);
      vi.advanceTimersByTime(100);
    }
    vi.advanceTimersByTime(3_000);
    send({ state: 'done' });
    expect(events.at(-1)).toMatchObject({ status: 'complete' });
    expect(stamped()).toEqual([]);
  });

  it('a worker launched on its prompt: working → done at launch is stamped, via rpc and via osc', () => {
    for (const via of ['rpc', 'osc'] as const) {
      start({ submitted: false });
      // The shell starts the agent (OSC 133 C) on its prompt: no submit into the agent.
      feed('\x1b]133;C\x07');
      if (via === 'rpc') send({ state: 'working' }); else feed(osc('state=working'));
      vi.advanceTimersByTime(20_000);
      if (via === 'rpc') send({ state: 'done' }); else feed(osc('state=done'));
      expect(events.at(-1)).toMatchObject({ status: 'complete', customTurnEnd: { name: 'Tern', via } });
      bridge.cleanup();
    }
    start({ submitted: false });
  });

  it('working → idle at launch (the agent ready after loading) is not stamped, via rpc or via osc', () => {
    for (const via of ['rpc', 'osc'] as const) {
      start({ submitted: false });
      feed('\x1b]133;C\x07');
      if (via === 'rpc') send({ state: 'working' }); else feed(osc('state=working'));
      vi.advanceTimersByTime(3_000);
      if (via === 'rpc') send({ state: 'idle' }); else feed(osc('state=idle'));
      expect(events.at(-1)).toMatchObject({ status: 'waiting' });
      expect(stamped()).toEqual([]);
      bridge.cleanup();
    }
    start({ submitted: false });
  });

  it('past the launch, working → idle is a turn end (an agent may end its turn with idle)', () => {
    start();
    send({ state: 'done' });
    bridge.noteInput('second task\r');
    feed('working on the second task\r\n');
    send({ state: 'working' });
    vi.advanceTimersByTime(3_000);
    send({ state: 'idle' });
    expect(events.at(-1)).toMatchObject({ status: 'waiting', customTurnEnd: { name: 'Tern', via: 'rpc' } });
  });

  it('a program error after working is stamped and settles as complete, never as an API error', () => {
    start();
    send({ state: 'working' });
    send({ state: 'error' });
    expect(events.at(-1)).toMatchObject({ status: 'complete', customTurnEnd: { name: 'Tern', via: 'rpc' } });
  });

  it('an unchecked settle withheld behind a dialog emits nothing', () => {
    start();
    send({ state: 'working' });
    feed(osc('state=blocked:kind=permission'));
    events = [];
    expect(send({ state: 'done' }, 'unchecked')).toMatchObject({ applied: true });
    expect(events).toEqual([]);
    expect(bridge.getAgentStatus()).toBe('awaiting_input');
  });

  it('blocked is never stamped', () => {
    start();
    send({ state: 'working' });
    send({ state: 'blocked', kind: 'question' });
    expect(events.at(-1)).toMatchObject({ status: 'awaiting_input' });
    expect(stamped()).toEqual([]);
  });

  it('a registry agent\'s OSC 7501 settle is never stamped', () => {
    start({ submitted: true });
    bridge.noteAgentProcess({ slug: 'codex', alive: true });
    feed(osc('state=working'));
    vi.advanceTimersByTime(1_000);
    feed(osc('state=idle'));
    expect(events.some((e) => e.status === 'waiting')).toBe(true);
    expect(stamped()).toEqual([]);
  });

  it('heuristic turn ends (a title spinner dropping, a quiet working hand-back) emit no agent event', () => {
    start({ submitted: false, titleSpinner: true });
    feed(title('⠋ thinking'));
    vi.advanceTimersByTime(2_000);
    expect(bridge.isTurnOpen()).toBe(true);
    feed(title('tern'));
    vi.advanceTimersByTime(10_000);
    expect(bridge.isTurnOpen()).toBe(false);
    expect(events).toEqual([]);

    bridge.cleanup();
    start();
    feed(osc('state=working'));
    expect(bridge.getAgentStatus()).toBe('running');
    events = [];
    vi.advanceTimersByTime(10 * 60_000);
    expect(bridge.getAgentStatus()).not.toBe('running');
    expect(events).toEqual([]);
  });
});
