// AwaitingScreenVerifier — releases a pane stuck at `awaiting_input` once the
// dialog it was blocked on has gone from its screen.
//
// Mid-turn, the bridge's `awaitingHuman` clears only on a recognised answer
// key or a Stop hook. An answer the key test does not recognise (a shape the
// unframed stdin stream produced, a dialog closed some other way) left the pane
// "needs you" for the rest of the turn. Byte activity must not clear it — a
// subagent painting behind a real dialog is not an answer — so this reads what
// is actually ON the screen instead.
//
// Rules, each one load-bearing:
//   - Claude family only (see terminalPrompt.ts): the dialog predicate knows
//     that shape and no other.
//   - Only while the pane is awaiting. No render, no timer, no state for any
//     other pane.
//   - At most one render in flight per pane. Triggers that land meanwhile
//     coalesce into one follow-up.
//   - Re-render only when output arrived after the last verified frame, plus
//     the one settle confirmation below. No unconditional polling.
//   - Two consecutive readable, non-blank, dialog-free frames to clear. The
//     second is read after a short settle, so a frame caught mid-redraw (rows
//     erased, the next ones not drawn yet) cannot release a live dialog.
//   - While a dialog stays up, the gap between renders backs off; stdin input
//     resets it, because a human acting is the one thing that answers a
//     dialog. A pane whose subagents keep painting behind a dialog for hours
//     therefore costs at most one render every few seconds on the shared
//     snapshot queue.
//   - Anything unreadable (render failed, wrong geometry, blank grid) keeps the
//     pane awaiting. A failed render is retried a bounded number of times; it
//     never counts as a verified frame.
//   - "Dialog still up" is structural (screenShowsActiveDialog): the dialog must
//     own the bottom of the screen, so its text left in the output above cannot
//     hold a pane "needs you".
//   - Right before releasing, the output mark must still be the second frame's.
//     New output since then restarts the verification.
//   - While wmux holds a `terminal_prompt` record for the pane, the permission
//     dialog anywhere on the grid (parsed with its cursor, or a cursor option
//     row) also counts as "still up". Releasing clears that record, and a live
//     dialog can miss the structural bottom-of-screen test.
//   - On a grid narrower than AskUserQuestion's footer, a pending
//     AskUserQuestion record for the pane also counts as "still up". A pane
//     nobody has shown can be a few columns wide, and its dialog then wraps
//     word by word, so no screen test can see it (#1901). At any wider grid
//     the screen alone decides, as before. A record ending (or the agent
//     exiting) re-runs the verification without waiting for new output.

import type { RingBuffer, ReplayGeometry } from './RingBuffer';
import { UNKNOWN_CELL, readRingTailWithModesAndGeometry, readRingWithModesAndGeometry, withUnknownCells } from './sessionTextReplay';
import { screenShowsActiveDialog, screenShowsPermissionDialog } from './transcript/chatScreenGate';
import { fencedRead, identityTag, noteScreenParse } from './screenReadCache';
import { readLiveScreen, type LiveAnswer, type LiveRing } from './liveScreen';
import { generateTextSnapshot } from './HeadlessSnapshot';
import { isNativeDecision, type ApprovalRequest } from './approvals/types';

/** Wait before the confirming second read of a dialog-free frame. */
export const AWAITING_VERIFY_SETTLE_MS = 750;
/** Shortest gap between two renders of one pane. */
export const AWAITING_VERIFY_MIN_GAP_MS = 250;
/** Longest gap the dialog-still-there backoff reaches. */
export const AWAITING_VERIFY_MAX_GAP_MS = 5_000;
/** Consecutive failed renders retried before the verifier waits for new output. */
export const AWAITING_VERIFY_RENDER_RETRIES = 3;
/**
 * Below this width the structural dialog check cannot judge an AskUserQuestion.
 * Its footer, `Enter to select · ↑/↓ to navigate · Esc to cancel`, is 49
 * columns. Narrower, it wraps, `Esc to` and `cancel` can land on separate rows,
 * and the cursor option row is pushed out of the bottom rows the check reads.
 */
export const AWAITING_NARROW_DIALOG_COLS = 50;

export interface AwaitingFrame {
  rows: readonly string[];
  /** The pane's output byte count at the instant the grid was read. */
  mark: number;
  /** The grid's width. Absent: not known, treated as wide. */
  cols?: number;
  /**
   * The same rows with UNKNOWN_CELL for each cell the read could not see (the
   * ring dropped the bytes that last wrote it), where `rows` has a blank.
   * Present only when there is one.
   */
  unknown?: readonly string[];
  /** Per row: a soft-wrap continuation of the row above. Absent when the parse did not say. */
  wrapped?: readonly boolean[];
}

export interface AwaitingScreenVerifierDeps {
  /** Is the pane still blocked on a human? */
  isAwaiting(sessionId: string): boolean;
  /** Claude-family pane? Everything else is never verified. */
  eligible(sessionId: string): boolean;
  /** Monotonic output byte count, or null when the pane is gone. */
  outputMark(sessionId: string): number | null;
  /** The visible grid at the live geometry, or null when it cannot be read. */
  render(sessionId: string): Promise<AwaitingFrame | null>;
  /** Release the pane (`bridge.clearAwaiting('screen-cleared')`). */
  clear(sessionId: string): void;
  /** Does wmux hold a pending `terminal_prompt` record for this pane? */
  holdsPrompt?(sessionId: string): boolean;
  /**
   * Is an AskUserQuestion still in flight on this pane: wmux holds its pending
   * record and the agent is alive? Consulted only on a narrow grid.
   */
  holdsQuestion?(sessionId: string): boolean;
  schedule?: (fn: () => void, ms: number) => () => void;
  now?: () => number;
  log?: (level: 'debug' | 'info' | 'warn', message: string) => void;
  settleMs?: number;
  minGapMs?: number;
  maxGapMs?: number;
}

interface PaneState {
  inFlight: boolean;
  /** A trigger arrived while a render was in flight. */
  queued: boolean;
  /** Consecutive dialog-free frames. */
  streak: number;
  /** Output mark of the last frame this pane was verified at. */
  lastMark: number | null;
  lastRunAt: number;
  gapMs: number;
  /** The one scheduled run, if any. */
  cancel: (() => void) | null;
  /** The scheduled run is the settle confirmation: it may re-read the same frame. */
  settleDue: boolean;
  /** Consecutive renders that failed (null / threw). */
  renderFailures: number;
  /** Something other than output changed the verdict: re-read even an unchanged frame. */
  recheck: boolean;
}

export class AwaitingScreenVerifier {
  private readonly states = new Map<string, PaneState>();
  private readonly schedule: (fn: () => void, ms: number) => () => void;
  private readonly now: () => number;
  private readonly settleMs: number;
  private readonly minGapMs: number;
  private readonly maxGapMs: number;

  constructor(private readonly deps: AwaitingScreenVerifierDeps) {
    this.schedule = deps.schedule ?? ((fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return () => clearTimeout(t);
    });
    this.now = deps.now ?? Date.now;
    this.settleMs = deps.settleMs ?? AWAITING_VERIFY_SETTLE_MS;
    this.minGapMs = deps.minGapMs ?? AWAITING_VERIFY_MIN_GAP_MS;
    this.maxGapMs = deps.maxGapMs ?? AWAITING_VERIFY_MAX_GAP_MS;
  }

  /**
   * Something happened on the pane that may have closed its dialog: stdin
   * input, an output burst, new output, or a `signal` that changes the verdict
   * without drawing anything (its question record ended, its agent exited).
   * Cheap for a pane that is not awaiting.
   */
  trigger(sessionId: string, cause: 'input' | 'output' | 'signal'): void {
    if (!this.deps.isAwaiting(sessionId) || !this.deps.eligible(sessionId)) {
      this.forget(sessionId);
      return;
    }
    let st = this.states.get(sessionId);
    if (!st) {
      st = {
        inFlight: false, queued: false, streak: 0, lastMark: null,
        lastRunAt: -Infinity, gapMs: this.minGapMs, cancel: null, settleDue: false, renderFailures: 0,
        recheck: false,
      };
      this.states.set(sessionId, st);
    }
    if (cause !== 'output') st.gapMs = this.minGapMs;
    if (cause === 'signal') st.recheck = true;
    if (st.inFlight) {
      st.queued = true;
      return;
    }
    if (st.cancel) {
      // A run is already scheduled. Keep it, unless a human just typed and
      // the scheduled run is a backed-off one: bring that one forward.
      if (cause === 'output' || st.settleDue) return;
      st.cancel();
      st.cancel = null;
    }
    this.scheduleRun(sessionId, st, Math.max(0, st.lastRunAt + st.gapMs - this.now()));
  }

  /** Drop a pane's state (answered, gone). Cancels its scheduled run. */
  forget(sessionId: string): void {
    const st = this.states.get(sessionId);
    if (!st) return;
    st.cancel?.();
    this.states.delete(sessionId);
  }

  dispose(): void {
    for (const id of [...this.states.keys()]) this.forget(id);
  }

  /** Test seam: panes with live state. */
  trackedCount(): number {
    return this.states.size;
  }

  private scheduleRun(sessionId: string, st: PaneState, delayMs: number): void {
    st.cancel = this.schedule(() => {
      st.cancel = null;
      this.run(sessionId, st).catch((err: unknown) => {
        // Never an unhandled rejection in the daemon; the pane stays awaiting.
        st.inFlight = false;
        this.deps.log?.('warn', `[awaiting] ${sessionId}: verification failed: ${String(err)}`);
      });
    }, delayMs);
  }

  private async run(sessionId: string, st: PaneState): Promise<void> {
    if (this.states.get(sessionId) !== st) return;
    if (!this.deps.isAwaiting(sessionId) || !this.deps.eligible(sessionId)) {
      this.forget(sessionId);
      return;
    }
    const markBefore = this.deps.outputMark(sessionId);
    if (markBefore === null) {
      this.forget(sessionId);
      return;
    }
    // Nothing new since the frame last verified, and this is not the settle
    // confirmation: the grid would read the same.
    if (st.lastMark !== null && markBefore === st.lastMark && !st.settleDue && !st.recheck) return;
    st.settleDue = false;
    st.recheck = false;

    st.inFlight = true;
    st.lastRunAt = this.now();
    let frame: AwaitingFrame | null = null;
    try {
      frame = await this.deps.render(sessionId);
    } catch {
      frame = null;
    }
    st.inFlight = false;
    if (this.states.get(sessionId) !== st) return;
    if (!this.deps.isAwaiting(sessionId)) {
      this.forget(sessionId);
      return;
    }

    if (!frame) {
      // A failed render proves nothing and records nothing: the same bytes get
      // another look, a bounded number of times.
      st.streak = 0;
      st.renderFailures += 1;
      if (st.renderFailures <= AWAITING_VERIFY_RENDER_RETRIES && !st.cancel) {
        st.settleDue = true;
        st.gapMs = Math.min(st.gapMs * 2, this.maxGapMs);
        this.scheduleRun(sessionId, st, st.gapMs);
      }
      return;
    }
    st.renderFailures = 0;
    st.lastMark = frame.mark;
    const readable = frame.rows.some((row) => row.trim().length > 0);
    const dialog = readable && (
      screenShowsActiveDialog(frame.rows)
      || (this.deps.holdsPrompt?.(sessionId) === true && screenShowsPermissionDialog(frame.rows))
      || (frame.cols !== undefined && frame.cols < AWAITING_NARROW_DIALOG_COLS
        && this.deps.holdsQuestion?.(sessionId) === true)
    );

    if (readable && !dialog) {
      st.streak += 1;
      if (st.streak >= 2) {
        // Nothing may have been drawn since the frame just verified.
        if (this.deps.outputMark(sessionId) !== frame.mark) {
          st.streak = 0;
          st.gapMs = this.minGapMs;
          if (!st.cancel) this.scheduleRun(sessionId, st, this.minGapMs);
          return;
        }
        this.forget(sessionId);
        this.deps.log?.('info', `[awaiting] ${sessionId}: dialog gone from the screen, releasing awaiting`);
        this.deps.clear(sessionId);
        return;
      }
      // Confirm after the settle. Output landing meanwhile is read then.
      st.gapMs = this.minGapMs;
      st.queued = false;
      st.settleDue = true;
      this.scheduleRun(sessionId, st, this.settleMs);
      return;
    }

    st.streak = 0;
    // Dialog still up, or nothing readable: back off until a human types.
    st.gapMs = Math.min(st.gapMs * 2, this.maxGapMs);
    if (st.queued) {
      st.queued = false;
      if (!st.cancel) this.scheduleRun(sessionId, st, Math.max(0, st.lastRunAt + st.gapMs - this.now()));
    }
  }
}

/**
 * `holdsQuestion` for one pane: an AskUserQuestion card (one that carries the
 * question) is pending and nothing says its agent is gone. A question-less card
 * only says "waiting on you" and is expired by the very release it would block.
 * No hook ends the record when the agent is killed, so a process tracker that
 * saw it exit, or a shell that reports its command finished (OSC 133), releases.
 */
export function questionInFlight(input: {
  sessionId: string;
  pending: readonly ApprovalRequest[];
  /** The process tracker's verdict; undefined when it never attributed the agent. */
  agentAlive: boolean | undefined;
  /** OSC 133's verdict on the shell's foreground command; undefined without integration. */
  commandRunning: boolean | undefined;
}): boolean {
  if (input.agentAlive === false || input.commandRunning === false) return false;
  return input.pending.some((r) => r.sessionId === input.sessionId && r.kind === 'awaiting_input' && !isNativeDecision(r)
    && (!!r.question || !!r.form || (r.choices?.length ?? 0) > 0 || (r.options?.length ?? 0) > 0));
}

/** Bytes of the ring's tail a read replays when the whole ring did not parse in time. */
export const AWAITING_RENDER_WINDOW_BYTES = 256 * 1024;

/** The slice of a daemon pane `renderPaneScreen` reads. `ManagedSession` satisfies it. */
export interface RenderablePane {
  meta: { cols?: number; rows?: number };
  ptyProcess: { cols?: number; rows?: number };
  tallLook?: object;
  ringBuffer: Pick<RingBuffer, 'readAllWithGeometry'> & Partial<Pick<RingBuffer,
    'totalBytesWritten' | 'isHibernated' | 'clearGeneration' | 'geometryGeneration'>>;
  bridge: { readonly isMuted: boolean; readonly outputModes?: { preamble(windowStart: number): string } | null };
}

type TextSnapshot = (req: { cols: number; rows: number; scrollback: number; initial: Buffer; geometry?: ReplayGeometry }) =>
  Promise<{ ok: true; rows: Array<{ text: string; wrapped?: boolean }> } | { ok: false; reason?: string }>;

/**
 * The pane's live geometry: the PTY's own size when node-pty reports it (the
 * size the agent is actually drawing at), else the recorded meta size. That is
 * also the size of all output there is while a tall look runs (tallLook.ts).
 */
export function liveGeometry(pane: RenderablePane): { cols: number; rows: number } | null {
  const { cols: ptyCols, rows: ptyRows } = pane.ptyProcess;
  if (!pane.tallLook && typeof ptyCols === 'number' && typeof ptyRows === 'number' && ptyCols > 0 && ptyRows > 0) {
    return { cols: ptyCols, rows: ptyRows };
  }
  const { cols, rows } = pane.meta;
  return typeof cols === 'number' && typeof rows === 'number' && cols > 0 && rows > 0 ? { cols, rows } : null;
}

/**
 * The visible grid rebuilt from only the newest `maxBytes` of the ring, for a
 * caller that reads plain shell output (the shell-prompt watcher): no whole-ring
 * replay. Null when the pane is gone or muted, its geometry is unknown, the
 * parse failed, or the pane was resized meanwhile.
 */
export async function renderPaneTail(
  getPane: () => RenderablePane | undefined,
  snapshot: TextSnapshot,
  maxBytes: number = AWAITING_RENDER_WINDOW_BYTES,
): Promise<string[] | null> {
  const pane = getPane();
  if (!pane || pane.bridge.isMuted) return null;
  const geometry = liveGeometry(pane);
  if (!geometry) return null;
  const tail = readRingTailWithModesAndGeometry(pane.ringBuffer, pane.bridge.outputModes ?? null, maxBytes);
  const outcome = await snapshot({ ...geometry, scrollback: 0, initial: tail.replay, geometry: tail.geometry });
  if (!outcome.ok || getPane() !== pane) return null;
  const after = liveGeometry(pane);
  if (!after || after.cols !== geometry.cols || after.rows !== geometry.rows) return null;
  return outcome.rows.map((r) => r.text);
}

/**
 * Read a pane's visible grid for the verifier. Null — "unreadable", which keeps
 * the pane awaiting — when the pane is gone or muted, its geometry is unknown,
 * the parse failed, or the pane was resized while the render waited in the
 * snapshot queue (the frame then describes a grid the pane no longer has).
 * `tail: false`: a whole ring that does not parse in time is null too, not
 * read from its tail.
 * `reuse`, for a caller passing the same `snapshot` every time: readers poll
 * this (every keystroke at a prompt, every 100 ms while an answer lands), so
 * a frame read from the whole ring is reused while the ring's bytes, resize
 * history and pane size have not moved (screenReadCache), and the ring is then neither
 * copied nor parsed again. A frame read from the tail is not reused, since a
 * later read may parse the whole ring in time.
 */
export async function renderPaneScreen(
  getPane: () => RenderablePane | undefined,
  snapshot: TextSnapshot,
  opts: { tail?: boolean; reuse?: boolean } = {},
): Promise<AwaitingFrame | null> {
  const pane = getPane();
  if (!pane || pane.bridge.isMuted) return null;
  const geometry = liveGeometry(pane);
  if (!geometry) return null;
  // Neither a clear nor a resize away and back advances the byte count.
  // Both can remove rows, including while a previous parse is in flight.
  const ring = pane.ringBuffer;
  const { totalBytesWritten: written, clearGeneration, geometryGeneration } = ring;
  const fence = `${written}:${geometry.cols}x${geometry.rows}:${identityTag(pane.bridge.outputModes)}:${clearGeneration}:${geometryGeneration}`;
  const render = () => renderFrame(getPane, pane, geometry, snapshot, opts);
  const read = !opts.reuse || typeof written !== 'number' ? await render() : await fencedRead(
    pane, `pane:${snapshotId(snapshot)}:${opts.tail === false ? 'whole' : 'tail'}`, fence,
    render, (r) => (r.frame && r.whole && r.frame.mark === written ? fence : null));
  if (ring.clearGeneration !== clearGeneration || ring.geometryGeneration !== geometryGeneration) return null;
  return read.frame;
}

/** A ring a live screen can follow (RingBuffer; a test's stand-in may lack it). */
function liveRing(ring: RenderablePane['ringBuffer']): LiveRing | null {
  const r = ring as Partial<LiveRing> & { isHibernated?: boolean };
  return typeof r.readTail === 'function' && typeof r.totalBytesWritten === 'number' && typeof r.clearGeneration === 'number'
    && typeof r.geometryGeneration === 'number' && typeof r.lastWakeAt === 'number' && r.isHibernated !== true
    ? r as LiveRing : null;
}

/** renderFrame from the pane's live screen; null to read the replay. */
async function renderLiveFrame(
  getPane: () => RenderablePane | undefined,
  pane: RenderablePane,
  geometry: { cols: number; rows: number },
): Promise<{ frame: AwaitingFrame | null; whole: boolean } | null> {
  const ring = liveRing(pane.ringBuffer);
  if (!ring) return null;
  const outputModes = pane.bridge.outputModes ?? null;
  const out: LiveAnswer | null = await readLiveScreen(pane, ring, 'pane', {
    cols: geometry.cols,
    rows: geometry.rows,
    undimmed: false,
    modes: identityTag(outputModes),
    // The replay renderFrame parses below, taken on the snapshot queue's turn.
    seed: () => {
      const whole = readRingWithModesAndGeometry(pane.ringBuffer, outputModes);
      // A ring that failed to wake read only its pending bytes: no screen to
      // keep, and the replay below answers it as not whole.
      if (pane.ringBuffer.isHibernated === true) return null;
      const read = withUnknownCells(whole, geometry);
      return { replay: read.replay, geometry: read.geometry, writtenAt: whole.writtenAt, marked: read.marked };
    },
  });
  if (!out) return null;
  if (getPane() !== pane) return { frame: null, whole: false };
  const after = liveGeometry(pane);
  if (!after || after.cols !== geometry.cols || after.rows !== geometry.rows) return { frame: null, whole: false };
  // As renderFrame's wokeFully: a ring asleep again by now is not cached as whole.
  const whole = pane.ringBuffer.isHibernated !== true;
  const texts = out.rows.map((r) => r.text);
  const wrapped = out.rows.some((r) => r.wrapped !== undefined) ? { wrapped: out.rows.map((r) => r.wrapped === true) } : {};
  if (!out.marked || !texts.some((t) => t.includes(UNKNOWN_CELL))) return { frame: { rows: texts, mark: out.mark, cols: geometry.cols, ...wrapped }, whole };
  const rows = texts.map((t) => t.split(UNKNOWN_CELL).join(' ').replace(/ +$/, ''));
  return { frame: { rows, mark: out.mark, cols: geometry.cols, unknown: texts, ...wrapped }, whole };
}

const snapshotIds = new WeakMap<TextSnapshot, number>();
let nextSnapshotId = 0;
function snapshotId(snapshot: TextSnapshot): number {
  let id = snapshotIds.get(snapshot);
  if (id === undefined) snapshotIds.set(snapshot, (id = ++nextSnapshotId));
  return id;
}

async function renderFrame(
  getPane: () => RenderablePane | undefined,
  pane: RenderablePane,
  geometry: { cols: number; rows: number },
  snapshot: TextSnapshot,
  opts: { tail?: boolean },
): Promise<{ frame: AwaitingFrame | null; whole: boolean }> {
  // The pane's live screen when it has one, or one seeded from this same
  // replay (liveScreen.ts); the replay below when the native path can't. A
  // live screen answers what the text snapshot does, so only for that one: a
  // caller's own snapshot is used as given.
  const live = snapshot === generateTextSnapshot ? await renderLiveFrame(getPane, pane, geometry) : null;
  if (live) return live;
  // The mark is taken at the same instant the ring is read. The whole ring is
  // replayed, each stretch at the size it was written at: Claude Code's
  // fullscreen renderer repaints by cell diff and skips a cell that already
  // holds the right character, so a replay of only the newest bytes leaves
  // such a cell blank (a picker's hint read `Esc to  ancel`, and a picker that
  // was up was refused as gone). Only when the whole ring does not parse in
  // time is the newest stretch read instead.
  const outputModes = pane.bridge.outputModes ?? null;
  // A ring that dropped its oldest bytes cannot show a cell they last wrote:
  // such a cell reads as unknown (withUnknownCells), not as a blank.
  const whole = readRingWithModesAndGeometry(pane.ringBuffer, outputModes);
  const mark = whole.writtenAt;
  // A ring that failed to wake read only its pending bytes: not a whole read.
  const wokeFully = pane.ringBuffer.isHibernated !== true;
  let read = withUnknownCells(whole, geometry);
  let askedAt = performance.now();
  let outcome = await snapshot({ ...geometry, scrollback: 0, initial: read.replay, geometry: read.geometry });
  noteScreenParse('pane', performance.now() - askedAt, read.replay.length);
  let fromWhole = wokeFully;
  if (!outcome.ok && outcome.reason === 'budget' && opts.tail !== false) {
    fromWhole = false;
    const tail = readRingTailWithModesAndGeometry(pane.ringBuffer, outputModes, AWAITING_RENDER_WINDOW_BYTES);
    if (tail.writtenAt !== mark) return { frame: null, whole: false };
    read = withUnknownCells(tail, geometry);
    askedAt = performance.now();
    outcome = await snapshot({ ...geometry, scrollback: 0, initial: read.replay, geometry: read.geometry });
    noteScreenParse('pane', performance.now() - askedAt, read.replay.length);
  }
  if (!outcome.ok) return { frame: null, whole: false };
  if (getPane() !== pane) return { frame: null, whole: false };
  const after = liveGeometry(pane);
  if (!after || after.cols !== geometry.cols || after.rows !== geometry.rows) return { frame: null, whole: false };
  const texts = outcome.rows.map((r) => r.text);
  const wrapped = outcome.rows.some((r) => r.wrapped !== undefined) ? { wrapped: outcome.rows.map((r) => r.wrapped === true) } : {};
  if (!read.marked || !texts.some((t) => t.includes(UNKNOWN_CELL))) return { frame: { rows: texts, mark, cols: geometry.cols, ...wrapped }, whole: fromWhole };
  // Every other reader sees what it saw before: an unknown cell as a blank.
  const rows = texts.map((t) => t.split(UNKNOWN_CELL).join(' ').replace(/ +$/, ''));
  return { frame: { rows, mark, cols: geometry.cols, unknown: texts, ...wrapped }, whole: fromWhole };
}
