// @vitest-environment jsdom
// The Bots list's search inside conversations: the instant title/preview
// filter merged with main's message matches, debounced, and an answer to an
// older query never shown for a newer one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { RoomsApi } from '../../../hooks/useRoomSync';
import { CHAT_SEARCH_DEBOUNCE_MS, mergeChatSearch, useBotsChatSearch, type ChatSearchMatches } from '../useBotsChatSearch';

const at = (snippet: string) => ({ snippet, workspaceId: 'w1', cardId: 'c-1', at: 5 });
const row = (id: string, title: string, preview: string) => ({ c: { id }, title, preview, at: 9 as number | null });

describe('mergeChatSearch', () => {
  const rows = [row('bot:a', 'Alpha', 'hello there'), row('bot:b', 'Beta', 'zebra stripes'), row('group:g', 'Team', 'nothing')];

  it('keeps every row without a query', () => {
    expect(mergeChatSearch(rows, '', new Map([['bot:a', at('x')]]))).toEqual(rows);
  });

  it('filters on title and preview at once, before main answers', () => {
    expect(mergeChatSearch(rows, 'zebra', null).map((r) => r.c.id)).toEqual(['bot:b']);
    expect(mergeChatSearch(rows, 'alpha', null).map((r) => r.c.id)).toEqual(['bot:a']);
  });

  it('adds message matches, with the snippet and its time in place of the newest message', () => {
    const shown = mergeChatSearch(rows, 'zebra', new Map([['group:g', at('…the zebra crossing…')], ['bot:b', at('old zebra')]]));
    expect(shown.map((r) => [r.c.id, r.preview, r.at])).toEqual([['bot:b', 'old zebra', 5], ['group:g', '…the zebra crossing…', 5]]);
    // A row found by its title keeps its newest message, and that one's time.
    expect(mergeChatSearch(rows, 'alpha', new Map()).map((r) => [r.preview, r.at])).toEqual([['hello there', 9]]);
    // Rows are copied, never changed in place.
    expect(rows[2].preview).toBe('nothing');
  });
});

describe('useBotsChatSearch', () => {
  let root: Root;
  let out: ChatSearchMatches | null = null;
  let pending = false;
  const resolvers = new Map<string, (v: unknown) => void>();
  const searchConversations = vi.fn((query: string) => new Promise((resolve) => { resolvers.set(query, resolve); }));
  const api = { searchConversations } as unknown as RoomsApi;
  function Probe({ q }: { q: string }) {
    ({ matches: out, pending } = useBotsChatSearch(q, api));
    return null;
  }
  const show = (q: string) => act(() => root.render(<Probe q={q} />));
  const answer = async (q: string, id: string) => {
    await act(async () => { resolvers.get(q)!({ ok: true, matches: [{ kind: 'bot', id, ...at(`${q}!`) }] }); });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    resolvers.clear();
    searchConversations.mockClear();
    root = createRoot(document.createElement('div'));
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

  it('asks once typing pauses, and maps matches to conversation ids', async () => {
    show('z');
    show('ze');
    show('zebra');
    expect(searchConversations).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(CHAT_SEARCH_DEBOUNCE_MS); });
    expect(searchConversations).toHaveBeenCalledTimes(1);
    expect(searchConversations).toHaveBeenCalledWith('zebra');
    await answer('zebra', 'bot-0000000a');
    expect(out && [...out]).toEqual([['bot:bot-0000000a', at('zebra!')]]);
  });

  it('never shows an older query\'s answer that arrives after a newer one', async () => {
    show('zeb');
    act(() => { vi.advanceTimersByTime(CHAT_SEARCH_DEBOUNCE_MS); });
    show('zebra');
    act(() => { vi.advanceTimersByTime(CHAT_SEARCH_DEBOUNCE_MS); });
    await answer('zebra', 'bot-0000000b');
    await answer('zeb', 'bot-0000000a');
    expect(out && [...out]).toEqual([['bot:bot-0000000b', at('zebra!')]]);
  });

  it('shows nothing for a new query until its own answer, and asks nothing for an empty one', async () => {
    show('zebra');
    act(() => { vi.advanceTimersByTime(CHAT_SEARCH_DEBOUNCE_MS); });
    await answer('zebra', 'bot-0000000a');
    expect(pending).toBe(false);
    show('zebras');
    expect(out).toBeNull();
    expect(pending).toBe(true);
    show('');
    expect(pending).toBe(false);
    act(() => { vi.advanceTimersByTime(CHAT_SEARCH_DEBOUNCE_MS); });
    expect(out).toBeNull();
    expect(searchConversations).toHaveBeenCalledTimes(1);
  });

  it('settles on a refusal, matching nothing', async () => {
    show('zebra');
    act(() => { vi.advanceTimersByTime(CHAT_SEARCH_DEBOUNCE_MS); });
    await act(async () => { resolvers.get('zebra')!({ ok: false, code: 'invalid', message: 'x' }); });
    expect(out).toBeNull();
    expect(pending).toBe(false);
  });
});
