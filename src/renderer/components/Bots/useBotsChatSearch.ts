// The Bots list's search inside conversations: main's room search
// (ROOM_SEARCH_CONVERSATIONS) answers which conversations' messages match,
// merged with the list's own instant title/preview filter.
import { useEffect, useRef, useState } from 'react';
import { roomsApi, type RoomsApi } from '../../hooks/useRoomSync';
import { botConversationId, groupConversationId } from './botsModel';

/** Typing pauses this long before main is asked. */
export const CHAT_SEARCH_DEBOUNCE_MS = 200;

/** Conversation id → its newest matching message: its snippet, its time, and
 *  where it is kept (a click on the row opens it). */
export type ChatSearchMatches = ReadonlyMap<string, { snippet: string; workspaceId: string; cardId: string; at: number }>;

/** The rows shown for `q` (trimmed, lowercase): a title or preview match at
 *  once, or a message match from `matches`, whose row then shows its
 *  snippet and time instead of the newest message's. Pure. */
export function mergeChatSearch<R extends { c: { id: string }; title: string; preview: string; at: number | null }>(rows: readonly R[], q: string, matches: ChatSearchMatches | null): R[] {
  if (!q) return [...rows];
  const out: R[] = [];
  for (const r of rows) {
    const match = matches?.get(r.c.id);
    if (match) out.push({ ...r, preview: match.snippet, at: match.at });
    else if (r.title.toLowerCase().includes(q) || r.preview.toLowerCase().includes(q)) out.push(r);
  }
  return out;
}

/** Main's message matches for `q` (trimmed, lowercase), debounced; null
 *  until the answer for this very query arrives. An answer to an older
 *  query never shows. `pending`: main has not answered `q` yet. */
export function useBotsChatSearch(q: string, api?: RoomsApi | null): { matches: ChatSearchMatches | null; pending: boolean } {
  const [answered, setAnswered] = useState<{ q: string; matches: ChatSearchMatches | null } | null>(null);
  const latest = useRef(0);
  const bridge = api === undefined ? roomsApi() : api;
  const searchable = typeof bridge?.searchConversations === 'function';
  useEffect(() => {
    const ask = ++latest.current;
    if (!q || !bridge || typeof bridge.searchConversations !== 'function') return undefined;
    const settle = (matches: ChatSearchMatches | null) => { if (ask === latest.current) setAnswered({ q, matches }); };
    const timer = window.setTimeout(() => {
      void bridge.searchConversations(q).then((r) => {
        if (!r.ok) return settle(null);
        const matches: ChatSearchMatches = new Map(r.matches.map(({ kind, id, ...match }) => [kind === 'bot' ? botConversationId(id) : groupConversationId(id), match]));
        settle(matches);
      }, () => settle(null));
    }, CHAT_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [q, bridge]);
  const done = answered !== null && answered.q === q;
  return { matches: done ? answered.matches : null, pending: !!q && searchable && !done };
}
