import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnTerminalPty, ptyBackend, bundledConptyPath, isTerminalCoreMissing, TerminalCoreMissingError, TERMINAL_CORE_MISSING, type TerminalPty } from '../terminalPty';
import path from 'node:path';
import { loadNativeTerminalCore, type NativeTerminalCore } from '../nativeTerminalCore';
import { nativeAllocError } from './_nativeAllocError';
import { deliberateSleep } from '../../test-utils/waitFor';

vi.mock('../nativeTerminalCore', async (importOriginal) => ({ ...(await importOriginal<typeof import('../nativeTerminalCore')>()), loadNativeTerminalCore: vi.fn() }));
let wake: () => void;
const transport = { pid: 101, pendingInputBytes: 0, read: vi.fn(), write: vi.fn(), resize: vi.fn(), clear: vi.fn(), kill: vi.fn(), close: vi.fn() };
const idle = { data: Buffer.alloc(0), eof: false, childExited: false, pendingInputBytes: 0 };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
beforeEach(() => {
  vi.resetAllMocks(); vi.stubEnv('WMUX_TERMINAL_CORE', 'rust');
  transport.read.mockReturnValue(idle);
  vi.mocked(loadNativeTerminalCore).mockReturnValue({ NativeTransport: class {
    constructor(_command: string, _args: string[], _cwd: string, _env: object, _cols: number, _rows: number, callback: () => void) { wake = callback; return transport; }
  } } as unknown as NativeTerminalCore);
});
// A pump delayed after a small read (COALESCE_MS) runs before the next test resets the mocks.
afterEach(async () => { vi.unstubAllEnvs(); await deliberateSleep(10, 'a real pump timer left by a test on real timers, which fake timers cannot drive'); });
describe('terminal backend selection and transport contract', () => {
  it('resolves bundled ConPTY outside Electron ASAR', () => {
    expect(bundledConptyPath(path.join('/resources', 'app.asar', 'node_modules', 'node-pty', 'package.json'), 'x64'))
      .toBe(path.join('/resources', 'app.asar.unpacked', 'node_modules', 'node-pty', 'prebuilds', 'win32-x64', 'conpty', 'conpty.dll'));
  });
  it('spawns on the Rust core whatever WMUX_TERMINAL_CORE says (the Node engine is removed)', () => {
    vi.stubEnv('WMUX_TERMINAL_CORE', 'node');
    expect(ptyBackend(spawnTerminalPty('sh', [], {}))).toBe('rust');
  });
  it('throws TerminalCoreMissingError on a loader error, and spawns nothing', () => {
    vi.mocked(loadNativeTerminalCore).mockImplementationOnce(() => { throw new Error('Native terminal core lacks pty-v1'); });
    let thrown: unknown;
    try { spawnTerminalPty('sh', [], {}); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(TerminalCoreMissingError);
    expect(isTerminalCoreMissing(thrown)).toBe(true);
    expect((thrown as Error).message).toContain('Native terminal core lacks pty-v1');
    expect(isTerminalCoreMissing({ code: TERMINAL_CORE_MISSING })).toBe(true);
    expect(isTerminalCoreMissing(new Error('spawn failed'))).toBe(false);
  });
  it('never executes a second command when the native spawn fails', () => {
    vi.mocked(loadNativeTerminalCore).mockReturnValue({ NativeTransport: class { constructor() { throw new Error('spawn failed'); } } } as unknown as NativeTerminalCore);
    expect(() => spawnTerminalPty('sh', [], {})).toThrow('spawn failed');
  });
  it('contains a catchable native read fault within the affected session', async () => {
    const pty = spawnTerminalPty('sh', [], {}); const exit = vi.fn(); pty.onExit(exit);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    transport.read.mockImplementation(() => { throw new Error('native read failed'); });
    try {
      wake(); await tick(); wake(); await tick();
      expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode: 1 }); expect(transport.close).toHaveBeenCalledOnce();
    } finally { log.mockRestore(); }
  });
  it('decodes split UTF-8 and delivers all tail output before exactly one exit', async () => {
    const pty = spawnTerminalPty('sh', [], {});
    const bytes = Buffer.from('한글🙂'); const events: string[] = [];
    transport.read.mockReturnValueOnce({ ...idle, data: bytes.subarray(0, 2) })
      .mockReturnValueOnce({ ...idle, data: bytes.subarray(2), childExited: true, eof: true, exitCode: 7 });
    pty.onData(text => events.push(text)); pty.onExit(event => events.push(`exit:${event.exitCode}`));
    await tick(); await tick(); wake(); await tick();
    expect(events).toEqual(['한글🙂', 'exit:7']); expect(transport.close).toHaveBeenCalledOnce();
  });
  it('observes exit without requiring a data subscriber', async () => {
    const pty = spawnTerminalPty('sh', [], {}); const exit = vi.fn(); pty.onExit(exit);
    transport.read.mockReturnValue({ ...idle, eof: true, childExited: true, exitCode: 0 });
    wake(); await tick(); expect(exit).toHaveBeenCalledOnce();
  });
  it('resumes a paused stream to drain final output after child exit', async () => {
    const pty = spawnTerminalPty('sh', [], {}); pty.pause();
    transport.read.mockReturnValueOnce({ ...idle, childExited: true });
    wake(); await tick(); await tick();
    expect(transport.read).toHaveBeenNthCalledWith(1, true);
    expect(transport.read).toHaveBeenNthCalledWith(2, false);
  });
  it('does not change dimensions on failed resize', () => {
    const pty = spawnTerminalPty('sh', [], { cols: 80, rows: 24 });
    transport.resize.mockImplementation(() => { throw new Error('resize failed'); });
    expect(() => pty.resize(100, 40)).toThrow(); expect(pty.cols).toBe(80);
  });
});

// node-pty's write never throws: it queues behind the PTY and reports trouble
// asynchronously. Every daemon writer was written against that contract.
describe('RustPty input keeps the node-pty write contract', () => {
  const MiB = 1024 * 1024;
  /** The native input queue (native_transport.rs write): all-or-nothing against its limit. */
  function nativeInput(limit = 8 * MiB) {
    const state = { pending: 0, closed: false, received: [] as Buffer[] };
    transport.write.mockImplementation((data: Uint8Array) => {
      if (state.closed) throw new Error('PTY_CLOSED');
      if (state.pending + data.length > limit) throw new Error('PTY_BACKPRESSURE: input queue is full');
      state.pending += data.length; state.received.push(Buffer.from(data));
    });
    Object.defineProperty(transport, 'pendingInputBytes', { configurable: true, get: () => state.pending });
    transport.read.mockImplementation(() => ({ ...idle, pendingInputBytes: state.pending }));
    return { state, bytes: () => Buffer.concat(state.received), text: () => Buffer.concat(state.received).toString() };
  }
  afterEach(() => { Object.defineProperty(transport, 'pendingInputBytes', { configurable: true, enumerable: true, writable: true, value: 0 }); });

  it('drops a write after exit instead of throwing', async () => {
    const pty = spawnTerminalPty('sh', [], {});
    transport.read.mockReturnValue({ ...idle, eof: true, childExited: true, exitCode: 0 });
    wake(); await tick();
    expect(() => pty.write('late\r')).not.toThrow();
    expect(transport.write).not.toHaveBeenCalled();
  });

  it('drops input once the native writer has closed, before the exit is observed', () => {
    const input = nativeInput(); input.state.closed = true;
    const pty = spawnTerminalPty('sh', [], {});
    expect(() => pty.write('a')).not.toThrow();
    expect(() => pty.write('b')).not.toThrow();
    // The closed side is final: nothing is retried or held.
    expect(transport.write).toHaveBeenCalledOnce();
    expect((pty as TerminalPty).pendingInputBytes).toBe(0);
  });

  it('queues input under backpressure and delivers it in order once the native queue drains', async () => {
    const input = nativeInput(4);
    const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
    pty.write('abc');
    expect(() => pty.write('def')).not.toThrow();
    // The native queue has room for this byte, but it must not overtake 'def'.
    pty.write(Buffer.from('g'));
    expect(input.text()).toBe('abc');
    expect(pty.pendingInputBytes).toBe(3 + 4);
    input.state.pending = 0; wake(); await tick();
    expect(input.text()).toBe('abcdefg');
    expect(pty.pendingInputBytes).toBe(4);
  });

  it('holds input the core refused to copy and retries it in order, without closing input', async () => {
    const input = nativeInput();
    const accept = transport.write.getMockImplementation() as (data: Uint8Array) => void;
    let refusing = true;
    transport.write.mockImplementation((data: Uint8Array) => {
      if (refusing) throw nativeAllocError('ALLOC_FAILED: could not allocate 3 bytes for PTY input');
      accept(data);
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
      pty.write('abc');
      pty.write('def');
      expect(input.text()).toBe('');
      await vi.advanceTimersByTimeAsync(300);
      expect(input.text()).toBe('');
      refusing = false;
      await vi.advanceTimersByTimeAsync(100);
      expect(input.text()).toBe('abcdef');
      pty.write('g');
      expect(input.text()).toBe('abcdefg');
      // One line per stall, not one per refused attempt.
      expect(log.mock.calls.flat().join('\n').match(/ALLOC_FAILED/g)).toHaveLength(1);
    } finally { vi.useRealTimers(); log.mockRestore(); }
  });

  it('retries refused input only when its timer fires: writes, writer wakes and output wakes in between do not', async () => {
    const input = nativeInput();
    const accept = transport.write.getMockImplementation() as (data: Uint8Array) => void;
    let refusing = true;
    transport.write.mockImplementation((data: Uint8Array) => {
      if (refusing) throw nativeAllocError('');
      accept(data);
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
      pty.write('abc');
      expect(transport.write).toHaveBeenCalledTimes(1);
      refusing = false;
      // Output arrives and the writer wakes: the held head waits for the timer.
      transport.read.mockImplementation(() => ({ ...idle, data: Buffer.from('out') }));
      for (let i = 0; i < 5; i++) { wake(); await vi.advanceTimersByTimeAsync(10); }
      pty.write('def');
      expect(transport.write).toHaveBeenCalledTimes(1);
      expect(input.text()).toBe('');
      await vi.advanceTimersByTimeAsync(50);
      expect(input.text()).toBe('abcdef');
      // An empty message still names the refusal in the log.
      expect(log.mock.calls.flat().join('\n')).toContain('PTY input session=pid-101: ALLOC_FAILED; holding input and retrying');
    } finally { vi.useRealTimers(); log.mockRestore(); }
  });

  it('flushes a full queue (PTY_BACKPRESSURE) on the writer wake, with no timer', async () => {
    const input = nativeInput(4);
    vi.useFakeTimers();
    try {
      const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
      pty.write('abcd');
      pty.write('ef');
      expect(input.text()).toBe('abcd');
      input.state.pending = 0;
      wake(); await vi.advanceTimersByTimeAsync(0);
      expect(input.text()).toBe('abcdef');
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('splits a write larger than the native queue and keeps SessionPipe paused until the bytes drain', async () => {
    const input = nativeInput();
    const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
    const drained = vi.fn(); pty.onInputDrain?.(drained);
    const payload = Buffer.alloc(12 * MiB, 'p');
    expect(() => pty.write(payload)).not.toThrow();
    expect(input.state.pending).toBe(8 * MiB);
    // The SessionPipe resume threshold counts what the adapter still holds.
    expect(pty.pendingInputBytes).toBe(12 * MiB);
    wake(); await tick();
    expect(drained).not.toHaveBeenCalled();
    input.state.pending = 0; wake(); await tick();
    expect(input.bytes().equals(payload)).toBe(true);
    // The held 4 MiB just moved to the native queue and is still unread.
    expect(drained).not.toHaveBeenCalled();
    input.state.pending = 0; wake(); await tick();
    expect(drained).toHaveBeenCalled();
  });

  it('holds at most one queue bound of input and drops whole writes past it, logged once per stall', async () => {
    const input = nativeInput();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
      pty.write(Buffer.alloc(8 * MiB, 'a'));
      pty.write(Buffer.alloc(8 * MiB, 'b'));
      expect(pty.pendingInputBytes).toBe(16 * MiB);
      expect(() => pty.write('x')).not.toThrow();
      expect(() => pty.write('y')).not.toThrow();
      expect(pty.pendingInputBytes).toBe(16 * MiB);
      expect(log).toHaveBeenCalledOnce();
      input.state.pending = 0; wake(); await tick();
      // Drained: a later stall queues again instead of dropping.
      pty.write('z');
      input.state.pending = 0; wake(); await tick();
      const delivered = input.bytes();
      expect(delivered.length).toBe(16 * MiB + 1);
      expect(delivered.includes('x')).toBe(false); expect(delivered.includes('y')).toBe(false);
      expect(delivered.subarray(-1).toString()).toBe('z');
    } finally { log.mockRestore(); }
  });

  it('keeps dropping after a dropped write until the held queue empties, so no later write lands without it', async () => {
    const input = nativeInput();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
      pty.write(Buffer.alloc(8 * MiB, 'a'));
      pty.write(Buffer.alloc(8 * MiB, 'b'));
      pty.write('X');
      // The program reads one piece, and one held piece moves to the native queue.
      input.state.pending -= 256 * 1024; wake(); await tick();
      expect(pty.pendingInputBytes).toBe(16 * MiB - 256 * 1024);
      pty.write('\r');
      expect(pty.pendingInputBytes).toBe(16 * MiB - 256 * 1024);
      input.state.pending = 0; wake(); await tick();
      pty.write('Z');
      const delivered = input.bytes();
      expect(delivered.includes('X')).toBe(false); expect(delivered.includes('\r')).toBe(false);
      expect(delivered.subarray(-1).toString()).toBe('Z');
      expect(log).toHaveBeenCalledOnce();
    } finally { log.mockRestore(); }
  });

  /** 'abc' reaches the native queue (limit 4), 'def' is held. */
  async function holdInput() {
    const input = nativeInput(4);
    const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
    pty.write('abc'); pty.write('def');
    expect(pty.pendingInputBytes).toBe(6);
    return { input, pty };
  }
  /** Nothing is held and nothing more reaches the transport. */
  async function expectReleased({ input, pty }: Awaited<ReturnType<typeof holdInput>>) {
    input.state.pending = 0;
    expect(pty.pendingInputBytes).toBe(0);
    const calls = transport.write.mock.calls.length;
    wake(); await tick(); pty.write('late');
    expect(transport.write).toHaveBeenCalledTimes(calls);
    expect(input.text()).toBe('abc');
  }

  it('releases held input on dispose', async () => {
    const held = await holdInput();
    held.pty.dispose?.();
    await expectReleased(held);
  });

  it('releases held input on exit', async () => {
    const held = await holdInput();
    transport.read.mockReturnValueOnce({ ...idle, pendingInputBytes: 3, eof: true, childExited: true, exitCode: 0 });
    wake(); await tick();
    await expectReleased(held);
  });

  it('releases held input when the transport fails', async () => {
    const held = await holdInput();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      transport.read.mockImplementationOnce(() => { throw new Error('native read failed'); });
      wake(); await tick();
      await expectReleased(held);
    } finally { log.mockRestore(); }
  });
});


describe('native output chunks', () => {
  it('delivers a native chunk and disposes it before the exit callback', async () => {
    const order: string[] = [];
    const chunk = { text: '한글', byteLength: 6, readBytes: vi.fn(() => Buffer.from('한글')), dispose: vi.fn(() => order.push('dispose')) };
    const readChunk = vi.fn().mockReturnValueOnce({ ...idle, chunk, bytesRead: 6, childExited: true, exitCode: 0 });
    vi.mocked(loadNativeTerminalCore).mockReturnValue({ NativeTransport: class {
      constructor(_c: string, _a: string[], _cwd: string, _env: object, _cols: number, _rows: number, callback: () => void) {
        wake = callback; return { ...transport, readChunk };
      }
    } } as unknown as NativeTerminalCore);
    const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
    pty.onNativeData?.(value => { expect(value).toBe(chunk); order.push('data'); });
    pty.onExit(() => order.push('exit'));
    await tick(); await tick();
    expect(order).toEqual(['data', 'dispose', 'exit']);
    expect(chunk.readBytes).not.toHaveBeenCalled(); expect(transport.read).not.toHaveBeenCalled();
    expect(transport.close).toHaveBeenCalledOnce();
  });
  it('a chunk a listener keeps is left to it: the pump does not dispose it, the text readers still get it', async () => {
    const chunk = { text: 'kept', byteLength: 4, readBytes: vi.fn(), dispose: vi.fn() };
    chunkTransport(chunk);
    const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
    let keep: (() => void) | undefined;
    pty.onNativeData?.((value, k) => { expect(value).toBe(chunk); keep = k; k(); });
    const text = vi.fn(); pty.onData(text);
    await tick(); await tick();
    expect(keep).toBeTypeOf('function');
    expect(text).toHaveBeenCalledExactlyOnceWith('kept');
    expect(chunk.dispose).not.toHaveBeenCalled();
  });
  it('a chunk kept by a listener that then throws is still left to it', async () => {
    const chunk = { text: 'kept', byteLength: 4, readBytes: vi.fn(), dispose: vi.fn() };
    chunkTransport(chunk);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
      const exit = vi.fn(); pty.onExit(exit);
      // A refused copy ends only this session; the pump handles it, so nothing escapes.
      pty.onNativeData?.((_value, keep) => { keep(); throw nativeAllocError('ALLOC_FAILED: could not allocate 4 bytes for a viewer copy'); });
      await tick(); await tick();
      expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode: 1 });
      expect(chunk.dispose).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });
  it('only the first listener to keep a chunk owns it', async () => {
    const chunk = { text: 'kept', byteLength: 4, readBytes: vi.fn(), dispose: vi.fn() };
    chunkTransport(chunk);
    const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
    const granted: boolean[] = [];
    pty.onNativeData?.((_value, keep) => { granted.push(keep()); });
    pty.onNativeData?.((_value, keep) => { granted.push(keep()); });
    await tick(); await tick();
    expect(granted).toEqual([true, false]);
    expect(chunk.dispose).not.toHaveBeenCalled();
  });
  function chunkTransport(chunk: object) {
    const readChunk = vi.fn().mockReturnValueOnce({ ...idle, chunk, bytesRead: 6 }).mockReturnValue({ ...idle, bytesRead: 0 });
    vi.mocked(loadNativeTerminalCore).mockReturnValue({ NativeTransport: class {
      constructor(_c: string, _a: string[], _cwd: string, _env: object, _cols: number, _rows: number, callback: () => void) {
        wake = callback; return { ...transport, readChunk };
      }
    } } as unknown as NativeTerminalCore);
  }
  it('ends only that session when a chunk text copy is refused, and disposes the chunk', async () => {
    const chunk = { byteLength: 6, readBytes: vi.fn(), dispose: vi.fn(),
      get text(): string { throw nativeAllocError('ALLOC_FAILED: could not allocate 288216 bytes for chunk text'); } };
    chunkTransport(chunk);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
      pty.label = 'session-a';
      const exit = vi.fn(); pty.onExit(exit); pty.onData(() => undefined);
      await tick(); await tick();
      expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode: 1 });
      expect(chunk.dispose).toHaveBeenCalledOnce(); expect(transport.close).toHaveBeenCalledOnce();
      expect(log.mock.calls.flat().join('\n')).toContain('PTY output session=session-a: ALLOC_FAILED: could not allocate 288216 bytes');
    } finally { log.mockRestore(); }
  });
  it('logs the reader error before ending the session', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      spawnTerminalPty('sh', [], {});
      transport.read.mockReturnValueOnce({ ...idle, error: 'ALLOC_FAILED: could not allocate 65536 bytes for PTY read' });
      wake(); await tick();
      expect(log.mock.calls.flat().join('\n')).toContain('PTY reader stopped session=pid-101: ALLOC_FAILED: could not allocate 65536 bytes');
      expect(transport.kill).toHaveBeenCalledOnce();
    } finally { log.mockRestore(); }
  });
  it('acts on a present reader error even when it is empty: kills the child, and the session ends', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const pty = spawnTerminalPty('sh', [], {});
      const exit = vi.fn(); pty.onExit(exit);
      transport.read.mockReturnValueOnce({ ...idle, error: '' });
      wake(); await tick();
      expect(transport.kill).toHaveBeenCalledOnce();
      expect(log.mock.calls.flat().join('\n')).toContain('PTY reader stopped session=pid-101: no detail');
      // The killed child's exit ends the session.
      transport.read.mockReturnValueOnce({ ...idle, eof: true, childExited: true, exitCode: 1 });
      wake(); await tick();
      expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode: 1 });
      expect(transport.close).toHaveBeenCalledOnce();
    } finally { log.mockRestore(); }
  });
  it('a clean EOF (no reader error) kills nothing and logs nothing; the exit ends the session as before', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const pty = spawnTerminalPty('sh', [], {});
      const exit = vi.fn(); pty.onExit(exit);
      transport.read.mockReturnValueOnce({ ...idle, eof: true }).mockReturnValueOnce({ ...idle, eof: true, error: null });
      wake(); await tick(); wake(); await tick();
      expect(transport.kill).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();
      transport.read.mockReturnValueOnce({ ...idle, eof: true, childExited: true, exitCode: 0 });
      wake(); await tick();
      expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode: 0 });
    } finally { log.mockRestore(); }
  });
  it('retries a read the core refused to decode, and delivers the kept bytes without ending the session', async () => {
    const chunk = { text: 'kept', byteLength: 4, readBytes: vi.fn(), dispose: vi.fn() };
    const readChunk = vi.fn()
      .mockImplementationOnce(() => { throw nativeAllocError('ALLOC_FAILED: could not allocate 4099 bytes for decoded output'); })
      .mockReturnValueOnce({ ...idle, chunk, bytesRead: 4 })
      .mockReturnValue({ ...idle, bytesRead: 0 });
    vi.mocked(loadNativeTerminalCore).mockReturnValue({ NativeTransport: class {
      constructor(_c: string, _a: string[], _cwd: string, _env: object, _cols: number, _rows: number, callback: () => void) {
        wake = callback; return { ...transport, readChunk };
      }
    } } as unknown as NativeTerminalCore);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
      pty.label = 'session-r';
      const exit = vi.fn(); pty.onExit(exit);
      const got: string[] = []; pty.onData(text => got.push(text));
      await vi.advanceTimersByTimeAsync(0);
      expect(readChunk).toHaveBeenCalledTimes(1); expect(got).toEqual([]);
      await vi.advanceTimersByTimeAsync(150);
      expect(got).toEqual(['kept']); expect(exit).not.toHaveBeenCalled(); expect(transport.close).not.toHaveBeenCalled();
      expect(log.mock.calls.flat().join('\n')).toContain('PTY output session=session-r: ALLOC_FAILED: could not allocate 4099 bytes for decoded output; retrying the read');
    } finally { vi.useRealTimers(); log.mockRestore(); }
  });
  it('ends the session once reads have been refused for 30 s', async () => {
    const readChunk = vi.fn(() => { throw nativeAllocError('ALLOC_FAILED: could not allocate 4099 bytes for decoded output'); });
    vi.mocked(loadNativeTerminalCore).mockReturnValue({ NativeTransport: class {
      constructor(_c: string, _a: string[], _cwd: string, _env: object, _cols: number, _rows: number, callback: () => void) {
        wake = callback; return { ...transport, readChunk };
      }
    } } as unknown as NativeTerminalCore);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
      const exit = vi.fn(); pty.onExit(exit); pty.onData(() => undefined);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode: 1 }); expect(transport.close).toHaveBeenCalledOnce();
      const calls = readChunk.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(readChunk.mock.calls.length).toBe(calls);
    } finally { vi.useRealTimers(); log.mockRestore(); }
  });
  // The move was called off while the pane was still stopping, so nobody waits for the answer.
  it.each([
    ['with the exit code its shell had', { ...idle, eof: true, childExited: true, exitCode: 7 }, 7],
    ['with 1 when its shell runs', { ...idle, eof: true }, 1],
  ])('a pane that cannot be read on for 30 s ends %s', async (_what, givenUp, exitCode) => {
    const resumeOutput = vi.fn(() => { throw new Error('no thread'); });
    const giveUpOutput = vi.fn(() => { transport.read.mockReturnValue(givenUp); });
    vi.mocked(loadNativeTerminalCore).mockReturnValue({ NativeTransport: class {
      constructor(_c: string, _a: string[], _cwd: string, _env: object, _cols: number, _rows: number, callback: () => void) {
        wake = callback; return { ...transport, handOver: vi.fn(), leaveOutput: vi.fn(), resumeOutput, giveUpOutput };
      }
    } } as unknown as NativeTerminalCore);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
      const exit = vi.fn(); pty.onExit(exit); pty.onData(() => undefined);
      transport.read.mockReturnValue({ ...idle, eof: true, childExited: givenUp.childExited });
      void pty.handover!.leaveOutput();
      pty.handover!.resumeOutput();
      await vi.advanceTimersByTimeAsync(29_000);
      expect(resumeOutput.mock.calls.length).toBeGreaterThan(200);
      expect(log.mock.calls.flat().join('\n').match(/not read on: no thread; trying again/g)).toHaveLength(1);
      expect(pty.handover!.isLeft()).toBe(true);
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode });
      expect(pty.handover!.isLeft()).toBe(false);
      const calls = resumeOutput.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(resumeOutput.mock.calls.length).toBe(calls);
    } finally { vi.useRealTimers(); log.mockRestore(); }
  });
  it('a pane that could not be read on says so to who asked, who may ask again', async () => {
    const resumeOutput = vi.fn().mockImplementationOnce(() => { throw new Error('no thread'); });
    vi.mocked(loadNativeTerminalCore).mockReturnValue({ NativeTransport: class {
      constructor(_c: string, _a: string[], _cwd: string, _env: object, _cols: number, _rows: number, callback: () => void) {
        wake = callback; return { ...transport, handOver: vi.fn(), leaveOutput: vi.fn(), resumeOutput };
      }
    } } as unknown as NativeTerminalCore);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
      transport.read.mockReturnValueOnce({ ...idle, eof: true });
      const left = pty.handover!.leaveOutput();
      await vi.advanceTimersByTimeAsync(0);
      await left;
      expect(() => pty.handover!.resumeOutput()).toThrow('no thread');
      expect(pty.handover!.isLeft()).toBe(true);
      // Asked again before its own try: one try does it, and none is left over.
      pty.handover!.resumeOutput();
      expect(pty.handover!.isLeft()).toBe(false);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(resumeOutput).toHaveBeenCalledTimes(2);
      expect(transport.close).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); log.mockRestore(); }
  });
  it('a pane whose output cannot be left says so, and nothing reads it on', async () => {
    const resumeOutput = vi.fn();
    vi.mocked(loadNativeTerminalCore).mockReturnValue({ NativeTransport: class {
      constructor(_c: string, _a: string[], _cwd: string, _env: object, _cols: number, _rows: number, callback: () => void) {
        wake = callback; return { ...transport, handOver: vi.fn(), leaveOutput: () => { throw new Error('no thread'); }, resumeOutput };
      }
    } } as unknown as NativeTerminalCore);
    const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
    await expect(pty.handover!.leaveOutput()).rejects.toThrow('no thread');
    expect(pty.handover!.isLeft()).toBe(false);
    pty.handover!.resumeOutput();
    expect(resumeOutput).not.toHaveBeenCalled();
  });
  it('a pane that could not be read on at first is read on by itself', async () => {
    const resumeOutput = vi.fn().mockImplementationOnce(() => { throw new Error('no thread'); });
    vi.mocked(loadNativeTerminalCore).mockReturnValue({ NativeTransport: class {
      constructor(_c: string, _a: string[], _cwd: string, _env: object, _cols: number, _rows: number, callback: () => void) {
        wake = callback; return { ...transport, handOver: vi.fn(), leaveOutput: vi.fn(), resumeOutput };
      }
    } } as unknown as NativeTerminalCore);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
      transport.read.mockReturnValueOnce({ ...idle, eof: true });
      void pty.handover!.leaveOutput();
      pty.handover!.resumeOutput();
      await vi.advanceTimersByTimeAsync(31_000);
      expect(resumeOutput).toHaveBeenCalledTimes(2);
      expect(pty.handover!.isLeft()).toBe(false);
      expect(transport.close).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); log.mockRestore(); }
  });
});

describe('RustPty console window owner (Windows sign-in pickers)', () => {
  const hwnd = Buffer.from([0x2a, 0x10, 0, 0, 0, 0, 0, 0]);
  afterEach(() => { delete (transport as { setParentWindow?: unknown }).setParentWindow; });

  it('forwards the window handle to the native transport and returns what it reports', () => {
    const setParentWindow = vi.fn(() => true);
    Object.assign(transport, { setParentWindow });
    const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
    expect(pty.setParentWindow?.(hwnd)).toBe(true);
    expect(setParentWindow).toHaveBeenCalledWith(hwnd);
  });

  it('hands the spawn-time handle to the native constructor, before the shell starts', () => {
    const received: unknown[] = [];
    vi.mocked(loadNativeTerminalCore).mockReturnValue({ NativeTransport: class {
      constructor(...args: unknown[]) { received.push(args[8]); return transport; }
    } } as unknown as NativeTerminalCore);
    spawnTerminalPty('sh', [], { parentWindow: hwnd });
    spawnTerminalPty('sh', [], {});
    expect(received).toEqual([hwnd, undefined]);
  });

  it('reports false on a native module built before the call', () => {
    const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
    expect(pty.setParentWindow?.(hwnd)).toBe(false);
  });

  it('reports false once the pty has ended, without touching the transport', async () => {
    const setParentWindow = vi.fn(() => true);
    Object.assign(transport, { setParentWindow });
    const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
    transport.read.mockReturnValue({ ...idle, eof: true, childExited: true, exitCode: 0 });
    wake(); await tick();
    expect(pty.setParentWindow?.(hwnd)).toBe(false);
    expect(setParentWindow).not.toHaveBeenCalled();
  });
});

describe('RustPty output holds', () => {
  /** The `paused` argument of each read since the last call. */
  const reads = () => transport.read.mock.calls.splice(0).map(([paused]) => paused as boolean);
  const spawnHeldWith = (...reasons: string[]) => {
    const pty = spawnTerminalPty('sh', [], { handleFlowControl: true }) as TerminalPty;
    for (const reason of reasons) pty.hold?.(reason);
    return pty;
  };

  it('reads nothing while any reason holds, and reads again once the last one is released', async () => {
    const pty = spawnHeldWith('viewer:a');
    wake(); await tick();
    expect(pty.outputHeld).toBe(true);
    expect(reads()).toEqual([true]);
    pty.release?.('viewer:a');
    await tick();
    expect(pty.outputHeld).toBe(false);
    expect(reads()).toEqual([false]);
  });

  it('keeps XON/XOFF and a viewer hold apart: neither releases the other', async () => {
    const pty = spawnHeldWith('viewer:a');
    pty.write('\x13'); // XOFF: the flow reason
    pty.write('\x11'); // XON drops only the flow reason
    wake(); await tick();
    expect(pty.outputHeld).toBe(true);
    expect(reads()).toEqual([true]);
    pty.write('\x13');
    pty.release?.('viewer:a'); // the viewer lets go; XOFF still holds
    wake(); await tick();
    expect(pty.outputHeld).toBe(true);
    expect(reads()).toEqual([true]);
    pty.write('\x11');
    await tick();
    expect(reads()).toEqual([false]);
  });

  it('a release names its own reason: another pipe\'s late release leaves this hold', async () => {
    const pty = spawnHeldWith('viewer:new');
    pty.release?.('viewer:old');
    wake(); await tick();
    expect(pty.outputHeld).toBe(true);
    expect(reads()).toEqual([true]);
  });

  it('does not spin while held: a wake reads once and schedules nothing', async () => {
    spawnHeldWith('viewer:a');
    wake(); await tick(); await tick(); await tick();
    expect(reads()).toEqual([true]);
  });

  it('clears every reason when the child exits, and delivers the last output and the exit', async () => {
    const pty = spawnHeldWith('viewer:a', 'flow');
    const exit = vi.fn(); pty.onExit(exit);
    transport.read.mockReturnValueOnce({ ...idle, childExited: true })
      .mockReturnValueOnce({ ...idle, data: Buffer.from('last'), childExited: true })
      .mockReturnValue({ ...idle, eof: true, childExited: true, exitCode: 0 });
    const data: string[] = []; pty.onData((text) => data.push(text));
    wake(); await tick(); await tick(); await tick();
    expect(reads().slice(0, 2)).toEqual([true, false]);
    expect(data.join('')).toBe('last');
    expect(exit).toHaveBeenCalledOnce();
  });

  it('still writes input while held', async () => {
    const pty = spawnHeldWith('viewer:a');
    pty.write('\x03');
    wake(); await tick();
    expect(transport.write).toHaveBeenCalled();
    expect(Buffer.from(transport.write.mock.calls[0][0] as Uint8Array).toString()).toBe('\x03');
  });

  it('takes no hold after it ended', async () => {
    const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
    transport.read.mockReturnValue({ ...idle, eof: true, childExited: true, exitCode: 0 });
    wake(); await tick();
    pty.hold?.('viewer:a');
    expect(pty.outputHeld).toBe(false);
  });
});

describe('RustPty output holds on a core that keeps them (transport-holds-v1)', () => {
  /** The core's side, modelled: a set of reasons the reads honour themselves. */
  let reasons: Set<string>;
  beforeEach(() => {
    reasons = new Set();
    Object.assign(transport, {
      hold: vi.fn((reason: string) => { reasons.add(reason); return true; }),
      release: vi.fn((reason: string) => reasons.delete(reason) && reasons.size === 0),
    });
    Object.defineProperty(transport, 'held', { configurable: true, get: () => reasons.size > 0 });
    Object.defineProperty(transport, 'readerBlockedMs', { configurable: true, get: () => 42 });
  });
  afterEach(() => {
    const t = transport as Record<string, unknown>;
    delete t.hold; delete t.release; delete t.held; delete t.readerBlockedMs;
  });
  const core = () => transport as unknown as { hold: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> };

  it('hands every reason to the core, XON/XOFF included, and never pauses a read itself', async () => {
    const pty = spawnTerminalPty('sh', [], { handleFlowControl: true }) as TerminalPty;
    pty.hold?.('viewer:a');
    pty.write('\x13');
    expect(core().hold.mock.calls.map(([reason]) => reason)).toEqual(['viewer:a', 'flow']);
    expect(pty.outputHeld).toBe(true);
    wake(); await tick();
    expect(transport.read.mock.calls.map(([paused]) => paused)).toEqual([false]);
  });

  it('reads again only when the core reports the last reason released', async () => {
    const pty = spawnTerminalPty('sh', [], { handleFlowControl: true }) as TerminalPty;
    pty.hold?.('viewer:a');
    pty.pause();
    transport.read.mockClear();
    pty.release?.('viewer:a');
    await tick();
    expect(transport.read).not.toHaveBeenCalled();
    pty.resume();
    await tick();
    expect(transport.read).toHaveBeenCalledOnce();
    expect(pty.outputHeld).toBe(false);
  });

  it('asks the core for no hold once ended, and reports the reader\'s wait', async () => {
    const pty = spawnTerminalPty('sh', [], {}) as TerminalPty;
    expect(pty.readerBlockedMs).toBe(42);
    pty.dispose?.();
    pty.hold?.('viewer:a');
    expect(core().hold).not.toHaveBeenCalled();
  });
});

describe('RustPty output coalescing (pumps while output streams)', () => {
  /** A native side that joins every read pending since the last pump, as the core does. */
  /** `older`: a core from before `more` and `queuedOutputBytes`. */
  function streamTransport({ older = false } = {}) {
    const pending: Buffer[] = [];
    const more = () => older ? {} : { more: pending.length > 0 };
    const state = { exited: false };
    /** Up to this many bytes per read; the rest waits (`more`). */
    let cap = Infinity;
    const readChunk = vi.fn((paused: boolean) => {
      const ended = () => state.exited && !pending.length ? { eof: true, exitCode: 0 } : {};
      if (paused || !pending.length) return { ...idle, bytesRead: 0, childExited: state.exited, ...more(), ...ended() };
      const all = Buffer.concat(pending.splice(0));
      const data = all.subarray(0, cap);
      if (data.length < all.length) pending.push(all.subarray(cap));
      const chunk = { text: data.toString('latin1'), byteLength: data.length, readBytes: () => data, dispose: vi.fn() };
      return { ...idle, chunk, bytesRead: data.length, childExited: state.exited, ...more(), ...ended() };
    });
    vi.mocked(loadNativeTerminalCore).mockReturnValue({ NativeTransport: class {
      constructor(_c: string, _a: string[], _cwd: string, _env: object, _cols: number, _rows: number, callback: () => void) {
        wake = callback;
        const core = { ...transport, readChunk };
        return older ? core : Object.defineProperty(core, 'queuedOutputBytes', { get: () => pending.reduce((n, b) => n + b.length, 0) });
      }
    } } as unknown as NativeTerminalCore);
    /** A read arriving on the native side: queued, then the core's wake. */
    const arrive = (data: Buffer | string) => { pending.push(Buffer.from(data)); wake(); };
    const exit = () => { state.exited = true; wake(); };
    return { readChunk, arrive, exit, capAt: (bytes: number) => { cap = bytes; } };
  }
  // Fake timers drive the delay timer and Date.now; immediate pumps stay real (`flush`).
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
  afterEach(() => { vi.useRealTimers(); });
  /** Lets `ms` of fake time pass, and the immediate pumps that follow run. */
  const step = async (ms = 0) => { await flush(); if (ms) { await vi.advanceTimersByTimeAsync(ms); await flush(); } };
  /** Runs the immediate pumps due now (a pump may queue the next one); no timer runs. */
  const flush = async () => { for (let n = 0; n < 8; n++) await tick(); };

  it('runs the first pump after quiet at once, and a pump that follows a small read on the timer', async () => {
    const native = streamTransport();
    const pty = spawnTerminalPty('sh', [], {}); const got: string[] = []; pty.onData(text => got.push(text));
    await step(10); native.readChunk.mockClear();
    native.arrive('a'); await step();
    expect(got).toEqual(['a']);
    // Within COALESCE_MS of that small read, a new read waits for the timer.
    native.arrive('b'); native.arrive('c'); await step();
    expect(got).toEqual(['a']);
    await step(10);
    expect(got).toEqual(['a', 'bc']);
    // Quiet again (an empty pump ended the run): the keystroke echo is not delayed.
    await step(10); native.readChunk.mockClear();
    native.arrive('d'); await step();
    expect(got).toEqual(['a', 'bc', 'd']); expect(native.readChunk).toHaveBeenCalledOnce();
  });

  it('a wake after a large read pumps at once', async () => {
    const native = streamTransport();
    const pty = spawnTerminalPty('sh', [], {}); const got: string[] = []; pty.onData(text => got.push(text));
    await step(10); native.readChunk.mockClear();
    native.arrive(Buffer.alloc(8192, 120)); await step();
    expect(native.readChunk).toHaveBeenCalledOnce();
    native.arrive('tail'); await step();
    expect(got.at(-1)).toBe('tail');
  });

  it('pumps again at once while output waits behind a read (the core reports more), even a small one', async () => {
    const native = streamTransport();
    const pty = spawnTerminalPty('sh', [], {}); const got: string[] = []; pty.onData(text => got.push(text));
    await step(10);
    native.capAt(100);
    native.arrive(Buffer.alloc(350, 120));
    // Four reads on immediates alone: no fake time passes, so no delayed pump runs.
    await step();
    expect(got.map(text => text.length)).toEqual([100, 100, 100, 50]);
  });

  it('a delayed pump runs early once a batch worth of output waits (a flood)', async () => {
    const native = streamTransport();
    const pty = spawnTerminalPty('sh', [], {}); const got: string[] = []; pty.onData(text => got.push(text));
    await step(10);
    native.arrive('a'); await step();
    native.arrive('b'); await step();
    expect(got).toEqual(['a']);
    native.arrive(Buffer.alloc(4096, 120)); await step();
    expect(got.map(text => text.length)).toEqual([1, 4097]);
  });

  it('a core without `more` keeps the immediate follow-up pump: no read is delayed', async () => {
    const native = streamTransport({ older: true });
    const pty = spawnTerminalPty('sh', [], {}); const got: string[] = []; pty.onData(text => got.push(text));
    await step(10);
    native.arrive('a'); await step();
    native.arrive('b'); await step();
    expect(got).toEqual(['a', 'b']);
  });

  it('a large read arriving right after a small one is not delayed', async () => {
    const native = streamTransport();
    const pty = spawnTerminalPty('sh', [], {}); const got: string[] = []; pty.onData(text => got.push(text));
    await step(10);
    native.arrive('a'); await step();
    native.arrive(Buffer.alloc(5000, 120)); await step();
    expect(got.map(text => text.length)).toEqual([1, 5000]);
  });

  it('an echo arriving shortly after input is read at once, even while small reads stream', async () => {
    const native = streamTransport();
    const pty = spawnTerminalPty('sh', [], {}); const got: string[] = []; pty.onData(text => got.push(text));
    await step(10);
    native.arrive('a'); await step();
    native.arrive('b'); await step();
    pty.write('k'); await step();
    // The pump the write ran read a small chunk; the echo comes 2 ms later.
    expect(got).toEqual(['a', 'b']);
    await step(2);
    native.arrive('k'); await step();
    expect(got).toEqual(['a', 'b', 'k']);
    // Past the echo window (50 ms) from the input, a small read delays again.
    await step(50);
    native.arrive('c'); await step();
    native.arrive('d'); await step();
    expect(got).toEqual(['a', 'b', 'k', 'c']);
  });

  it('plain streaming with no input still batches: a read every 1 ms for 100 ms takes far fewer pumps', async () => {
    const native = streamTransport();
    const pty = spawnTerminalPty('sh', [], {}); const got: string[] = []; pty.onData(text => got.push(text));
    await step(10); native.readChunk.mockClear();
    for (let n = 0; n < 100; n++) { native.arrive('x'); await step(1); }
    await step(10);
    expect(got.join('')).toBe('x'.repeat(100));
    // About one delivery per COALESCE_MS (4 ms), not one per read.
    expect(got.length).toBeLessThanOrEqual(30);
  });

  it('an echo that comes back after stream reads, past COALESCE_MS from the input, is still read at once', async () => {
    const native = streamTransport();
    const pty = spawnTerminalPty('sh', [], {}); const got: string[] = []; pty.onData(text => got.push(text));
    await step(10);
    native.arrive('a'); await step();
    // The write's own pump reads stream output, and more stream output follows on the timer.
    native.arrive('s1'); pty.write('k'); await step();
    expect(got).toEqual(['a', 's1']);
    await step(2); native.arrive('s2'); await step(2); native.arrive('s3'); await step(2);
    expect(got).toEqual(['a', 's1', 's2', 's3']);
    // The echo returns 7 ms after the input, 1 ms after a stream read (ConPTY's round trip
    // is longer still): it is read at once, with no timer run.
    await step(1); native.readChunk.mockClear();
    native.arrive('k'); await step();
    expect(got).toEqual(['a', 's1', 's2', 's3', 'k']); expect(native.readChunk).toHaveBeenCalledOnce();
  });

  it('an input write runs a pending delayed pump at once, so the echo is not delayed', async () => {
    const native = streamTransport();
    const pty = spawnTerminalPty('sh', [], {}); const got: string[] = []; pty.onData(text => got.push(text));
    await step(10);
    native.arrive('a'); await step();
    native.arrive('b'); await step();
    expect(got).toEqual(['a']);
    pty.write('x'); await step();
    expect(got).toEqual(['a', 'b']); expect(transport.write).toHaveBeenCalledOnce();
  });

  it('keeps every byte, in order, across random read sizes and timings', async () => {
    const native = streamTransport();
    const pty = spawnTerminalPty('sh', [], {}); const got: string[] = []; pty.onData(text => got.push(text));
    const exited = new Promise<void>(resolve => pty.onExit(() => resolve()));
    let seed = 7; const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
    const sent: string[] = [];
    for (let n = 0; n < 300; n++) {
      const size = random(4) === 0 ? 1 + random(9000) : 1 + random(200);
      const piece = Array.from({ length: size }, (_, i) => String.fromCharCode(33 + ((n * 31 + i) % 90))).join('');
      sent.push(piece); native.arrive(piece);
      const pause = random(5);
      if (pause === 0) await step(); else if (pause === 1) await step(random(6));
    }
    native.exit();
    await step(50);
    await exited;
    expect(got.join('')).toBe(sent.join(''));
    expect(got.length).toBeLessThan(sent.length);
  });

  it('an exit behind a delayed pump: every pending byte, then the exit, and no pump after the end', async () => {
    const native = streamTransport();
    const pty = spawnTerminalPty('sh', [], {}); const events: string[] = [];
    pty.onData(text => events.push(text)); pty.onExit(() => events.push('exit'));
    await step(10);
    native.arrive('a'); await step();
    // A delayed pump is pending; the core reports the exit while more output waits.
    // The wake carries no reason, so that pump (at most COALESCE_MS away) reads both.
    native.arrive('b');
    native.exit(); await step(10);
    expect(events).toEqual(['a', 'b', 'exit']);
    const reads = native.readChunk.mock.calls.length;
    await step(10);
    expect(native.readChunk.mock.calls.length).toBe(reads);
  });

  it('kill runs a pending delayed pump at once', async () => {
    const native = streamTransport();
    const pty = spawnTerminalPty('sh', [], {}); const got: string[] = []; pty.onData(text => got.push(text));
    await step(10);
    native.arrive('a'); await step();
    native.arrive('b'); await step();
    expect(got).toEqual(['a']);
    pty.kill(); await step();
    expect(got).toEqual(['a', 'b']); expect(transport.kill).toHaveBeenCalledOnce();
  });

  it('dispose cancels a pending delayed pump: nothing is read after it', async () => {
    const native = streamTransport();
    const pty = spawnTerminalPty('sh', [], {}) as TerminalPty; pty.onData(() => undefined);
    await step(10);
    native.arrive('a'); await step();
    native.arrive('b');
    const reads = native.readChunk.mock.calls.length;
    pty.dispose?.(); await step(10);
    expect(native.readChunk.mock.calls.length).toBe(reads);
  });

  it('a delayed pump pending when a hold starts reads nothing and schedules nothing; the release reads at once', async () => {
    const native = streamTransport();
    const pty = spawnTerminalPty('sh', [], {}) as TerminalPty; const got: string[] = []; pty.onData(text => got.push(text));
    await step(10);
    native.arrive('a'); await step();
    native.arrive('b'); pty.hold?.('viewer:a');
    await step(10);
    expect(got).toEqual(['a']); expect(native.readChunk.mock.calls.at(-1)).toEqual([true]);
    const reads = native.readChunk.mock.calls.length;
    await step(10);
    expect(native.readChunk.mock.calls.length).toBe(reads);
    pty.release?.('viewer:a'); await step();
    expect(got).toEqual(['a', 'b']);
  });
});
