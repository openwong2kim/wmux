/**
 * How much live pane output main has sent the renderer that the renderer has
 * not finished with, per session, and when that is too much.
 *
 * The daemon already holds a PTY whose viewer lags (daemon/viewerHold.ts), but
 * the viewer it sees is main, which reads as fast as the pipe delivers. Without
 * a count of its own main moved the whole flood into the renderer's queues: a
 * visible pane kept painting old output for seconds after the program stopped,
 * and past 50 MB xterm refuses writes.
 *
 * So the renderer acknowledges output once its terminal has parsed it
 * (renderer/terminal/outputFlow.ts), and while more than OUTPUT_PAUSE_CHARS is
 * unacknowledged main stops reading that session's pipe. The pipe fills, the
 * daemon holds the PTY, and the program waits in its own write, as it would on
 * any terminal. Only live output counts: a replay is history the renderer
 * asked for, bounded by the ring.
 *
 * Reading never stays paused on a lost acknowledgement: a reload starts the
 * counts over (pageReady), and OUTPUT_ACK_STALL_MS without one writes the
 * session's count off and reads on, uncounted, until the next acknowledgement.
 * A renderer that never acknowledges anything is never paused.
 */

/** Unacknowledged chars past which main stops reading the session's pipe. Above
 *  the renderer scheduler's LARGE_BACKLOG_CHARS (512 K), past which an unfocused
 *  pane's flood leaves its 15 Hz tick for the fast drain. */
export const OUTPUT_PAUSE_CHARS = Number(process.env.FLOOD_PAUSE_K || 1024) * 1024;
/** Unacknowledged chars at which it reads again. More than the renderer keeps
 *  back before it sends an acknowledgement (OUTPUT_ACK_CHARS). */
export const OUTPUT_RESUME_CHARS = Number(process.env.FLOOD_RESUME_K || 256) * 1024;
/** The longest pause without any acknowledgement. */
export const OUTPUT_ACK_STALL_MS = 3_000;

interface SessionFlow {
  unacked: number;
  paused: boolean;
  /** Written off after a stall: counted, never paused, until the next acknowledgement. */
  stalled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface RendererOutputFlowDeps {
  /** Stop (true) or restart (false) reading the session's pipe. */
  setReadPaused: (sessionId: string, paused: boolean) => void;
  log?: (line: string) => void;
}

export class RendererOutputFlow {
  private readonly sessions = new Map<string, SessionFlow>();
  /** Ended sessions whose last output is being read: never paused. */
  private readonly ended = new Set<string>();
  /** Set by the renderer's first message; an older or absent one never sends any. */
  private armed = false;
  private disposed = false;

  constructor(private readonly deps: RendererOutputFlowDeps) {}

  /** `chars` of live output went to the renderer. */
  sent(sessionId: string, chars: number): void {
    if (this.disposed || chars <= 0 || this.ended.has(sessionId)) return;
    let flow = this.sessions.get(sessionId);
    if (!flow) {
      flow = { unacked: 0, paused: false, stalled: false, timer: null };
      this.sessions.set(sessionId, flow);
    }
    flow.unacked += chars;
    if (!this.armed || flow.stalled || flow.paused || flow.unacked <= OUTPUT_PAUSE_CHARS) return;
    flow.paused = true;
    this.deps.setReadPaused(sessionId, true);
    this.watchForStall(sessionId, flow);
  }

  /** The renderer is done with `chars` of this session's live output. */
  acked(sessionId: string, chars: number): void {
    if (this.disposed || !(chars > 0)) return;
    this.armed = true;
    const flow = this.sessions.get(sessionId);
    if (!flow) return;
    flow.stalled = false;
    // Clamped: acknowledgements for output counted before a reset still arrive.
    flow.unacked = Math.max(0, flow.unacked - chars);
    if (!flow.paused) return;
    if (flow.unacked <= OUTPUT_RESUME_CHARS) this.resume(sessionId, flow);
    else this.watchForStall(sessionId, flow);
  }

  /** A renderer page started listening: nothing sent before it counts. */
  pageReady(): void {
    if (this.disposed) return;
    this.armed = true;
    for (const id of [...this.sessions.keys()]) this.reset(id);
  }

  /** The session's pipe was replaced, or the session is gone. */
  reset(sessionId: string): void {
    this.ended.delete(sessionId);
    const flow = this.sessions.get(sessionId);
    if (!flow) return;
    this.sessions.delete(sessionId);
    if (flow.paused) this.resume(sessionId, flow);
  }

  isPaused(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.paused === true;
  }

  /** The session ended: read the rest of its output without a pause, until `reset`. */
  end(sessionId: string): void {
    this.reset(sessionId);
    if (!this.disposed) this.ended.add(sessionId);
  }

  /** Read every session again and count nothing more. */
  dispose(): void {
    for (const id of [...this.sessions.keys()]) this.reset(id);
    this.disposed = true;
  }

  private resume(sessionId: string, flow: SessionFlow): void {
    if (flow.timer) clearTimeout(flow.timer);
    flow.timer = null;
    flow.paused = false;
    this.deps.setReadPaused(sessionId, false);
  }

  private watchForStall(sessionId: string, flow: SessionFlow): void {
    if (flow.timer) clearTimeout(flow.timer);
    flow.timer = setTimeout(() => {
      flow.timer = null;
      if (this.sessions.get(sessionId) !== flow || !flow.paused) return;
      this.deps.log?.(`[output-flow] sessionId=${sessionId} no acknowledgement for ${OUTPUT_ACK_STALL_MS} ms with ${flow.unacked} chars out; reading on`);
      flow.unacked = 0;
      flow.stalled = true;
      this.resume(sessionId, flow);
    }, OUTPUT_ACK_STALL_MS);
    flow.timer.unref?.();
  }
}
