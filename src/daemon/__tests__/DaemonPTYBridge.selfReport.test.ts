// A custom agent's out-of-band report (applySelfReport): the same store and
// events as its OSC 7501 report, in seq order, only while a custom agent is
// live in the pane, and releasing only a dialog it raised itself.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IPty } from 'node-pty';
import { DaemonPTYBridge } from '../DaemonPTYBridge';
import { RingBuffer } from '../RingBuffer';
import { PromptEventLog } from '../PromptEventLog';
import { SELF_REPORT_SEQ_BASELINE_MS } from '../programStatus';
import type { SelfReport } from '../../shared/agentSelfReport';

const osc = (body: string) => `\x1b]7501;${body}\x1b\\`;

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
  return { pty, feed: (data: string) => dataHandler?.(data) };
}

describe('DaemonPTYBridge.applySelfReport', () => {
  let bridge: DaemonPTYBridge;
  let feed: (data: string) => void;
  let custom: { name: string; titleSpinner: boolean } | undefined;
  let events: Array<{ type: string; status?: string; agent?: string }>;
  const send = (report: SelfReport, peer: 'same' | 'unchecked' = 'same') => bridge.applySelfReport(report, { peer });

  beforeEach(() => {
    vi.useFakeTimers();
    bridge = new DaemonPTYBridge();
    const fake = makeFakePty();
    feed = fake.feed;
    custom = { name: 'Tern', titleSpinner: false };
    bridge.setupDataForwarding(fake.pty, new RingBuffer(65536), 'sess-1', new PromptEventLog());
    bridge.setCustomAgentSource(() => custom);
    feed('$ ');
    vi.advanceTimersByTime(6_000);
    bridge.noteInput('first task\r');
    feed('working on it\r\n');
    vi.advanceTimersByTime(7_000);
    events = [];
    bridge.on('agent', (e: { event: { status: string; agent: string } }) => events.push({ type: 'agent', ...e.event }));
    bridge.on('active', () => events.push({ type: 'active' }));
    bridge.on('idle', () => events.push({ type: 'idle' }));
  });

  afterEach(() => {
    bridge.cleanup();
    vi.useRealTimers();
  });

  describe('which panes take it', () => {
    it('drives a custom agent\'s pane under its own name', () => {
      expect(send({ state: 'working' })).toEqual({ applied: true, driving: true });
      expect(bridge.getAgentStatus()).toBe('running');
      expect(send({ state: 'idle' })).toEqual({ applied: true, driving: true });
      expect(bridge.getAgentStatus()).toBe('waiting');
      expect(events.at(-1)).toMatchObject({ type: 'agent', agent: 'Tern', status: 'waiting' });
    });

    it('refuses a pane with no custom agent live, and one a registry agent runs in', () => {
      custom = undefined;
      expect(send({ state: 'working' })).toMatchObject({ applied: false, reason: 'not-tracked-yet' });
      custom = { name: 'Tern', titleSpinner: false };
      bridge.noteAgentProcess({ slug: 'claude', pid: 4242, alive: true });
      expect(send({ state: 'working' })).toMatchObject({ applied: false, reason: 'registry-agent' });
      expect(bridge.isProgramStatusDriving()).toBe(false);
      expect(events.filter((e) => e.type === 'agent')).toEqual([]);
    });
  });

  describe('parity with OSC 7501', () => {
    /** The events one sequence of states raises on a fresh custom-agent pane, sent either way. */
    const run = (way: 'osc' | 'rpc') => {
      for (const state of ['working', 'blocked', 'working', 'done', 'idle'] as const) {
        if (way === 'osc') feed(osc(`state=${state}${state === 'blocked' ? ':kind=permission' : ''}`));
        else {
          // The same bytes reach the pane either way; out of band they carry no state.
          feed(osc(`nostate=${state}${state === 'blocked' ? ':kind=permission' : ''}`));
          send({ state, ...(state === 'blocked' ? { kind: 'permission' as const } : {}) });
        }
        vi.advanceTimersByTime(3_000);
      }
      return { events: [...events], status: bridge.getAgentStatus() };
    };

    it('raises the same agent / active / idle events', () => {
      const viaOsc = run('osc');
      bridge.cleanup();
      bridge = new DaemonPTYBridge();
      const fake = makeFakePty();
      feed = fake.feed;
      bridge.setupDataForwarding(fake.pty, new RingBuffer(65536), 'sess-1', new PromptEventLog());
      bridge.setCustomAgentSource(() => custom);
      feed('$ ');
      vi.advanceTimersByTime(6_000);
      bridge.noteInput('first task\r');
      feed('working on it\r\n');
      vi.advanceTimersByTime(7_000);
      events = [];
      bridge.on('agent', (e: { event: { status: string; agent: string } }) => events.push({ type: 'agent', ...e.event }));
      bridge.on('active', () => events.push({ type: 'active' }));
      bridge.on('idle', () => events.push({ type: 'idle' }));
      const viaRpc = run('rpc');
      // Only the turn-end stamp tells the two apart, by its `via`.
      const via = (r: typeof viaOsc) => r.events.map((e) => (e as { customTurnEnd?: { via: string } }).customTurnEnd?.via ?? null);
      expect(via(viaOsc).filter(Boolean)).toEqual(['osc']);
      expect(via(viaRpc).filter(Boolean)).toEqual(['rpc']);
      const unstamped = (r: typeof viaOsc) => ({ ...r, events: r.events.map(({ customTurnEnd: _c, ...e }: { customTurnEnd?: unknown } & typeof r.events[number]) => e) });
      expect(unstamped(viaRpc)).toEqual(unstamped(viaOsc));
      expect(viaRpc.events.filter((e) => e.type === 'agent').map((e) => e.status)).toEqual(['awaiting_input', 'complete', 'waiting']);
    });
  });

  describe('seq', () => {
    it('applies 5 then 6, and refuses 6 again and 4 as stale', () => {
      expect(send({ state: 'working', seq: 5 })).toMatchObject({ applied: true });
      expect(send({ state: 'working', seq: 6 })).toMatchObject({ applied: true });
      expect(send({ state: 'idle', seq: 6 })).toEqual({ applied: false, reason: 'stale-seq', lastSeq: 6, driving: true });
      expect(send({ state: 'idle', seq: 4 })).toMatchObject({ applied: false, reason: 'stale-seq', lastSeq: 6 });
      expect(bridge.getAgentStatus()).toBe('running');
    });

    it('applies a report without seq in arrival order, keeping the baseline', () => {
      send({ state: 'working', seq: 5 });
      expect(send({ state: 'idle' })).toMatchObject({ applied: true });
      expect(bridge.getAgentStatus()).toBe('waiting');
      expect(send({ state: 'working', seq: 5 })).toMatchObject({ applied: false, reason: 'stale-seq', lastSeq: 5 });
    });

    it('after MAX_SAFE, a counter restarted at 1 is stale until 30 s pass, then applies', () => {
      send({ state: 'working', seq: Number.MAX_SAFE_INTEGER });
      expect(send({ state: 'idle', seq: 1 })).toMatchObject({ reason: 'stale-seq' });
      vi.advanceTimersByTime(SELF_REPORT_SEQ_BASELINE_MS);
      expect(send({ state: 'idle', seq: 2 })).toMatchObject({ applied: true });
      expect(send({ state: 'working', seq: 1 })).toMatchObject({ reason: 'stale-seq', lastSeq: 2 });
    });

    it('after MAX_SAFE, a counter restarted at 1 applies after five stale reports in a row', () => {
      send({ state: 'working', seq: Number.MAX_SAFE_INTEGER });
      for (let i = 1; i <= 5; i++) expect(send({ state: 'idle', seq: i })).toMatchObject({ reason: 'stale-seq' });
      expect(send({ state: 'idle', seq: 6 })).toMatchObject({ applied: true });
    });

    it('the agent exiting resets the baseline', () => {
      send({ state: 'working', seq: 100 });
      bridge.noteCustomAgentEnded();
      expect(send({ state: 'working', seq: 1 })).toMatchObject({ applied: true });
    });

    it('the agent exiting resets it even after the quiet check handed the pane back', () => {
      send({ state: 'working', seq: 100 });
      vi.advanceTimersByTime(5 * 60_000 + 1);
      expect(bridge.isProgramStatusDriving()).toBe(false);
      bridge.noteCustomAgentEnded();
      expect(send({ state: 'working', seq: 1 })).toMatchObject({ applied: true });
    });

    it('a terminal reset (RIS) resets a baseline left after an OSC 7501 clear', () => {
      send({ state: 'working', seq: 100 });
      feed(osc('state=clear'));
      expect(bridge.getProgramStatus()).toBeUndefined();
      feed('\x1bc');
      expect(send({ state: 'working', seq: 1 })).toMatchObject({ applied: true });
    });

    it('a terminal reset (RIS) resets the baseline', () => {
      send({ state: 'working', seq: 100 });
      feed('\x1bc');
      expect(send({ state: 'working', seq: 1 })).toMatchObject({ applied: true });
    });

    it('a shell prompt (the episode ending) resets the baseline', () => {
      send({ state: 'working', seq: 100 });
      feed('\x1b]133;A\x07');
      expect(send({ state: 'working', seq: 1 })).toMatchObject({ applied: true });
    });

    it('keeps the baseline while the session lives on: its viewer going and coming back changes nothing', () => {
      send({ state: 'working', seq: 100 });
      bridge.setMuted(true);
      bridge.setMuted(false);
      expect(send({ state: 'idle', seq: 50 })).toMatchObject({ reason: 'stale-seq', lastSeq: 100 });
    });
  });

  describe('dialogs', () => {
    it('a screen-only dialog stays up through a pipe-only subprocess\'s idle', () => {
      send({ state: 'working' });
      bridge.noteAgentStatus('awaiting_input');
      expect(bridge.isAwaitingHuman()).toBe(true);
      events = [];
      expect(send({ state: 'idle' })).toMatchObject({ applied: true });
      expect(bridge.isAwaitingHuman()).toBe(true);
      expect(bridge.getAgentStatus()).toBe('awaiting_input');
      // Stored, not reported: the dialog stays the pane's status.
      expect(events).toEqual([]);
    });

    it('a blocked report on a dialog already up claims nothing, so its idle does not release it', () => {
      bridge.noteAgentStatus('awaiting_input');
      send({ state: 'blocked', kind: 'permission' });
      send({ state: 'idle' });
      expect(bridge.isAwaitingHuman()).toBe(true);
      expect(bridge.getAgentStatus()).toBe('awaiting_input');
    });

    it('a blocked report on a hook\'s dialog claims nothing an OSC 7501 report could then release', () => {
      bridge.noteAgentStatus('awaiting_input', true);
      send({ state: 'blocked', kind: 'permission' });
      feed(osc('state=working'));
      expect(bridge.isAwaitingHuman()).toBe(true);
    });

    it('its own blocked, then its own idle, releases the dialog', () => {
      send({ state: 'blocked', kind: 'question' });
      expect(bridge.isAwaitingHuman()).toBe(true);
      expect(events.at(-1)).toMatchObject({ status: 'awaiting_input' });
      send({ state: 'idle' });
      expect(bridge.isAwaitingHuman()).toBe(false);
    });

    it('with an unchecked caller, an idle releases nothing, its own dialog included', () => {
      send({ state: 'blocked', kind: 'permission' }, 'unchecked');
      expect(bridge.isAwaitingHuman()).toBe(true);
      events = [];
      send({ state: 'idle' }, 'unchecked');
      expect(bridge.isAwaitingHuman()).toBe(true);
      expect(bridge.getAgentStatus()).toBe('awaiting_input');
      expect(events).toEqual([]);
      // A checked report releases the one an out-of-band report raised.
      send({ state: 'idle' }, 'same');
      expect(bridge.isAwaitingHuman()).toBe(false);
    });

    it('a dialog it raised ends with the episode', () => {
      send({ state: 'blocked' }, 'unchecked');
      bridge.noteCustomAgentEnded();
      expect(bridge.isAwaitingHuman()).toBe(false);
    });

    it('never releases a dialog a hook raised', () => {
      bridge.noteAgentStatus('awaiting_input', true);
      send({ state: 'idle' });
      send({ state: 'working' });
      expect(bridge.isAwaitingHuman()).toBe(true);
    });

    it('a dialog it raised that the screen, a hook or OSC 7501 then shows is no longer its to release', () => {
      const confirmations: Array<[string, () => void]> = [
        ['screen', () => bridge.noteAgentStatus('awaiting_input')],
        ['hook', () => bridge.noteAgentStatus('awaiting_input', true)],
        ['osc', () => feed(osc('state=blocked:kind=permission'))],
      ];
      for (const [, confirm] of confirmations) {
        send({ state: 'blocked', kind: 'permission' });
        confirm();
        send({ state: 'idle' });
        expect(bridge.isAwaitingHuman()).toBe(true);
        expect(bridge.getAgentStatus()).toBe('awaiting_input');
        // Answered: the next case starts with no dialog up.
        bridge.clearAwaiting('screen-cleared');
        expect(bridge.isAwaitingHuman()).toBe(false);
      }
    });

    it('never releases a dialog an OSC 7501 report raised', () => {
      feed(osc('state=blocked:kind=permission'));
      expect(bridge.isAwaitingHuman()).toBe(true);
      send({ state: 'idle' });
      send({ state: 'working' });
      expect(bridge.isAwaitingHuman()).toBe(true);
      // The program's own report still does.
      feed(osc('state=working'));
      expect(bridge.isAwaitingHuman()).toBe(false);
    });

    describe('when its working goes quiet for 5 min', () => {
      const QUIET = 5 * 60_000 + 1;

      it('keeps a dialog an OSC 7501 report raised, and the turn behind it', () => {
        feed(osc('state=blocked:kind=permission'));
        send({ state: 'working' });
        events = [];
        vi.advanceTimersByTime(QUIET);
        expect(bridge.isProgramStatusDriving()).toBe(false);
        expect(bridge.isAwaitingHuman()).toBe(true);
        expect(bridge.getAgentStatus()).toBe('awaiting_input');
        expect(events.filter((e) => e.type === 'idle')).toEqual([]);
        // The agent's end still releases it.
        bridge.noteCustomAgentEnded();
        expect(bridge.isAwaitingHuman()).toBe(false);
      });

      it('keeps a screen dialog an OSC 7501 report also claimed', () => {
        bridge.noteAgentStatus('awaiting_input');
        feed(osc('state=blocked:kind=permission'));
        send({ state: 'working' });
        vi.advanceTimersByTime(QUIET);
        expect(bridge.isAwaitingHuman()).toBe(true);
      });

      it('keeps its own dialog when main could not check the caller', () => {
        send({ state: 'blocked', kind: 'permission' }, 'unchecked');
        send({ state: 'working' }, 'unchecked');
        vi.advanceTimersByTime(QUIET);
        expect(bridge.isAwaitingHuman()).toBe(true);
      });

    });

    it('a root it reported is not replayed for a registry agent the tracker names later', () => {
      send({ state: 'working' });
      vi.advanceTimersByTime(5 * 60_000 + 1);
      expect(bridge.isProgramStatusDriving()).toBe(false);
      bridge.noteAgentProcess({ slug: 'claude', pid: 4242, alive: true });
      expect(bridge.isProgramStatusDriving()).toBe(false);
    });

    it('a working or blocked root it reported is not replayed for a custom agent that starts later', () => {
      send({ state: 'working' });
      vi.advanceTimersByTime(5 * 60_000 + 1);
      expect(bridge.isProgramStatusDriving()).toBe(false);
      bridge.noteCustomAgentEnded();
      expect(bridge.getProgramStatus()).toBeUndefined();
      bridge.noteCustomAgentStarted();
      expect(bridge.isProgramStatusDriving()).toBe(false);
      expect(bridge.getAgentStatus()).not.toBe('running');
    });
  });
});
