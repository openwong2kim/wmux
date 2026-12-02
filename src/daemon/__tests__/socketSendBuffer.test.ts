// @wmux-lane unit — 'win32' here is a stubbed process.platform; the native core is mocked and no socket is opened.
// raiseSendBuffer is best effort: without the native core, its capability or
// a descriptor the socket keeps the system's buffer, and a failed raise is
// counted, logged once and never thrown.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type net from 'node:net';

const native = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock('../../shared/nativeTerminalCore', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../shared/nativeTerminalCore')>(),
  loadNativeTerminalCore: native.load,
}));

const realPlatform = process.platform;
const withFd = (fd: number): net.Socket => ({ _handle: { fd } }) as unknown as net.Socket;

async function load() {
  vi.resetModules();
  return import('../socketSendBuffer');
}

beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  native.load.mockReset();
});
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform });
  vi.restoreAllMocks();
});

describe('raiseSendBuffer', () => {
  it('asks the core for the kind\'s size and records what the kernel granted', async () => {
    const set = vi.fn((_fd: number, bytes: number) => bytes);
    native.load.mockReturnValue({ setSocketSendBuffer: set });
    const m = await load();
    expect(m.raiseSendBuffer(withFd(7), 'control')).toBe(m.CONTROL_SEND_BUFFER_BYTES);
    expect(m.raiseSendBuffer(withFd(8), 'session')).toBe(m.SESSION_SEND_BUFFER_BYTES);
    expect(set.mock.calls).toEqual([[7, m.CONTROL_SEND_BUFFER_BYTES], [8, m.SESSION_SEND_BUFFER_BYTES]]);
    expect(m.socketSendBufferDiagnostics()).toEqual({ control: m.CONTROL_SEND_BUFFER_BYTES, session: m.SESSION_SEND_BUFFER_BYTES, failures: 0 });
  });

  it('leaves the socket alone without the core or its capability, and loads the core once', async () => {
    native.load.mockImplementation(() => { throw new Error('Native terminal core lacks socket-send-buffer-v1'); });
    const m = await load();
    expect(m.raiseSendBuffer(withFd(7), 'control')).toBeNull();
    expect(m.raiseSendBuffer(withFd(7), 'session')).toBeNull();
    expect(native.load).toHaveBeenCalledTimes(1);
    expect(m.socketSendBufferDiagnostics()).toEqual({ control: null, session: null, failures: 0 });
  });

  it('skips a socket without a descriptor and Windows', async () => {
    const set = vi.fn(() => 1);
    native.load.mockReturnValue({ setSocketSendBuffer: set });
    const m = await load();
    expect(m.raiseSendBuffer({ _handle: null } as unknown as net.Socket, 'control')).toBeNull();
    expect(m.raiseSendBuffer(withFd(-1), 'control')).toBeNull();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect(m.raiseSendBuffer(withFd(7), 'control')).toBeNull();
    expect(set).not.toHaveBeenCalled();
  });

  it('counts a failed raise, logs it once and never throws', async () => {
    native.load.mockReturnValue({ setSocketSendBuffer: () => { throw new Error('SO_SNDBUF: Bad file descriptor'); } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const m = await load();
    expect(m.raiseSendBuffer(withFd(7), 'control')).toBeNull();
    expect(m.raiseSendBuffer(withFd(7), 'session')).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(m.socketSendBufferDiagnostics()).toEqual({ control: null, session: null, failures: 2 });
  });
});
