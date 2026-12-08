// The Bots list's search inside conversations: main's room search
// (ROOM_SEARCH_CONVERSATIONS) answers which conversations' messages match,
// merged with the list's own instant title/preview filter.
import { useEffect, useRef, useState } from 'react';
import { roomsApi, type RoomsApi } from '../../hooks/useRoomSync';
import { botConversationId, groupConversationId } from './botsModel';

/** Typing pauses this long before main is asked. */
export const CHAT_SEARCH_DEBOUNCE_MS = 200;

/** Conversation id → its newest matching message's snippet. */
export type ChatSearchMatches = ReadonlyMap<string, string>;

/** The rows shown for `q` (trimmed, lowercase): a title or preview match at
 *  once, or a message match from `matches`, whose row then previews the
 *  snippet instead of the newest message. Pure. */
export function mergeChatSearch<R extends { c: { id: string }; title: string; preview: string }>(rows: readonly R[], q: string, matches: ChatSearchMatches | null): R[] {
  if (!q) return [...rows];
  const out: R[] = [];
  for (const r of rows) {
    const snippet = matches?.get(r.c.id);
    if (snippet !== undefined) out.push({ ...r, preview: snippet });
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
        const matches = new Map<string, string>();
        for (const m of r.matches) matches.set(m.kind === 'bot' ? botConversationId(m.id) : groupConversationId(m.id), m.snippet);
        settle(matches);
      }, () => settle(null));
    }, CHAT_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [q, bridge]);
  const done = answered !== null && answered.q === q;
  return { matches: done ? answered.matches : null, pending: !!q && searchable && !done };
}
