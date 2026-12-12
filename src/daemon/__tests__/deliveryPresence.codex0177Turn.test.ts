// A delivery to Codex 0.177 mid-turn, from a recorded session: the pane's own
// bridge reads Codex's OSC 7501 report, and the frame is the ring replayed
// into a headless terminal, as the daemon reads both before typing a message.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IPty } from 'node-pty';
import { DaemonPTYBridge } from '../DaemonPTYBridge';
import { RingBuffer } from '../RingBuffer';
import { PromptEventLog } from '../PromptEventLog';
import { queuedScreenText } from '../queuedSessionText';
import { deliveryFrameOf } from '../deliveryComposer';
import { deliveryPresence, type DeliveryPresenceDeps } from '../deliveryPresence';
import { CODEX_0177_IDLE, CODEX_0177_TURN_SIZE, CODEX_0177_TURN_START } from './fixtures/codex0177Turn';

let bridge: DaemonPTYBridge;
let ring: RingBuffer;
let feed: (data: string) => void;

beforeEach(() => {
  vi.useFakeTimers();
  let onData: ((data: string) => void) | null = null;
  const pty = {
    onData: (cb: (data: string) => void) => { onData = cb; return { dispose: () => { onData = null; } }; },
    onExit: () => ({ dispose: () => undefined }),
  } as unknown as IPty;
  ring = new RingBuffer(1 << 20, 'node');
  bridge = new DaemonPTYBridge();
  bridge.setupDataForwarding(pty, ring, 'sess-1', new PromptEventLog());
  bridge.noteAgentProcess({ slug: 'codex', alive: true });
  // The bridge analyses a chunk after forwarding it: one turn of the event loop.
  feed = (data) => { onData?.(data); vi.advanceTimersByTime(0); };
});
afterEach(() => {
  vi.useRealTimers();
});

async function presence() {
  const session = { meta: { ...CODEX_0177_TURN_SIZE }, ringBuffer: ring, bridge: { outputModes: bridge.outputModes } };
  vi.useRealTimers();
  const outcome = await queuedScreenText({ getSession: () => session }, 'pane', true, { keepUnknown: true });
  if (!outcome?.ok) throw new Error('screen read failed');
  const frame = deliveryFrameOf(outcome.rows, outcome.rowsBelowCursor);
  const deps: DeliveryPresenceDeps = {
    session: () => ({ shellPid: 10, exec: false, commandRunning: undefined, namedSlug: 'codex', bracketedPaste: true, programWorking: bridge.programReportsWorking() }),
    tracked: () => ({ alive: true, slug: 'codex' }),
    probe: async () => true,
    reprobe: async () => true,
    agentRunning: async () => true,
    ownedRoot: async () => true,
    processRunning: async () => true,
    agentPid: () => 41,
    holdsForeground: async () => true,
    frame: async () => frame,
    platform: 'darwin',
  };
  return deliveryPresence(deps, 'sess-1', 'codex');
}

describe('a message to Codex 0.177, from a recorded session', () => {
  it('idle at its empty input box: typed', async () => {
    feed(CODEX_0177_IDLE);
    expect(bridge.programReportsWorking()).toBe(false);
    expect(await presence()).toMatchObject({ tier: 'process', slug: 'codex', input: 'full' });
  });

  it('mid-turn, its input box empty again under "Working": held', async () => {
    feed(CODEX_0177_IDLE);
    feed(CODEX_0177_TURN_START);
    expect(bridge.programReportsWorking()).toBe(true);
    expect(await presence()).toEqual({ tier: 'none', reason: 'agent-working' });
  });
});
