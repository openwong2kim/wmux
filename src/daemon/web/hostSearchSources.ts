/**
 * Where the host search reads from: the pane list it searches and the turn
 * reader behind its `turns` scope. Kept apart from WebTerminalServer so a
 * caller that is not the web server can run the same search over the same
 * sources.
 */
import { ENV_KEYS, isBrainPty } from '../../shared/constants';
import type { ManagedSession } from '../DaemonSessionManager';
import type { ChatBridge } from '../chat/chatBridge';
import type { TranscriptProjector } from '../transcript/TranscriptProjector';
import { encodeChatCursor } from './chatCursor';
import { resolutionAgentSessionId, resolutionEpoch } from './chatWire';
import type { SearchPane, TurnPage, TurnSource } from './hostSearch';

/**
 * Opaque cursor for `/api/sessions/:id/turns` (#782). Encodes head+tail offsets
 * plus the fileSize `delta()` shrink-checks for a replaced transcript, so the
 * phone holds an opaque string and never has to understand the byte model.
 * base64url keeps it URL-safe without percent-encoding the JSON braces.
 *
 * mtimeMs is deliberately NOT carried: it moves on every append, so no reset
 * check can use it (see `TranscriptProjector.delta`). An older cursor that
 * still holds the field decodes fine — the extra key is ignored.
 */
export function encodeTurnCursor(c: { headOffset: number; tailOffset: number; fileSize: number }): string {
  return Buffer.from(
    JSON.stringify({ head: c.headOffset, tail: c.tailOffset, fileSize: c.fileSize }),
  ).toString('base64url');
}

/** The pane's workspace id from its spawn env, bounded like every id on the wire. */
export function workspaceIdOf(env: Record<string, string> | undefined): { workspaceId?: string } {
  const value = env?.[ENV_KEYS.WORKSPACE_ID];
  return typeof value === 'string' && value.length > 0 && value.length <= 128 ? { workspaceId: value } : {};
}

export function workspaceLabelOf(env: Record<string, string> | undefined): { workspace?: string } {
  const value = env?.[ENV_KEYS.WORKSPACE_NAME];
  const workspace = typeof value === 'string' ? value.trim() : '';
  return workspace ? { workspace } : {};
}

/**
 * The last segment of a pane's working directory — the label of last resort
 * (#1319).
 *
 * The phone's chip falls back `agent -> shell -> cwd leaf -> "pane"`, and it
 * used to compute that leaf itself from `cwd`. Doing it here costs one string
 * split and means every client agrees on what the leaf is instead of each one
 * re-deriving it from a path whose separator depends on the host.
 *
 * Leaks strictly less than the row already carries: `cwd` is served in full
 * one field over. It is the OSC 7 cwd, so it is whatever the pane's own
 * process last claimed — a label, never a directory to act on (see
 * `DaemonSession.cwd`). Both separators are split on because a Windows daemon
 * can hold a pane whose shell reports a POSIX path (WSL, git-bash), and a
 * trailing separator must not yield an empty leaf.
 *
 * Three inputs have no leaf and get the field withheld rather than a label a
 * human cannot read:
 *
 *   - A ROOT. `/` has always had none; `C:\` — which is exactly what OSC 7
 *     `/C:/` parses to on the daemon's primary platform — must behave the same,
 *     or a pane sitting at a drive root renders a chip reading "C:".
 *   - WHITESPACE. A segment of spaces is an invisible chip. `cwd` is whatever
 *     the pane's own process claimed, so degenerate values are a thing that
 *     happens rather than a hypothetical.
 *   - Nothing at all (absent, empty).
 */
export function cwdLeafOf(cwd: string | undefined): { cwdLeaf?: string } {
  if (typeof cwd !== 'string') return {};
  const segments = cwd.split(/[\\/]/).filter((segment) => segment.trim().length > 0);
  const leaf = segments[segments.length - 1]?.trim() ?? '';
  // A bare drive letter is the Windows spelling of `/` — a root, not a folder.
  if (!leaf || /^[A-Za-z]:$/.test(leaf)) return {};
  return { cwdLeaf: leaf };
}

/** One held pane — live or a dead-session tombstone — as the search lists it. */
export function searchPaneOf(managed: ManagedSession, surfaceTitle?: string): SearchPane {
  const meta = managed.meta;
  const agent = meta.agent?.displayName ?? meta.lastDetectedAgent;
  const recency = Date.parse(meta.lastActivity);
  const createdAt = Date.parse(meta.createdAt);
  return {
    sessionId: meta.id,
    ...workspaceIdOf(meta.env),
    ...workspaceLabelOf(meta.env),
    ...(agent ? { agent } : {}),
    ...(meta.cwd ? { cwd: meta.cwd } : {}),
    ...cwdLeafOf(meta.cwd),
    ...(surfaceTitle ? { surfaceTitle } : {}),
    alive: meta.state === 'attached' || meta.state === 'detached',
    recency: Number.isFinite(recency) ? recency : 0,
    createdAt: Number.isFinite(createdAt) ? createdAt : 0,
  };
}

/** Most recently active first; the id breaks ties. */
export function newestFirst(a: SearchPane, b: SearchPane): number {
  return b.recency - a.recency || (a.sessionId < b.sessionId ? -1 : 1);
}

/**
 * The panes whose turns and metadata a search may read: every held pane but a
 * brain pane (the `/turns` rule, for every caller), most recently active first.
 */
export function listReadableSearchPanes(
  sessions: Iterable<ManagedSession>,
  titles: ReadonlyMap<string, string | undefined> = new Map(),
): SearchPane[] {
  const readable: SearchPane[] = [];
  for (const managed of sessions) {
    if (isBrainPty({ id: managed.meta.id, env: managed.meta.env })) continue;
    readable.push(searchPaneOf(managed, titles.get(managed.meta.id)));
  }
  return readable.sort(newestFirst);
}

/**
 * Where a transcript read starts and how far it may reach, in bytes.
 * `before`: the backward read starts here instead of at the end of the file.
 * `endAt`: nothing at or past this offset is read, and a file shorter than
 * this answers `skip` (`replaced`). Both are ignored for a page the reader
 * holds whole.
 */
export interface TurnWindow { before?: number; endAt?: number }

/**
 * Where the `turns` scope reads a pane's conversation: the reader `/turns`
 * would pick. With the chat bridge wired, its resolution decides — an
 * OpenCode or managed page it already holds is searched as is, a transcript
 * file is paged backward through the projector. The page a hit opens on is
 * named by `turnCursor`, in the cursor format `/turns` reads right now.
 */
export async function resolveTurnSource(
  sessionId: string,
  chat: ChatBridge | null,
  projector: TranscriptProjector | null,
  window: TurnWindow = {},
): Promise<TurnSource> {
  let cursorFor: (head: number, fileSize: number) => string;
  if (chat) {
    const resolution = await chat.resolve(sessionId);
    if (resolution.source === 'none') return { kind: 'skip', reason: resolution.status.reason || 'unavailable' };
    if (resolution.source === 'tui') return { kind: 'page', events: resolution.page.events };
    if (resolution.source === 'managed') {
      const page = chat.managedSnapshot(sessionId);
      return page ? { kind: 'page', events: page.events } : { kind: 'skip', reason: 'unreadable' };
    }
    const a = resolutionAgentSessionId(resolution) ?? '';
    const e = resolutionEpoch(resolution) ?? '';
    cursorFor = (head, fileSize) => encodeChatCursor({ v: 2, src: 'file', a, e, head, fileSize });
  } else {
    cursorFor = (head, fileSize) => encodeTurnCursor({ headOffset: head, tailOffset: head, fileSize });
  }
  if (!projector) return { kind: 'skip', reason: 'unavailable' };
  await projector.ready?.(sessionId);
  // The first page is read here so an unresolvable pane is skipped with the
  // resolver's own reason, not a generic one.
  const start = window.endAt === undefined ? window.before
    : Math.min(window.before ?? window.endAt, window.endAt);
  const first = projector.searchPage(sessionId, start);
  if (!first.ok) return { kind: 'skip', reason: first.reason };
  const fileSize = first.page.cursor.fileSize;
  // A file now shorter than the part this read is bounded to is another file.
  if (window.endAt !== undefined && fileSize < window.endAt) return { kind: 'skip', reason: 'replaced' };
  let pending: typeof first | null = first;
  let before = start === undefined ? fileSize : Math.min(start, fileSize);
  return {
    kind: 'file',
    next: (): TurnPage | null => {
      const read = pending ?? projector.searchPage(sessionId, before);
      pending = null;
      if (!read.ok) return null;
      const { page, lineEnds } = read;
      // Checked on every page, not only the first: the file may shrink between them.
      if (window.endAt !== undefined && page.cursor.fileSize < window.endAt) {
        return { events: [], lineEnds: [], bytes: 0, done: true, replaced: true };
      }
      const bytes = Math.max(0, before - page.cursor.headOffset);
      before = page.cursor.headOffset;
      const readableEnd = window.endAt === undefined ? page.cursor.fileSize : Math.min(window.endAt, page.cursor.fileSize);
      return { events: page.events, lineEnds, bytes, done: page.cursor.headOffset <= 0, readableEnd };
    },
    // `dir=back` from here answers the window ending just past the hit's line.
    cursorFor: (lineEnd) => cursorFor(lineEnd, fileSize),
  };
}
