// One of the operator's custom agents, alive in the pane (the process tracker
// watches it: AgentProcessTracker.customAgentFor), reports its own state over
// OSC 7501, and its window title spinner counts when its definition says so.
// The same bytes from anything else (a shell that prints them, a custom agent
// that has exited, one whose definition does not set the flag) change nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IPty } from 'node-pty';
import { DaemonPTYBridge } from '../DaemonPTYBridge';
import { RingBuffer } from '../RingBuffer';
import { PromptEventLog } from '../PromptEventLog';
import { AGENT_IDENTITIES, AGENT_SLUG_SET } from '../../shared/agentIdentity';

const report = (body: string) => `\x1b]7501;${body}\x1b\\`;
const title = (t: string) => `\x1b]0;${t}\x07`;
const frames = ['⠋', '⠙', '⠹', '⠸'];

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

describe('DaemonPTYBridge — a custom agent\'s own status', () => {
  let bridge: DaemonPTYBridge;
  let feed: (data: string) => void;
  /** What the tracker says is alive in the pane. */
  let custom: { name: string; titleSpinner: boolean } | undefined;
  let agentEvents: Array<{ status: string; agent: string }>;
  let active: unknown[];
  const spin = (n: number, gapMs: number) => {
    for (let i = 0; i < n; i++) {
      feed(title(`${frames[i % 4]} tern working`));
      vi.advanceTimersByTime(gapMs);
    }
  };

  beforeEach(() => {
    vi.useFakeTimers();
    bridge = new DaemonPTYBridge();
    const fake = makeFakePty();
    feed = fake.feed;
    custom = undefined;
    bridge.setupDataForwarding(fake.pty, new RingBuffer(65536), 'sess-1', new PromptEventLog());
    bridge.setCustomAgentSource(() => custom);
    feed('$ ');
    vi.advanceTimersByTime(6_000);
    bridge.noteInput('first task\r');
    feed('working on it\r\n');
    vi.advanceTimersByTime(7_000);
    agentEvents = [];
    active = [];
    bridge.on('active', (e) => active.push(e));
    bridge.on('agent', (e: { event: { status: string; agent: string } }) => agentEvents.push(e.event));
  });

  afterEach(() => {
    bridge.cleanup();
    vi.useRealTimers();
  });

  it('applies its OSC 7501 reports while it is alive in the pane, under its own name', () => {
    custom = { name: 'Tern', titleSpinner: false };
    bridge.noteInput('go\r');
    feed(report('state=working'));
    expect(bridge.isProgramStatusDriving()).toBe(true);
    expect(bridge.getAgentStatus()).toBe('running');
    feed(report('state=idle'));
    expect(bridge.getAgentStatus()).toBe('waiting');
    expect(agentEvents.at(-1)).toMatchObject({ agent: 'Tern', status: 'waiting' });
  });

  it('a plain shell that prints the same report changes nothing', () => {
    feed(report('state=working'));
    feed(report('state=blocked:kind=permission'));
    expect(bridge.isProgramStatusDriving()).toBe(false);
    expect(bridge.getAgentStatus()).not.toBe('awaiting_input');
    expect(agentEvents).toEqual([]);
  });

  it('its reports stop driving the pane once it exits', () => {
    custom = { name: 'Tern', titleSpinner: false };
    feed(report('state=working'));
    expect(bridge.isProgramStatusDriving()).toBe(true);
    custom = undefined;
    bridge.noteCustomAgentEnded();
    expect(bridge.isProgramStatusDriving()).toBe(false);
    feed(report('state=working'));
    expect(bridge.isProgramStatusDriving()).toBe(false);
  });

  it('its title spinner reports running when its definition says so, and stops when the frame drops', () => {
    custom = { name: 'Tern', titleSpinner: true };
    expect(bridge.getAgentStatus()).toBe('idle');
    spin(10, 100);
    expect(active.length).toBeGreaterThan(0);
    expect(bridge.getAgentStatus()).toBe('running');
    feed(title('tern'));
    vi.advanceTimersByTime(10_000);
    expect(bridge.getAgentStatus()).not.toBe('running');
  });

  it('the spinner counts for nothing without the flag, or from a plain shell', () => {
    custom = { name: 'Tern', titleSpinner: false };
    spin(10, 100);
    expect(active).toEqual([]);
    expect(bridge.getAgentStatus()).toBe('idle');
    custom = undefined;
    spin(10, 100);
    expect(active).toEqual([]);
    expect(bridge.getAgentStatus()).toBe('idle');
  });

  it('a turn its prompt opened ends when its spinner frame drops', () => {
    custom = { name: 'Tern', titleSpinner: true };
    bridge.noteInput('go\r');
    feed('thinking\r\n');
    expect(bridge.isTurnOpen()).toBe(true);
    spin(10, 100);
    expect(bridge.getAgentStatus()).toBe('running');
    feed(title('tern'));
    vi.advanceTimersByTime(4_000);
    expect(bridge.isTurnOpen()).toBe(false);
  });

  it('a replaced custom agent takes the turn it reported with it', () => {
    custom = { name: 'Tern', titleSpinner: false };
    bridge.noteInput('go\r');
    feed(report('state=working'));
    expect(bridge.isTurnOpen()).toBe(true);
    custom = { name: 'Gull', titleSpinner: false };
    bridge.noteCustomAgentEnded();
    expect(bridge.isTurnOpen()).toBe(false);
    expect(bridge.isProgramStatusDriving()).toBe(false);
  });

  it('a report written before the tracker named the agent applies once it does', () => {
    feed(report('state=blocked:kind=permission'));
    expect(bridge.isProgramStatusDriving()).toBe(false);
    custom = { name: 'Tern', titleSpinner: false };
    bridge.noteCustomAgentStarted();
    expect(bridge.isProgramStatusDriving()).toBe(true);
    expect(bridge.getAgentStatus()).toBe('awaiting_input');
  });

  it('never makes a custom agent a registry slug', () => {
    expect(AGENT_SLUG_SET.size).toBe(AGENT_IDENTITIES.length);
    expect(AGENT_SLUG_SET.has('tern')).toBe(false);
  });
});
