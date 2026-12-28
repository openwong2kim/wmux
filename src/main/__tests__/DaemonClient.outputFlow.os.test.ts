// @wmux-lane integration — real session sockets: the daemon's SessionPipe listens and main's DaemonClient connects.
// A renderer that parses slower than a program prints holds the program back:
// main stops reading the session's pipe (RendererOutputFlow), the pipe fills,
// and the daemon's own hold stops the PTY. Nothing is lost on the way, no
// re-flush replaces the output, and nothing stays stopped.
import { describe, it, expect, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { DaemonClient } from '../DaemonClient';
import { RendererOutputFlow, OUTPUT_PAUSE_CHARS } from '../ipc/handlers/rendererOutputFlow';
import { RingBuffer } from '../../daemon/RingBuffer';
import { SessionPipe, PIPE_HOLD_BYTES, PIPE_HOLD_MAX_MS } from '../../daemon/SessionPipe';
import { deliberateSleep, waitFor } from '../../test-utils/waitFor';

const TOKEN = 'output-flow-token';
const CHUNK = 64 * 1024;
const LINE = 64;

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.reverse()) { try { await c(); } catch { /* best effort */ } }
  cleanups = [];
});

/** A pane whose program prints numbered lines whenever nothing holds it. */
async function floodedPane() {
  const id = `flow-${crypto.randomUUID().slice(0, 8)}`;
  const pipe = new SessionPipe(id, new RingBuffer(8 * 1024 * 1024, 'node'), TOKEN);
  let held = false;
  let resyncs = 0;
  pipe.onHoldChange = (h) => { held = h; return h; };
  pipe.onResyncNeeded = () => { resyncs++; };
  cleanups.push(() => pipe.stop());
  await pipe.start();
  const client = new DaemonClient('unused-control-pipe', TOKEN);
  cleanups.push(() => client.disconnect());
  let printed = 0;
  const print = (): void => {
    let text = '';
    while (text.length < CHUNK) text += `${String(printed++).padEnd(LINE - 1, '.')}\n`;
    pipe.writeToClient(Buffer.from(text));
  };
  /** Prints `bytes` in total, only while not held. */
  const flood = async (bytes: number): Promise<void> => {
    for (let sent = 0; sent < bytes;) {
      if (!held) { print(); sent += CHUNK; }
      await new Promise((r) => setImmediate(r));
    }
  };
  const flow = new RendererOutputFlow({ setReadPaused: (s, p) => client.setSessionReadPaused(s, p) });
  cleanups.push(() => flow.dispose());
  let text = '';
  let unparsed = 0;
  let peak = 0;
  client.on('session:data', ({ data, replay }: { data: Buffer; replay: boolean }) => {
    if (replay) return;
    const s = data.toString('latin1');
    text += s;
    unparsed += s.length;
    peak = Math.max(peak, unparsed);
    flow.sent(id, s.length);
  });
  await client.connectSessionPipe(id);
  await waitFor(() => pipe.isFlushed, 5_000);
  flow.pageReady();
  const parse = (chars: number): void => {
    const n = Math.min(chars, unparsed);
    unparsed -= n;
    flow.acked(id, n);
  };
  return {
    id, pipe, client, flow, flood, parse,
    held: () => held, resyncs: () => resyncs, text: () => text, unparsed: () => unparsed, peak: () => peak, printed: () => printed,
  };
}

const everyLine = (text: string, count: number): boolean => {
  if (text.length !== count * LINE) return false;
  for (let i = 0; i < count; i++) if (Number.parseInt(text.slice(i * LINE, i * LINE + 12), 10) !== i) return false;
  return true;
};

describe('live output to a renderer that lags', () => {
  it('holds the program to the renderer\'s pace: bounded backlog, no re-flush, every line in order', async () => {
    const p = await floodedPane();
    // 6.4 MB/s, slower than the pipe, for longer than several hold deadlines.
    const parser = setInterval(() => p.parse(64 * 1024), 10);
    cleanups.push(() => clearInterval(parser));
    await p.flood(16 * 1024 * 1024);
    await waitFor(() => p.text().length === p.printed() * LINE, 20_000);
    expect(everyLine(p.text(), p.printed())).toBe(true);
    // Past the bound main reads at most what was already on its way.
    expect(p.peak()).toBeLessThan(OUTPUT_PAUSE_CHARS + 512 * 1024);
    const d = p.pipe.getMemoryDiagnostics();
    expect(d.holds).toBeGreaterThan(1);
    expect(d.deadlineReleases).toBe(0);
    expect(p.resyncs()).toBe(0);
    await waitFor(() => p.unparsed() === 0, 5_000);
    expect(p.held()).toBe(false);
  }, 60_000);

  it('a renderer that stops altogether holds the program for one deadline, not for good', async () => {
    const p = await floodedPane();
    const flooding = p.flood(6 * 1024 * 1024);
    await waitFor(() => p.held(), 10_000);
    expect(p.flow.isPaused(p.id)).toBe(true);
    // Input still goes out while its output is not read.
    let input = '';
    p.pipe.onInput((data) => { input += data.toString(); });
    expect(p.client.writeToSession(p.id, 'typed')).toBe(true);
    await waitFor(() => input === 'typed', 2_000);
    await waitFor(() => !p.held(), PIPE_HOLD_MAX_MS * 4);
    await flooding;
    // A reload: main reads on, and all of it is there.
    p.flow.pageReady();
    await waitFor(() => p.text().length === p.printed() * LINE, 10_000);
    expect(everyLine(p.text(), p.printed())).toBe(true);
  }, 60_000);

  it('a session that ends while its renderer lags still delivers its last output, then closes', async () => {
    const p = await floodedPane();
    while (p.pipe.getMemoryDiagnostics().socketQueuedBytes < PIPE_HOLD_BYTES) await p.flood(CHUNK);
    expect(p.flow.isPaused(p.id)).toBe(true);
    const stopped = p.pipe.stop({ flush: true });
    // The renderer acknowledges none of it: the rest is read all the same.
    p.flow.end(p.id);
    await p.client.drainSessionPipe(p.id, 5_000);
    expect(everyLine(p.text(), p.printed())).toBe(true);
    expect(p.client.isSessionPipeWritable(p.id)).toBe(false);
    await stopped;
  }, 60_000);

  it('a session restarted while its last output goes out keeps its new pipe', async () => {
    const p = await floodedPane();
    while (p.pipe.getMemoryDiagnostics().socketQueuedBytes < PIPE_HOLD_BYTES) await p.flood(CHUNK);
    const stopped = p.pipe.stop({ flush: true });
    const next = new SessionPipe(p.id, new RingBuffer(1024 * 1024, 'node'), TOKEN);
    cleanups.push(() => next.stop());
    // A Windows pipe name frees only once the old client is gone.
    if (process.platform !== 'win32') await next.start();
    p.flow.end(p.id);
    await p.client.drainSessionPipe(p.id, 5_000);
    await stopped;
    if (process.platform === 'win32') await next.start();
    await p.client.connectSessionPipe(p.id);
    await waitFor(() => next.isFlushed, 5_000);
  }, 60_000);

  it('waits no longer than its bound for a pipe that never closes', async () => {
    const p = await floodedPane();
    const startedAt = Date.now();
    await p.client.drainSessionPipe(p.id, 150);
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(p.client.isSessionPipeWritable(p.id)).toBe(false);
    await deliberateSleep(1, 'lets the close callbacks run');
  });
});
