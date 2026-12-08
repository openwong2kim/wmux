import { describe, it, expect } from 'vitest';
import {
  GOOGLE_PAYLOAD_BUDGET,
  MAX_GOOGLE_RULES,
  calendarStartingSoonPayload,
  mailReceivedPayload,
  sanitizeGoogleRule,
  sanitizeGoogleRules,
} from '../googleTriggers';
import { DIRECTED_FACT_KINDS, FACT_KINDS, factAddressee, factDedupeKey } from '../facts';

const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;
const gmail = { id: 'r1', source: 'gmail', event: 'new_email', account: 'Me@Example.com' };

describe('Google rules', () => {
  it('keeps a well-formed rule, normalised, and names its account', () => {
    expect(sanitizeGoogleRule({ ...gmail, from: ['Boss@Acme.com', 'acme.com'], subjectContains: ' invoice ', label: 'Work' })).toEqual({
      id: 'r1', source: 'gmail', event: 'new_email', account: 'me@example.com', from: ['boss@acme.com', 'acme.com'], subjectContains: 'invoice', label: 'Work',
    });
    expect(sanitizeGoogleRule({ id: 'c1', source: 'calendar', event: 'starting_soon', account: 'me@example.com', minutesBefore: 10 }))
      .toEqual({ id: 'c1', source: 'calendar', event: 'starting_soon', account: 'me@example.com', minutesBefore: 10 });
  });

  it('refuses a rule without an account, a filter over its caps, or a bad minutes-before', () => {
    expect(sanitizeGoogleRule({ ...gmail, account: '' })).toBeNull();
    expect(sanitizeGoogleRule({ ...gmail, subjectContains: 'x'.repeat(201) })).toBeNull();
    expect(sanitizeGoogleRule({ ...gmail, from: Array.from({ length: 11 }, (_, i) => `a${i}@x.com`) })).toBeNull();
    expect(sanitizeGoogleRule({ ...gmail, event: 'starting_soon' })).toBeNull();
    for (const minutesBefore of [-1, 1441, 2.5, '5']) {
      expect(sanitizeGoogleRule({ id: 'c', source: 'calendar', event: 'starting_soon', account: 'a@b.c', minutesBefore })).toBeNull();
    }
  });

  it('refuses duplicate ids and more rules than a bot may hold', () => {
    expect(sanitizeGoogleRules([gmail, gmail])).toBeNull();
    expect(sanitizeGoogleRules(Array.from({ length: MAX_GOOGLE_RULES + 1 }, (_, i) => ({ ...gmail, id: `r${i}` })))).toBeNull();
    expect(sanitizeGoogleRules([])).toEqual([]);
    // Reading a stored profile skips what it cannot read and keeps the rest.
    expect(sanitizeGoogleRules([{ ...gmail, event: 'new_v2' }, gmail, gmail], { read: true })).toEqual([sanitizeGoogleRule(gmail)]);
  });
});

describe('Google fact payloads', () => {
  it('fits a multibyte subject and ten long recipients into the byte budget, headers only', () => {
    const payload = mailReceivedPayload({
      account: 'me@example.com', messageId: 'm1', gmailThreadId: 't1', from: 'a@b.com', fromVerified: true,
      to: Array.from({ length: 10 }, (_, i) => `${'수신자'.repeat(30)}${i}@example.com`),
      subject: '제목 😀 '.repeat(100), labels: Array.from({ length: 30 }, (_, i) => `Label_${i}`), mailDate: 5, ruleId: 'r1',
    });
    expect(bytes(payload)).toBeLessThanOrEqual(GOOGLE_PAYLOAD_BUDGET);
    expect(Object.keys(payload).sort()).toEqual(['account', 'from', 'fromVerified', 'gmailThreadId', 'labels', 'mailDate', 'messageId', 'ruleId', 'subject', 'to']);
    expect(payload).not.toHaveProperty('threadId');
    expect((payload.subject as string).startsWith('제목')).toBe(true);
    expect(payload.subject).not.toMatch(/[\ud800-\udbff]$/);
  });

  it('caps addresses and ids by bytes too, so the fixed fields alone always fit', () => {
    const wide = '\u{1F600}'.repeat(300);
    const quoted = '"\\'.repeat(300);
    const mailOut = mailReceivedPayload({ account: wide, messageId: quoted, gmailThreadId: wide, from: quoted, fromVerified: false, to: [wide], subject: wide, labels: [], mailDate: 1, ruleId: 'r1' });
    expect(bytes(mailOut)).toBeLessThanOrEqual(GOOGLE_PAYLOAD_BUDGET);
    expect((mailOut.account as string).length).toBeLessThanOrEqual(256);
    const cal = calendarStartingSoonPayload({ account: wide, calendarId: quoted, eventId: wide, startMs: 1, minutesBefore: 5, title: wide, location: quoted, organizer: wide, attendeeCount: 1, ruleId: 'c1' });
    expect(bytes(cal)).toBeLessThanOrEqual(GOOGLE_PAYLOAD_BUDGET);
    expect(mailReceivedPayload({ account: 'a\ud800b', messageId: 'm', gmailThreadId: 't', from: 'f', fromVerified: false, to: [], subject: 's', labels: [], mailDate: 1, ruleId: 'r' }).account).toBe('a\ufffdb');
  });

  it('keeps a rule id and an account at their full rule length, so the fact still names its rule', () => {
    const ruleId = 'r'.repeat(40);
    const account = `${'a'.repeat(188)}@example.com`;
    const out = mailReceivedPayload({ account, messageId: 'm', gmailThreadId: 't', from: 'f', fromVerified: false, to: [], subject: 's', labels: [], mailDate: 1, ruleId });
    expect(out.ruleId).toBe(ruleId);
    expect(out.account).toBe(account);
  });

  it('strips controls and keeps only a Google Meet link', () => {
    const payload = calendarStartingSoonPayload({
      account: 'me@example.com', calendarId: 'primary', eventId: 'e1', startMs: 1000, minutesBefore: 5,
      title: 'Plan\nreview now', location: 'Room 1', attendeeCount: 3, meetUrl: 'https://evil.example/meet', ruleId: 'c1',
    });
    expect(payload.title).toBe('Plan review now');
    expect(payload).not.toHaveProperty('meetUrl');
    expect(calendarStartingSoonPayload({
      account: 'a', calendarId: 'primary', eventId: 'e', startMs: 1, minutesBefore: 0, title: 't', attendeeCount: 0,
      meetUrl: 'https://meet.google.com/abc-defg-hij', ruleId: 'c',
    }).meetUrl).toBe('https://meet.google.com/abc-defg-hij');
  });
});

describe('Google fact kinds', () => {
  it('are known, directed, and keyed per bot; without a bot there is no key, so no fact', () => {
    expect(FACT_KINDS).toEqual(expect.arrayContaining(['mail.received', 'calendar.starting_soon']));
    expect(DIRECTED_FACT_KINDS.has('mail.received') && DIRECTED_FACT_KINDS.has('calendar.starting_soon')).toBe(true);
    const mail = { kind: 'mail.received' as const, at: 1, ref: { botId: 'bot-00000001' }, payload: { account: 'me@example.com', messageId: 'm1' } };
    expect(factDedupeKey(mail)).toBe('mail.received:bot-00000001:me@example.com:m1');
    expect(factDedupeKey({ ...mail, ref: {} })).toBeNull();
    expect(factDedupeKey({ ...mail, payload: { account: 'me@example.com' } })).toBeNull();
    expect(factAddressee({ kind: 'mail.received', ref: { botId: 'bot-00000001' } })).toBe('bot-00000001');
    const cal = { kind: 'calendar.starting_soon' as const, at: 1, ref: { botId: 'bot-00000001' }, payload: { account: 'a', calendarId: 'primary', eventId: 'e', startMs: 10, minutesBefore: 5 } };
    expect(factDedupeKey(cal)).toBe('calendar.starting_soon:bot-00000001:a:primary:e:10:5');
    // Event ids are unique within one calendar only.
    expect(factDedupeKey({ ...cal, payload: { ...cal.payload, calendarId: 'team' } })).not.toBe(factDedupeKey(cal));
    expect(factDedupeKey({ ...cal, payload: { ...cal.payload, startMs: 11 } })).not.toBe(factDedupeKey(cal));
  });
});
