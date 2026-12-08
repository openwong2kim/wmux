/**
 * Raises an accepted unix socket's kernel send buffer through the native core
 * (capability `socket-send-buffer-v1`).
 *
 * macOS gives a local stream socket an 8 KiB send buffer, and only the
 * sender's buffer decides how much one write moves. A large reply (a deep
 * text read is several hundred KB) then leaves the daemon 8 KiB per writable
 * event, one per event-loop turn; under heavy output each turn is long, so
 * the reply takes seconds. Linux starts at about 208 KiB. Windows named pipes
 * take their buffer sizes when libuv creates them, so there is nothing to do
 * there: the handle has no fd.
 *
 * Best effort: without the native core, the capability or a descriptor, the
 * socket keeps the system's buffer, as before. Only authenticated sockets are
 * raised: the control socket on its first request that passes the token
 * check, a session pipe once its token line is accepted.
 */
import type net from 'node:net';
import { loadNativeTerminalCore } from '../shared/nativeTerminalCore';

export const SOCKET_SEND_BUFFER_CAPABILITY = 'socket-send-buffer-v1';
/** The control socket: one deep read's reply (~600 KB) in one write. */
export const CONTROL_SEND_BUFFER_BYTES = 1024 * 1024;
/** A session pipe: live output, paced by the viewer. */
export const SESSION_SEND_BUFFER_BYTES = 256 * 1024;

export type SocketKind = 'control' | 'session';
type SetSendBuffer = (fd: number, bytes: number) => number;
let setter: SetSendBuffer | null | undefined;
let warned = false;
const granted: Record<SocketKind, number | null> = { control: null, session: null };
let failures = 0;

function nativeSetter(): SetSendBuffer | null {
  if (setter !== undefined) return setter;
  try {
    const core = loadNativeTerminalCore(SOCKET_SEND_BUFFER_CAPABILITY);
    setter = typeof core.setSocketSendBuffer === 'function' ? core.setSocketSendBuffer.bind(core) : null;
  } catch {
    setter = null;
  }
  return setter;
}

/** The descriptor under a connected net.Socket, or -1 (Windows pipes, a destroyed socket). */
function socketFd(socket: net.Socket): number {
  const fd = (socket as unknown as { _handle?: { fd?: unknown } })._handle?.fd;
  return typeof fd === 'number' ? fd : -1;
}

/**
 * Asks for a send buffer of at least the `kind`'s size on `socket` and returns the size
 * the kernel reports, or null when the socket keeps the system's buffer.
 * Never throws; one failure is logged per daemon.
 */
export function raiseSendBuffer(socket: net.Socket, kind: SocketKind): number | null {
  const bytes = kind === 'control' ? CONTROL_SEND_BUFFER_BYTES : SESSION_SEND_BUFFER_BYTES;
  if (process.platform === 'win32') return null;
  const fd = socketFd(socket);
  if (fd < 0) return null;
  const set = nativeSetter();
  if (!set) return null;
  try {
    const size = set(fd, bytes);
    granted[kind] = size;
    return size;
  } catch (error) {
    failures++;
    if (!warned) {
      warned = true;
      // eslint-disable-next-line no-console
      console.warn(`[daemon] socket send buffer not raised: ${error instanceof Error ? error.message : String(error)}`);
    }
    return null;
  }
}

/** For daemon.ping's memory diagnostics: the size the kernel last granted per
 *  socket kind (null: never raised, so the system's buffer), and failed raises. */
export function socketSendBufferDiagnostics(): { control: number | null; session: number | null; failures: number } {
  return { ...granted, failures };
}
