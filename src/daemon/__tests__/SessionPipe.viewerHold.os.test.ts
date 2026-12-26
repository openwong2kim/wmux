// A session pipe whose client lags holds the PTY's reads (onHoldChange) past
// PIPE_HOLD_BYTES of live output queued, until the socket drains or
// PIPE_HOLD_MAX_MS passes. Real sockets, a real ring.

import { describe, it, expect, afterEach, vi } from 'vitest';
import net from 'node:net';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  SessionPipe, PIPE_HOLD_BYTES, PIPE_HOLD_MAX_MS, SESSION_PIPE_RESYNC_BYTES, createSessionPipeMarkers,
} from '../SessionPipe';
import { RingBuffer } from '../RingBuffer';
import { CTRL_BREAK_WIN32 } from '../../shared/win32InputKeys';
import { generateSnapshot } from '../HeadlessSnapshot';
import { waitFor, deliberateSleep } from '../../test-utils/waitFor';

const TOKEN = 'viewer-hold-token';
const { flushDone: FLUSH_DONE } = createSessionPipeMarkers(TOKEN);
const CHUNK = 64 * 1024;

interface Client { socket: net.Socket; chunks: Buffer[]; wire: () => Buffer }

function connectClient(pipeName: string): Promise<Client> {
  return new Promise<Client>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.createConnection(pipeName, () => {
      socket.write(TOKEN + '\n');
      resolve({ socket, chunks, wire: () => Buffer.concat(chunks) });
    });
    socket.on('data', (c: Buffer) => chunks.push(c));
    socket.on('error', reject);
  });
}

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
const line = (n: number): Buffer => Buffer.from(`line-${n} ${'x'.repeat(CHUNK - 20)}\r\n`.slice(0, CHUNK));

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of cleanups.reverse()) {
    try { await c(); } catch { /* best-effort */ }
  }
  cleanups = [];
});

/** A started pipe whose hold changes are recorded, with the live queue at each one. */
async function holdingPipe(tag: string, ringBytes = 32 * 1024 * 1024) {
  const ring = new RingBuffer(ringBytes, 'node');
  const pipe = new SessionPipe(`hold-${tag}-${crypto.randomUUID().slice(0, 8)}`, ring, TOKEN);
  const changes: Array<{ held: boolean; queued: number }> = [];
  pipe.onHoldChange = (held) => { changes.push({ held, queued: pipe.getMemoryDiagnostics().socketQueuedBytes }); return held; };
  cleanups.push(() => pipe.stop());
  await pipe.start();
  const pane = (data: Buffer): void => {
    ring.write(data);
    pipe.writeToClient(data);
  };
  return { ring, pipe, changes, pane };
}

/** A connected, flushed client that has stopped reading. */
async function stalledClient(pipe: SessionPipe): Promise<Client> {
  const client = await connectClient(pipe.getPipeName());
  cleanups.push(() => client.socket.destroy());
  await waitFor(() => pipe.isFlushed, 5000);
  client.socket.pause();
  return client;
}

/** Writes chunks until the pipe holds; returns how many were written. */
async function fillUntilHeld(pipe: SessionPipe, pane: (data: Buffer) => void, from = 0): Promise<number> {
  let n = from;
  while (!pipe.isHolding && n < from + 400) {
    pane(line(n++));
    await tick();
  }
  expect(pipe.isHolding).toBe(true);
  return n;
}

describe('SessionPipe viewer hold', () => {
  it('holds just past PIPE_HOLD_BYTES of live output, and lets go when the client drains, every byte in order', async () => {
    const { pipe, changes, pane } = await holdingPipe('drain');
    const client = await stalledClient(pipe);
    const n = await fillUntilHeld(pipe, pane);
    expect(changes).toHaveLength(1);
    expect(changes[0].queued).toBeGreaterThan(PIPE_HOLD_BYTES);
    expect(changes[0].queued).toBeLessThanOrEqual(PIPE_HOLD_BYTES + CHUNK);

    client.socket.resume();
    await waitFor(() => !pipe.isHolding, 5000);
    expect(changes.map((c) => c.held)).toEqual([true, false]);
    expect(pipe.getMemoryDiagnostics()).toMatchObject({ held: false, holds: 1, deadlineReleases: 0, lastReleaseReason: 'drain' });
    const wire = () => client.wire().toString('latin1');
    await waitFor(() => wire().includes(`line-${n - 1} `), 5000);
    let at = wire().indexOf(FLUSH_DONE.toString('latin1'));
    for (let i = 0; i < n; i++) {
      const next = wire().indexOf(`line-${i} `, at);
      expect(next).toBeGreaterThan(at);
      at = next;
    }
  }, 30_000);

  it('lets go at PIPE_HOLD_MAX_MS for a stalled client, takes no new hold until a drain, and still falls behind at the resync bound', async () => {
    const { pipe, changes, pane } = await holdingPipe('deadline');
    const client = await stalledClient(pipe);
    let n = await fillUntilHeld(pipe, pane);
    const heldAt = Date.now();
    await waitFor(() => !pipe.isHolding, PIPE_HOLD_MAX_MS + 2000);
    expect(Date.now() - heldAt).toBeGreaterThanOrEqual(PIPE_HOLD_MAX_MS - 50);
    expect(pipe.getMemoryDiagnostics()).toMatchObject({ holds: 1, deadlineReleases: 1, wakeReleases: 0, lastReleaseReason: 'deadline' });

    // Still stalled: the queue grows again, with no hold, up to the resync bound.
    while (!pipe.isBehind && n < 400) {
      pane(line(n++));
      await tick();
    }
    expect(pipe.isBehind).toBe(true);
    expect(changes.map((c) => c.held)).toEqual([true, false]);
    expect(pipe.getMemoryDiagnostics().holds).toBe(1);
    client.socket.resume();
  }, 30_000);

  it('counts a hold that spanned a sleep (the wall clock ran ahead) apart from the deadline', async () => {
    const { pipe, pane } = await holdingPipe('wake');
    await stalledClient(pipe);
    await fillUntilHeld(pipe, pane);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + PIPE_HOLD_MAX_MS + 60_000);
    await waitFor(() => !pipe.isHolding, PIPE_HOLD_MAX_MS + 2000);
    expect(pipe.getMemoryDiagnostics()).toMatchObject({ deadlineReleases: 0, wakeReleases: 1, lastReleaseReason: 'wake' });
  }, 30_000);

  it('counts a hold the event loop overran (no sleep) as a deadline release', async () => {
    const { pipe, pane } = await holdingPipe('stall');
    await stalledClient(pipe);
    await fillUntilHeld(pipe, pane);
    const end = Date.now() + PIPE_HOLD_MAX_MS + 1_200;
    while (Date.now() < end) { /* the daemon's loop blocked past the deadline: both clocks move */ }
    await waitFor(() => !pipe.isHolding, 2000);
    expect(pipe.getMemoryDiagnostics()).toMatchObject({ deadlineReleases: 1, wakeReleases: 0 });
  }, 30_000);

  it('a re-flush on a socket that has not drained since a deadline takes no new hold', async () => {
    const { pipe, changes, pane } = await holdingPipe('reflush-suppressed');
    const client = await stalledClient(pipe);
    const n = await fillUntilHeld(pipe, pane);
    await waitFor(() => !pipe.isHolding, PIPE_HOLD_MAX_MS + 2000);
    const bridge = new EventEmitter();
    await pipe.reflush({ bridge, cols: 80, rows: 24, generate: generateSnapshot });
    for (let i = 0; i < 32; i++) { pane(line(n + i)); await tick(); }
    expect(pipe.isHolding).toBe(false);
    expect(changes.map((c) => c.held)).toEqual([true, false]);
    // Once it drains, a backlog holds again.
    client.socket.resume();
    await waitFor(() => pipe.getMemoryDiagnostics().socketQueuedBytes === 0, 10_000);
    client.socket.pause();
    await fillUntilHeld(pipe, pane, n + 100);
    expect(pipe.getMemoryDiagnostics().holds).toBe(2);
  }, 30_000);

  it('does not count a hold the holder declined (a replaced pipe, an ended PTY)', async () => {
    const { pipe, pane } = await holdingPipe('declined');
    pipe.onHoldChange = () => false;
    await stalledClient(pipe);
    for (let i = 0; i < (2 * PIPE_HOLD_BYTES) / CHUNK + 8; i++) { pane(line(i)); await tick(); }
    expect(pipe.isHolding).toBe(false);
    expect(pipe.getMemoryDiagnostics()).toMatchObject({ held: false, holds: 0, heldMs: 0 });
  }, 30_000);

  it('does not count a replay still queued: a cold attach with a large replay during a flood holds only on live output', async () => {
    const { ring, pipe, changes, pane } = await holdingPipe('replay');
    // More history than the hold bound, shipped raw (no dims), to a client that does not read.
    for (let i = 0; i < (2 * PIPE_HOLD_BYTES) / CHUNK + 8; i++) ring.write(line(i));
    // Not reading from the start: the replay stays queued.
    const client = await connectClient(pipe.getPipeName());
    cleanups.push(() => client.socket.destroy());
    client.socket.pause();
    await waitFor(() => pipe.isFlushed, 10_000);
    expect(pipe.getMemoryDiagnostics().socketQueuedBytes).toBeGreaterThan(PIPE_HOLD_BYTES);
    pane(Buffer.from('live while the replay is queued\r\n'));
    expect(pipe.isHolding).toBe(false);
    // Live output past the bound, on top of the replay, holds.
    await fillUntilHeld(pipe, pane, 10_000);
    expect(changes).toHaveLength(1);
    client.socket.resume();
    await waitFor(() => !pipe.isHolding, 10_000);
  }, 30_000);

  it('a re-flush whose tee tail is long holds once the tail is written', async () => {
    const { pipe, pane } = await holdingPipe('tee');
    const client = await connectClient(pipe.getPipeName());
    cleanups.push(() => client.socket.destroy());
    await waitFor(() => pipe.isFlushed, 5000);
    pane(Buffer.from('before\r\n'));
    client.socket.pause();
    const bridge = new EventEmitter();
    const result = await pipe.reflush({
      bridge, cols: 80, rows: 24,
      generate: async (req) => {
        const snapshot = await generateSnapshot(req);
        // Output that arrives after the snapshot took the queue: the tee keeps it for the tail.
        for (let i = 0; i < (2 * PIPE_HOLD_BYTES) / CHUNK; i++) bridge.emit('data', line(i));
        return snapshot;
      },
    });
    expect(result.mode).toBe('snapshot');
    expect(pipe.isHolding).toBe(true);
    client.socket.resume();
    await waitFor(() => !pipe.isHolding, 10_000);
  }, 30_000);

  it.each([
    ['a Ctrl+C in the kitty keyboard encoding', 'kitty', '\x1b[99;5u'],
    ['a Ctrl+Break', 'break', CTRL_BREAK_WIN32],
  ])('lets go on %s too', async (_what, id, key) => {
    const { pipe, pane } = await holdingPipe(id);
    pipe.onInput(() => undefined);
    const client = await stalledClient(pipe);
    await fillUntilHeld(pipe, pane);
    client.socket.write(key);
    await waitFor(() => !pipe.isHolding, 5000);
    expect(pipe.getMemoryDiagnostics().lastReleaseReason).toBe('input');
  }, 30_000);

  it('lets go when the client types Ctrl+C, and takes no new hold until a drain; other input leaves it', async () => {
    const { pipe, changes, pane } = await holdingPipe('input');
    const typed: Buffer[] = [];
    pipe.onInput((data) => { typed.push(data); });
    const client = await stalledClient(pipe);
    const n = await fillUntilHeld(pipe, pane);
    // A key and a terminal reply (a cursor position report) do not let go.
    client.socket.write('a\x1b[12;40R');
    await waitFor(() => Buffer.concat(typed).length === 9, 5000);
    expect(pipe.isHolding).toBe(true);
    client.socket.write('\x03');
    await waitFor(() => !pipe.isHolding, 5000);
    expect(pipe.getMemoryDiagnostics().lastReleaseReason).toBe('input');
    expect(Buffer.concat(typed).toString()).toBe('a\x1b[12;40R\x03');
    for (let i = 0; i < 4; i++) pane(line(n + i));
    expect(pipe.isHolding).toBe(false);
    expect(changes.map((c) => c.held)).toEqual([true, false]);
  }, 30_000);

  it('lets go on every way the client ends: stop, the client closing, and releaseClient', async () => {
    for (const end of ['stop', 'close', 'release'] as const) {
      const { pipe, changes, pane } = await holdingPipe(`end-${end}`);
      const client = await stalledClient(pipe);
      await fillUntilHeld(pipe, pane);
      if (end === 'stop') await pipe.stop();
      if (end === 'close') client.socket.destroy();
      if (end === 'release') void pipe.releaseClient(50);
      await waitFor(() => !pipe.isHolding, 5000);
      expect(changes.map((c) => c.held)).toEqual([true, false]);
      const reason = pipe.getMemoryDiagnostics().lastReleaseReason;
      const expected = end === 'release' ? 'release' : 'teardown';
      // A Windows named pipe can complete its queued writes ('drain') as the
      // client goes, before the pipe sees the end: either way the hold is gone.
      if (process.platform === 'win32') expect([expected, 'drain']).toContain(reason);
      else expect(reason).toBe(expected);
    }
  }, 60_000);

  it('never holds without a holder (onHoldChange unset)', async () => {
    const ring = new RingBuffer(32 * 1024 * 1024, 'node');
    const pipe = new SessionPipe(`hold-none-${crypto.randomUUID().slice(0, 8)}`, ring, TOKEN);
    cleanups.push(() => pipe.stop());
    await pipe.start();
    const client = await stalledClient(pipe);
    for (let i = 0; i < (2 * PIPE_HOLD_BYTES) / CHUNK + 8; i++) { ring.write(line(i)); pipe.writeToClient(line(i)); await tick(); }
    expect(pipe.isHolding).toBe(false);
    expect(pipe.getMemoryDiagnostics().holds).toBe(0);
    await deliberateSleep(50, 'negative check: no hold appears late');
    expect(pipe.isHolding).toBe(false);
    expect(pipe.getMemoryDiagnostics().socketQueuedBytes).toBeLessThan(SESSION_PIPE_RESYNC_BYTES);
    client.socket.resume();
  }, 30_000);
});
