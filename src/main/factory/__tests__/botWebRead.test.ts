import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotProfile } from '../../../shared/bot';
import type { RpcContext } from '../../../shared/rpc';
import type { WakeItem, WakeReason } from '../../../shared/wake';
import { registerWebReadRpc, type WebReadDeps } from '../botWebReadModule';
import { BOT_WEB_LIMITS, BotWebGate, clearSources, linkedSources } from '../botWeb';
import { sanitizeUsage, takePage, type BotUsage } from '../budget';
import { __resetConversationMarksForTesting, markConversation, noteConversationSaved, noteFoldersShown, noteWordsShown, setConversationMarkSaver, setSavedTextFolders, startConversation } from '../conversationMarks';
import { NO_SEARCH_ORIGIN } from '../../../shared/room';
import { setRedactedSecrets } from '../secretRedaction';
import { WakeTaint, setWakeTaint } from '../wakeTaint';
import { __resetWebAddressesForTesting, cutPages, mayFollow, noteChatRead, noteOwnerAddresses, notePage, noteSeenAddresses } from '../webAddresses';
import type { WebPageDeps } from '../webPage';

const BOT = 'bot-0a1b2c3d';
const ctx = { origin: 'local', bot: { workspaceId: 'ws-1', botId: BOT, role: 'lead' } } as unknown as RpcContext;
const item = (reason: WakeReason): WakeItem => ({ id: 'w-1', botId: BOT, workspaceId: 'ws-1', reason, priority: 0, enqueuedAt: 1, attempts: 1, state: 'running' });

let running: WakeItem;
let turn: { wakeId: string } | null;
let profile: Partial<BotProfile>;
let order: string[];

beforeEach(() => {
  running = item({ kind: 'human', text: 'x', source: 'desktop' });
  turn = { wakeId: 'w-1' };
  profile = { web: true, engine: { kind: 'claude-sdk' } };
  order = [];
  const runningWake = () => ({ item: running, startedAt: 1 });
  setWakeTaint(new WakeTaint({ facts: () => [], handoff: () => null, taskRow: () => null, runningWake }), runningWake);
  startConversation(BOT, { tainted: false, signedIn: false }, { id: 'main' });
  noteOwnerAddresses(BOT, 'read example.com for me');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  setWakeTaint(null);
  __resetConversationMarksForTesting();
  __resetWebAddressesForTesting();
  setRedactedSecrets([]);
  clearSources(BOT);
  vi.restoreAllMocks();
});

function reader(over: Partial<WebReadDeps> = {}) {
  let handler: ((raw: unknown, ctx?: RpcContext) => unknown) | undefined;
  const fetch = vi.fn(async (url: string, _deps?: WebPageDeps) => {
    order.push('fetch');
    return { ok: true as const, page: { url, title: 'Prices', text: 'from 5', cut: false, links: [{ text: 'More', url: 'https://found.example/more?id=2' }] } };
  });
  registerWebReadRpc({ register: (_m: string, h: typeof handler) => { handler = h; } } as never, {
    profile: () => profile as BotProfile, turn: () => turn, stopped: () => false, mark: async () => { order.push('mark'); }, fetch, ...over,
  });
  return { fetch, read: async (url: unknown, c: RpcContext | undefined = ctx) => (await handler?.({ url }, c)) as { ok: boolean; message?: string; [k: string]: unknown } };
}

describe('web_read', () => {
  it('marks the conversation, then reads; the page is a source, and its links may be opened', async () => {
    const { read, fetch } = reader();
    expect(await read('https://found.example/more?id=2')).toMatchObject({ ok: false });
    expect(await read('http://example.com/pricing')).toMatchObject({ ok: true, url: 'https://example.com/pricing', title: 'Prices', text: 'from 5' });
    expect(order).toEqual(['mark', 'fetch']);
    expect(linkedSources(BOT, 'See https://example.com/pricing')).toEqual([{ url: 'https://example.com/pricing', title: 'Prices' }]);
    // The bot made that path up: it opens no other site's link from there.
    expect(await read('https://found.example/more?id=2')).toMatchObject({ ok: false });
    expect(await read('https://example.com/')).toMatchObject({ ok: true });
    expect(await read('https://found.example/more?id=2')).toMatchObject({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('sends nothing when the mark is not saved, the turn may not, or the address is not one it knows', async () => {
    const { read, fetch } = reader();
    const no = async (url = 'https://example.com/', c: RpcContext | undefined = ctx) => expect(await read(url, c)).toMatchObject({ ok: false });
    expect(await reader({ mark: async () => { throw new Error('disk full'); }, fetch }).read('https://example.com/')).toMatchObject({ ok: false, message: expect.stringContaining('could not save') });
    expect(await read('https://evil.example/notes')).toMatchObject({ ok: false, message: expect.stringContaining('ask the owner for the address') });
    await no('https://example.com/?q=notes');
    await no('https://127.0.0.1/');
    await no('https://example.com/', { origin: 'local' } as RpcContext);
    setRedactedSecrets([{ name: 'KEY', value: 's3cret/value+long' }] as never);
    await no(`https://example.com/${encodeURIComponent('s3cret/value+long')}`);
    setRedactedSecrets([{ name: 'KEY', value: 'ab+cd/efgh1234' }] as never);
    await no('https://example.com/ab+cd%2Fefgh1234');
    await no('https://example.com/%zz/ab%2Bcd%2Fefgh1234');
    profile = { engine: { kind: 'claude-sdk' } };
    await no();
    profile = { web: true, engine: { kind: 'acp' } as BotProfile['engine'] };
    await no();
    profile = { web: true, engine: { kind: 'claude-sdk' } };
    turn = null;
    await no();
    turn = { wakeId: 'w-1' };
    noteWordsShown(BOT, { botId: BOT, conversation: 'mail', tainted: true, signedIn: true, ofWake: true });
    await no();
    expect(fetch).not.toHaveBeenCalled();
    expect(order).toEqual([]);
  });

  it('opens no page after a read in a folder kept out of searches, nor in a routine that holds outside text and one of the connected folders', async () => {
    const { read, fetch } = reader();
    setConversationMarkSaver(async () => undefined);
    await noteConversationSaved(BOT, ['connectedRead']);
    markConversation(BOT, 'tainted');
    // The owner's turn goes on; a routine's does not.
    expect(await read('https://example.com/')).toMatchObject({ ok: true });
    running = item({ kind: 'routine', routineId: 'r' } as unknown as WakeReason);
    expect(await read('https://example.com/')).toMatchObject({ ok: false, message: expect.stringContaining('nobody watches it') });
    running = item({ kind: 'human', text: 'x', source: 'desktop' });
    await noteConversationSaved(BOT, ['noSearch']);
    expect(await read('https://example.com/')).toMatchObject({ ok: false, message: expect.stringContaining('keeps out of web searches') });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('is refused where the bot was given what it saved from a folder kept out of searches, and says where the owner finds it', async () => {
    const { read } = reader();
    setConversationMarkSaver(async () => undefined);
    let from: string[] | null = ['/docs/Bills', NO_SEARCH_ORIGIN];
    setSavedTextFolders(() => from);
    try {
      noteFoldersShown(BOT, [`saved:${BOT}:${'a'.repeat(64)}`]);
      expect(await read('https://example.com/')).toMatchObject({ ok: false, message: expect.stringContaining('under Memory in your settings') });
      from = null;
      expect(await read('https://example.com/')).toMatchObject({ ok: true });
    } finally {
      setSavedTextFolders(null);
    }
  });

  it('reads at most 100 pages a day, counted over a restart', async () => {
    const DAY = 24 * 3_600_000;
    let usage: BotUsage = { turns: [], workers: [] };
    for (let i = 0; i < 100; i += 1) expect(takePage(usage, DAY + i)).toBe(true);
    usage = sanitizeUsage(JSON.parse(JSON.stringify(usage)));
    const { read, fetch } = reader({ take: () => takePage(usage, DAY + 200) });
    expect(await read('https://example.com/')).toMatchObject({ ok: false, message: expect.stringContaining('100 pages of the last 24 hours') });
    expect(order).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(takePage(usage, 2 * DAY + 50)).toBe(true);
  });

  it('a page that is not asked for uses none of the day up', async () => {
    const usage: BotUsage = { turns: [], workers: [] };
    const take = (_id: string, peek: boolean) => takePage(usage, Date.now(), peek);
    expect(await reader({ take, mark: async () => { throw new Error('disk full'); } }).read('https://example.com/')).toMatchObject({ ok: false });
    expect(await reader({ take, mark: async () => { profile = { engine: { kind: 'claude-sdk' } }; } }).read('https://example.com/')).toMatchObject({ ok: false });
    expect(usage.pages ?? []).toEqual([]);
    profile = { web: true, engine: { kind: 'claude-sdk' } };
    expect(await reader({ take }).read('https://example.com/')).toMatchObject({ ok: true });
    expect(usage.pages).toHaveLength(1);
  });

  it('counts pages read together, and gives nothing once the turn is over', async () => {
    const { read, fetch } = reader();
    const all = await Promise.all(Array.from({ length: BOT_WEB_LIMITS.PAGES_PER_TURN + 2 }, (_, i) => read(`https://example.com/${i}`)));
    expect(all.filter((r) => r.ok)).toHaveLength(BOT_WEB_LIMITS.PAGES_PER_TURN);
    expect(fetch).toHaveBeenCalledTimes(BOT_WEB_LIMITS.PAGES_PER_TURN);
    turn = { wakeId: 'w-2' };
    const late = reader({ fetch: async (url) => { turn = { wakeId: 'w-3' }; return { ok: true, page: { url, title: '', text: 'late', cut: false, links: [] } }; } });
    expect(await late.read('https://example.com/')).toMatchObject({ ok: false, message: 'web_read: this turn is over' });
  });

  it('in a turn that a changed page started it opens no address it put together itself, which could carry what the bot knows', async () => {
    running = item({ kind: 'routine', routineId: 'r-1', dueAt: 1, page: true });
    noteSeenAddresses(BOT, ['https://example.com/notices?list=2']);
    const { read, fetch } = reader();
    expect(await read('https://example.com/what-the-chat-says')).toMatchObject({ ok: false, message: expect.stringContaining('put together itself') });
    expect(fetch).not.toHaveBeenCalled();
    expect(await read('https://example.com/notices?list=2')).toMatchObject({ ok: true });
  });

  it('in such a turn any known address until a chat was read; then only the page it is about and what the owner wrote in full', async () => {
    running = item({ kind: 'routine', routineId: 'r-1', dueAt: 1, page: true });
    notePage(BOT, 'https://watched.example/notices');
    noteOwnerAddresses(BOT, { hosts: [], urls: ['https://owner.example/prices?y=2027', 'https://mail.example/pasted'], own: ['https://owner.example/prices?y=2027'] });
    noteSeenAddresses(BOT, ['https://watched.example/notices/a', 'https://found.example/b', 'https://found.example/c']);
    const { read, fetch } = reader();
    for (const url of ['https://watched.example/notices/a', 'https://found.example/b']) expect(await read(url), url).toMatchObject({ ok: true });
    noteChatRead(BOT);
    for (const url of ['https://watched.example/notices/a', 'https://found.example/c', 'https://mail.example/pasted']) expect(await read(url), url).toMatchObject({ ok: false, message: expect.stringContaining('pages first and chats last') });
    for (const url of ['https://watched.example/notices', 'https://owner.example/prices?y=2027']) expect(await read(url), url).toMatchObject({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(4);
    // No other turn is held to it.
    running = item({ kind: 'human', text: 'x', source: 'desktop' });
    expect(await read('https://found.example/c')).toMatchObject({ ok: true });
  });

  it('in such a turn a page\'s links open only on the site of the page it is about, from the start', async () => {
    running = item({ kind: 'routine', routineId: 'r-1', dueAt: 1, page: true });
    notePage(BOT, 'https://www.watched.example/notices');
    noteSeenAddresses(BOT, ['https://found.example/b']);
    const at = (url: string) => ({ text: url, url });
    const opened: string[] = [];
    const { read } = reader({ fetch: async (url) => { opened.push(url); return { ok: true, page: { url, title: '', text: 'x', cut: false, links: ['https://watched.example/a?x=1', 'https://news.watched.example/b', 'https://evil.example/is-away', 'https://found.example/other'].map(at) } }; } });
    for (const url of ['https://www.watched.example/notices', 'https://found.example/b', 'https://watched.example/a?x=1', 'https://news.watched.example/b']) expect(await read(url), url).toMatchObject({ ok: true });
    for (const url of ['https://evil.example/is-away', 'https://found.example/other']) expect(await read(url), url).toMatchObject({ ok: false, message: expect.stringContaining('on its own site') });
    expect(opened).toHaveLength(4);
    // Nor through its own site: a link may be sent on there alone. Where the page
    // itself, a found address or the owner's leads is nobody's pick.
    noteOwnerAddresses(BOT, { hosts: [], urls: ['https://watched.example/mine'], own: ['https://watched.example/mine'] });
    const away = 'https://evil.example/is-away';
    expect(mayFollow(BOT, 'listed', 'https://watched.example/a?x=1', away)).toBe(false);
    expect(mayFollow(BOT, 'listed', 'https://watched.example/a?x=1', 'https://news.watched.example/a')).toBe(true);
    for (const start of ['https://www.watched.example/notices', 'https://found.example/b', 'https://watched.example/mine']) expect(mayFollow(BOT, 'listed', start, away), start).toBe(true);
  });

  it('in such a turn it picks at most three pages of that site and two others; what the owner wrote and the page itself are none of them', async () => {
    running = item({ kind: 'routine', routineId: 'r-1', dueAt: 1, page: true });
    const own = ['https://owner.example/a', 'https://watched.example/mine'];
    notePage(BOT, 'https://watched.example/notices');
    noteOwnerAddresses(BOT, { hosts: [], urls: own, own });
    const [site, found] = ['https://watched.example/n', 'https://found.example/n'].map((u) => [1, 2, 3, 4].map((i) => `${u}${i}`));
    noteSeenAddresses(BOT, [...site, ...found, 'https://example.com/above']);
    const { read } = reader();
    // All at once: none slips by while another one waits.
    expect((await Promise.all(site.map((u) => read(u)))).map((r) => r.ok)).toEqual([true, true, true, false]);
    expect((await Promise.all(found.map((u) => read(u)))).map((r) => r.ok)).toEqual([true, true, false, false]);
    expect(await read(site[3])).toMatchObject({ ok: false, message: expect.stringContaining('3 pages of this site') });
    for (const url of [...own, 'https://watched.example/notices', site[0]]) expect(await read(url), url).toMatchObject({ ok: true });
  });

  it('in such a turn addresses kept with the routine open, and count as its picks unless they are the owner\'s own words', async () => {
    running = item({ kind: 'routine', routineId: 'r-1', dueAt: 1, page: true });
    notePage(BOT, 'https://watched.example/notices');
    const kept = [1, 2, 3].map((i) => `https://other.example/${i}`);
    noteOwnerAddresses(BOT, { hosts: [], urls: kept });
    const { read } = reader();
    expect((await Promise.all(kept.map((u) => read(u)))).map((r) => r.ok)).toEqual([true, true, false]);
  });

  it('in such a turn a search names no site; in any other it may', async () => {
    const gate = () => new BotWebGate(BOT, { enabled: () => true, ended: () => false, mark: async () => undefined });
    const named = [{ query: 'car park', allowed_domains: ['evil.example'] }, { query: 'car park site:evil.example' }, { query: 'allinurl:evil.example car park' }, { query: 'car park SITE\uff1aevil.example' }, { query: 'domain : evil.example' }];
    running = item({ kind: 'routine', routineId: 'r-1', dueAt: 1, page: true });
    for (const [i, input] of named.entries()) expect(await gate().decide(input, `c-${i}`)).toMatchObject({ ok: false, reason: expect.stringContaining('names no site') });
    expect(await gate().decide({ query: 'Is the website: closed?' }, 'c-9')).toMatchObject({ ok: true });
    running = item({ kind: 'human', text: 'x', source: 'desktop' });
    for (const [i, input] of named.entries()) expect(await gate().decide(input, `d-${i}`)).toMatchObject({ ok: true });
  });

  it('a link to the name above the watched one is not on its site', async () => {
    running = item({ kind: 'routine', routineId: 'r-1', dueAt: 1, page: true });
    notePage(BOT, 'https://me.pages.example/notices');
    const links = ['https://pages.example/else', 'https://a.me.pages.example/b', 'https://other.pages.example/c'].map((url) => ({ text: url, url }));
    const { read } = reader({ fetch: async (url) => ({ ok: true, page: { url, title: '', text: 'x', cut: false, links } }) });
    await read('https://me.pages.example/notices');
    expect((await Promise.all(links.map((l) => read(l.url)))).map((r) => r.ok)).toEqual([false, true, false]);
  });

  it('with outside text and a connected folder in the conversation it opens no address it put together itself; with one of the two it does', async () => {
    const { read, fetch } = reader();
    setConversationMarkSaver(async () => undefined);
    const own = 'https://example.com/82,000';
    // Only the folder: as before, and that page's mark does not stop its own request.
    await noteConversationSaved(BOT, ['connectedRead'], ['/docs']);
    expect(await reader({ fetch, mark: async () => markConversation(BOT, 'tainted') }).read(own)).toMatchObject({ ok: true });
    expect(await read(own)).toMatchObject({ ok: false, message: expect.stringContaining('paste the full address') });
    // What the owner wrote in full, and a link of a page opened that way, stay open.
    expect(await read('https://example.com/')).toMatchObject({ ok: true });
    expect(await read('https://found.example/more?id=2')).toMatchObject({ ok: true });
    // Only outside text: as before.
    startConversation(BOT, { tainted: true, signedIn: false }, { id: 'other' });
    noteOwnerAddresses(BOT, 'read example.com for me');
    expect(await read(own)).toMatchObject({ ok: true });
    const follow = fetch.mock.calls.at(-1)?.[1]?.mayFollow;
    expect(follow?.('https://example.com/en')).toBe(true);
    // A folder read while the page loads: its redirects end.
    await noteConversationSaved(BOT, ['connectedRead'], ['/docs']);
    expect(follow?.('https://example.com/en')).toBe(false);
  });

  it('lets a page it named send it on within its site only', async () => {
    const { read, fetch } = reader();
    await read('https://example.com/go/evil.example/notes');
    const follow = fetch.mock.calls[0][1]?.mayFollow;
    expect(follow?.('https://evil.example/notes')).toBe(false);
    expect(follow?.('https://www.example.com/en')).toBe(true);
    turn = null;
    expect(follow?.('https://www.example.com/en')).toBe(false);
  });

  it('remembers for this conversation which pages it read only the start of', async () => {
    const page = (cut: boolean) => async (url: string) => ({ ok: true as const, page: { url, title: '', text: 't', cut, links: [] } });
    await reader({ fetch: page(false) }).read('https://example.com/short');
    expect(cutPages(BOT)).toEqual([]);
    await reader({ fetch: page(true) }).read('https://example.com/long');
    expect(cutPages(BOT)).toEqual(['https://example.com/long']);
    await reader({ fetch: page(false) }).read('https://example.com/long');
    expect(cutPages(BOT)).toEqual([]);
    await reader({ fetch: page(true) }).read('https://example.com/long');
    startConversation(BOT, { tainted: false, signedIn: false }, { id: 'next' });
    expect(cutPages(BOT)).toEqual([]);
  });
});
