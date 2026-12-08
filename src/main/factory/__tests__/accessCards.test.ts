// The access request card: owner-only in every room read path, one card per
// bot per hour (six an hour in all) with later asks joining it, and closed
// once none of its asks is open.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BotProfile } from '../../../shared/bot';
import { RoomWriter } from '../roomWriter';
import { ACCESS_REQUEST_LIMITS, AccessRequestStore, parseAccessRequest, type AccessCardPort, type AccessRequest } from '../accessRequests';
import { accessCardPort } from '../triggerEngine';

const REPO = 'github.com/acme/widgets';
let dir = '';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-access-cards-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('RoomWriter: owner-only cards', () => {
  const setup = () => {
    const writer = new RoomWriter({ dir, now: () => 1_000, log: () => undefined });
    const dm = 'dm:bot-0000000a' as const;
    writer.append({ workspaceId: 'ws-1', threadId: dm, kind: 'human', actor: { kind: 'human' }, title: 'owner words widgets' });
    const access = writer.append({ workspaceId: 'ws-1', threadId: dm, kind: 'access_request', actor: { kind: 'system' }, title: 'People asked Lead to work widgets', refs: { accessRequestId: 'areq-0000000000000001' }, state: 'open' })!;
    return { writer, dm, access };
  };
  const kinds = (cards: Array<{ kind: string }>) => cards.map((c) => c.kind);

  it('read leaves it out unless the caller is the owner\'s view, on every read shape', () => {
    const { writer, dm } = setup();
    expect(kinds(writer.read('ws-1', { threadId: dm }).cards)).toEqual(['human']);
    expect(kinds(writer.read('ws-1', { threadId: dm, guests: true, dmReader: 'bot-0000000a' }).cards)).toEqual(['human']);
    expect(kinds(writer.read('ws-1', { threadId: dm, sinceSeq: 0 }).cards)).toEqual(['human']);
    expect(kinds(writer.read('ws-1', { threadId: dm, sinceSeq: 0, changes: true }).cards)).toEqual(['human']);
    expect(kinds(writer.read('ws-1', {}).cards)).toEqual(['human']);
    expect(kinds(writer.read('ws-1', { threadId: dm, owner: true }).cards)).toEqual(['human', 'access_request']);
  });

  it('find, search and openCards leave it out too', () => {
    const { writer, access } = setup();
    expect(writer.find('ws-1', (c) => c.id === access.id)).toBeNull();
    expect(writer.find('ws-1', (c) => c.id === access.id, { guests: true })).toBeNull();
    expect(writer.find('ws-1', (c) => c.id === access.id, { owner: true })?.id).toBe(access.id);
    expect(writer.search('ws-1', ['widgets']).hits.map((h) => h.kind)).toEqual(['human']);
    expect(writer.search('ws-1', ['widgets'], { owner: true }).hits.map((h) => h.kind)).toEqual(['access_request', 'human']);
    expect(writer.openCards('ws-1', new Set(['access_request']))).toEqual([]);
  });

  it('keeps its request id through a reload', () => {
    const { writer, access } = setup();
    writer.unload();
    expect(writer.get('ws-1', access.id)?.refs?.accessRequestId).toBe('areq-0000000000000001');
  });
});

describe('access cards: placement, the limiter and closing', () => {
  let clock = 0;
  let ids = 0;
  const posted: AccessRequest[] = [];
  const closed: string[] = [];
  const refreshed: string[] = [];
  let closeOk = true;
  let refreshOk = true;
  let timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const port: AccessCardPort = {
    post: (req) => { posted.push(req); return `c-card${posted.length}`; },
    close: (_ws, id) => { closed.push(id); return closeOk; },
    refresh: (_ws, id) => { refreshed.push(id); return refreshOk; },
  };
  const make = () => new AccessRequestStore(path.join(dir, 'access-requests.json'), {
    now: () => clock, newId: () => `areq-${(ids += 1).toString(16).padStart(16, '0')}`, log: () => undefined, cards: port,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return { clear: () => { t.cleared = true; } }; },
  });
  const drop = (login: string, botId = 'bot-0000000a') => ({ botId, workspaceId: 'ws-1', identity: `github.com/${login}`, repoKey: REPO, kind: 'issue.opened' as const, ref: { issue: 1 } });
  beforeEach(() => { clock = 1_000; ids = 0; posted.length = 0; closed.length = 0; refreshed.length = 0; closeOk = true; refreshOk = true; timers = []; });

  it('writes one card for a bot\'s asks in the hour; a later ask joins it; a bump writes none', () => {
    const s = make();
    s.note(drop('alice'));
    s.note(drop('bob'));
    s.note(drop('alice'));
    expect(posted).toHaveLength(1);
    expect(new Set(s.list().map((r) => r.cardId))).toEqual(new Set(['c-card1']));
    // The join and the bump each mark the card changed, so the owner's views read it again.
    expect(refreshed).toEqual(['c-card1', 'c-card1']);
  });

  it('a bot gets a new card after the hour, the first one still open', () => {
    const s = make();
    s.note(drop('alice'));
    clock += ACCESS_REQUEST_LIMITS.CARD_BOT_MS;
    s.note(drop('bob'));
    expect(posted).toHaveLength(2);
    expect(s.list({ open: true }).map((r) => r.cardId).sort()).toEqual(['c-card1', 'c-card2']);
  });

  it('writes at most six new cards an hour in all; the seventh bot\'s ask waits open and gets one when the hour makes room', () => {
    const s = make();
    for (let i = 0; i < 7; i += 1) s.note(drop('alice', `bot-0000000${i}`));
    expect(posted).toHaveLength(ACCESS_REQUEST_LIMITS.CARDS_PER_HOUR);
    const waiting = s.list({ open: true }).filter((r) => !r.cardId);
    expect(waiting.map((r) => r.botId)).toEqual(['bot-00000006']);
    // Within the hour, a read does not write it either; one timer waits for the hour.
    s.list();
    expect(posted).toHaveLength(6);
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(ACCESS_REQUEST_LIMITS.CARD_BOT_MS);
    // With no new ask and no read, the timer writes it.
    clock += ACCESS_REQUEST_LIMITS.CARD_BOT_MS;
    timers[0].fn();
    expect(posted).toHaveLength(7);
    expect(posted[6].botId).toBe('bot-00000006');
    s.dispose();
  });

  it('a removed bot\'s card still counts for its hour', () => {
    const s = make();
    for (let i = 0; i < 6; i += 1) s.note(drop('alice', `bot-0000000${i}`));
    s.dropBot('bot-00000000');
    s.note(drop('alice', 'bot-00000009'));
    expect(posted).toHaveLength(6);
  });

  it('closes a card only when none of its asks is open, once', () => {
    const s = make();
    s.note(drop('alice'));
    s.note(drop('bob'));
    const [a, b] = s.list().sort((x, y) => x.identity.localeCompare(y.identity));
    s.decide(a.id, 'denied');
    expect(closed).toEqual([]);
    s.decide(b.id, 'dismissed');
    expect(closed).toEqual(['c-card1']);
    // Within the hour a new ask opens the bot's card again; no second card.
    s.note(drop('carol'));
    expect(posted).toHaveLength(1);
    expect(refreshed).toContain('c-card1');
    expect(s.list({ open: true })[0].cardId).toBe('c-card1');
    s.decide(s.list({ open: true })[0].id, 'denied');
    expect(closed).toEqual(['c-card1', 'c-card1']);
  });

  it('marks a shared card changed when one of its rows is answered or expires, and closes it with the last', () => {
    const s = make();
    s.note(drop('alice'));
    clock += 1_000;
    s.note(drop('bob'));
    refreshed.length = 0;
    const alice = s.list().find((r) => r.identity === 'github.com/alice')!;
    s.decide(alice.id, 'denied');
    expect(refreshed).toEqual(['c-card1']);
    expect(closed).toEqual([]);
    // Bob's ask expires: the card closes.
    clock += ACCESS_REQUEST_LIMITS.OPEN_TTL_MS;
    s.list();
    expect(closed).toEqual(['c-card1']);
  });

  it('a refresh that did not land is tried again, never reopening a card with no open ask', () => {
    const s = make();
    s.note(drop('alice'));
    refreshOk = false;
    s.note(drop('bob'));
    expect(refreshed).toEqual(['c-card1']);
    refreshOk = true;
    s.note(drop('carol', 'bot-0000000b'));
    expect(refreshed).toEqual(['c-card1', 'c-card1']);
    // Every ask answered while a refresh is pending: it is dropped, not sent.
    refreshOk = false;
    s.note(drop('dave'));
    for (const r of s.list({ open: true }).filter((x) => x.botId === 'bot-0000000a')) s.decide(r.id, 'denied');
    const before = refreshed.length;
    refreshOk = true;
    s.note(drop('erin', 'bot-0000000c'));
    expect(refreshed.length).toBe(before);
  });

  it('keeps a failed close after the bot is removed and retries it', () => {
    const s = make();
    s.note(drop('alice'));
    closeOk = false;
    s.dropBot('bot-0000000a');
    expect(closed).toEqual(['c-card1']);
    closeOk = true;
    s.note(drop('bob', 'bot-0000000b'));
    expect(closed).toEqual(['c-card1', 'c-card1']);
  });

  it('keeps the hour\'s card writes across a restart, and resumes a waiting ask\'s card on start', async () => {
    const s = make();
    for (let i = 0; i < 6; i += 1) s.note(drop('alice', `bot-0000000${i}`));
    s.dropBot('bot-00000000');
    s.note(drop('alice', 'bot-00000009'));
    await s.flush();
    const t = make();
    t.load();
    t.resume();
    expect(posted).toHaveLength(6);
    clock += ACCESS_REQUEST_LIMITS.CARD_BOT_MS;
    const u = make();
    u.load();
    u.resume();
    expect(posted).toHaveLength(7);
    expect(posted[6].botId).toBe('bot-00000009');
  });

  it('tries a close that did not land again on the next pass', () => {
    const s = make();
    s.note(drop('alice'));
    closeOk = false;
    s.decide(s.list()[0].id, 'denied');
    expect(closed).toEqual(['c-card1']);
    closeOk = true;
    s.note(drop('bob', 'bot-0000000b'));
    expect(closed).toEqual(['c-card1', 'c-card1']);
    s.note(drop('carol', 'bot-0000000c'));
    expect(closed).toEqual(['c-card1', 'c-card1']);
  });

  it('closes the card of an ask that expires, or whose bot is removed', () => {
    const s = make();
    s.note(drop('alice'));
    s.note(drop('bob', 'bot-0000000b'));
    clock += ACCESS_REQUEST_LIMITS.OPEN_TTL_MS;
    s.list();
    expect(closed.sort()).toEqual(['c-card1', 'c-card2']);
    const t = make();
    closed.length = 0;
    posted.length = 0;
    t.note(drop('dave', 'bot-0000000c'));
    t.dropBot('bot-0000000c');
    expect(closed).toEqual(['c-card1']);
  });

  it('a Not now that opens again after its quiet day is shown on a new card', () => {
    const s = make();
    s.note(drop('alice'));
    s.decide(s.list()[0].id, 'dismissed');
    clock += ACCESS_REQUEST_LIMITS.QUIET_MS;
    s.note(drop('alice'));
    expect(posted).toHaveLength(2);
    expect(s.list({ open: true })[0].cardId).toBe('c-card2');
  });

  it('a port that writes nothing leaves the ask open and uncarded', () => {
    const s = new AccessRequestStore(path.join(dir, 'x.json'), { now: () => clock, log: () => undefined, cards: { post: () => null, close: () => true, refresh: () => true }, setTimer: () => ({ clear: () => undefined }) });
    expect(s.note(drop('alice'))).toBe('opened');
    expect(s.list({ open: true })[0].cardId).toBeUndefined();
  });

  it('a stored card link is kept only whole and well-formed', () => {
    const base = { id: 'areq-0000000000000001', botId: 'bot-0000000a', workspaceId: 'ws-1', identity: 'github.com/alice', repoKey: REPO, kind: 'issue.opened', ref: { issue: 1 }, firstAt: 1, lastAt: 1, count: 1, state: 'open' };
    expect(parseAccessRequest({ ...base, cardId: 'c-1', cardAt: 5 })).toMatchObject({ cardId: 'c-1', cardAt: 5 });
    expect(parseAccessRequest({ ...base, cardId: 'c-1' })).not.toHaveProperty('cardId');
    expect(parseAccessRequest({ ...base, cardId: '../x', cardAt: 5 })).not.toHaveProperty('cardId');
  });
});

describe('accessCardPort', () => {
  it('writes wmux\'s card in the bot\'s 1:1 with the request id and no asker text, and closes it', () => {
    const writer = new RoomWriter({ dir, now: () => 1_000, log: () => undefined });
    const bot = { id: 'bot-0000000a', name: 'Reviewer' } as BotProfile;
    const port = accessCardPort({ get: (id) => (id === bot.id ? bot : null) }, () => writer);
    const req: AccessRequest = { id: 'areq-0000000000000001', botId: bot.id, workspaceId: 'ws-1', identity: 'github.com/alice', repoKey: REPO, kind: 'issue.opened', ref: { issue: 4 }, firstAt: 1, lastAt: 1, count: 1, state: 'open' };
    const id = port.post(req)!;
    const card = writer.get('ws-1', id)!;
    expect(card).toMatchObject({ kind: 'access_request', threadId: 'dm:bot-0000000a', actor: { kind: 'system' }, state: 'open', refs: { accessRequestId: req.id } });
    expect(card.title).toBe('People asked Reviewer to work');
    expect(`${card.title} ${card.body}`).not.toContain('alice');
    expect(port.close('ws-1', id)).toBe(true);
    expect(writer.get('ws-1', id)?.state).toBe('resolved');
    // An ask joining it opens it again, marked changed.
    expect(port.refresh('ws-1', id)).toBe(true);
    const again = writer.get('ws-1', id)!;
    expect(again.state).toBe('open');
    expect(again.changedSeq).toBeGreaterThan(again.seq);
    // Closing moves the change marker too, so a phone polling by changes sees it.
    port.close('ws-1', id);
    const shut = writer.get('ws-1', id)!;
    expect(shut.state).toBe('resolved');
    expect(shut.changedSeq).toBeGreaterThan(again.changedSeq!);
    expect(accessCardPort({ get: () => bot }, () => null).close('ws-1', id)).toBe(false);
    expect(port.post({ ...req, botId: 'bot-0000000b' })).toBeNull();
  });
});
