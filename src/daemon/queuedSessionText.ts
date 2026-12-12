import type { RingBuffer } from './RingBuffer';
import type { OutputModeTracker } from './util/outputModeTracker';
import { enqueueSnapshotJob, generateTextSnapshotUnqueued, type TextSnapshotOutcome } from './HeadlessSnapshot';
import { snapshotRingTextUnqueued } from './nativeRingSnapshot';
import { UNKNOWN_CELL } from './sessionTextReplay';
import { screenReplay } from './screenCheckpoint';
import { chatScreenRowsOf, type ChatScreenRows } from './transcript/deliverChatPrompt';
import { fencedRead, identityTag, noteScreenParse } from './screenReadCache';
import { guardedTailRead, type TailInputs, type TailOutcome, type TailSite } from './guardedTailRead';
import { readLiveScreen, type LiveRing } from './liveScreen';

/** What a queued text read needs of a session (a ManagedSession). */
export interface TextReadSession {
  meta: { cols: number; rows: number };
  ringBuffer: RingBuffer;
  bridge: { readonly outputModes: Pick<OutputModeTracker, 'preamble' | 'altScreen'> | null };
}

/** The session manager's lookup (DaemonSessionManager.getSession). */
export interface TextReadSessions {
  getSession(id: string): TextReadSession | undefined;
}

// One token per session object. A session id is not an identity: a supervised
// restart re-creates a dead pane under the same id (removeTombstone), and so
// does any create that reuses a closed pane's id.
const sessionTokens = new WeakMap<TextReadSession, number>();
let nextSessionToken = 0;

function sessionToken(session: TextReadSession): number {
  let token = sessionTokens.get(session);
  if (token === undefined) {
    token = ++nextSessionToken;
    sessionTokens.set(session, token);
  }
  return token;
}

/**
 * Run `read` on the session `sessionId` names NOW, in the shared
 * concurrency-1 snapshot queue. The session is pinned at the call, the way the
 * phone's scrollback search pins its pane: if it closed, or another session
 * took its id, while the job waited, the read answers null (what a closed
 * pane reads as) instead of the other session's screen. The coalesce key
 * carries the session's token, so a read joins only a waiting read of the
 * same session, never one of an earlier session under the same id.
 * With `reuse`, a read whose ring bytes and size have not moved since the
 * session's last answer of the same kind gets that answer without queueing
 * (screenReadCache).
 */
function queuedSessionRead<T extends TextSnapshotOutcome>(
  sessions: TextReadSessions,
  sessionId: string,
  kind: string,
  read: (session: TextReadSession) => Promise<T>,
  reuse = true,
  live?: (session: TextReadSession) => Promise<{ outcome: T; fence: string } | null>,
  display = false,
): Promise<T | null> {
  const pinned = sessions.getSession(sessionId);
  // Already gone: the answer the job would give at its turn, without the wait.
  if (!pinned) return Promise.resolve(null);
  let readAt: string | null = null;
  // When readAt's bytes were counted: a held read measures the output rate from here.
  let readAtTime = 0;
  const queued = () => {
    const askedAt = performance.now();
    return enqueueSnapshotJob(async () => {
      if (sessions.getSession(sessionId) !== pinned) return null;
      // `read` copies the ring before its first await, so this names exactly
      // the bytes and size the answer describes.
      readAt = readFence(pinned);
      readAtTime = performance.now();
      const answer = read(pinned);
      // A ring that failed to wake read only its pending bytes: answer, but
      // don't keep it, or it would stand once the stored history reads again.
      if (pinned.ringBuffer.isHibernated) readAt = null;
      const outcome = await answer;
      noteScreenParse(kind, performance.now() - askedAt, outcome.ok ? outcome.bytesIn : 0);
      return outcome;
    }, `${kind}:${sessionId}#${sessionToken(pinned)}`);
  };
  // The live screen first, off the queue (a seed queues its own parse).
  const attempt = !live ? queued : async (): Promise<T | null> => {
    const answer = await live(pinned);
    if (!answer) return queued();
    if (sessions.getSession(sessionId) !== pinned) return null;
    readAt = answer.fence;
    readAtTime = performance.now();
    return answer.outcome;
  };
  if (!reuse) return attempt();
  return fencedRead(pinned, kind, readFence(pinned), attempt, (outcome) => (outcome?.ok && readAt !== null ? { fence: readAt, at: readAtTime } : null),
    display ? (keptFence, keptAt) => holdWhileFlooding(pinned, keptFence, keptAt, performance.now()) : undefined);
}

/** Output quiet this long is a pause: the next display read parses again. */
export const FLOOD_PAUSE_MS = 250;
/** The longest a display read answers a kept read while its pane floods. */
export const FLOOD_REFRESH_MS = 5_000;
/** Output at least this fast since the kept read is a flood (an agent's token stream is a few KiB/s). */
export const FLOOD_BYTES_PER_SECOND = 256 * 1024;
/** And at least this much of it, twice the tail window: less than that is cheap to read again. */
export const FLOOD_MIN_BYTES = 512 * 1024;

/**
 * A display read (Fleet's preview, a terminal read, StallWatch's estimate)
 * answers the session's previous read of its kind instead of parsing again
 * while the pane floods: output is still arriving, at FLOOD_BYTES_PER_SECOND
 * or more and FLOOD_MIN_BYTES at least since that read's bytes were counted
 * (`keptAt`), so a parse would replay the ring (8 MiB by
 * default) for an answer already stale when it lands. Under a steady flood
 * this was a whole-ring parse per poll. It holds only at the size and modes
 * and screen the kept read was taken at, and for FLOOD_REFRESH_MS at most, so a long
 * flood still refreshes. The first read after FLOOD_PAUSE_MS of quiet parses
 * again. Never for a gate: those readers pass no `display`.
 */
export function holdWhileFlooding(session: TextReadSession, keptFence: string, keptAt: number, now: number): boolean {
  const ring = session.ringBuffer;
  const cut = keptFence.indexOf(':');
  const written = ring.totalBytesWritten - Number(keptFence.slice(0, cut));
  const fence = readFence(session);
  return cut > 0 && written > 0
    && fence.slice(fence.indexOf(':')) === keptFence.slice(cut)
    && now - keptAt < FLOOD_REFRESH_MS
    && now - ring.lastWriteAt < FLOOD_PAUSE_MS
    && written >= Math.max(FLOOD_MIN_BYTES, FLOOD_BYTES_PER_SECOND * (now - keptAt) / 1000);
}

/** The deepest text read kept for reuse: deeper ones are rare and large. */
const REUSE_MAX_SCROLLBACK = 2000;

function readFence(session: TextReadSession): string {
  return `${session.ringBuffer.totalBytesWritten}${fenceTail(session)}`;
}

/** These reads parse at the current size only. A clear restarts the history
 *  without advancing the byte count, even while a display read is held. */
function fenceTail(session: TextReadSession): string {
  const { meta, bridge, ringBuffer } = session;
  return `:${meta.cols ?? 80}x${meta.rows ?? 24}:${identityTag(bridge.outputModes)}:${bridge.outputModes?.altScreen ? 'alt' : 'main'}:${ringBuffer.clearGeneration}`;
}

/**
 * A plain-text parse of a session's ring on the shared concurrency-1 snapshot
 * queue. The ring is copied only when the job's turn comes, so a job waiting
 * behind attach snapshots pins no ring copy. A read of the same session and
 * depth still waiting joins the queued one (enqueueSnapshotJob's coalesceKey).
 */
export function queuedTextSnapshot(sessions: TextReadSessions, sessionId: string, scrollback: number): Promise<TextSnapshotOutcome | null> {
  return queuedSessionRead(sessions, sessionId, `text:${scrollback}`, (managed) =>
    snapshotRingTextUnqueued(managed.ringBuffer, managed.bridge.outputModes, {
      // Dims backstop parity with the attach flush (?? 80 / ?? 24): a recovered
      // session may not have real dims yet, and a 0-wide headless terminal would
      // fail soft instead of reading.
      cols: managed.meta.cols ?? 80,
      rows: managed.meta.rows ?? 24,
      scrollback,
    }), scrollback <= REUSE_MAX_SCROLLBACK);
}

/**
 * The visible grid of a pane (no scrollback), for the approval check, the chat
 * bridge and automation. Read in the slot like queuedTextSnapshot, so the
 * pollers that call this many times while the queue is busy share one parse
 * per pane instead of each queueing a whole-ring parse of its own.
 */
export function queuedScreenText(
  sessions: TextReadSessions,
  sessionId: string,
  undimmed = false,
  opts: { keepUnknown?: boolean } = {},
): Promise<TextSnapshotOutcome | null> {
  const kind = `screen:${undimmed ? 'undimmed' : 'plain'}${opts.keepUnknown ? ':unknown' : ''}`;
  return queuedSessionRead(sessions, sessionId, kind, async (managed) => {
    const size = { cols: managed.meta.cols ?? 80, rows: managed.meta.rows ?? 24 };
    // From the ring's screen checkpoint when it has one (screenCheckpoint.ts).
    // Parsed at the current size (no recorded geometry), so an unknown fill is drawn at that size too.
    const read = screenReplay(managed.ringBuffer, managed.bridge.outputModes, size, { markUnknown: opts.keepUnknown, geometry: false });
    const outcome = await generateTextSnapshotUnqueued({ ...size, scrollback: 0, initial: read.replay, ...(undimmed ? { undimmed: true } : {}) });
    if (!outcome.ok || !read.marked || opts.keepUnknown) return outcome;
    // Every other reader sees an unknown cell as it always did: a blank (trailing
    // spaces trimmed, a no-break space kept: Claude's prompt is `❯\u00a0`).
    const blank = (text: string): string => (text.includes(UNKNOWN_CELL) ? text.split(UNKNOWN_CELL).join(' ').replace(/ +$/, '') : text);
    return { ...outcome, rows: outcome.rows.map((row) => ({ ...row, text: blank(row.text), ...(row.undimmed !== undefined ? { undimmed: blank(row.undimmed) } : {}) })) };
  }, true, (managed) => liveScreenText(managed, undimmed, opts.keepUnknown === true));
}

/** A ring a live screen can follow (RingBuffer; a test's stand-in may lack it). */
function liveRing(ring: TextReadSession['ringBuffer']): LiveRing | null {
  const r = ring as Partial<LiveRing> & { isHibernated?: boolean };
  return typeof r.readTail === 'function' && typeof r.totalBytesWritten === 'number' && typeof r.clearGeneration === 'number'
    && typeof r.geometryGeneration === 'number' && typeof r.lastWakeAt === 'number' && r.isHibernated !== true
    ? r as LiveRing : null;
}

/**
 * queuedScreenText's answer from the session's live screen (liveScreen.ts),
 * seeded from the same replay with the unknown-cell fill. A reader that keeps
 * no unknown cells reads the replay unless the screen has no fill (a ring that
 * never dropped bytes), where both replays are the same bytes.
 */
async function liveScreenText(managed: TextReadSession, undimmed: boolean, keepUnknown: boolean): Promise<{ outcome: TextSnapshotOutcome; fence: string } | null> {
  const ring = liveRing(managed.ringBuffer);
  if (!ring) return null;
  const size = { cols: managed.meta.cols ?? 80, rows: managed.meta.rows ?? 24 };
  const modes = identityTag(managed.bridge.outputModes);
  const tail = fenceTail(managed);
  const out = await readLiveScreen(managed, ring, 'screen', {
    ...size,
    undimmed,
    modes,
    unmarkedOnly: !keepUnknown,
    seed: () => {
      const read = screenReplay(managed.ringBuffer, managed.bridge.outputModes, size, { markUnknown: true, geometry: false });
      return { replay: read.replay, geometry: undefined, writtenAt: read.writtenAt, marked: read.marked };
    },
  });
  if (!out) return null;
  // Read at the size, modes and screen of the call; the pane may have moved on
  // while the read waited for its turn (the slot, the snapshot queue), and the
  // replay parses at the ones in force when it runs: read that instead.
  if (fenceTail(managed) !== tail) return null;
  const outcome: TextSnapshotOutcome = { ok: true, rows: out.rows, bufferType: out.bufferType, rowsBelowCursor: out.rowsBelowCursor, bytesIn: out.bytesIn, durationMs: out.durationMs };
  return { outcome, fence: `${out.mark}${tail}` };
}

/**
 * The visible grid for a reader that decides from the agent's composer (is it
 * empty, does it hold a draft): undimmed, with the cells the read could not
 * see marked (ChatScreenRows' `unknown`), which the composer checks treat as
 * not empty. Null when the pane cannot be read.
 */
export async function queuedComposerRows(sessions: TextReadSessions, sessionId: string): Promise<{ rows: ChatScreenRows; rowsBelowCursor: number } | null> {
  const outcome = await queuedScreenText(sessions, sessionId, true, { keepUnknown: true });
  return outcome?.ok ? { rows: chatScreenRowsOf(outcome.rows), rowsBelowCursor: outcome.rowsBelowCursor } : null;
}

/**
 * queuedTextSnapshot from the ring's newest bytes when that gives the same
 * rows (guardedTailRead.ts), else from the whole ring: the newest 256 KiB, or
 * as far back as fills `scrollback` rows of history. For display and search
 * (the Fleet preview, daemon.readSessionText), never for a safety gate: its
 * own kind, so its answers are never reused by, or joined to, a whole-ring read.
 */
export function queuedTextTail(sessions: TextReadSessions, sessionId: string, scrollback: number, site: TailSite): Promise<TailOutcome | null> {
  // The site is in the kind: a read never joins or reuses another site's job, so each site's counters and miss runs see all its reads.
  return queuedSessionRead(sessions, sessionId, `text-tail:${site}:${scrollback}`, (managed) => {
    const request = { cols: managed.meta.cols ?? 80, rows: managed.meta.rows ?? 24, scrollback };
    return guardedTailRead(managed, { site, variant: `scrollback:${scrollback}`, historyRows: scrollback, parse: (initial) => generateTextSnapshotUnqueued({ ...request, initial }) });
  }, scrollback <= REUSE_MAX_SCROLLBACK, undefined, true);
}

/**
 * queuedScreenText (plain) from the ring's newest 256 KiB when that gives the
 * same rows, else from the whole ring. For estimates only (StallWatch), never
 * for a safety gate: its own kind, as queuedTextTail. `inputs` are the site's
 * decisions over the rows, which the real-data check compares by count.
 */
export function queuedScreenTail(sessions: TextReadSessions, sessionId: string, site: TailSite, inputs?: TailInputs): Promise<TailOutcome | null> {
  return queuedSessionRead(sessions, sessionId, 'screen-tail:plain', (managed) => {
    const request = { cols: managed.meta.cols ?? 80, rows: managed.meta.rows ?? 24, scrollback: 0 };
    return guardedTailRead(managed, { site, variant: 'screen', inputs, parse: (initial) => generateTextSnapshotUnqueued({ ...request, initial }) });
  }, true, undefined, true);
}
