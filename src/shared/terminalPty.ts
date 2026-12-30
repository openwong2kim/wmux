import type { IPty, IPtyForkOptions, IWindowsPtyForkOptions } from 'node-pty';
import { StringDecoder } from 'node:string_decoder';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describeNativeError, isNativeAllocFailure, loadNativeTerminalCore, type HandedPane, type NativePaneHolder, type NativeTerminalCore, type NativeTransport, type NativeOutputChunk } from './nativeTerminalCore';

export interface TerminalPty extends IPty {
  readonly backend?: 'node' | 'rust';
  readonly pendingInputBytes?: number;
  onInputDrain?: (listener: () => void) => { dispose(): void };
  /**
   * A chunk is disposed once its listeners return, unless one of them calls
   * `keep`: it returns true to the first caller only, which then owns the
   * chunk and disposes it itself, exactly once.
   */
  onNativeData?: (listener: (chunk: NativeOutputChunk, keep: () => boolean) => void) => { dispose(): void };
  dispose?: () => void;
  /** Names the session in this PTY's log lines; set by its owner (absent: the pid). */
  label?: string;
  /**
   * Stop reading output while any named reason holds it, so a producer that
   * outpaces its reader blocks in its own write. pause()/resume() are the
   * reason 'flow' (XON/XOFF); a viewer holds under its own name. A release
   * only drops its own reason; the child's exit drops them all.
   */
  hold?(reason: string): void;
  release?(reason: string): void;
  /** Whether any reason holds the output now. */
  readonly outputHeld?: boolean;
  /** How long the native reader has waited on output nobody took (held or not yet read), in ms. */
  readonly readerBlockedMs?: number;
  /** Moving this pane to another process (docs/internal/pane-handover.md); absent where it cannot be. */
  readonly handover?: PtyHandover;
}
export interface PtyHandover {
  /** Stop reading. Resolves once everything read so far was delivered: the rest stays in the PTY. */
  leaveOutput(): Promise<void>;
  /** After leaveOutput: copy the pane into the process `holder`; on macOS and Linux that is this one, across an exec. Null when this pane cannot move. */
  handOver(holder: number): HandedPane | null;
  /** After handOver, before resumeOutput: the move is off. */
  takeBack(holder: number, pane: HandedPane): void;
  /** After handOver: this process is done with the pane, which runs on. No exit is reported. */
  letGo(): void;
  /** After leaveOutput, in place of letGo: go on here. Throws when the pane cannot be read on
   *  now; it then tries again by itself. */
  resumeOutput(): void;
  /** From leaveOutput until the pane is read on. Its shell may have exited meanwhile: the pane
   *  tells that itself, after the output that is still unread. */
  isLeft(): boolean;
}
const backends = new WeakMap<IPty, 'node' | 'rust'>();
export const ptyBackend = (pty: IPty): 'node' | 'rust' => backends.get(pty) ?? 'node';
type SpawnOptions = IPtyForkOptions & IWindowsPtyForkOptions & {
  /** The console window's owner, applied before the shell starts (Rust core only). */
  parentWindow?: Buffer;
};

/** Win32 cannot open Electron's virtual ASAR paths. Forge unpacks these assets. */
export function bundledConptyPath(packageFile: string, arch: string): string {
  return path.join(path.dirname(packageFile), 'prebuilds', `win32-${arch}`, 'conpty', 'conpty.dll')
    .replace(/\.asar([\\/])/g, '.asar.unpacked$1');
}

/** The code a refused create carries (daemon RPC `code`, main's create result). */
export const TERMINAL_CORE_MISSING = 'TERMINAL_CORE_MISSING';

/** The Rust terminal module does not load, so no terminal can start. There is
 *  no other engine to fall back to. The message is what the pane shows. */
export class TerminalCoreMissingError extends Error {
  readonly code = TERMINAL_CORE_MISSING;
  constructor(readonly reason: string) {
    super(`wmux's terminal core is missing or failed to load (${reason}). Reinstall wmux.`);
    this.name = 'TerminalCoreMissingError';
  }
}

/** Also matches the error after a structured clone or an RPC hop, by its code. */
export function isTerminalCoreMissing(error: unknown): boolean {
  return error instanceof TerminalCoreMissingError
    || (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === TERMINAL_CORE_MISSING);
}

/** Spawn a pane's PTY on the Rust core, the only engine. A module that does
 *  not load is a TerminalCoreMissingError, never a quiet node-pty spawn. */
export function spawnTerminalPty(command: string, args: string[], options: SpawnOptions): IPty {
  let native;
  try { native = loadNativeTerminalCore('pty-v1'); }
  catch (error) { throw new TerminalCoreMissingError(error instanceof Error ? error.message : String(error)); }
  const result = new RustPty(command, options, spawnTransport(command, args, options, native));
  backends.set(result, 'rust');
  return result;
}

/** Go on with a pane that `holder` holds. Its shell runs already: `options` gives the
 *  size and the flow control only. Throws when the holder is gone or the pane is not its. */
export function adoptTerminalPty(holder: NativePaneHolder, pane: HandedPane, command: string, options: SpawnOptions): IPty {
  const native = loadNativeTerminalCore('pane-handover-v1');
  const result = new RustPty(command, options, (wake, cols, rows) => native.NativeTransport.adopt!(holder, pane, cols, rows, wake, globalThis.process.platform === 'win32' ? bundledConpty() : undefined));
  backends.set(result, 'rust');
  return result;
}

function bundledConpty(): string {
  const require = createRequire(path.join(__dirname, 'wmux-pty-assets.cjs'));
  return bundledConptyPath(require.resolve('node-pty/package.json'), globalThis.process.arch);
}

/** The arguments of a pane's own spawn, on the core's constructor. */
function spawnTransport(command: string, args: string[], options: SpawnOptions, native: NativeTerminalCore) {
  return (wake: () => void, cols: number, rows: number): NativeTransport => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.env ?? globalThis.process.env)) if (value !== undefined) env[key] = value;
    env.TERM = options.name ?? 'xterm-256color';
    const conptyDll = globalThis.process.platform === 'win32' && options.useConptyDll ? bundledConpty() : undefined;
    return new native.NativeTransport(command, args, options.cwd ?? globalThis.process.cwd(), env, cols, rows, wake, conptyDll, options.parentWindow);
  };
}

/** The native input queue takes a write whole or not at all, against its 8 MiB limit
 *  (core/wmux-term/src/native_transport.rs), so held input reaches it in smaller pieces. */
const INPUT_CHUNK_BYTES = 256 * 1024;
/** Small writes held during a stall share one entry, so a burst is a few entries, not millions. */
const INPUT_COALESCE_BYTES = 4 * 1024;
/** Input the adapter holds while the native queue is full. A write is taken whole while less
 *  than this is held, so the bound is this plus the one write that crosses it: a 64 MiB paste
 *  in local mode is held whole, as node-pty never splits a write. Reaching it means the program
 *  has left 16 MiB unread (SessionPipe stops writing at 6 MiB pending; the other writers send
 *  small payloads). From then on every write is dropped whole, logged once, until the held
 *  queue empties, so the program never gets a later write without an earlier one. */
const INPUT_QUEUE_LIMIT = 8 * 1024 * 1024;
/** A read the core refused to decode keeps its bytes for the next read (native_transport
 *  read_chunk). It is retried this often while memory stays short, and the session ends
 *  only once refusals have lasted READ_REFUSED_GIVE_UP_MS without a successful read. */
const READ_REFUSED_RETRY_MS = 100;
const READ_REFUSED_GIVE_UP_MS = 30_000;
/** While output streams in small reads, a pump waits up to this long so reads pile up into
 *  one batch: each pump costs a ring write, an analysis and a pipe write downstream. On
 *  win32 a timer this short waits one timer tick (about 15.6 ms); the batching is measured
 *  with that tick, and nothing spins to wait less. */
const COALESCE_MS = 4;
/** For this long after an input write every read runs at once: the echo of the input comes
 *  back through the program (ConPTY's round trip under streaming output reaches about 23 ms),
 *  often behind reads of other output, so neither the first read after the write nor a
 *  window as short as COALESCE_MS reliably holds it. Any write opens it, keystrokes or
 *  replies the terminal sends: while writes keep coming, pumps run unbatched, as they did
 *  before COALESCE_MS. Plain streaming with no input keeps the batching. */
const ECHO_WINDOW_MS = 50;
/** A read below this many bytes is a small one: the next pump waits (COALESCE_MS). */
const COALESCE_BYTES = 4 * 1024;

class RustPty implements TerminalPty {
  readonly backend = 'rust';
  readonly pid: number;
  readonly process: string;
  cols: number;
  rows: number;
  handleFlowControl: boolean;
  label?: string;
  private readonly transport: NativeTransport;
  private readonly decoder = new StringDecoder('utf8');
  private readonly data = new Set<(data: string) => void>();
  private readonly nativeData = new Set<(chunk: NativeOutputChunk, keep: () => boolean) => void>();
  readonly onNativeData?: TerminalPty['onNativeData'];
  private readonly exit = new Set<(event: { exitCode: number; signal?: number }) => void>();
  private readonly drain = new Set<() => void>();
  readonly handover?: PtyHandover;
  /** Resolves handover.leaveOutput, or reads on when the move was called off before the reading stopped. */
  private outputLeft: (() => void) | undefined;
  /** From leaveOutput until the output is read on. */
  private left = false;
  /** When reading on first failed; undefined once it goes on. */
  private readOnFailedSince: number | undefined;
  private readOnRetry: ReturnType<typeof setTimeout> | undefined;
  private scheduled = false;
  /** The pending delayed pump (see COALESCE_MS). */
  private pumpTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the last small read was delivered; undefined after a large or empty one. */
  private lastSmallReadAt: number | undefined;
  /** When input was last written: reads run at once for ECHO_WINDOW_MS after (its echo). */
  private inputAt: number | undefined;
  /** Set once the child exited: its tail and exit are read without delay. */
  private childExited = false;
  /** The reasons output is not read (see TerminalPty.hold); empty: reading. */
  private readonly holds = new Set<string>();
  private ended = false;
  /** Input the native queue refused, oldest first; flushed on the writer thread's wakes. */
  private readonly queued: Buffer[] = [];
  private queuedBytes = 0;
  private inputClosed = false;
  /** Set by the first dropped write; held until the queue empties. */
  private dropping = false;
  /** When the current run of refused reads began; undefined after a read succeeds. */
  private readRefusedSince: number | undefined;
  private readRetry: ReturnType<typeof setTimeout> | undefined;
  /** Set while the core refuses the copy of held input; cleared by the next accepted write. */
  private inputRefused = false;
  /** Pending after a refused input copy: until it fires, nothing retries the queue head
   *  (no write, writer wake or flush), so a refusal is retried once per interval. */
  private inputRetry: ReturnType<typeof setTimeout> | undefined;
  /** The first pump after quiet runs at once; one that follows a small read within
   *  COALESCE_MS waits out the rest of it, unless COALESCE_BYTES wait or input was written
   *  within ECHO_WINDOW_MS (its echo). Any other wake while a pump is pending is absorbed by it. */
  private readonly wake = () => {
    if (this.ended) return;
    if (this.scheduled) {
      // A flood fills a batch before the delay ends: pump then, not later.
      if (this.pumpTimer && this.backlogged()) this.pumpNow();
      return;
    }
    this.scheduled = true;
    const now = Date.now();
    const since = this.lastSmallReadAt === undefined || this.childExited ? COALESCE_MS : now - this.lastSmallReadAt;
    const echo = this.inputAt !== undefined && now - this.inputAt >= 0 && now - this.inputAt < ECHO_WINDOW_MS;
    if (since >= 0 && since < COALESCE_MS && !echo && !this.backlogged()) {
      this.pumpTimer = setTimeout(() => { this.pumpTimer = undefined; this.scheduled = false; this.pump(); }, COALESCE_MS - since);
    } else setImmediate(() => { this.scheduled = false; this.pump(); });
  };
  readonly onData = (listener: (data: string) => void) => {
    this.data.add(listener); this.wake(); return { dispose: () => { this.data.delete(listener); } };
  };
  readonly onExit = (listener: (event: { exitCode: number; signal?: number }) => void) => {
    this.exit.add(listener); return { dispose: () => { this.exit.delete(listener); } };
  };
  readonly onInputDrain = (listener: () => void) => {
    this.drain.add(listener); return { dispose: () => { this.drain.delete(listener); } };
  };
  constructor(command: string, private readonly options: SpawnOptions, open: (wake: () => void, cols: number, rows: number) => NativeTransport) {
    this.cols = options.cols ?? 80; this.rows = options.rows ?? 24;
    this.process = path.basename(command); this.handleFlowControl = options.handleFlowControl ?? false;
    try { this.transport = open(this.wake, this.cols, this.rows); }
    catch (error) { this.ended = true; throw error; }
    this.pid = this.transport.pid;
    // Optional capability keeps older ABI-1 native modules usable.
    if (this.transport.readChunk) this.onNativeData = (listener) => {
      this.nativeData.add(listener); this.wake();
      return { dispose: () => { this.nativeData.delete(listener); } };
    };
    if (this.transport.handOver) this.handover = {
      leaveOutput: () => new Promise((resolve) => {
        this.clearReadOnRetry(); this.readOnFailedSince = undefined;
        this.transport.leaveOutput!();
        this.left = true; this.outputLeft = resolve; this.wake();
      }),
      handOver: (holder) => (this.ended || this.queuedBytes ? null : this.transport.handOver!(holder)),
      takeBack: (holder, pane) => this.transport.takeBack!(holder, pane),
      letGo: () => { if (!this.ended) this.transport.letGo!(); this.dispose(); },
      resumeOutput: () => {
        // Still stopping: read on as soon as it has.
        if (this.outputLeft) { this.outputLeft = () => { this.readOn(); }; return; }
        const failed = this.readOn();
        if (failed) throw failed;
      },
      isLeft: () => this.left && !this.ended,
    };
  }
  get pendingInputBytes(): number { return this.transport.pendingInputBytes + this.queuedBytes; }
  /** Never throws, as node-pty's write never does: input after exit goes nowhere, and input
   *  the native queue refuses waits here, in order, until the writer thread drains it. */
  write(data: string | Buffer): void {
    if (this.ended) return;
    // Input usually brings an echo: it is read at once, not behind a delayed pump.
    this.inputAt = Date.now(); this.lastSmallReadAt = undefined;
    this.pumpNow();
    if (this.handleFlowControl && data === (this.options.flowControlPause ?? '\x13')) { this.pause(); return; }
    if (this.handleFlowControl && data === (this.options.flowControlResume ?? '\x11')) { this.resume(); return; }
    const bytes = typeof data === 'string' ? Buffer.from(data) : data;
    if (this.inputClosed || !bytes.length) return;
    // Take what the writer drained since the last wake before deciding on this write.
    if (this.queued.length) this.flushInput();
    // Behind held input, never ahead of it.
    if (!this.queued.length && bytes.length <= INPUT_CHUNK_BYTES && this.sendInput(bytes)) return;
    if (this.dropping || this.queuedBytes >= INPUT_QUEUE_LIMIT) {
      if (!this.dropping) console.error(`[terminal-core] PTY input: ${INPUT_QUEUE_LIMIT} bytes held unread by the program; dropping input until it reads them`);
      this.dropping = true;
      return;
    }
    // Copied: a caller may reuse its buffer once write returns.
    for (let offset = 0; offset < bytes.length; offset += INPUT_CHUNK_BYTES) {
      const piece = bytes.subarray(offset, offset + INPUT_CHUNK_BYTES);
      const last = this.queued.length - 1;
      if (last >= 0 && this.queued[last].length + piece.length <= INPUT_COALESCE_BYTES) this.queued[last] = Buffer.concat([this.queued[last], piece]);
      else this.queued.push(Buffer.from(piece));
    }
    this.queuedBytes += bytes.length;
    this.flushInput();
  }
  /** False when the native queue is full or refused the copy (both keep the input held).
   *  A closed or failed input side drops the bytes and everything held, as node-pty's write
   *  queue does on a non-EAGAIN error. */
  private sendInput(bytes: Buffer): boolean {
    try { this.transport.write(bytes); this.inputRefused = false; return true; }
    catch (error) {
      if (isNativeAllocFailure(error)) {
        // The queue is unchanged (the core refused its copy). It is retried on a timer, not
        // on the writer's wakes (those follow output too), and it is not dropped.
        if (!this.inputRefused) console.error(`[terminal-core] PTY input session=${this.name}: ${describeNativeError(error)}; holding input and retrying`);
        this.inputRefused = true;
        this.inputRetry ??= setTimeout(() => { this.inputRetry = undefined; if (!this.ended) this.flushInput(); }, READ_REFUSED_RETRY_MS);
        return false;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith('PTY_BACKPRESSURE')) return false;
      this.inputClosed = true; this.releaseInput();
      if (!message.startsWith('PTY_CLOSED')) console.error('[terminal-core] PTY input failed; dropping input:', message);
      return true;
    }
  }
  private flushInput(): void {
    // A refused copy waits for its retry timer (the timer clears itself before it flushes).
    // A full queue (PTY_BACKPRESSURE) arms no timer: the writer's wakes flush it as before.
    if (this.inputRetry) return;
    while (this.queued.length) {
      const head = this.queued[0];
      if (!this.sendInput(head) || this.inputClosed) return;
      this.queued.shift(); this.queuedBytes -= head.length;
    }
    this.dropping = false;
  }
  private releaseInput(): void { this.queued.length = 0; this.queuedBytes = 0; }
  resize(cols: number, rows: number): void {
    this.transport.resize(cols, rows); this.cols = cols; this.rows = rows;
  }
  clear(): void { this.transport.clear(); }
  // The console-window owner, as node-pty's setParentWindow (shared/conptyParentWindow.ts).
  // An older native module without the call reports false.
  setParentWindow(handle: Buffer): boolean {
    if (this.ended) return false;
    return this.transport.setParentWindow?.(handle) ?? false;
  }
  pause(): void { this.hold('flow'); }
  resume(): void { this.release('flow'); }
  // A core with `transport-holds-v1` keeps the reasons itself; `holds` stays empty then.
  hold(reason: string): void {
    if (this.ended) return;
    if (this.transport.hold) this.transport.hold(reason);
    else this.holds.add(reason);
  }
  release(reason: string): void {
    const last = this.transport.release ? this.transport.release(reason) : this.holds.delete(reason) && this.holds.size === 0;
    if (last) this.wake();
  }
  get outputHeld(): boolean { return this.transport.held ?? this.holds.size > 0; }
  get readerBlockedMs(): number | undefined { return this.transport.readerBlockedMs; }
  kill(signal?: string): void {
    if (this.ended) return;
    const number = signal === undefined ? undefined : os.constants.signals[signal as keyof typeof os.constants.signals];
    if (signal !== undefined && number === undefined) throw new Error(`Unknown signal: ${signal}`);
    this.transport.kill(number);
    // A delayed pump runs now: the tail and the exit are not held back.
    this.pumpNow();
  }
  /** Reads on after leaveOutput. A reader that cannot start (no thread or descriptor left) is
   *  tried again for as long as a refused read is, then the session ends: a live pane must not
   *  stay frozen. Until then the exit of a shell that ended waits too, behind its last output.
   *  Returns why it could not. */
  private readOn(): Error | undefined {
    this.clearReadOnRetry();
    if (this.ended || !this.left) return undefined;
    try { this.transport.resumeOutput!(); }
    catch (error) {
      const failed = error instanceof Error ? error : new Error(String(error));
      const now = Date.now();
      if (this.readOnFailedSince === undefined) console.error(`[terminal-core] PTY output session=${this.name}: not read on: ${failed.message}; trying again`);
      this.readOnFailedSince ??= now;
      if (now - this.readOnFailedSince < READ_REFUSED_GIVE_UP_MS) {
        this.readOnRetry = setTimeout(() => { this.readOn(); }, READ_REFUSED_RETRY_MS);
        return failed;
      }
      // With the shell's own exit code, if it has one.
      this.transport.giveUpOutput!();
      this.pump();
      this.fail();
      return failed;
    }
    this.left = false; this.readOnFailedSince = undefined;
    this.wake();
    return undefined;
  }
  private clearReadOnRetry(): void {
    if (this.readOnRetry) { clearTimeout(this.readOnRetry); this.readOnRetry = undefined; }
  }
  private backlogged(): boolean { return (this.transport.queuedOutputBytes ?? 0) >= COALESCE_BYTES; }
  private pumpNow(): void {
    if (this.pumpTimer) { this.clearPumpTimer(); this.lastSmallReadAt = undefined; this.wake(); }
  }
  dispose(): void {
    this.ended = true; this.releaseInput(); this.clearReadRetry(); this.transport.close();
    this.data.clear(); this.nativeData.clear(); this.exit.clear(); this.drain.clear();
  }
  private pump(): void {
    if (this.ended) return;
    // The writer thread wakes after every chunk it writes: the drain signal for held input.
    this.flushInput();
    let result: Omit<ReturnType<NativeTransport['read']>, 'data'> & { data?: Buffer };
    let chunk: NativeOutputChunk | undefined;
    // Set once a listener takes the chunk (onNativeData's `keep`): it disposes it then.
    let kept = false;
    let bytesRead = 0;
    try {
      if (this.transport.readChunk) {
        const read = this.transport.readChunk(this.holds.size > 0);
        chunk = read.chunk; bytesRead = read.bytesRead;
        result = read;
      } else result = this.transport.read(this.holds.size > 0);
    }
    catch (error) {
      if (!isNativeAllocFailure(error)) { this.fail(); return; }
      // Nothing was consumed: the core kept the bytes. Read again shortly.
      const now = Date.now();
      this.readRefusedSince ??= now;
      if (now - this.readRefusedSince >= READ_REFUSED_GIVE_UP_MS) {
        console.error(`[terminal-core] PTY output session=${this.name}: reads refused for ${READ_REFUSED_GIVE_UP_MS} ms: ${describeNativeError(error)}`);
        this.fail(); return;
      }
      if (this.readRefusedSince === now) console.error(`[terminal-core] PTY output session=${this.name}: ${describeNativeError(error)}; retrying the read`);
      this.readRetry ??= setTimeout(() => { this.readRetry = undefined; this.wake(); }, READ_REFUSED_RETRY_MS);
      return;
    }
    this.readRefusedSince = undefined;
    try {
      if (result.pendingInputBytes + this.queuedBytes < 4 * 1024 * 1024) for (const listener of this.drain) listener();
      if (chunk) {
        if (chunk.byteLength) {
          const keep = () => !kept && (kept = true);
          for (const listener of this.nativeData) listener(chunk, keep);
          if (this.data.size) { const text = chunk.text; for (const listener of this.data) listener(text); }
        }
        // Output still waiting (past the batch cap, or carried) raises no new wake: pump again
        // at once. A small read with nothing behind it lets the next wake wait out COALESCE_MS.
        // A core without `more` gets the follow-up pump as before (an empty read ends it).
        // (A held read takes nothing while output waits: no wake then, the release wakes.)
        this.lastSmallReadAt = bytesRead && bytesRead < COALESCE_BYTES && result.more === false ? Date.now() : undefined;
        if (bytesRead && (result.more ?? true)) this.wake();
      } else if (result.data?.length) {
        const text = this.decoder.write(result.data);
        if (text) for (const listener of this.data) listener(text);
        this.wake();
      }
    } catch (error) {
      // A refused allocation (the chunk's text copy, or a listener's own copy) ends only
      // this session; anything else is a bug and propagates as before.
      if (!isNativeAllocFailure(error)) throw error;
      console.error(`[terminal-core] PTY output session=${this.name}: ${describeNativeError(error)}`);
      this.fail(); return;
    } finally { if (!kept) chunk?.dispose(); }
    // The reader gave up whenever `error` is present, an empty string included; it is
    // absent (undefined or null) only on a clean EOF.
    if (result.error != null) {
      console.error(`[terminal-core] PTY reader stopped session=${this.name}: ${result.error || 'no detail'}`);
      try { this.transport.kill(globalThis.process.platform === 'win32' ? undefined : os.constants.signals.SIGKILL); }
      catch { this.fail(); return; }
    }
    // The child is gone: no reason may keep its last output (and the exit behind it) unread.
    if (result.childExited && !this.childExited) {
      this.childExited = true;
      if (this.pumpTimer) { this.clearPumpTimer(); this.wake(); }
    }
    if (result.childExited && this.holds.size) { this.holds.clear(); this.wake(); }
    if (result.exitCode != null) {
      const tail = this.decoder.end();
      if (tail) for (const listener of this.data) listener(tail);
      this.ended = true;
      this.releaseInput();
      this.clearReadRetry();
      this.transport.close();
      for (const listener of this.exit) listener({ exitCode: result.exitCode, ...(result.signal != null ? { signal: result.signal } : {}) });
      this.data.clear(); this.nativeData.clear(); this.exit.clear(); this.drain.clear();
    }
    // The end of the output: everything read was delivered above. Last, after an exit too.
    if (result.eof && this.outputLeft) { const left = this.outputLeft; this.outputLeft = undefined; left(); }
  }
  private clearPumpTimer(): void {
    if (this.pumpTimer) { clearTimeout(this.pumpTimer); this.pumpTimer = undefined; this.scheduled = false; }
  }
  private clearReadRetry(): void {
    this.clearPumpTimer();
    if (this.readRetry) { clearTimeout(this.readRetry); this.readRetry = undefined; }
    if (this.inputRetry) { clearTimeout(this.inputRetry); this.inputRetry = undefined; }
    this.clearReadOnRetry();
  }
  private get name(): string { return this.label ?? `pid-${this.pid}`; }
  private fail(): void {
    if (this.ended) return;
    this.ended = true; this.releaseInput(); this.clearReadRetry();
    console.error(`[terminal-core] PTY transport failed session=${this.name}; terminating the affected session`);
    try { this.transport.close(); } catch { /* A second native exception must not replay the command. */ }
    for (const listener of this.exit) listener({ exitCode: 1 });
    this.data.clear(); this.nativeData.clear(); this.exit.clear(); this.drain.clear();
  }
}
