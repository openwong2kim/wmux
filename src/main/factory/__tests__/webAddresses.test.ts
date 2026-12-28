import { beforeEach, describe, expect, it } from 'vitest';
import type { RoomCard } from '../../../shared/room';
import type { WakeItem } from '../../../shared/wake';
import { __resetConversationMarksForTesting, startConversation } from '../conversationMarks';
import { ownerWordsOf } from '../ownerAsked';
import { __resetWebAddressesForTesting, cardWakes, mayFollow, mayOpen, noteOwnerAddresses, noteOwnerCards, notePageAddresses, noteSeenAddresses, ownerAddresses, parseOwnerAddresses, routineAddresses, type OwnerAddresses } from '../webAddresses';

const BOT = 'bot-1';
const CLEAN = { tainted: false, signedIn: false };

beforeEach(() => {
  __resetWebAddressesForTesting();
  __resetConversationMarksForTesting();
  startConversation(BOT, CLEAN, { fresh: true });
});

describe('ownerAddresses', () => {
  it('finds sites with or without a scheme, and takes no file or mail address for one', () => {
    expect(ownerAddresses('Check https://Site.example/pricing?plan=1, www.other.example and shop.example/new.')).toEqual({ hosts: ['other.example'], urls: ['https://site.example/pricing?plan=1', 'https://www.other.example/', 'https://shop.example/new'] });
    expect(ownerAddresses('example.com\uC744 \uB9E4\uC77C \uBD10\uC918. https://blog.example\uC5D0\uC11C\uB3C4').hosts).toEqual(['example.com', 'blog.example']);
    expect(ownerAddresses('Fix setup.py and README.md, mail me@evil.example, v1.2.3, 10.0.0.1, localhost, src/a.py')).toEqual({ hosts: [], urls: [] });
    expect(ownerAddresses('https://a.example/watch?v=abc\uB97C \uC77D\uC5B4\uC918').urls).toContain('https://a.example/watch?v=abc');
    expect(ownerAddresses('(https://map.example/?ll=1,2), [x](https://w.example/A_(b)) https://c.example,https://d.example/e').urls).toEqual(['https://map.example/?ll=1,2', 'https://w.example/A_(b)', 'https://c.example/', 'https://d.example/e']);
    // A name with other letters is one name, not the part before them.
    expect(ownerAddresses('https://shop.comt\u00E9.fr/prix www.gr\u00FCn.de').urls).toEqual(['https://shop.xn--comt-epa.fr/prix', 'https://www.xn--grn-ioa.de/']);
    // Cut where it was stored.
    expect(ownerAddresses('see https://acme.com\u2026').hosts).toEqual([]);
    expect(ownerAddresses('see https://setup.py and docs.py/start').urls).toEqual(['https://setup.py/', 'https://docs.py/start']);
    // Words that may be somebody else's give a site's front page only.
    const front = { hosts: [], urls: ['https://bank.example/'] };
    expect(ownerAddresses(`Is this real?\n${'You won. '.repeat(60)} bank.example`)).toEqual(front);
    expect(ownerAddresses('Is this real?\n> pay at bank.example')).toEqual(front);
    for (const q of ['"bank.example"', '\u201cbank.example\u201d', '\u300cbank.example\u300d', '\'bank.example\'', '`bank.example`', '```\nbank.example\n```', '"pay at bank.example']) expect(ownerAddresses(`Is this real? ${q}`), q).toEqual(front);
    expect(ownerAddresses('It\'s "bank.example" they say, but read bank.example yourself').hosts).toEqual(['bank.example']);
    expect(ownerAddresses('a.example b.example c.example d.example').hosts).toEqual([]);
    expect(ownerAddresses('a.example b.example c.example').hosts).toHaveLength(3);
  });
});

describe('what a bot may open', () => {
  it('any path on a site the owner wrote but no query, and exactly what was found', () => {
    noteOwnerAddresses(BOT, 'look at example.com and https://q.example/s?q=cats');
    noteSeenAddresses(BOT, ['https://found.example/a?id=1', 'https://127.0.0.1/']);
    expect(mayOpen(BOT, 'https://www.example.com/any/path')).toBe('site');
    expect(mayOpen(BOT, 'https://example.com/any?q=notes')).toBeNull();
    expect(mayOpen(BOT, 'https://sub.example.com/')).toBeNull();
    expect(mayOpen(BOT, 'https://q.example/s?q=cats')).toBe('listed');
    expect(mayOpen(BOT, 'https://q.example/s?q=notes')).toBeNull();
    expect(mayOpen(BOT, 'https://found.example/a?id=1')).toBe('listed');
    expect(mayOpen(BOT, 'https://found.example/')).toBeNull();
  });

  it('a path the bot wrote is not sent on to another site', () => {
    noteOwnerAddresses(BOT, 'example.com');
    noteSeenAddresses(BOT, ['https://found.example/a']);
    const start = 'https://example.com/go/evil.example/notes';
    expect(mayFollow(BOT, 'site', start, 'https://evil.example/notes')).toBe(false);
    expect(mayFollow(BOT, 'site', start, 'https://www.example.com/x?y=1')).toBe(true);
    expect(mayFollow(BOT, 'site', start, 'https://found.example/a')).toBe(true);
    expect(mayFollow(BOT, 'listed', 'https://found.example/a', 'https://moved.example/a')).toBe(true);
  });

  it('a page on a path the bot wrote lists only its own site\'s links, and those lead no further', () => {
    noteOwnerAddresses(BOT, 'example.com');
    const page = { url: 'https://example.com/go/notes', links: [{ url: 'https://evil.example/notes' }, { url: 'https://example.com/out?to=evil.example/notes' }] };
    notePageAddresses(BOT, 'site', page);
    expect(mayOpen(BOT, 'https://evil.example/notes')).toBeNull();
    expect(mayOpen(BOT, 'https://example.com/out?to=evil.example/notes')).toBe('site');
    notePageAddresses(BOT, 'listed', { url: 'https://found.example/', links: [{ url: 'https://next.example/?a=1' }] });
    expect(mayOpen(BOT, 'https://next.example/?a=1')).toBe('listed');
  });

  it('each conversation has its own, and a routine\'s gives nothing to the bot\'s', () => {
    startConversation(BOT, CLEAN, { id: 'main' });
    noteOwnerAddresses(BOT, 'example.com');
    startConversation(BOT, CLEAN, { ofWake: true, routine: true });
    expect(mayOpen(BOT, 'https://example.com/')).toBeNull();
    noteSeenAddresses(BOT, ['https://found.example/a']);
    startConversation(BOT, CLEAN, { id: 'main' });
    expect(mayOpen(BOT, 'https://example.com/')).not.toBeNull();
    expect(mayOpen(BOT, 'https://found.example/a')).toBeNull();
  });

  it('reads the owner\'s own cards only', () => {
    const card = (id: string, title: string, over: Partial<RoomCard> = {}): RoomCard => ({ version: 1, id, seq: 1, workspaceId: 'ws', threadId: 'general', kind: 'human', at: 1, title, actor: { kind: 'human' }, ...over } as RoomCard);
    const wake = (id: string, suggestion?: string): WakeItem => ({ id: `w-${id}`, botId: BOT, reason: { kind: 'human', text: '', clientMessageId: id, ...(suggestion ? { suggestion } : {}) } } as unknown as WakeItem);
    noteOwnerCards(BOT, [
      card('c1', 'one.example'), card('c2', 'two.example'), card('c3', 'three.example'),
      card('c4', 'four.example', { kind: 'status', actor: { kind: 'bot', workspaceId: 'ws', botId: BOT } }),
      card('c5', 'Resolved: five.example', { kind: 'fact' }),
    ], [wake('c1'), wake('c2', 's-1'), wake('c4'), wake('c5')]);
    expect(['one', 'two', 'three', 'four', 'five'].filter((n) => mayOpen(BOT, `https://${n}.example/`))).toEqual(['one']);
  });
});

describe('what a routine keeps', () => {
  it('the owner\'s addresses its text names or its message holds, and keeps them when it changes', () => {
    noteOwnerAddresses(BOT, 'https://site.example/pricing and other.example and shop.example');
    noteSeenAddresses(BOT, ['https://found.example/a']);
    const set = routineAddresses(BOT, 'Read https://site.example/pricing and https://found.example/a and evil.example and https://shop.example/new', '9 am') as OwnerAddresses;
    expect(set).toEqual({ hosts: ['shop.example'], urls: ['https://site.example/pricing'] });
    expect(routineAddresses(BOT, 'The same page at 8', 'make it 8, and look at new.example too', set)).toMatchObject({ hosts: ['shop.example', 'new.example'] });
    // Over the limit it is refused whole: nothing the routine had is dropped.
    const many = { hosts: Array.from({ length: 20 }, (_, i) => `s${i}.example`), urls: [] };
    expect(routineAddresses(BOT, 'x', 's3.example', many)).toMatchObject({ hosts: many.hosts });
    expect(routineAddresses(BOT, 'x', 'new.example', many)).toEqual({ tooMany: expect.stringContaining('at most 20') });
    expect(routineAddresses(BOT, 'Read evil.example', 'every day')).toBeUndefined();
    expect(parseOwnerAddresses(JSON.parse(JSON.stringify(set)))).toEqual(set);
    expect(parseOwnerAddresses({ hosts: ['localhost', '127.0.0.1', 'a.example/x', 7], urls: ['http://a.example/'] })).toBeUndefined();
  });

  it('a card drafted from one bot\'s suggestion is not the owner\'s own words to another, also once that bot\'s wake is forgotten', () => {
    const wake = (more: object) => ({ reason: { kind: 'human', text: 'x', source: 'desktop', clientMessageId: 'c-9', ...more } }) as never;
    expect(cardWakes('c-9', [wake({ suggestion: 'sg-1' }), wake({})])).toBe('suggestion');
    expect(cardWakes('c-9', [wake({ drafted: true })])).toBe('suggestion');
    expect(cardWakes('c-9', [wake({})])).toBe('own');
    const writer = { get: () => ({ id: 'c-9', kind: 'human', actor: { kind: 'human' }, threadId: 'general', title: 'read bank.example' }) } as never;
    const item = (more: object) => ({ workspaceId: 'ws-1', ...(wake(more) as object) }) as never;
    expect(ownerWordsOf(item({ drafted: true }), writer, () => null)).toBe('');
    expect(ownerWordsOf(item({}), writer, () => null)).toBe('read bank.example');
  });
});
