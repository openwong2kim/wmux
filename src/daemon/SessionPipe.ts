import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getSessionSocketPath } from '../shared/constants';
import { ATTACH_SNAPSHOT_MIN_BYTES } from '../shared/terminal/attachSnapshot';
import type { RingBuffer, ReplayGeometry } from './RingBuffer';
import type { OutputModeTracker } from './util/outputModeTracker';
import type { XtermWindowsPty } from '../shared/conptyWindows';
import { readRingTailWithModesAndGeometry, readRingWithModesAndGeometry } from './sessionTextReplay';
import { enqueueSnapshotJob, generateSnapshotUnqueued, runSmallSnapshotJob, MAX_SCROLLBACK } from './HeadlessSnapshot';
import { createNativeAllocReporter, isNativeAllocFailure } from '../shared/nativeTerminalCore';
import { raiseSendBuffer } from './socketSendBuffer';
import {
  createSessionPipeMarkers,
  type SessionPipeMarkers,
} from './sessionPipeMarkers';

// Re-exported for existing importers; the factory lives in the dependency-free
// sessionPipeMarkers module so the Electron main bundle can derive the same
// authenticated markers without dragging @xterm/headless into its Vite graph.
export { createSessionPipeMarkers };

/**
 * TASK-10: initial-attach flushes at or above ATTACH_SNAPSHOT_MIN_BYTES go
 * through the daemon-side HeadlessSnapshot instead of shipping raw bytes (see
 * its definition). The resync/reflush path has its own caller-side policy —
 * see reflush.
 */
export { ATTACH_SNAPSHOT_MIN_BYTES };
/** The attach snapshot's second try parses only this much of the ring's
 *  newest output (see flushRingBuffer). Small enough to finish well inside
 *  the budget on a busy daemon, large enough to hold many full redraws of an
 *  agent's screen. */
export const ATTACH_TAIL_SNAPSHOT_BYTES = 1024 * 1024;
/** The second try's budget. It runs in the same snapshot queue slot as the
 *  first, so every other pane's attach and reveal waits behind both; 1 MB
 *  parses in about 0.25 s at the measured ~4 MB/s. */
export const ATTACH_TAIL_SNAPSHOT_BUDGET_MS = 1500;

/** How long releaseClient waits for the client to close its side (#3073). */
export const CLIENT_RELEASE_MS = 500;

/**
 * Queued bytes past which the pipe stops writing live output to its client
 * and asks for a re-flush instead (writeToClient). The default ring size: past
 * it the queue holds more than a re-flush sends, and every byte not written is
 * still in the ring the re-flush is cut from. A reader that stopped reading
 * (main's event loop stalled) used to grow this queue without bound.
 *
 * Fixed, not the configured ring size: it bounds the queue, which is memory
 * whatever the ring holds. With a larger ring (bufferSizeMb up to 64) the
 * re-flush is the screen snapshot as usual; a raw re-flush (alternate screen)
 * can then exceed what main holds of a replay (sessionPipeStreamScanner), and
 * main drops it, so the pane keeps its screen and stays stale instead.
 */
export const SESSION_PIPE_RESYNC_BYTES = 8 * 1024 * 1024;

/**
 * Live output queued for the client past which the pipe holds the session's
 * PTY reads (onHoldChange) until the socket drains: a producer that outpaces
 * the viewer then blocks in its own write instead of growing this queue. The
 * part of a replay still queued does not count, as for the resync bound.
 */
export const PIPE_HOLD_BYTES = 1024 * 1024;

/**
 * The longest one hold lasts without the viewer reading anything. A viewer
 * that read none of the queue in that time is stalled, not slow: the hold is
 * let go, and none is taken again until the socket drains, so output goes back
 * to queueing up to SESSION_PIPE_RESYNC_BYTES and a re-flush. It bounds how
 * long a stalled viewer stops a program. A viewer that keeps reading, however
 * slowly, keeps the hold: main reads only as fast as the renderer parses
 * (rendererOutputFlow.ts), and the program waits for its screen.
 */
export const PIPE_HOLD_MAX_MS = 500;

/** A hold during which the wall clock ran this much further than the
 *  monotonic one (which stops while the machine sleeps) spanned a sleep: its
 *  release is counted apart from the deadline. An event-loop stall moves both. */
const PIPE_HOLD_SLEEP_MS = 1_000;

/** How long stop({ flush: true }) lets the client read the queue before it is dropped. */
export const PIPE_STOP_FLUSH_MS = 2_000;

/**
 * Bytes of the socket's queue its reader has not taken. While one large write
 * is in flight writableLength keeps counting all of it until its last byte is
 * read; the handle's own count goes down as it is read (on Windows only once
 * the write completes).
 */
function unreadBytes(socket: net.Socket): number {
  const handle = (socket as unknown as { _handle?: { writeQueueSize?: number } | null })._handle;
  const inFlight = handle?.writeQueueSize;
  return typeof inFlight === 'number' ? inFlight + socket.writableLength : socket.writableLength;
}

/** Ctrl+C in the kitty keyboard protocol (CSI 99 ; 5 u, with optional event and text fields). */
// eslint-disable-next-line no-control-regex -- the sequence starts with ESC
const KITTY_CTRL_C = /\x1b\[99(?::\d+)*;5(?::\d+)?(?:;[\d:]*)?u/;

/** Deadline releases between two daemon log lines, per pipe: the first, then one per this many. */
const PIPE_HOLD_LOG_EVERY = 60;

export type PipeHoldReleaseReason = 'drain' | 'deadline' | 'wake' | 'input' | 'behind' | 'release' | 'teardown';

/** One pipe's queue and hold counters (daemon.ping with includeMemory). */
export interface SessionPipeDiagnostics {
  socketQueuedBytes: number;
  socketPeakQueuedBytes: number;
  resyncQueuedBytes: number;
  /** Whether the pipe holds its PTY's reads now. */
  held: boolean;
  /** Holds taken, and the time they lasted in total. */
  holds: number;
  heldMs: number;
  /** Holds let go at PIPE_HOLD_MAX_MS, and by a timer that fired late (the machine slept). */
  deadlineReleases: number;
  wakeReleases: number;
  lastReleaseReason: PipeHoldReleaseReason | null;
}

/** While behind and drained, how often the pipe repeats its re-flush request
 *  until one starts: a lost request is asked again, never left behind. */
export const SESSION_PIPE_RESYNC_RETRY_MS = 5_000;

/** Unanswered requests between two daemon log lines: 60 × 5 s = one line every
 *  5 minutes per behind pane, for a main that never answers (an older one). */
export const SESSION_PIPE_RESYNC_ASK_LOG_EVERY = 60;

/**
 * Per-session data pipe for raw byte streaming.
 * Created on attach, destroyed on detach.
 *
 * Flow:
 *   attach  -> start() -> client connects -> flush ring buffer -> real-time mode
 *   detach  -> stop()  -> pipe cleaned up
 *
 * Output: PTY stdout -> writeToClient() -> client socket
 * Input:  client socket -> onInput callback -> PTY stdin
 */
/**
 * How long after an attach a size counts as provisional (awaiting the
 * viewer's replay) while no client has connected: an attach whose renderer
 * never connects must not keep every later size provisional.
 */
export const REPLAY_CONNECT_GRACE_MS = 5_000;

export class SessionPipe {
  private server: net.Server | null = null;
  private client: net.Socket | null = null;
  private inputCallback: ((data: Buffer) => unknown) | null = null;
  private pendingInput: Buffer | null = null;
  private inputDrainDispose?: () => void;
  private flushed = false;
  /**
   * A viewer attached and its replay is not out yet: from the attach (this
   * pipe is made for one) until the flush finishes, and again on a new
   * client. A client that goes away ends it, and so does no client within
   * REPLAY_CONNECT_GRACE_MS of the attach. Sizes taken meanwhile are
   * provisional in the ring's geometry history (RingBuffer.noteGeometry). A
   * reflush does not: its viewer is live and applies every size.
   */
  private replayPending = true;
  private replayPendingSince = Date.now();
  private reflushInFlight = false;
  private socketPeakQueuedBytes = 0;
  private resyncQueuedBytes = 0;
  /** Live output is not written (see writeToClient) until a re-flush starts. */
  private behind = false;
  private behindRetry: ReturnType<typeof setTimeout> | null = null;
  private behindAsks = 0;
  /** Bytes handed to the client socket so far, and where the last replay ended
   *  in that count: a replay still queued does not count against the bound. */
  private outputWritten = 0;
  private replayEnd = 0;
  /** The PTY is held for this pipe's client (PIPE_HOLD_BYTES), since holdStartedAt (wall and monotonic). */
  private holding = false;
  private holdStartedAt = 0;
  private holdStartedMono = 0;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  /** The socket that takes no new hold until it drains: a hold on it was let
   *  go with its queue still long. A re-flush on it does not clear this. */
  private holdSuppressedFor: net.Socket | null = null;
  /** The socket whose next 'drain' is already listened for. */
  private holdDrainArmedFor: net.Socket | null = null;
  private readonly holdStats = {
    holds: 0, heldMs: 0, deadlineReleases: 0, wakeReleases: 0,
    lastReleaseReason: null as PipeHoldReleaseReason | null,
  };
  private connectionRate = { count: 0, resetAt: 0 };
  private readonly markers: SessionPipeMarkers;
  private readonly reportAllocFailure = createNativeAllocReporter('session-pipe', () => this.sessionId);

  /**
   * Fired when the AUTHED client socket goes away (close or error) without a
   * detach RPC — i.e. the GUI crashed / was force-killed. The daemon wires this
   * to demote a stuck-'attached' session to 'detached' after a grace period so
   * the TTL reaper can eventually age it out (#557). Never fires for pre-auth
   * sockets (scanner/handshake churn).
   */
  onClientGone?: () => void;

  /**
   * Fired when the pipe fell behind (SESSION_PIPE_RESYNC_BYTES) and its client
   * has drained: the client should re-flush the session (daemon.resyncSession).
   * Repeated every SESSION_PIPE_RESYNC_RETRY_MS until a re-flush starts;
   * `ask` counts the requests since the pipe fell behind, from 1.
   */
  onResyncNeeded?: (ask: number) => void;
  /** SESSION_PIPE_RESYNC_RETRY_MS; a test seam. */
  resyncRetryMs = SESSION_PIPE_RESYNC_RETRY_MS;

  /**
   * Fired when this pipe takes (true) or lets go (false) its hold on the
   * session's PTY reads; the daemon holds and releases the PTY under this
   * pipe's own reason. It returns whether the PTY is held: a hold the holder
   * declined (a replaced pipe, an ended PTY) is not taken. Every true that
   * returned true is followed by one false.
   */
  onHoldChange?: (held: boolean) => boolean;

  // A single session pipe is legitimately consumed by at most one renderer at a time.
  // Anything above this cap in a 1-second window is brute-force / scanner traffic.
  private static readonly MAX_NEW_CONNECTIONS_PER_SEC = 10;

  constructor(
    private readonly sessionId: string,
    private readonly ringBuffer: RingBuffer,
    private readonly authToken: string,
    /**
     * TASK-10: live terminal dimensions for the attach-flush snapshot mirror.
     * Optional — absent (older call sites, tests) disables snapshotting and
     * the flush ships raw bytes exactly as before.
     */
    private readonly getDims?: () => { cols: number; rows: number },
    /**
     * #1843: the session's output-mode tracker. A fullscreen TUI switches its
     * modes (alt screen, mouse tracking, bracketed paste) once, at startup;
     * after enough output those bytes have aged out of the ring, and a replay
     * without them leaves the renderer on the normal buffer with the mouse
     * off. Every replay below is led by the tracker's preamble. Absent (tests,
     * older call sites) replays the ring as-is.
     */
    private readonly getOutputModes?: () => Pick<OutputModeTracker, 'preamble'> | null,
    /**
     * Rows of history the attach flush snapshots: the renderer's own
     * scrollback, which main passes on attach. Absent (an older main, tests)
     * is the lossless ceiling, MAX_SCROLLBACK.
     */
    attachScrollback?: number,
    /** The session's ConPTY mode (ManagedSession.windowsPty): the snapshots replay resizes under it. */
    private readonly windowsPty?: XtermWindowsPty,
  ) {
    this.markers = createSessionPipeMarkers(authToken);
    this.attachScrollback = typeof attachScrollback === 'number' && Number.isFinite(attachScrollback) && attachScrollback > 0
      ? Math.min(MAX_SCROLLBACK, Math.floor(attachScrollback))
      : MAX_SCROLLBACK;
  }

  private readonly attachScrollback: number;

  /** Get the platform-specific pipe name for this session.
   * P7: Unix 소켓은 ~/.wmux{suffix}/ 하위 — shared 헬퍼가 클라이언트
   * (main/DaemonClient.getSessionPipeName)와 lockstep의 단일 진실 소스. */
  getPipeName(): string {
    return getSessionSocketPath(this.sessionId);
  }

  /** Counters only; the peak covers this pipe object's lifetime, including replay. */
  getMemoryDiagnostics(): SessionPipeDiagnostics {
    return {
      socketQueuedBytes: this.client && !this.client.destroyed ? this.client.writableLength : 0,
      socketPeakQueuedBytes: this.socketPeakQueuedBytes,
      resyncQueuedBytes: this.resyncQueuedBytes,
      held: this.holding,
      ...this.holdStats,
    };
  }

  /** The part of the last replay still queued: history the client asked for, not a backlog. */
  private replayQueued(socket: net.Socket): number {
    return Math.max(0, this.replayEnd - (this.outputWritten - socket.writableLength));
  }

  /** Whether this pipe holds the session's PTY reads now (a test seam, and the diagnostics' view). */
  get isHolding(): boolean {
    return this.holding;
  }

  /**
   * Hold the PTY while more than PIPE_HOLD_BYTES of live output is queued.
   * The queue is measured as for the resync bound: a replay still queued is
   * history the client asked for, not a backlog.
   */
  private holdIfBacklogged(socket: net.Socket, replayQueued: number): void {
    if (this.holding || this.holdSuppressedFor === socket || !this.onHoldChange) return;
    if (socket.writableLength - replayQueued <= PIPE_HOLD_BYTES) return;
    // Past the resync bound a hold is not the answer (writeToClient falls behind there).
    if (socket.writableLength > SESSION_PIPE_RESYNC_BYTES + replayQueued) return;
    let held = false;
    try {
      held = this.onHoldChange(true);
    } catch {
      /* not held: the PTY side is gone with its session */
    }
    if (!held) return;
    this.holding = true;
    this.holdStartedAt = Date.now();
    this.holdStartedMono = performance.now();
    this.holdStats.holds++;
    this.watchHold(socket);
    if (this.holdDrainArmedFor !== socket) {
      this.holdDrainArmedFor = socket;
      socket.once('drain', () => {
        if (this.holdDrainArmedFor === socket) this.holdDrainArmedFor = null;
        if (this.holdSuppressedFor === socket) this.holdSuppressedFor = null;
        if (this.client === socket) this.releaseHold('drain');
      });
    }
  }

  /** Let go of the hold after PIPE_HOLD_MAX_MS in which the client read nothing. */
  private watchHold(socket: net.Socket): void {
    const unread = unreadBytes(socket);
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      const slept = (Date.now() - this.holdStartedAt) - (performance.now() - this.holdStartedMono) > PIPE_HOLD_SLEEP_MS;
      if (!slept && unreadBytes(socket) < unread) this.watchHold(socket);
      else this.releaseHold(slept ? 'wake' : 'deadline');
    }, PIPE_HOLD_MAX_MS);
    this.holdTimer.unref?.();
  }

  /**
   * Let go of the hold, if one is taken. A release that leaves the queue long
   * (the deadline, a late timer, a Ctrl+C typed) takes no new hold on that
   * socket until it drains.
   */
  private releaseHold(reason: PipeHoldReleaseReason): void {
    if (!this.holding) return;
    this.holding = false;
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    const heldMs = Math.max(0, Date.now() - this.holdStartedAt);
    this.holdStats.heldMs += heldMs;
    this.holdStats.lastReleaseReason = reason;
    if (reason === 'deadline') this.holdStats.deadlineReleases++;
    if (reason === 'wake') this.holdStats.wakeReleases++;
    if (reason === 'deadline' || reason === 'wake' || reason === 'input') {
      this.holdSuppressedFor = this.client;
      const n = this.holdStats.deadlineReleases + this.holdStats.wakeReleases;
      if (reason !== 'input' && (n === 1 || n % PIPE_HOLD_LOG_EVERY === 0)) {
        // eslint-disable-next-line no-console
        console.log(`[SessionPipe] sessionId=${this.sessionId} viewer hold released (${reason}, ${n} so far) after ${heldMs} ms, ${this.client?.writableLength ?? 0} bytes queued`);
      }
    }
    try {
      this.onHoldChange?.(false);
    } catch {
      /* the PTY side is gone with its session */
    }
  }

  private writeOutput(socket: net.Socket, data: Buffer): void {
    socket.write(data);
    this.outputWritten += data.length;
    this.socketPeakQueuedBytes = Math.max(this.socketPeakQueuedBytes, socket.writableLength);
  }

  /** Whether live output is paused until a re-flush (a test seam, and the diagnostics' view). */
  get isBehind(): boolean {
    return this.behind;
  }

  private fallBehind(socket: net.Socket): void {
    this.behind = true;
    this.behindAsks = 0;
    // eslint-disable-next-line no-console
    console.log(
      `[SessionPipe] sessionId=${this.sessionId} fell behind (${socket.writableLength} bytes queued): live output paused until a re-flush`,
    );
    socket.once('drain', () => this.requestResync(socket));
  }

  private requestResync(socket: net.Socket): void {
    this.clearBehindRetry();
    if (!this.behind || this.client !== socket || socket.destroyed) return;
    // Not while the client is being let go (releaseClient): a re-flush is
    // refused then, and the next client starts caught up anyway.
    if (this.flushed) {
      try {
        this.onResyncNeeded?.(++this.behindAsks);
      } catch {
        /* the retry below asks again */
      }
    }
    this.behindRetry = setTimeout(() => this.requestResync(socket), this.resyncRetryMs);
    this.behindRetry.unref?.();
  }

  private clearBehindRetry(): void {
    if (this.behindRetry) clearTimeout(this.behindRetry);
    this.behindRetry = null;
  }

  /** Back to writing live output: a re-flush or a new client covers what was not written. */
  private catchUp(): void {
    // A new client, a re-flush or the end of this one: the hold ends. A
    // socket that has not drained since a deadline still takes no new hold.
    this.releaseHold('teardown');
    this.behind = false;
    this.clearBehindRetry();
  }

  /** Start listening for a single client connection. */
  async start(): Promise<void> {
    if (this.server) return;

    const pipeName = this.getPipeName();

    // On Unix, ensure the parent dir (~/.wmux{suffix}) exists — P7 moved the
    // socket under it — then remove a stale socket file left by a prior run.
    if (process.platform !== 'win32') {
      try {
        fs.mkdirSync(path.dirname(pipeName), { recursive: true });
      } catch {
        // best-effort — bind가 곧 실패를 드러낸다
      }
      try {
        const stat = fs.lstatSync(pipeName);
        if (stat.isSocket()) {
          fs.unlinkSync(pipeName);
        }
      } catch {
        // File doesn't exist — fine
      }
    }

    // RCA (2026-05-28 dogfood): a session pane died when its named pipe could
    // not bind — `EADDRINUSE: \\.\pipe\wmux-session-<id>` — because a PRIOR
    // SessionPipe for the same sessionId had not yet released the name
    // (renderer detach/reattach, daemon reconnect). On Windows the OS frees a
    // named-pipe name shortly after the previous handle closes, so retry
    // EADDRINUSE a few times with short backoff before giving up. Any other
    // listen error (or exhausted retries) propagates to the caller as before.
    const MAX_BIND_ATTEMPTS = 5;
    const BIND_RETRY_MS = 100;
    for (let attempt = 1; attempt <= MAX_BIND_ATTEMPTS; attempt++) {
      try {
        await this.listenOnce(pipeName);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EADDRINUSE' && attempt < MAX_BIND_ATTEMPTS) {
          await new Promise<void>((r) => setTimeout(r, BIND_RETRY_MS));
          continue;
        }
        throw err;
      }
    }
  }

  /**
   * Single bind attempt. Resolves once listening (and assigns this.server),
   * rejects on the first listen error. The server is created fresh per attempt
   * and closed on error so a retry can rebind cleanly.
   */
  private listenOnce(pipeName: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) => {
        // Pre-auth connection throttle: Named Pipe DACL cannot be restricted from
        // Node.js (libuv limitation), so brute-force token guessers are rate-capped
        // at the accept() layer before reaching auth.
        const now = Date.now();
        if (now > this.connectionRate.resetAt) {
          this.connectionRate = { count: 0, resetAt: now + 1000 };
        }
        this.connectionRate.count++;
        if (this.connectionRate.count > SessionPipe.MAX_NEW_CONNECTIONS_PER_SEC) {
          socket.destroy();
          return;
        }

        // Only one client at a time
        if (this.client) {
          socket.destroy();
          return;
        }
        this.pendingInput = null;
        this.client = socket;
        this.flushed = false;
        this.catchUp();
        this.replayPending = true;
        this.replayPendingSince = Date.now();
        this.handleClient(socket);
      });

      // Single connection only
      server.maxConnections = 1;

      let settled = false;
      server.on('error', (err: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        // Close the failed server so a retry can rebind the same name cleanly.
        try { server.close(); } catch { /* ignore */ }
        reject(err);
      });

      server.listen(pipeName, () => {
        if (settled) return;
        settled = true;
        this.server = server;
        resolve();
      });
    });
  }

  /**
   * Attach flush (TASK-10). Small buffers ship raw exactly as before. Large
   * buffers (≥ SNAPSHOT_MIN_BYTES, dims available) are replayed through a
   * headless terminal daemon-side and the SERIALIZED screen+scrollback is
   * shipped instead — same wire format (plain ANSI), a fraction of the
   * bytes, so the renderer's synchronous parse on reveal shrinks from
   * multi-second to near-instant.
   *
   * Ordering safety: writeToClient gates on `flushed`, so live PTY output
   * during the async parse never reaches the socket — it lands only in the
   * ring buffer. After the snapshot we re-read the ring and ship the bytes
   * that arrived during the parse as a DELTA, located by the ring's lifetime
   * byte counter. Only if more arrived than the ring holds is the snapshot
   * discarded and the fresh full read shipped raw — fail-open, never a gap.
   */
  private readRing(): ReturnType<typeof readRingWithModesAndGeometry> {
    return readRingWithModesAndGeometry(this.ringBuffer, this.getOutputModes?.() ?? null);
  }

  /**
   * readRing(), or null when the native ring refused the allocation of its
   * copy (isNativeAllocFailure; logged, rate-limited). The caller then replays
   * what it already holds, or nothing, and still ends with the flush-done
   * marker: the client goes live with less history instead of waiting for a
   * replay that never comes. Any other error propagates as before.
   */
  private tryReadRing(what: string): ReturnType<typeof readRingWithModesAndGeometry> | null {
    try {
      return this.readRing();
    } catch (error) {
      if (!isNativeAllocFailure(error)) throw error;
      this.reportAllocFailure(error, `${what}: ring not read`);
      return null;
    }
  }

  /**
   * A replay could not re-read the ring (a refused allocation), so output
   * the client lacks was not replayed: what arrived during the attach flush's
   * parse or since a re-flush's T0, or what a pipe that was behind never
   * wrote. Pause live output and
   * ask for a re-flush, exactly as for a client that fell behind: the
   * re-flush repaints the client from the ring, which holds those bytes, so
   * nothing is lost. Call once the replay is done.
   */
  private reflushForUnreplayedOutput(socket: net.Socket, what: string): void {
    this.behind = true;
    this.behindAsks = 0;
    // eslint-disable-next-line no-console
    console.log(
      `[SessionPipe] sessionId=${this.sessionId} ${what}: output not replayed; live output paused until a re-flush`,
    );
    this.requestResync(socket);
  }

  private async flushRingBuffer(socket: net.Socket): Promise<void> {
    // Waiting attaches retain only the ring, not a second full history copy.
    // Keep small rings off the queue so interactive shells do not wait behind
    // another pane's snapshot. Re-read dimensions inside the slot.
    //
    // #2585: a small ring with a size change in it is still parsed at its
    // written sizes (below), but here, not in the slot. Every new pane is
    // that ring: its preamble is written at the size estimated at create, and
    // the first fit resizes it before the renderer's reattach. Until the
    // flush-done marker the client gets no live output (writeToClient gates
    // on `flushed`) while its input already flows, so a queue held by other
    // panes' snapshots left new panes blank and unable to answer the shell's
    // cursor queries.
    //
    // That bounds each parse's input, not its memory: every headless terminal
    // is built with MAX_SCROLLBACK rows, and after a daemon restart every pane
    // reattaches at once. So a small-ring parse takes the separate small gate
    // (runSmallSnapshotJob), which waits only behind other small parses, never
    // behind the queue. A ring with no size change ships raw and takes neither.
    if (this.getDims && this.ringBuffer.size >= ATTACH_SNAPSHOT_MIN_BYTES) {
      return enqueueSnapshotJob(() => this.flushRingBufferInSlot(socket));
    }
    if (this.getDims && this.ringBuffer.hasGeometryChanges) {
      // The size above was read before the gate wait. A ring that grew past
      // the bar meanwhile is no longer small: leave the gate and take the
      // queue, without holding a gate place while waiting there.
      const grown = await runSmallSnapshotJob(async () => {
        if (this.ringBuffer.size >= ATTACH_SNAPSHOT_MIN_BYTES) return true;
        await this.flushRingBufferInSlot(socket);
        return false;
      });
      if (grown) return enqueueSnapshotJob(() => this.flushRingBufferInSlot(socket));
      return;
    }
    return this.flushRingBufferInSlot(socket);
  }

  private async flushRingBufferInSlot(socket: net.Socket): Promise<void> {
    // A queued attach may have disappeared or been replaced while waiting.
    if (socket.destroyed || this.client !== socket) return;
    const read = this.tryReadRing('attach flush');
    if (!read) {
      // No history to replay: go live on what arrives from here on, in the
      // modes the stream is in (an alternate screen, bracketed paste), since
      // the client sees none of the bytes that set them.
      let lead = '';
      try {
        lead = this.getOutputModes?.()?.preamble(this.ringBuffer.totalBytesWritten) ?? '';
      } catch (error) {
        if (!isNativeAllocFailure(error)) throw error;
      }
      if (lead) this.writeOutput(socket, Buffer.from(lead, 'utf8'));
      this.writeOutput(socket, this.markers.flushDone);
      this.replayDone();
      return;
    }
    const { raw: buffered, replay, geometry, writtenAt: writtenBefore } = read;
    // A clear() during the parse restarts the ring's history without moving
    // the lifetime counter: the bytes the read held are gone (#3440).
    const clearsBefore = this.ringBuffer.clearGeneration;
    const historyChanged = (since: number) =>
      this.ringBuffer.clearGeneration !== since;
    // Instrumentation for #35 (scrollback-empty-after-restart). Pairs
    // with `[recovery] session X bytes=N` on daemon startup and
    // `Suspended session X (buffer: N bytes)` on shutdown. If those
    // two upstream stages report N>0 but this prints bytes=0, the
    // renderer attach raced the recovery write and we flushed before
    // RingBuffer was repopulated — the scrollback-empty signature.
    // eslint-disable-next-line no-console
    console.log(
      `[SessionPipe.flush] sessionId=${this.sessionId} bytes=${buffered.length}`,
    );

    let payload = replay;
    // Set when a re-read after the parse was refused and output arrived during
    // it (the lifetime counter says so without a copy); see
    // reflushForUnreplayedOutput. Nothing arrived: nothing to ask for.
    let unreplayed: string | null = null;
    const dims = this.getDims?.();
    // A size change inside the ring garbles a raw replay (cursor-up redraws
    // land on the wrong rows), so such a ring goes through the snapshot
    // however small it is.
    const otherSize = !!geometry?.changes.length;
    if (dims && (buffered.length >= ATTACH_SNAPSHOT_MIN_BYTES || otherSize)) {
      // Reuses the resync path's HeadlessSnapshot (alt-screen/margins/
      // partial-tail fail-open ladder, DECSET modes tail), inside the global
      // concurrency-1 slot for a large ring and the small-ring gate for a
      // small one (see flushRingBuffer). No live tee here: unlike
      // reflush there is no bridge handle at this layer, so bytes arriving
      // DURING the parse are recovered by re-reading the ring afterwards —
      // writeToClient gates on `flushed`, so nothing reaches the socket in
      // between.
      let base = writtenBefore;
      let baseClears = clearsBefore;
      let outcome = await generateSnapshotUnqueued({
        cols: dims.cols,
        rows: dims.rows,
        // Led by the mode preamble, so an alt screen or mouse / paste mode the
        // ring no longer carries is still restored. Geometry offsets are
        // shifted past the preamble by readRingWithModesAndGeometry.
        initial: replay,
        geometry,
        windowsPty: this.windowsPty,
        // As many rows as the renderer keeps (main passes its setting on
        // attach), else the lossless ceiling. A snapshot shorter than the
        // renderer's scrollback would truncate history the raw replay kept.
        // One no deeper than it lets the native snapshot serve the attach: a
        // ceiling past the native grid's cap is refused and parsed again by
        // @xterm/headless, about ten times slower.
        scrollback: this.attachScrollback,
      });
      if (socket.destroyed || this.client !== socket) return; // client left mid-parse
      if (!outcome.ok && outcome.reason === 'budget') {
        // The whole ring did not parse in time (seen on a live agent pane
        // while the daemon was busy). A raw replay of a cursor-addressed app's
        // history at mixed widths paints its redraws over each other, so
        // rebuild the screen from the newest output instead: older
        // scrollback is lost, the screen comes out right.
        // eslint-disable-next-line no-console
        console.log(
          `[SessionPipe.flush] sessionId=${this.sessionId} snapshot over budget (${outcome.detail ?? ''}), retrying on the newest ${ATTACH_TAIL_SNAPSHOT_BYTES} bytes`,
        );
        let tail: ReturnType<typeof readRingTailWithModesAndGeometry> | null = null;
        try {
          tail = readRingTailWithModesAndGeometry(
            this.ringBuffer,
            this.getOutputModes?.() ?? null,
            ATTACH_TAIL_SNAPSHOT_BYTES,
          );
        } catch (error) {
          // No second try: the budget outcome stands and the raw path below runs.
          if (!isNativeAllocFailure(error)) throw error;
          this.reportAllocFailure(error, 'attach flush tail: ring not read');
        }
        if (tail) {
          base = tail.writtenAt;
          baseClears = this.ringBuffer.clearGeneration;
          outcome = await generateSnapshotUnqueued({
            cols: dims.cols,
            rows: dims.rows,
            initial: tail.replay,
            geometry: tail.geometry,
            windowsPty: this.windowsPty,
            scrollback: this.attachScrollback,
            budgetMs: ATTACH_TAIL_SNAPSHOT_BUDGET_MS,
          });
          if (socket.destroyed || this.client !== socket) return;
        }
      }
      // Size guard: when most of the history still fits inside the
      // serialized scrollback (buffers just past the threshold), the
      // cell-by-cell SGR reconstruction can come out BIGGER than the raw
      // stream. No win then — ship raw. The big-ring case this path exists
      // for (megabytes of overwritten history) compresses drastically.
      // Not when the size changed inside the ring: raw replays the history
      // at the current width, which garbles what was written at another.
      if (outcome.ok && outcome.payload.length >= buffered.length && !otherSize) {
        // No gain — ship raw. But re-read the ring first: bytes written DURING
        // the await were gated off the socket (flushed=false) and are absent
        // from the pre-parse `buffered`. Shipping `buffered` here would drop
        // that live delta until the next resync (silent output loss). `after`
        // ⊇ `buffered` by the append-only prefix property; a wrap only makes it
        // a fresh honest raw read — either way `after` is the correct payload.
        // A refused re-read ships the pre-parse bytes, and a re-flush brings
        // the live delta.
        const after = this.tryReadRing('attach flush re-read');
        if (!after && (this.ringBuffer.totalBytesWritten > writtenBefore || historyChanged(clearsBefore))) unreplayed = 'attach flush re-read refused';
        payload = after?.replay ?? replay;
        // eslint-disable-next-line no-console
        console.log(
          `[SessionPipe.flush] sessionId=${this.sessionId} mode=raw fallbackReason=no-gain snapshot=${outcome.payload.length} raw=${payload.length}`,
        );
      } else if (outcome.ok) {
        // The delta is the newest `written` bytes of the ring. A full ring
        // drops its oldest bytes on every write, so the old "pre-parse read is
        // a prefix of the new one" test failed for any byte arriving while an
        // 8 MB ring was parsed — and threw away every busy pane's snapshot.
        // The lifetime counter locates the delta whether or not the ring
        // dropped bytes; only a delta larger than the ring itself is lost.
        const reread = this.tryReadRing('attach flush delta');
        const written = this.ringBuffer.totalBytesWritten - base;
        // The ring was cleared during the parse: the snapshot is history from
        // before the clear, and the newest `written` bytes need not follow it.
        const cleared = historyChanged(baseClears);
        if (!reread) {
          // The snapshot without the bytes that arrived during the parse; a
          // re-flush brings them, and repaints a ring that was cleared.
          payload = outcome.payload;
          if (written > 0 || cleared) unreplayed = 'attach flush delta refused';
        } else if (cleared || written > reread.raw.length) {
          // No splice: the fresh full read is the whole history.
          const afterReplay = reread.replay;
          payload = afterReplay;
          // eslint-disable-next-line no-console
          console.log(
            `[SessionPipe.flush] sessionId=${this.sessionId} snapshot discarded (${cleared ? 'ring cleared during the parse' : `live delta ${written} outran the ring`}) bytes=${reread.raw.length}`,
          );
        } else {
          const after = reread.raw;
          payload = Buffer.concat([outcome.payload, after.subarray(after.length - written)]);
          // eslint-disable-next-line no-console
          console.log(
            `[SessionPipe.flush] sessionId=${this.sessionId} mode=snapshot ` +
              `${outcome.bytesIn} -> ${outcome.payload.length} bytes ` +
              `(+${written} live delta) durationMs=${outcome.durationMs}`,
          );
        }
      } else {
        // Snapshot failed (alt-screen, margins, budget, ...) — ship raw. Same
        // live-delta hazard as the no-gain branch: re-read the ring so bytes
        // that arrived during the failed parse are retransmitted, not dropped.
        // A refused re-read ships the pre-parse bytes, and a re-flush brings
        // the live delta.
        const after = this.tryReadRing('attach flush re-read');
        if (!after && (this.ringBuffer.totalBytesWritten > writtenBefore || historyChanged(clearsBefore))) unreplayed = 'attach flush re-read refused';
        payload = after?.replay ?? replay;
        // eslint-disable-next-line no-console
        console.log(
          `[SessionPipe.flush] sessionId=${this.sessionId} mode=raw fallbackReason=${outcome.reason}${'detail' in outcome && outcome.detail ? ` detail=${outcome.detail}` : ''}`,
        );
      }
    }

    if (payload.length > 0) {
      this.writeOutput(socket, payload);
    }
    this.writeOutput(socket, this.markers.flushDone);
    this.replayDone();
    if (unreplayed) this.reflushForUnreplayedOutput(socket, unreplayed);
  }

  /**
   * Write PTY output data to the connected client. Past
   * SESSION_PIPE_RESYNC_BYTES queued, live output stops (it stays in the ring)
   * until a re-flush repaints the client from the ring.
   */
  writeToClient(data: Buffer): void {
    const socket = this.client;
    if (!socket || socket.destroyed || !this.flushed || this.behind) return;
    this.writeOutput(socket, data);
    // The part of the last replay still queued is history the client asked for,
    // not a backlog: it shrinks as the client reads it.
    const replayQueued = this.replayQueued(socket);
    if (socket.writableLength > SESSION_PIPE_RESYNC_BYTES + replayQueued) {
      this.releaseHold('behind');
      this.fallBehind(socket);
      return;
    }
    this.holdIfBacklogged(socket, replayQueued);
  }

  /** Register callback for client input (forwarded to PTY stdin). */
  onInput(callback: (data: Buffer) => unknown): void {
    this.inputCallback = callback;
  }

  /** Pause only the incoming stream; output and reconnect keep their contracts. */
  setInputPaused(paused: boolean): void {
    if (paused) { this.client?.pause(); return; }
    if (this.pendingInput) {
      const pending = this.pendingInput;
      this.pendingInput = null;
      this.forwardInput(pending);
      if (this.pendingInput) return;
    }
    this.client?.resume();
  }

  private forwardInput(data: Buffer): void {
    // A Ctrl+C typed in the viewer: the program's output is read again, as on
    // Windows the console host acts on it only while it can write that output.
    // Other input (keys, terminal replies) leaves the hold.
    if (data.includes(0x03) || KITTY_CTRL_C.test(data.toString('latin1'))) this.releaseHold('input');
    try {
      if (this.inputCallback?.(data) === false) {
        // A paused socket has at most one unread callback in flight. Keep its
        // exact bytes for retry; do not acknowledge or drop a partial write.
        if (this.pendingInput || data.length > 256 * 1024) throw new Error('PTY input retry capacity exceeded');
        this.pendingInput = data;
        this.client?.pause();
      }
    } catch (error) {
      console.error('[SessionPipe] PTY input failed; closing input connection', error instanceof Error ? error.message : 'unknown error');
      this.pendingInput = null;
      this.client?.destroy();
    }
  }

  setInputDrainSubscription(dispose: () => void): void {
    this.inputDrainDispose?.(); this.inputDrainDispose = dispose;
  }

  /**
   * Let the client go before this pipe is replaced (daemon.attachSession)
   * without dropping input it already sent (#3073). Destroying the socket
   * discards bytes this end has not read yet, so the daemon ends its side
   * instead and keeps forwarding input until the client closes. main's
   * socket does not allow half-open (Node's default), so it ends its own side
   * right after what it already wrote (a Windows named pipe has no half-close
   * and closes at once). Output from here on stays in the ring,
   * for the next pipe's flush. A client that has not closed by `timeoutMs` is
   * destroyed by stop() as before.
   */
  async releaseClient(timeoutMs = CLIENT_RELEASE_MS): Promise<void> {
    const client = this.client;
    if (!client || client.destroyed) return;
    this.flushed = false;
    this.replayPending = false;
    this.releaseHold('release');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      client.once('close', () => { clearTimeout(timer); resolve(); });
      client.end();
    });
  }

  /** Stop the session pipe and clean up. */
  async stop(opts: { flush?: boolean } = {}): Promise<void> {
    this.pendingInput = null;
    this.replayPending = false;
    this.catchUp();
    this.inputDrainDispose?.(); this.inputDrainDispose = undefined;
    const client = this.client;
    this.client = null;
    if (client && opts.flush && !client.destroyed && client.writableLength > 0) {
      // The session ended with output still queued for a viewer that lags.
      const timer = setTimeout(() => client.destroy(), PIPE_STOP_FLUSH_MS);
      client.once('close', () => clearTimeout(timer));
      client.end();
    } else {
      client?.destroy();
    }

    if (!this.server) return;

    const pipeName = this.getPipeName();

    return new Promise<void>((resolve) => {
      // Resolves once the client is gone too, which a flush can take a while over.
      this.server!.close(() => resolve());
      this.server = null;
      // The name goes now, not then: a session restarted under the same id may
      // have bound its new pipe there by that time.
      if (process.platform !== 'win32') {
        try {
          if (fs.lstatSync(pipeName).isSocket()) fs.unlinkSync(pipeName);
        } catch {
          // File doesn't exist — fine
        }
      }
    });
  }

  /** Whether a client is currently connected. */
  get isConnected(): boolean {
    return this.client !== null && !this.client.destroyed;
  }

  /** Whether a client socket is currently held (used by the orphan-demote guard). */
  hasClient(): boolean {
    return this.client !== null && !this.client.destroyed;
  }

  /** Whether the connected client has completed its initial flush (live mode). */
  get isFlushed(): boolean {
    return this.isConnected && this.flushed;
  }

  /** A viewer attached and its replay is not out yet (see `replayPending`). */
  get awaitingReplay(): boolean {
    return this.replayPending && (this.client !== null || Date.now() - this.replayPendingSince < REPLAY_CONNECT_GRACE_MS);
  }

  /** The client socket is gone: no live mode, and no replay due. */
  private dropClient(): void {
    this.client = null;
    this.flushed = false;
    this.replayPending = false;
    this.catchUp();
  }

  /** The replay is out: live mode, and the size the viewer now holds is applied. */
  private replayDone(): void {
    this.flushed = true;
    this.replayPending = false;
    this.ringBuffer.settleGeometry();
    this.replayEnd = this.outputWritten;
  }

  /**
   * Live-pipe re-flush (phase 3 PR-B): re-run the flush sequence on the
   * EXISTING connected socket — no teardown, no re-auth, so the input path
   * (which never checks `flushed`, see handleClient step 3) keeps flowing and
   * there is no input dead-zone and no dead-pane replacement.
   *
   * Gap-free byte accounting: every PTY byte lands in exactly one of
   *   - pre-T0  — ring buffer readAll, parsed into the snapshot,
   *   - T0..T1  — tee'd from the bridge while the snapshot is generated;
   *               drained into the snapshot, with any post-last-drain
   *               leftovers written verbatim AFTER the marker (they are live
   *               bytes the headless parser never saw),
   *   - post-T1 — normal live writes (flushed=true again).
   * T0 and T1 are single synchronous blocks, so no 'data' event can interleave
   * with the capture or the finalize.
   *
   * Degrade ladder ("slower, never wrong"): when the generator declines
   * (alt-screen, margins, budget, error), fall back to a classic raw
   * ring-buffer replay — the exact bytes the initial flush would send.
   */
  async reflush(opts: {
    /** The session's PTY bridge — tee source for bytes arriving mid-generation. */
    bridge: {
      on(event: 'data', listener: (data: Buffer) => void): unknown;
      removeListener(event: 'data', listener: (data: Buffer) => void): unknown;
    };
    cols: number;
    rows: number;
    scrollback?: number;
    generate: (req: {
      cols: number;
      rows: number;
      scrollback?: number;
      initial: Buffer;
      geometry?: ReplayGeometry;
      windowsPty?: XtermWindowsPty;
      drainQueue: () => Buffer[];
    }) => Promise<
      | { ok: true; payload: Buffer; bytesIn: number; durationMs: number }
      | { ok: false; reason: string; detail?: string }
    >;
    /**
     * Global snapshot-slot acquisition (HeadlessSnapshot.enqueueSnapshotJob).
     * The ENTIRE suppress→snapshot→finalize window runs inside the slot so
     * that under concurrent reveals a queued pane keeps streaming live until
     * its work can actually start — announcing RESYNC_BEGIN before holding
     * the slot would suppress it for N×budget and outlive the renderer's
     * resync timeout (Codex P2). Omitted (tests) → run immediately.
     */
    enqueue?: <T>(job: () => Promise<T>) => Promise<T>;
  }): Promise<{ mode: 'snapshot' | 'raw'; fallbackReason?: string }> {
    // Order matters: an in-flight reflush holds `flushed=false` from its T0
    // block, so the busy check must run BEFORE the flushed check or a
    // concurrent call would always misreport as UNAVAILABLE. The busy window
    // covers the queue wait too (reflushInFlight is set before enqueue).
    if (this.reflushInFlight) {
      throw new Error('RESYNC_BUSY: a re-flush is already in progress');
    }
    if (!this.isFlushed) {
      throw new Error('RESYNC_UNAVAILABLE: no flushed client on session pipe');
    }
    this.reflushInFlight = true;
    try {
      const enqueue = opts.enqueue ?? (<T>(job: () => Promise<T>) => job());
      return await enqueue(() => this.reflushInSlot(opts));
    } finally {
      this.reflushInFlight = false;
    }
  }

  /** The slot-holding body of {@link reflush} — see the protocol notes there. */
  private async reflushInSlot(opts: {
    bridge: {
      on(event: 'data', listener: (data: Buffer) => void): unknown;
      removeListener(event: 'data', listener: (data: Buffer) => void): unknown;
    };
    cols: number;
    rows: number;
    scrollback?: number;
    generate: (req: {
      cols: number;
      rows: number;
      scrollback?: number;
      initial: Buffer;
      geometry?: ReplayGeometry;
      windowsPty?: XtermWindowsPty;
      drainQueue: () => Buffer[];
    }) => Promise<
      | { ok: true; payload: Buffer; bytesIn: number; durationMs: number }
      | { ok: false; reason: string; detail?: string }
    >;
  }): Promise<{ mode: 'snapshot' | 'raw'; fallbackReason?: string }> {
    // Re-validate under the slot: the client can disconnect (or be replaced
    // by a fresh connection mid-initial-flush) during the queue wait.
    const socket = this.client;
    if (!socket || socket.destroyed || !this.flushed) {
      throw new Error('RESYNC_UNAVAILABLE: no flushed client on session pipe');
    }
    const teeQueue: Buffer[] = [];
    const tee = (data: Buffer) => {
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
      teeQueue.push(chunk);
      this.resyncQueuedBytes += chunk.length;
    };
    const drainQueue = () => {
      this.resyncQueuedBytes = 0;
      return teeQueue.splice(0);
    };
    try {
      // T0 — one synchronous block: capture the ring, announce, suppress live
      // writes, arm the tee. Nothing can arrive between these statements. The
      // ring is read first: a read the native ring refuses (an allocation)
      // declines the re-flush before anything was announced, so the client
      // stays live on what it has.
      let first: ReturnType<typeof readRingWithModesAndGeometry>;
      try {
        first = this.readRing();
      } catch (error) {
        if (isNativeAllocFailure(error)) this.reportAllocFailure(error, 're-flush declined: ring not read');
        throw error;
      }
      const { replay: initial, geometry, writtenAt: writtenAtT0 } = first;
      const clearsAtT0 = this.ringBuffer.clearGeneration;
      this.writeOutput(socket, this.markers.resyncBegin);
      this.flushed = false;
      // This re-flush covers everything a pipe that was behind did not write.
      const wasBehind = this.behind;
      this.catchUp();
      opts.bridge.on('data', tee);

      let outcome: Awaited<ReturnType<typeof opts.generate>>;
      try {
        outcome = await opts.generate({
          cols: opts.cols,
          rows: opts.rows,
          // A caller that names none (main, re-flushing a pipe that fell
          // behind) gets the rows the viewer attached with.
          scrollback: opts.scrollback ?? this.attachScrollback,
          initial,
          geometry,
          windowsPty: this.windowsPty,
          drainQueue,
        });
      } catch (err) {
        outcome = {
          ok: false,
          reason: 'error',
          detail: err instanceof Error ? err.message : String(err),
        };
      }

      // T1 — finalize. MUST stay synchronous through `flushed = true`: a
      // 'data' event firing between tee removal and re-enable would be lost.
      opts.bridge.removeListener('data', tee);
      if (this.client !== socket || socket.destroyed) {
        // Client vanished (or reconnected fresh) mid-generation — the new
        // connection runs its own initial flush; abort without touching it.
        throw new Error('RESYNC_DISCONNECTED: client changed during re-flush');
      }
      // RIS prefix: live bytes that raced ahead of RESYNC_BEGIN were buffered
      // by the renderer's pending-resync state and get written BEFORE this
      // replay — but they are pre-T0 bytes the snapshot (or raw readAll)
      // already contains. A full reset first makes the replay idempotent
      // against that duplicated prefix instead of appending misaligned.
      const RIS = Buffer.from('\x1bc');
      if (outcome.ok) {
        const tailRaw = teeQueue.length > 0 ? Buffer.concat(drainQueue()) : null;
        this.writeOutput(socket, RIS);
        this.writeOutput(socket, outcome.payload);
        this.writeOutput(socket, this.markers.flushDone);
        this.replayDone();
        if (tailRaw && tailRaw.length > 0) {
          this.writeOutput(socket, tailRaw);
          // The tail is live output (after the replay's end): a long one holds the PTY like any.
          this.holdIfBacklogged(socket, this.replayQueued(socket));
        }
        // eslint-disable-next-line no-console
        console.log(
          `[SessionPipe.reflush] sessionId=${this.sessionId} mode=snapshot payload=${outcome.payload.length} parsed=${outcome.bytesIn} durationMs=${outcome.durationMs}`,
        );
        return { mode: 'snapshot' };
      }
      // Raw degrade: the ring keeps being written by the session manager
      // independent of this pipe, so a fresh readAll here already contains
      // every tee'd byte — the classic replay, gap-free because this block
      // is synchronous.
      teeQueue.length = 0;
      this.resyncQueuedBytes = 0;
      const reread = this.tryReadRing('re-flush raw');
      if (!reread) {
        // Refused: the flush-done marker with no replay before it. The
        // renderer reads an empty replay as a re-flush that brought nothing
        // and keeps its screen (no reset). What it lacks, output since T0 or
        // the gap of a pipe that was behind, is still in the ring: stay
        // behind and ask for another re-flush, which repaints it once the
        // ring can be read. The lifetime counter tells without a copy.
        this.writeOutput(socket, this.markers.flushDone);
        this.replayDone();
        // A clear() since T0 restarted the history: a changed one too.
        const arrived = this.ringBuffer.totalBytesWritten > writtenAtT0 || this.ringBuffer.clearGeneration !== clearsAtT0;
        if (arrived || wasBehind) {
          this.reflushForUnreplayedOutput(socket, arrived ? 're-flush raw refused' : 're-flush raw refused after falling behind');
        }
        // eslint-disable-next-line no-console
        console.log(
          `[SessionPipe.reflush] sessionId=${this.sessionId} mode=raw fallbackReason=${outcome.reason} bytes=0 (ring not read)`,
        );
        return { mode: 'raw', fallbackReason: outcome.reason };
      }
      const raw = reread.replay;
      this.writeOutput(socket, RIS);
      this.writeOutput(socket, raw);
      this.writeOutput(socket, this.markers.flushDone);
      this.replayDone();
      // A3 rollout metric: fallback-rate by reason.
      // eslint-disable-next-line no-console
      console.log(
        `[SessionPipe.reflush] sessionId=${this.sessionId} mode=raw fallbackReason=${outcome.reason}${outcome.detail ? ` detail=${outcome.detail}` : ''} bytes=${raw.length}`,
      );
      return { mode: 'raw', fallbackReason: outcome.reason };
    } finally {
      opts.bridge.removeListener('data', tee);
      this.resyncQueuedBytes = 0;
    }
  }

  private handleClient(socket: net.Socket): void {
    // Auth handshake: client must send TOKEN\n within 5 seconds
    let authBuffer = Buffer.alloc(0);
    let authenticated = false;

    const authTimeout = setTimeout(() => {
      if (!authenticated) {
        socket.destroy();
        if (this.client === socket) {
          this.dropClient();
        }
      }
    }, 5_000);

    const onAuthData = (data: Buffer): void => {
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
      authBuffer = Buffer.concat([authBuffer, chunk]);

      const newlineIndex = authBuffer.indexOf(0x0a); // '\n'
      if (newlineIndex === -1) {
        // No newline yet — keep buffering (but cap at 1KB to prevent abuse)
        if (authBuffer.length > 1024) {
          clearTimeout(authTimeout);
          socket.destroy();
          if (this.client === socket) {
            this.dropClient();
          }
        }
        return;
      }

      clearTimeout(authTimeout);
      const clientToken = authBuffer.subarray(0, newlineIndex);
      const expectedToken = Buffer.from(this.authToken);

      if (clientToken.length !== expectedToken.length ||
          !crypto.timingSafeEqual(clientToken, expectedToken)) {
        socket.write('AUTH_FAILED\n');
        socket.destroy();
        if (this.client === socket) {
          this.dropClient();
        }
        return;
      }

      // Auth succeeded
      authenticated = true;
      socket.removeListener('data', onAuthData);
      // Only now: an unauthenticated socket keeps the system's buffer.
      raiseSendBuffer(socket, 'session');

      // Any data after the newline is leftover input — process after setup
      const leftover = authBuffer.subarray(newlineIndex + 1);

      // Forward client input to PTY BEFORE the (possibly async) flush below:
      // input is independent of output-flush state, and wiring it here means
      // keystrokes arriving while a large snapshot builds are never dropped.
      socket.on('data', (inputData: Buffer) => {
        this.forwardInput(Buffer.isBuffer(inputData) ? inputData : Buffer.from(inputData));
      });
      if (leftover.length > 0 && this.inputCallback) {
        this.forwardInput(leftover);
      }

      // Flush the ring buffer (snapshot path may await); errors fail open to
      // a raw flush inside, so this catch only guards socket teardown races.
      void this.flushRingBuffer(socket).catch(() => {
        if (!socket.destroyed) socket.destroy();
      });
    };

    socket.on('data', onAuthData);

    socket.on('close', () => {
      clearTimeout(authTimeout);
      if (this.client === socket) {
        this.dropClient();
        // Notify only for an authed client that vanished without a detach RPC
        // (GUI crash / kill). Pre-auth churn must not demote the session.
        if (authenticated) this.onClientGone?.();
      }
    });

    socket.on('error', () => {
      clearTimeout(authTimeout);
      if (this.client === socket) {
        socket.destroy();
        this.dropClient();
        if (authenticated) this.onClientGone?.();
      }
    });
  }
}
