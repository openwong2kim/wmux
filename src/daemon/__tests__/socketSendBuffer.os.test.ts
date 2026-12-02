// The daemon's unix sockets get a larger kernel send buffer through the native
// core, and only once they are authenticated. Real sockets and the built core
// (WMUX_TERMINAL_CORE_MODULE, as on CI); skipped where the core or the
// capability is missing, and on Windows, where pipes have no descriptor.

import { describe, it, expect, afterEach, vi } from 'vitest';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadNativeTerminalCore, type NativeTerminalCore } from '../../shared/nativeTerminalCore';
import {
  CONTROL_SEND_BUFFER_BYTES, SESSION_SEND_BUFFER_BYTES, SOCKET_SEND_BUFFER_CAPABILITY, raiseSendBuffer,
} from '../socketSendBuffer';
import { waitFor, deliberateSleep } from '../../test-utils/waitFor';

const core: NativeTerminalCore | null = (() => {
  if (process.platform === 'win32') return null;
  try { return loadNativeTerminalCore(SOCKET_SEND_BUFFER_CAPABILITY); } catch { return null; }
})();
const macos = process.platform === 'darwin';
/** About one deep text read's reply. */
const REPLY_BYTES = 700 * 1024;
const TOKEN = 'send-buffer-token';

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.reverse()) {
    try { await c(); } catch { /* best-effort */ }
  }
  cleanups = [];
});

const socketPath = (tag: string): string => path.join(os.tmpdir(), `wmux-sndbuf-${tag}-${crypto.randomUUID().slice(0, 8)}.sock`);
const fdOf = (socket: net.Socket): number => (socket as unknown as { _handle: { fd: number } })._handle.fd;
/** The send buffer the kernel reports now: a raise to 0 never lowers it. */
const sendBufferOf = (socket: net.Socket): number => core!.setSocketSendBuffer!(fdOf(socket), 0);

/** A listening server and a connected client that never reads; resolves with the server's end. */
async function silentPair(): Promise<net.Socket> {
  const file = socketPath('pair');
  const accepted = new Promise<net.Socket>((resolve) => {
    const server = net.createServer(resolve);
    server.listen(file);
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  });
  await new Promise<void>((resolve) => {
    const client = net.createConnection(file, resolve);
    client.pause();
    cleanups.push(() => client.destroy());
  });
  const socket = await accepted;
  cleanups.push(() => socket.destroy());
  return socket;
}

/** Whether a write of `bytes` completes, with the peer not reading, within `ms`. */
async function writeCompletes(socket: net.Socket, bytes: number, ms: number): Promise<boolean> {
  let done = false;
  socket.write(Buffer.alloc(bytes, 0x61), () => { done = true; });
  const end = Date.now() + ms;
  while (!done && Date.now() < end) await deliberateSleep(10, 'polls a write callback with the peer not reading');
  return done;
}

describe.runIf(core)('socket send buffer', () => {
  it('lets one deep-read reply leave in one go on macOS, where the stock buffer holds 8 KiB', async () => {
    const stock = await silentPair();
    const raised = await silentPair();
    const before = sendBufferOf(raised);
    const granted = raiseSendBuffer(raised, 'control');
    expect(granted).not.toBeNull();
    expect(granted!).toBeGreaterThanOrEqual(before);
    expect(sendBufferOf(raised)).toBe(granted);
    if (macos) {
      expect(before).toBeLessThan(REPLY_BYTES);
      expect(granted!).toBeGreaterThanOrEqual(CONTROL_SEND_BUFFER_BYTES);
      expect(await writeCompletes(stock, REPLY_BYTES, 300)).toBe(false);
      expect(await writeCompletes(raised, REPLY_BYTES, 1000)).toBe(true);
    }
  });

  it('never lowers a buffer', async () => {
    const socket = await silentPair();
    raiseSendBuffer(socket, 'control');
    const high = sendBufferOf(socket);
    expect(raiseSendBuffer(socket, 'session')).toBe(high);
  });

  it('leaves a destroyed socket alone', async () => {
    const socket = await silentPair();
    socket.destroy();
    expect(raiseSendBuffer(socket, 'control')).toBeNull();
  });
});

/** Fresh module instances, so the diagnostics start empty: no raise from an earlier test counts. */
async function freshModules() {
  vi.resetModules();
  const { socketSendBufferDiagnostics } = await import('../socketSendBuffer');
  const { DaemonPipeServer } = await import('../DaemonPipeServer');
  const { SessionPipe } = await import('../SessionPipe');
  const { RingBuffer } = await import('../RingBuffer');
  return { socketSendBufferDiagnostics, DaemonPipeServer, SessionPipe, RingBuffer };
}

describe.runIf(core)('raised only after auth', () => {
  it('the control socket: not for a request with a wrong token, then on the first good one', async () => {
    const { socketSendBufferDiagnostics, DaemonPipeServer } = await freshModules();
    const file = socketPath('ctrl');
    const server = new DaemonPipeServer(file);
    server.setAuthToken(TOKEN);
    server.onRpc('daemon.ping', async () => ({ pong: true }));
    await server.start();
    cleanups.push(() => server.stop());
    const ask = (token: string): Promise<string> => new Promise((resolve, reject) => {
      const client = net.createConnection(file, () => client.write(JSON.stringify({ id: '1', method: 'daemon.ping', params: {}, token }) + '\n'));
      client.setEncoding('utf8');
      let buf = '';
      client.on('data', (d: string) => { buf += d; if (buf.includes('\n')) { client.destroy(); resolve(buf); } });
      client.on('error', reject);
    });
    expect(await ask('wrong-token-xxxx')).toContain('unauthorized');
    expect(socketSendBufferDiagnostics().control).toBeNull();
    expect(await ask(TOKEN)).toContain('"ok":true');
    const control = socketSendBufferDiagnostics().control;
    expect(control).not.toBeNull();
    if (macos) expect(control!).toBeGreaterThanOrEqual(CONTROL_SEND_BUFFER_BYTES);
  });

  it('a session pipe: not before its token line, then once it is accepted', async () => {
    const { socketSendBufferDiagnostics, SessionPipe, RingBuffer } = await freshModules();
    const ring = new RingBuffer(1024 * 1024, 'node');
    const pipe = new SessionPipe(`sndbuf-${crypto.randomUUID().slice(0, 8)}`, ring, TOKEN);
    cleanups.push(() => pipe.stop());
    await pipe.start();
    const client = await new Promise<net.Socket>((resolve, reject) => {
      const socket = net.createConnection(pipe.getPipeName(), () => resolve(socket));
      socket.on('error', reject);
    });
    cleanups.push(() => client.destroy());
    await deliberateSleep(100, 'gives an unauthenticated client time it must not be raised in');
    expect(socketSendBufferDiagnostics().session).toBeNull();
    client.write(TOKEN + '\n');
    await waitFor(() => socketSendBufferDiagnostics().session !== null);
    if (macos) expect(socketSendBufferDiagnostics().session!).toBeGreaterThanOrEqual(SESSION_SEND_BUFFER_BYTES);
  });
});
