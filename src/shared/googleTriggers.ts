// Adapted from stablyai/orca@0d01757c8 (src/shared/automation-google-triggers.ts), MIT
//
// ─── Google rules — the Gmail and Calendar rules a bot listens with ────────
//
// A rule names one Google account and what to watch there: new mail
// (`gmail`/`new_email`, with optional sender, recipient, subject and label
// filters) or a meeting about to start (`calendar`/`starting_soon`, N minutes
// before). The poller writes one directed fact per listening bot when a rule
// matches (`mail.received`, `calendar.starting_soon`), and the trigger engine
// wakes that bot only while it still holds the rule the fact names.
//
// Rules live in their own profile field (`BotProfile.googleRules`), never as
// a trigger kind: a build without them drops the field and keeps the bot.
// What a rule's fact carries is fitted here into a byte budget, so a long
// subject or many recipients are cut, never refused.

import type { FactKind } from './facts';

export const GOOGLE_EVENT_SOURCES = ['gmail', 'calendar'] as const;
export type GoogleEventSource = (typeof GOOGLE_EVENT_SOURCES)[number];

// The same caps as a connector rule's filters.
export const MAX_FILTER_LENGTH = 200;
export const MAX_ADDRESSES = 10;
export const MAX_MINUTES_BEFORE = 24 * 60;
/** Rules one bot may hold. */
export const MAX_GOOGLE_RULES = 10;
const RULE_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

/**
 * A Gmail or Calendar rule. `account` is the Google account it listens on;
 * there is no default account.
 */
export type GoogleRule =
  | {
      id: string;
      source: 'gmail';
      event: 'new_email';
      account: string;
      /** Sender addresses or domains; matches only mail whose domain check (DMARC) passed. */
      from?: string[];
      /** Addresses the mail went to (To or Cc). */
      to?: string[];
      /** Matched case-insensitively against the subject. */
      subjectContains?: string;
      /** A Gmail label, by name or id. */
      label?: string;
    }
  | {
      id: string;
      source: 'calendar';
      event: 'starting_soon';
      account: string;
      /** A calendar id; absent means the account's primary calendar. */
      calendar?: string;
      minutesBefore: number;
    };

/** The fact kind each rule's matches are written as. */
export const GOOGLE_FACT_KIND: Readonly<Record<GoogleEventSource, FactKind>> = {
  gmail: 'mail.received',
  calendar: 'calendar.starting_soon',
};

/** The fact kinds only a Google rule wakes on. */
export const GOOGLE_FACT_KINDS: ReadonlySet<FactKind> = new Set<FactKind>(['mail.received', 'calendar.starting_soon']);

export function isGoogleFactKind(kind: unknown): boolean {
  return typeof kind === 'string' && GOOGLE_FACT_KINDS.has(kind as FactKind);
}

/** How a burst of matches becomes one wake: within five minutes, ten at most. */
export const GOOGLE_RULE_BATCH = { windowMs: 5 * 60_000, max: 10 } as const;

export function assertGoogleRule(rule: GoogleRule): void {
  const texts =
    rule.source === 'gmail'
      ? [rule.account, rule.subjectContains, rule.label, ...(rule.from ?? []), ...(rule.to ?? [])]
      : [rule.account, rule.calendar];
  if (
    texts.some((text) => (text?.length ?? 0) > MAX_FILTER_LENGTH)
    || (rule.source === 'gmail' && ((rule.from?.length ?? 0) > MAX_ADDRESSES || (rule.to?.length ?? 0) > MAX_ADDRESSES))
  ) {
    throw new Error(`The ${rule.source}.${rule.event} rule's filters are too long.`);
  }
  if (
    rule.source === 'calendar'
    && (!Number.isInteger(rule.minutesBefore) || rule.minutesBefore < 0 || rule.minutesBefore > MAX_MINUTES_BEFORE)
  ) {
    throw new Error(`calendar.starting_soon takes 0 to ${MAX_MINUTES_BEFORE} minutes before.`);
  }
}

const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function strings(v: unknown): string[] | null | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every(text)) return null;
  return v.map((s) => (s as string).trim().toLowerCase());
}

/** One well-formed rule (a fresh object), or null. Pure. */
export function sanitizeGoogleRule(raw: unknown): GoogleRule | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !RULE_ID_RE.test(r.id) || !text(r.account)) return null;
  const account = r.account.trim().toLowerCase();
  let rule: GoogleRule;
  if (r.source === 'gmail' && r.event === 'new_email') {
    const from = strings(r.from);
    const to = strings(r.to);
    if (from === null || to === null) return null;
    if (r.subjectContains !== undefined && !text(r.subjectContains)) return null;
    if (r.label !== undefined && !text(r.label)) return null;
    rule = {
      id: r.id, source: 'gmail', event: 'new_email', account,
      ...(from?.length ? { from } : {}),
      ...(to?.length ? { to } : {}),
      ...(typeof r.subjectContains === 'string' ? { subjectContains: r.subjectContains.trim() } : {}),
      ...(typeof r.label === 'string' ? { label: r.label.trim() } : {}),
    };
  } else if (r.source === 'calendar' && r.event === 'starting_soon') {
    if (r.calendar !== undefined && !text(r.calendar)) return null;
    rule = {
      id: r.id, source: 'calendar', event: 'starting_soon', account,
      ...(typeof r.calendar === 'string' ? { calendar: r.calendar.trim() } : {}),
      minutesBefore: r.minutesBefore as number,
    };
  } else {
    return null;
  }
  try {
    assertGoogleRule(rule);
  } catch {
    return null;
  }
  return rule;
}

/** Well-formed rules with distinct ids, or null when any is malformed or there are too many. Pure. */
export function sanitizeGoogleRules(raw: unknown): GoogleRule[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_GOOGLE_RULES) return null;
  const out: GoogleRule[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    const rule = sanitizeGoogleRule(item);
    if (!rule || ids.has(rule.id)) return null;
    ids.add(rule.id);
    out.push(rule);
  }
  return out;
}

// ── What a matched rule's fact carries ────────────────────────────────────

/** UTF-8 bytes a Google fact's payload may take, well under the fact log's cap. */
export const GOOGLE_PAYLOAD_BUDGET = 2048;
const SUBJECT_CHARS = 200;
const MAX_LABELS = 20;

const encoder = new TextEncoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** At most `max` code points of `s`, controls replaced by spaces. */
function clip(s: string, max: number): string {
  return Array.from(s.replace(CONTROLS, ' ').trim()).slice(0, max).join('');
}

/** Drops the end of `s` a code point at a time until `fits()` holds. */
function shrink(s: string, fits: (candidate: string) => boolean): string {
  const points = Array.from(s);
  let n = points.length;
  while (n > 0 && !fits(points.slice(0, n).join(''))) n = Math.max(0, n - Math.max(1, Math.ceil(n / 8)));
  return points.slice(0, n).join('');
}

export interface MailReceivedInput {
  account: string;
  messageId: string;
  gmailThreadId: string;
  /** The single sender address; a display name is never kept. */
  from: string;
  fromVerified: boolean;
  to: readonly string[];
  subject: string;
  labels: readonly string[];
  /** Gmail's own date for the mail, for display (the fact's `at` is when it was seen). */
  mailDate: number;
  ruleId: string;
}

/**
 * A `mail.received` payload within GOOGLE_PAYLOAD_BUDGET: recipients and
 * labels are dropped from the end, then the subject is shortened, until it
 * fits. Headers only: no snippet, no body. Pure.
 */
export function mailReceivedPayload(input: MailReceivedInput): Record<string, unknown> {
  const out = {
    account: clip(input.account, MAX_FILTER_LENGTH),
    messageId: clip(input.messageId, 128),
    gmailThreadId: clip(input.gmailThreadId, 128),
    from: clip(input.from, MAX_FILTER_LENGTH),
    fromVerified: input.fromVerified === true,
    to: input.to.slice(0, MAX_ADDRESSES).map((a) => clip(a, MAX_FILTER_LENGTH)),
    subject: clip(input.subject, SUBJECT_CHARS),
    labels: input.labels.slice(0, MAX_LABELS).map((l) => clip(l, 64)),
    mailDate: Number.isFinite(input.mailDate) ? input.mailDate : 0,
    ruleId: clip(input.ruleId, 40),
  };
  while (bytes(out) > GOOGLE_PAYLOAD_BUDGET && out.labels.length > 0) out.labels.pop();
  while (bytes(out) > GOOGLE_PAYLOAD_BUDGET && out.to.length > 0) out.to.pop();
  if (bytes(out) > GOOGLE_PAYLOAD_BUDGET) out.subject = shrink(out.subject, (s) => bytes({ ...out, subject: s }) <= GOOGLE_PAYLOAD_BUDGET);
  return out;
}

export interface CalendarStartingSoonInput {
  account: string;
  calendarId: string;
  eventId: string;
  startMs: number;
  minutesBefore: number;
  title: string;
  location?: string;
  /** The organizer's address only. */
  organizer?: string;
  attendeeCount: number;
  meetUrl?: string;
  ruleId: string;
}

/**
 * A `calendar.starting_soon` payload within GOOGLE_PAYLOAD_BUDGET: the
 * location, then the title, are shortened until it fits. A meet link is kept
 * only when it is a Google Meet one. The description is never carried. Pure.
 */
export function calendarStartingSoonPayload(input: CalendarStartingSoonInput): Record<string, unknown> {
  const meet = typeof input.meetUrl === 'string' && /^https:\/\/meet\.google\.com\/[A-Za-z0-9-]{1,64}$/.test(input.meetUrl) ? input.meetUrl : undefined;
  const out: Record<string, unknown> & { title: string; location?: string } = {
    account: clip(input.account, MAX_FILTER_LENGTH),
    calendarId: clip(input.calendarId, MAX_FILTER_LENGTH),
    eventId: clip(input.eventId, 256),
    startMs: Number.isFinite(input.startMs) ? input.startMs : 0,
    minutesBefore: input.minutesBefore,
    title: clip(input.title, SUBJECT_CHARS),
    ...(input.location ? { location: clip(input.location, SUBJECT_CHARS) } : {}),
    ...(input.organizer ? { organizer: clip(input.organizer, MAX_FILTER_LENGTH) } : {}),
    attendeeCount: Number.isInteger(input.attendeeCount) && input.attendeeCount > 0 ? input.attendeeCount : 0,
    ...(meet ? { meetUrl: meet } : {}),
    ruleId: clip(input.ruleId, 40),
  };
  if (bytes(out) > GOOGLE_PAYLOAD_BUDGET && out.location !== undefined) {
    out.location = shrink(out.location, (s) => bytes({ ...out, location: s }) <= GOOGLE_PAYLOAD_BUDGET);
  }
  if (bytes(out) > GOOGLE_PAYLOAD_BUDGET) out.title = shrink(out.title, (s) => bytes({ ...out, title: s }) <= GOOGLE_PAYLOAD_BUDGET);
  return out;
}
