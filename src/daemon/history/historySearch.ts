/**
 * `daemon.history.search` — the host search (web/hostSearch.ts) over the
 * panes of one workspace, for the MCP tool `wmux_search_history`.
 *
 * Main decides which panes are the caller's workspace and sends their ids:
 * `live` (the workspace's panes now) and `closed` (panes main saw leave that
 * workspace without reappearing anywhere). A live id is searched in any state.
 * A closed id is searched while its session is a dead-session tombstone, or,
 * once its session was destroyed, through the record this daemon kept of it
 * (destroyedSessions.ts). Every other pane and record is out of scope, as is
 * run history of panes outside that set.
 *
 * Two modes. A search returns bounded snippets; a turn hit carries a `ref`,
 * signed with a daemon-level key and bound to the workspace, the pane (id and
 * creation time) and the turn's place, that reads the whole turn back. A ref
 * from another workspace, another pane under a reused id, another key or past
 * its lifetime is refused.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import type { ManagedSession } from '../DaemonSessionManager';
import { truncateUtf8, utf8Bytes } from '../../shared/chatv2/limits';
import type { TurnEvent } from '../../shared/transcript/turnEvents';
import {
  HISTORY_CWD_CHARS,
  HISTORY_DEFAULT_LIMIT,
  HISTORY_MAX_CLOSED_PANES,
  HISTORY_MAX_LIMIT,
  HISTORY_MAX_LIVE_PANES,
  HISTORY_REF_MAX_CHARS,
  HISTORY_REF_TTL_MS,
  HISTORY_RESULT_BYTES,
  HISTORY_SCOPES,
  HISTORY_TITLE_CHARS,
  HISTORY_TURN_BYTES,
  historyError,
  type HistoryAnswer,
  type HistoryHit,
  type HistoryScope,
  type HistoryTurnMessage,
} from '../../shared/historySearch';
import {
  createSearchCursorCodec,
  MAX_QUERY_UNITS,
  MIN_QUERY_UNITS,
  runSearch,
  SEARCH_LIMITS,
  type HistoryEntry,
  type SearchAdmission,
  type SearchLimits,
  type SearchPane,
  type SearchScope,
  type SearchSlots,
  type TurnPage,
  type TurnSource,
  yieldToLoop,
  beforeDeadline,
} from '../web/hostSearch';
import { listReadableSearchPanes, type TurnWindow } from '../web/hostSearchSources';
import { TAIL_BYTES } from '../transcript/readTail';
import { destroyedSearchPane, type DestroyedSession } from './destroyedSessions';

// --- the ref ----------------------------------------------------------------

export interface HistoryRef {
  v: 1;
  /** Workspace id. */
  w: string;
  /** Session (pane) id. */
  s: string;
  /** The pane's creation time, so a reused id on a new pane does not match. */
  c: number;
  /** Turn event id. */
  e: string;
  /** The event's line end in its transcript; -1 for a page the reader holds whole. */
  p: number;
  /** Issued at, epoch ms. */
  iat: number;
}

export interface HistoryRefCodec {
  encode(ref: Omit<HistoryRef, 'v' | 'iat'>): string;
  /** The ref, or null when it is malformed, signed with another key or expired. */
  decode(raw: string): HistoryRef | null;
}

const REF_PREFIX = 'h1.';

/** The key is derived from `secret` under its own label, so it signs nothing else. */
export function createHistoryRefCodec(secret: Buffer, now: () => number = Date.now): HistoryRefCodec {
  const key = crypto.createHmac('sha256', secret).update('history-ref/v1').digest();
  const mac = (payload: string) => crypto.createHmac('sha256', key).update(payload).digest();
  return {
    encode(ref) {
      const payload = Buffer.from(JSON.stringify({ v: 1, ...ref, iat: now() })).toString('base64url');
      return `${REF_PREFIX}${payload}.${mac(payload).toString('base64url')}`;
    },
    decode(raw) {
      if (typeof raw !== 'string' || raw.length > HISTORY_REF_MAX_CHARS || !raw.startsWith(REF_PREFIX)) return null;
      const [payload, signature, extra] = raw.slice(REF_PREFIX.length).split('.');
      if (!payload || !signature || extra !== undefined) return null;
      const given = Buffer.from(signature, 'base64url');
      const expected = mac(payload);
      if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
      let parsed: unknown;
      try { parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
      const r = parsed as Partial<HistoryRef> | null;
      if (!r || r.v !== 1 || typeof r.w !== 'string' || typeof r.s !== 'string' || typeof r.e !== 'string'
        || typeof r.c !== 'number' || typeof r.p !== 'number' || typeof r.iat !== 'number') return null;
      const age = now() - r.iat;
      if (age < -60_000 || age > HISTORY_REF_TTL_MS) return null;
      return r as HistoryRef;
    },
  };
}

// --- scope ------------------------------------------------------------------

export interface HistoryScopeIds {
  workspaceId: string;
  live: ReadonlySet<string>;
  closed: ReadonlySet<string>;
}

const isLive = (managed: ManagedSession) => managed.meta.state === 'attached' || managed.meta.state === 'detached';

/** Code-point-safe cut to `max` UTF-16 units. */
function clampChars(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const unit = text.charCodeAt(end - 1);
  if (unit >= 0xd800 && unit <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/**
 * The panes in scope, as the search sees them. The workspace fields from a
 * pane's spawn env are dropped: they name the workspace it started in, which
 * is not always the one it belongs to now, and every pane here is the
 * caller's own workspace anyway.
 *
 * A closed id whose session is gone is looked up in the destroyed-session
 * record; an id the session manager still holds never is (a live or restored
 * session under that id is another pane).
 */
export function scopedSearchPanes(
  sessions: Iterable<ManagedSession>,
  scope: HistoryScopeIds,
  destroyed?: DestroyedReader,
): { panes: SearchPane[]; destroyedIds: Set<string>; historyIds: Set<string> } {
  const picked: ManagedSession[] = [];
  const held = new Set<string>();
  for (const managed of sessions) {
    const id = managed.meta.id;
    held.add(id);
    if (scope.live.has(id) || (scope.closed.has(id) && !isLive(managed))) picked.push(managed);
  }
  const panes = listReadableSearchPanes(picked).map((pane) => {
    const rest: SearchPane = { ...pane };
    delete rest.workspaceId;
    delete rest.workspace;
    return rest;
  });
  const destroyedIds = new Set<string>();
  if (destroyed) {
    for (const id of scope.closed) {
      if (held.has(id)) continue;
      const entry = destroyed.get(id);
      if (!entry) continue;
      destroyedIds.add(id);
      panes.push(destroyedSearchPane(entry));
    }
  }
  for (const pane of panes) if (pane.cwd) pane.cwd = clampChars(pane.cwd, HISTORY_CWD_CHARS);
  // Run history: the panes above, and every closed id no session holds now,
  // with or without a transcript record.
  const historyIds = new Set(panes.map((p) => p.sessionId));
  for (const id of scope.closed) if (!held.has(id)) historyIds.add(id);
  return { panes, destroyedIds, historyIds };
}

// --- the handler ------------------------------------------------------------

export interface DestroyedReader {
  get(sessionId: string, createdAt?: number): DestroyedSession | undefined;
  /** Every record still kept. */
  entries(): Iterable<DestroyedSession>;
}

/** What the shared-transcript rule needs of a binding. */
export interface TranscriptBindingFact { transcriptPath?: string; ts: number }

/** Two spellings of one transcript path compare equal (case-folded where the file system folds). */
function transcriptKey(file: string): string {
  const normal = path.normalize(file);
  return process.platform === 'darwin' || process.platform === 'win32' ? normal.toLowerCase() : normal;
}

/**
 * The panes in scope whose transcript a session outside the scope bound at
 * the same time or later: the same agent conversation, resumed in a pane of
 * another workspace (or one no workspace claims now), writes on into the
 * file. Such a pane is not read at all, so nothing written there can reach
 * this workspace. Live and held sessions and kept closed-pane records count.
 */
export function sharedTranscriptPanes(
  panes: readonly SearchPane[],
  bindingOf: (sessionId: string) => TranscriptBindingFact | undefined,
  outside: Iterable<[string, TranscriptBindingFact | undefined]>,
): Set<string> {
  const latest = new Map<string, number>();
  for (const [, binding] of outside) {
    if (!binding?.transcriptPath) continue;
    const key = transcriptKey(binding.transcriptPath);
    latest.set(key, Math.max(latest.get(key) ?? -Infinity, binding.ts));
  }
  const shared = new Set<string>();
  for (const pane of panes) {
    const binding = bindingOf(pane.sessionId);
    if (!binding?.transcriptPath) continue;
    const other = latest.get(transcriptKey(binding.transcriptPath));
    if (other !== undefined && other >= binding.ts) shared.add(pane.sessionId);
  }
  return shared;
}

export interface HistorySearchDeps {
  sessions: () => Iterable<ManagedSession>;
  /** The reader `/turns` would pick for a pane (resolveTurnSource). */
  turns: (sessionId: string, window?: TurnWindow) => Promise<TurnSource>;
  /** Panes closed while this daemon ran (destroyedSessions.ts). */
  destroyed?: DestroyedReader;
  /** The transcript binding a held session's reader uses now, live agent or not. */
  bindingOf?: (sessionId: string) => TranscriptBindingFact | undefined;
  /**
   * The transcript reader for a destroyed pane's record, with the same bounds
   * as `turns`, never past the transcript's size when the pane closed.
   */
  destroyedTurns?: (sessionId: string, window?: TurnWindow, createdAt?: number) => Promise<TurnSource>;
  history?: () => HistoryEntry[];
  slots: SearchSlots;
  admission: SearchAdmission;
  refs: HistoryRefCodec;
  now: () => number;
  limits?: SearchLimits;
}

const SCOPES: Record<HistoryScope, SearchScope[]> = { turns: ['turns'], sessions: ['sessions'], all: ['turns', 'sessions'] };
/** Room for the answer's own fields around the results. */
const ENVELOPE_BYTES = 512;
// eslint-disable-next-line no-control-regex
const CODE_MARKER = /\u0000code:\d+\u0000/g;
// eslint-disable-next-line no-control-regex
const CONTROLS_BUT_LINES = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

function strings(value: unknown, max: number): Set<string> | null {
  if (!Array.isArray(value) || value.length > max) return null;
  const out = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0 || item.length > 128) return null;
    out.add(item);
  }
  return out;
}

/** What a full turn shows of one event: what was said, with its line breaks. */
function saidText(event: TurnEvent): HistoryTurnMessage | null {
  const at = typeof event.ts === 'number' ? { at: event.ts } : {};
  if (event.kind === 'user_text') return { role: 'user', ...at, text: event.text.replace(CONTROLS_BUT_LINES, ' ') };
  if (event.kind === 'assistant_text' && !event.thinking) {
    return { role: 'assistant', ...at, text: event.text.replace(CODE_MARKER, '').replace(CONTROLS_BUT_LINES, ' ') };
  }
  return null;
}

/** UTF-8 bytes of `text` once JSON-escaped, without the quotes. */
function escapedBytes(text: string): number {
  return utf8Bytes(JSON.stringify(text)) - 2;
}

/** The longest prefix of `text` whose escaped size fits `budget`, never splitting a code point. */
function fitEscaped(text: string, budget: number): string {
  let cut = truncateUtf8(text, budget);
  for (let size = escapedBytes(cut); size > budget && cut; size = escapedBytes(cut)) {
    cut = truncateUtf8(cut, Math.max(0, Math.floor((utf8Bytes(cut) * budget) / size) - 1));
  }
  return cut;
}

export function createHistorySearch(deps: HistorySearchDeps) {
  const limits = deps.limits ?? SEARCH_LIMITS;
  // runSearch needs a cursor codec; this answer never pages, so its cursors are dropped.
  const pageCodec = createSearchCursorCodec(crypto.randomBytes(32));

  /** Runs `work` inside the shared slots and the workspace's admission. */
  async function admitted(workspaceId: string, work: () => Promise<HistoryAnswer>): Promise<HistoryAnswer> {
    if (deps.slots.inFlight >= deps.slots.max) return historyError('BUSY', 'too many searches are running; retry shortly', 1);
    const caller = `workspace:${workspaceId}`;
    const admit = deps.admission.admit(caller);
    if (!admit.ok) return historyError('BUSY', 'searching too often; retry shortly', admit.retryAfterSec);
    if (!deps.slots.take()) {
      deps.admission.release(caller);
      return historyError('BUSY', 'too many searches are running; retry shortly', 1);
    }
    try {
      return await work();
    } finally {
      deps.slots.release();
      deps.admission.release(caller);
    }
  }

  /** The reader for one pane in scope: a destroyed pane's record, or its live session. */
  function readerFor(panes: readonly SearchPane[], destroyedIds: ReadonlySet<string>): (id: string, window?: TurnWindow) => Promise<TurnSource> {
    const createdAt = new Map(panes.map((p) => [p.sessionId, p.createdAt]));
    return (id, window) => {
      if (!destroyedIds.has(id)) return deps.turns(id, window);
      // A record is read only for the pane it was taken from.
      return deps.destroyedTurns ? deps.destroyedTurns(id, window, createdAt.get(id)) : Promise.resolve({ kind: 'skip', reason: 'unavailable' });
    };
  }

  async function search(scope: HistoryScopeIds, panes: SearchPane[], destroyedIds: ReadonlySet<string>, historyIds: ReadonlySet<string>, query: string, limit: number, which: HistoryScope, sharedCount = 0): Promise<HistoryAnswer> {
    const turns = readerFor(panes, destroyedIds);
    const createdAt = new Map(panes.map((p) => [p.sessionId, p.createdAt]));
    const history = deps.history;
    const response = await runSearch({ query, scopes: SCOPES[which], limit, cursor: null }, null, {
      panes,
      scrollbackPanes: [],
      allowTranscript: true,
      ...(history ? { history: () => history().filter((entry) => historyIds.has(entry.sessionId)) } : {}),
      // The hit's place is its line end: the ref keeps it to find the turn again.
      turns: async (id) => {
        const source = await turns(id);
        return source.kind === 'file' ? { ...source, cursorFor: (lineEnd: number) => String(lineEnd) } : source;
      },
      now: deps.now,
      limits,
    }, pageCodec);
    const results: HistoryHit[] = [];
    let bytes = ENVELOPE_BYTES;
    let cut = false;
    for (const result of response.results) {
      if (result.kind === 'scrollback') continue;
      const pane = panes.find((p) => p.sessionId === result.sessionId);
      const pos = result.turnCursor !== undefined ? Number(result.turnCursor) : -1;
      // A ref longer than a ref may be (an unusually long event id) would only be refused.
      const ref = result.kind === 'turn' && result.turnEventId !== undefined
        ? deps.refs.encode({
          w: scope.workspaceId, s: result.sessionId, c: createdAt.get(result.sessionId) ?? 0,
          e: result.turnEventId, p: Number.isFinite(pos) ? pos : -1,
        })
        : undefined;
      const hit: HistoryHit = {
        kind: result.kind,
        ...(ref !== undefined && ref.length <= HISTORY_REF_MAX_CHARS ? { ref } : {}),
        paneId: result.sessionId,
        title: clampChars(result.title, HISTORY_TITLE_CHARS),
        ...(pane?.agent ? { agent: clampChars(pane.agent, HISTORY_TITLE_CHARS) } : {}),
        ...(pane?.cwd ? { cwd: pane.cwd } : {}),
        alive: pane?.alive ?? false,
        ...(result.at !== undefined ? { at: result.at } : {}),
        snippet: result.snippet,
      };
      const size = utf8Bytes(JSON.stringify(hit)) + 1;
      if (bytes + size > HISTORY_RESULT_BYTES) { cut = true; break; }
      bytes += size;
      results.push(hit);
    }
    return {
      ok: true,
      mode: 'search',
      results,
      // A pane with no conversation to read (a plain shell) is not a gap.
      truncated: cut || response.truncated || response.nextCursor !== null
        || response.coverage.skippedSessions.some((s) => s.reason === 'budget' || s.reason === 'unreadable' || s.reason === 'replaced'),
      searchedPanes: response.coverage.searchedSessions,
      skippedCount: response.coverage.skippedSessions.length + sharedCount,
    };
  }

  async function readTurn(pane: SearchPane, destroyedIds: ReadonlySet<string>, ref: HistoryRef): Promise<HistoryAnswer> {
    // The ref names the turn's place: the read starts one page past it, so
    // what was written since does not decide whether it can be found.
    const window = ref.p >= 0 ? { before: ref.p + TAIL_BYTES } : {};
    const deadline = deps.now() + limits.budgetMs;
    const late = () => historyError('UNAVAILABLE', 'reading that turn took too long; retry shortly');
    /** `work`, or undefined once the read's 3 s budget is spent (the work is not cancelled). */
    const inTime = <T,>(work: Promise<T>) => beforeDeadline(work, deadline - deps.now());
    const opened = await inTime(readerFor([pane], destroyedIds)(pane.sessionId, window).catch((): TurnSource => ({ kind: 'skip', reason: 'unreadable' })));
    if (!opened) return late();
    const source = opened.value;
    if (source.kind === 'skip') return historyError('STALE_REF', `that pane's conversation cannot be read now (${source.reason})`);
    let events: TurnEvent[] = [];
    let ends: number[] = [];
    let complete = true;
    let read = 0;
    let readableEnd: number | undefined;
    if (source.kind === 'page') {
      events = source.events;
      ends = events.map(() => -1);
    } else {
      // Pages arrive newest first; they are joined once at the end.
      const pages: TurnPage[] = [];
      let found = false;
      complete = false;
      for (let first = true; ; first = false) {
        // Each page is parsed synchronously: let the daemon breathe between them.
        if (!first) await yieldToLoop();
        const next = await inTime(Promise.resolve().then(() => source.next()).catch(() => null));
        if (!next) return late();
        const page = next.value;
        if (!page || page.replaced) return historyError('STALE_REF', "that pane's conversation cannot be read now");
        pages.push(page);
        read += page.bytes;
        readableEnd ??= page.readableEnd;
        if (page.done) { complete = true; break; }
        const at = page.events.findIndex((event, i) => event.id === ref.e && page.lineEnds[i] === ref.p);
        if (at !== -1) found = true;
        // Read on until the turn's first user message is in hand.
        if (found && (at === -1 ? page.events : page.events.slice(0, at + 1)).some((event) => event.kind === 'user_text')) break;
        if (read >= limits.sessionBytes || deps.now() >= deadline) break;
      }
      pages.reverse();
      events = pages.flatMap((page) => page.events);
      ends = pages.flatMap((page) => page.lineEnds);
    }
    const target = events.findIndex((event, i) => event.id === ref.e && (ref.p === -1 || ends[i] === ref.p));
    if (target === -1) return historyError('STALE_REF', 'that turn is no longer where the ref points; search again');
    // The turn's tail may lie past the first window (long tool output before
    // the answer): read forward a page at a time until the next user message,
    // the end of what may be read, or the read budget.
    let tailCut = false;
    if (source.kind === 'file' && ref.p >= 0) {
      const reader = readerFor([pane], destroyedIds);
      const nextUser = () => events.slice(target + 1).some((event) => event.kind === 'user_text');
      const lastEnd = () => ends[ends.length - 1] ?? ref.p;
      while (!nextUser() && readableEnd !== undefined && lastEnd() < readableEnd) {
        if (read >= limits.sessionBytes || deps.now() >= deadline) { tailCut = true; break; }
        await yieldToLoop();
        // Each window starts one byte before the last line already read: the
        // reader drops a window's first (partial) line, which is then only
        // that line's newline, so no line falls between two windows.
        const last = lastEnd();
        const reopened = await inTime(reader(pane.sessionId, { before: last - 1 + TAIL_BYTES }).catch((): TurnSource => ({ kind: 'skip', reason: 'unreadable' })));
        if (!reopened || reopened.value.kind !== 'file') { tailCut = true; break; }
        const more = reopened.value;
        const next = await inTime(Promise.resolve().then(() => more.next()).catch(() => null));
        const page = next?.value ?? null;
        if (!page) { tailCut = true; break; }
        if (page.replaced) return historyError('STALE_REF', "that pane's conversation cannot be read now");
        read += page.bytes;
        page.events.forEach((event, i) => {
          if (page.lineEnds[i] > last) { events.push(event); ends.push(page.lineEnds[i]); }
        });
        // A record longer than a window completes no line in it: stop and say so.
        if (lastEnd() === last) { tailCut = true; break; }
      }
    }
    let start = target;
    while (start > 0 && events[start].kind !== 'user_text') start -= 1;
    const startsEarlier = events[start].kind !== 'user_text' && !complete;
    let end = target + 1;
    while (end < events.length && events[end].kind !== 'user_text') end += 1;
    const messages: HistoryTurnMessage[] = [];
    let budget = HISTORY_TURN_BYTES;
    let truncated = tailCut;
    for (const event of events.slice(start, end)) {
      const message = saidText(event);
      if (!message) continue;
      // Counted as it goes on the wire: the whole message, JSON-escaped, and its separator.
      const cost = utf8Bytes(JSON.stringify(message)) + 1;
      if (cost > budget) {
        const overhead = utf8Bytes(JSON.stringify({ ...message, text: '' })) + 1;
        const text = budget > overhead ? fitEscaped(message.text, budget - overhead) : '';
        if (text) messages.push({ ...message, text });
        truncated = true;
        break;
      }
      budget -= cost;
      messages.push(message);
    }
    return {
      ok: true,
      mode: 'turn',
      paneId: pane.sessionId,
      ...(pane.agent ? { agent: clampChars(pane.agent, HISTORY_TITLE_CHARS) } : {}),
      alive: pane.alive,
      messages,
      truncated,
      startsEarlier,
    };
  }

  /** The panes in scope, less those whose transcript went on outside it. */
  function scope_(scope: HistoryScopeIds) {
    const { panes, destroyedIds, historyIds } = scopedSearchPanes(deps.sessions(), scope, deps.destroyed);
    const inScope = new Set(panes.map((p) => p.sessionId));
    const bindingOf = (id: string): TranscriptBindingFact | undefined =>
      destroyedIds.has(id) ? deps.destroyed?.get(id)?.binding : deps.bindingOf?.(id);
    function* outside(): Iterable<[string, TranscriptBindingFact | undefined]> {
      for (const managed of deps.sessions()) {
        const id = managed.meta.id;
        if (!inScope.has(id)) yield [id, deps.bindingOf?.(id)];
      }
      for (const entry of deps.destroyed?.entries() ?? []) {
        if (!inScope.has(entry.sessionId)) yield [entry.sessionId, entry.binding];
      }
    }
    const shared = sharedTranscriptPanes(panes, bindingOf, outside());
    return { panes: panes.filter((p) => !shared.has(p.sessionId)), destroyedIds, historyIds, shared };
  }

  return async function handle(params: Record<string, unknown>): Promise<HistoryAnswer> {
    const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : '';
    const live = strings(params.live, HISTORY_MAX_LIVE_PANES);
    const closed = strings(params.closed ?? [], HISTORY_MAX_CLOSED_PANES);
    if (!workspaceId || workspaceId.length > 128 || !live || !closed) return historyError('BAD_REQUEST', 'malformed scope');
    const scope: HistoryScopeIds = { workspaceId, live, closed };
    const query = typeof params.query === 'string' ? params.query : undefined;
    const rawRef = typeof params.ref === 'string' ? params.ref : undefined;
    if ((query === undefined) === (rawRef === undefined)) return historyError('BAD_REQUEST', 'pass exactly one of query or ref');

    if (rawRef !== undefined) {
      const ref = deps.refs.decode(rawRef);
      if (!ref) return historyError('STALE_REF', 'that ref is not valid here (expired, from before a daemon restart, or not from this tool); search again');
      if (ref.w !== workspaceId) return historyError('NOT_IN_SCOPE', 'that ref belongs to another workspace');
      const { panes, destroyedIds, shared } = scope_(scope);
      if (shared.has(ref.s)) return historyError('NOT_IN_SCOPE', "that pane's conversation went on in a pane outside this workspace");
      const pane = panes.find((p) => p.sessionId === ref.s);
      if (!pane || pane.createdAt !== ref.c) return historyError('NOT_IN_SCOPE', "that ref's pane is not in this workspace's history");
      return admitted(workspaceId, () => readTurn(pane, destroyedIds, ref));
    }

    const text = (query ?? '').trim();
    if (text.length < MIN_QUERY_UNITS || text.length > MAX_QUERY_UNITS) {
      return historyError('BAD_REQUEST', `query must be ${MIN_QUERY_UNITS} to ${MAX_QUERY_UNITS} characters`);
    }
    const which = HISTORY_SCOPES.includes(params.scope as HistoryScope) ? params.scope as HistoryScope : 'all';
    const rawLimit = typeof params.limit === 'number' && Number.isFinite(params.limit) ? Math.floor(params.limit) : HISTORY_DEFAULT_LIMIT;
    const limit = Math.min(HISTORY_MAX_LIMIT, Math.max(1, rawLimit));
    const { panes, destroyedIds, historyIds, shared } = scope_(scope);
    return admitted(workspaceId, () => search(scope, panes, destroyedIds, historyIds, text, limit, which, shared.size));
  };
}
