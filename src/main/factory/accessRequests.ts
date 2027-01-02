// ─── Access requests — asks a bot dropped because the author may not ask ───
//
// When a forge author's issue or PR would wake a bot but for who may ask it
// (triggerEngine.ts askerDrop), the ask is recorded here for the owner to
// allow or deny. A record holds no words of the asker's: their identity
// (`host/login`), the repository, the fact kind and its PR or issue number,
// when and how often. One open record per bot and identity; a repeat bumps it.
//
// Limits keep a flood bounded: open records per bot and in total, an expiry
// for open ones, a quiet period after Not now, and a suppression after Deny
// whose records are kept apart from the others so no flood can push them out.
// Persisted as `<wmuxDir>/factory/access-requests.json`; an unreadable file
// starts empty. Only main writes it; only the operator reads it.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FACT_KINDS, type FactKind } from '../../shared/facts';
import { normalizeRepoKey } from '../../shared/repoKey';
import { askerIdentity } from '../../shared/botAskers';
import { createFilePersister, readVersionedFile, type FilePersister } from './versionedFile';
import type { AskerDrop } from './triggerEngine';

export const ACCESS_REQUESTS_FILENAME = 'access-requests.json';
const FILE_VERSION = 1;
const DAY_MS = 86_400_000;

export const ACCESS_REQUEST_LIMITS = {
  OPEN_PER_BOT: 20,
  OPEN_TOTAL: 200,
  /** Records kept that are not denied (open ones are bounded above). */
  KEPT_MAX: 500,
  /** Deny records, kept apart so a flood never pushes one out. */
  DENIED_MAX: 1000,
  OPEN_TTL_MS: 14 * DAY_MS,
  DENY_MS: 30 * DAY_MS,
  /** After Not now, the same ask opens again no sooner than this. */
  QUIET_MS: DAY_MS,
  /** A bot gets at most one new card in this window; later asks join it. */
  CARD_BOT_MS: 3_600_000,
  /** At most this many new cards across all bots in CARD_BOT_MS; past it an
   *  ask waits, open, for the window to make room. */
  CARDS_PER_HOUR: 6,
} as const;

export type AccessRequestState = 'open' | 'allowed' | 'denied' | 'dismissed' | 'expired' | 'gone';

export interface AccessRequest {
  id: string;
  botId: string;
  workspaceId: string;
  identity: string;
  repoKey: string;
  kind: FactKind;
  /** `comment`: a mention's comment id (its row links that comment). */
  ref: { pr?: number; issue?: number; comment?: number };
  firstAt: number;
  lastAt: number;
  count: number;
  state: AccessRequestState;
  decidedAt?: number;
  /** The `access_request` card that shows it (it may show other asks of the
   *  same bot too), and when that card was written. */
  cardId?: string;
  cardAt?: number;
}

/** Where the store shows its open asks: one card per batch in the bot's
 *  1:1 with the owner (main/factory/triggerEngine.ts wires it to the room). */
export interface AccessCardPort {
  /** Write a card for this open ask; its id, or null when none was written. */
  post(req: AccessRequest): string | null;
  /** Close a card none of whose asks is open any more; true once it is
   *  closed (or gone), false to try again later. */
  close(workspaceId: string, cardId: string): boolean;
  /** Its asks changed (one joined it, one was bumped): open it again if it
   *  was closed, and mark it changed so the owner's views read it again. */
  refresh(workspaceId: string, cardId: string): boolean;
}

const ID_RE = /^areq-[0-9a-f]{16}$/;
const CARD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BOT_ID_RE = /^bot-[0-9a-f]{8}$/;
const WS_RE = /^[A-Za-z0-9._-]{1,80}$/;
const STATES: readonly AccessRequestState[] = ['open', 'allowed', 'denied', 'dismissed', 'expired', 'gone'];
const FACT_KIND_SET = new Set<string>(FACT_KINDS);

const int = (v: unknown, min = 0): v is number => Number.isSafeInteger(v) && (v as number) >= min;

/** One well-formed stored record, or null. Pure. */
export function parseAccessRequest(raw: unknown): AccessRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !ID_RE.test(r.id)) return null;
  if (typeof r.botId !== 'string' || !BOT_ID_RE.test(r.botId)) return null;
  if (typeof r.workspaceId !== 'string' || !WS_RE.test(r.workspaceId)) return null;
  const repoKey = normalizeRepoKey(r.repoKey);
  if (!repoKey || repoKey !== r.repoKey) return null;
  // The identity must be one this repository's forge would give.
  if (typeof r.identity !== 'string' || askerIdentity(repoKey, r.identity.split('/').slice(1).join('/')) !== r.identity) return null;
  if (typeof r.kind !== 'string' || !FACT_KIND_SET.has(r.kind)) return null;
  const refRaw = (r.ref && typeof r.ref === 'object' && !Array.isArray(r.ref) ? r.ref : {}) as Record<string, unknown>;
  const ref: AccessRequest['ref'] = {};
  if (int(refRaw.pr, 1)) ref.pr = refRaw.pr;
  if (int(refRaw.issue, 1)) ref.issue = refRaw.issue;
  if (int(refRaw.comment, 1)) ref.comment = refRaw.comment;
  if (!int(r.firstAt) || !int(r.lastAt) || !int(r.count, 1)) return null;
  if (typeof r.state !== 'string' || !(STATES as readonly string[]).includes(r.state)) return null;
  if (r.decidedAt !== undefined && !int(r.decidedAt)) return null;
  const card = typeof r.cardId === 'string' && CARD_ID_RE.test(r.cardId) && int(r.cardAt);
  return {
    id: r.id, botId: r.botId, workspaceId: r.workspaceId, identity: r.identity, repoKey, kind: r.kind as FactKind, ref,
    firstAt: r.firstAt, lastAt: r.lastAt, count: r.count, state: r.state as AccessRequestState,
    ...(r.decidedAt !== undefined ? { decidedAt: r.decidedAt as number } : {}),
    ...(card ? { cardId: r.cardId as string, cardAt: r.cardAt as number } : {}),
  };
}

export interface AccessRequestStoreOptions {
  now?: () => number;
  newId?: () => string;
  log?: (msg: string, err?: unknown) => void;
  /** Where open asks are shown; without it no card is written. */
  cards?: AccessCardPort;
  /** Tests: the timer that writes a waiting ask's card once the hour makes room. */
  setTimer?: (fn: () => void, ms: number) => { clear(): void };
}

/** What `note` did with an ask. */
export type AccessNoteResult = 'opened' | 'bumped' | 'suppressed' | 'over_cap';

export class AccessRequestStore {
  private records: AccessRequest[] = [];
  /** Cards closed in this run (a close is not repeated). */
  private readonly closed = new Set<string>();
  /** Cards this run wrote, kept for their hour so the caps hold even after
   *  their records go (a removed bot). */
  private readonly writes = new Map<string, { botId: string; workspaceId: string; at: number }>();
  /** Closes and refreshes that did not land, tried again on the next pass
   *  (kept apart from the records, which a removed bot drops). */
  private readonly pendingClose = new Map<string, string>();
  private readonly pendingRefresh = new Map<string, string>();
  /** Asks past a bot's open cap, counted only. */
  private overflow = new Map<string, number>();
  private readonly persister: FilePersister;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly log: (msg: string, err?: unknown) => void;
  private readonly cards: AccessCardPort | undefined;
  private readonly setTimer: NonNullable<AccessRequestStoreOptions['setTimer']>;
  private timer: { clear(): void } | null = null;

  constructor(private readonly file: string, opts: AccessRequestStoreOptions = {}) {
    this.cards = opts.cards;
    this.setTimer = opts.setTimer ?? ((fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return { clear: () => clearTimeout(t) };
    });
    this.now = opts.now ?? Date.now;
    this.newId = opts.newId ?? (() => `areq-${randomBytes(8).toString('hex')}`);
    this.log = opts.log ?? ((m, e) => console.warn(`[factory] access requests: ${m}`, e ?? ''));
    this.persister = createFilePersister(file, () => this.snapshot(), { durable: true });
  }

  load(): void {
    let raw: Record<string, unknown> | null = null;
    try {
      raw = readVersionedFile(this.file, FILE_VERSION);
    } catch (err) {
      // Set aside, never overwritten: it may hold denials.
      const aside = `${this.file}.unreadable-${this.now()}`;
      try {
        fs.renameSync(this.file, aside);
        this.log(`the file is unreadable; kept as ${path.basename(aside)}, starting empty`, err);
      } catch (renameErr) {
        this.log('the file is unreadable and could not be set aside; starting empty', renameErr);
      }
    }
    const list = Array.isArray(raw?.requests) ? (raw?.requests as unknown[]) : [];
    const seen = new Set<string>();
    this.records = [];
    for (const item of list) {
      const rec = parseAccessRequest(item);
      if (!rec || seen.has(rec.id)) continue;
      seen.add(rec.id);
      this.records.push(rec);
    }
    // Cards written within the hour, kept so the caps hold across a restart.
    const writes = Array.isArray(raw?.cardWrites) ? (raw?.cardWrites as unknown[]) : [];
    this.writes.clear();
    for (const w of writes) {
      const o = (w && typeof w === 'object' ? w : {}) as Record<string, unknown>;
      if (typeof o.id === 'string' && CARD_ID_RE.test(o.id) && typeof o.botId === 'string' && BOT_ID_RE.test(o.botId)
        && typeof o.workspaceId === 'string' && WS_RE.test(o.workspaceId) && int(o.at) && o.at + ACCESS_REQUEST_LIMITS.CARD_BOT_MS > this.now()) {
        this.writes.set(o.id, { botId: o.botId, workspaceId: o.workspaceId, at: o.at });
      }
    }
    this.sweep();
  }

  /** After load, once the room may be up: cards for asks still waiting. */
  resume(): void {
    this.sweep();
    if (this.placeCards()) this.changed();
  }

  /** Record a dropped ask: bump the open record of that bot and identity,
   *  or open one within the caps; quiet after Not now or Deny. */
  note(drop: AskerDrop): AccessNoteResult {
    const now = this.now();
    this.sweep();
    // The bot acts on the drop's repository now: its open asks about another
    // one are gone, so they hold no place under its cap.
    for (const r of this.records) {
      if (r.botId === drop.botId && r.state === 'open' && r.repoKey !== drop.repoKey) {
        r.state = 'gone';
        r.decidedAt = now;
      }
    }
    const same = this.records.filter((r) => r.botId === drop.botId && r.identity === drop.identity);
    const open = same.find((r) => r.state === 'open');
    if (open) {
      open.lastAt = now;
      open.count += 1;
      open.kind = drop.kind;
      open.ref = { ...drop.ref };
      open.repoKey = drop.repoKey;
      this.closeCards();
      this.placeCards();
      if (open.cardId) this.refreshCard(open.workspaceId, open.cardId);
      this.changed();
      return 'bumped';
    }
    // A Deny or Not now answers that person for that repository.
    const denied = same.find((r) => r.state === 'denied' && r.repoKey === drop.repoKey && (r.decidedAt ?? 0) + ACCESS_REQUEST_LIMITS.DENY_MS > now);
    const quiet = same.find((r) => r.state === 'dismissed' && r.repoKey === drop.repoKey && (r.decidedAt ?? 0) + ACCESS_REQUEST_LIMITS.QUIET_MS > now);
    if (denied || quiet) {
      this.closeCards();
      return 'suppressed';
    }
    const openCount = this.records.filter((r) => r.state === 'open').length;
    const botOpen = this.records.filter((r) => r.state === 'open' && r.botId === drop.botId).length;
    if (botOpen >= ACCESS_REQUEST_LIMITS.OPEN_PER_BOT || openCount >= ACCESS_REQUEST_LIMITS.OPEN_TOTAL) {
      this.overflow.set(drop.botId, (this.overflow.get(drop.botId) ?? 0) + 1);
      this.closeCards();
      return 'over_cap';
    }
    // A Not now whose quiet period passed opens again, its history kept.
    const reopen = same.find((r) => r.repoKey === drop.repoKey && (r.state === 'dismissed' || r.state === 'expired'));
    if (reopen) {
      Object.assign(reopen, { state: 'open', lastAt: now, count: reopen.count + 1, kind: drop.kind, ref: { ...drop.ref }, repoKey: drop.repoKey, workspaceId: drop.workspaceId });
      delete reopen.decidedAt;
      // Its old card was closed with it: it is shown again as a new ask.
      delete reopen.cardId;
      delete reopen.cardAt;
    } else {
      this.records.push({
        id: this.newId(), botId: drop.botId, workspaceId: drop.workspaceId, identity: drop.identity, repoKey: drop.repoKey,
        kind: drop.kind, ref: { ...drop.ref }, firstAt: now, lastAt: now, count: 1, state: 'open',
      });
    }
    this.closeCards();
    this.evict();
    this.placeCards();
    this.changed();
    return 'opened';
  }

  get(id: string): AccessRequest | null {
    this.sweep();
    const rec = this.records.find((r) => r.id === id);
    return rec ? { ...rec, ref: { ...rec.ref } } : null;
  }

  /** Records, newest activity first; `open` only the open ones. An open
   *  ask still waiting for a card gets one here once the hour makes room. */
  list(opts: { botId?: string; open?: boolean } = {}): AccessRequest[] {
    this.sweep();
    if (this.placeCards()) this.changed();
    return this.records
      .filter((r) => (!opts.botId || r.botId === opts.botId) && (!opts.open || r.state === 'open'))
      .sort((a, b) => b.lastAt - a.lastAt)
      .map((r) => ({ ...r, ref: { ...r.ref } }));
  }

  /** Asks past a bot's open cap since its last open one was decided. */
  overflowOf(botId: string): number {
    return this.overflow.get(botId) ?? 0;
  }

  /** Every bot with asks past its cap, and how many. */
  overflows(): Record<string, number> {
    return Object.fromEntries(this.overflow);
  }

  /** Close an open record; false when it is not open. */
  decide(id: string, state: 'allowed' | 'denied' | 'dismissed' | 'gone'): boolean {
    this.sweep();
    const rec = this.records.find((r) => r.id === id);
    if (!rec || rec.state !== 'open') return false;
    rec.state = state;
    rec.decidedAt = this.now();
    this.overflow.delete(rec.botId);
    // Close first: eviction may drop the last record naming the card.
    this.closeCards();
    this.refreshOpenCard(rec.cardId);
    this.evict();
    this.changed();
    return true;
  }

  /** Drop every record of a removed bot. */
  dropBot(botId: string): void {
    for (const r of this.records) if (r.botId === botId && r.state === 'open') r.state = 'gone';
    this.closeCards();
    const before = this.records.length;
    this.records = this.records.filter((r) => r.botId !== botId);
    this.overflow.delete(botId);
    if (this.records.length !== before) this.changed();
  }

  /** Stop the waiting-card timer (the module's dispose). */
  dispose(): void {
    this.timer?.clear();
    this.timer = null;
  }

  flush(): Promise<void> {
    return this.persister.settled();
  }

  /** Open records past their expiry become expired; old denials lapse. */
  private sweep(): void {
    const now = this.now();
    let changed = false;
    const expired = new Set<string>();
    for (const r of this.records) {
      if (r.state === 'open' && r.lastAt + ACCESS_REQUEST_LIMITS.OPEN_TTL_MS <= now) {
        r.state = 'expired';
        r.decidedAt = now;
        if (r.cardId) expired.add(r.cardId);
        changed = true;
      }
    }
    if (changed) {
      this.closeCards();
      for (const id of expired) this.refreshOpenCard(id);
      this.evict();
      this.changed();
    }
  }

  /** Give each open ask without a card one: the bot's card written in the
   *  last CARD_BOT_MS (opened again if it was closed), else a new card while
   *  fewer than CARDS_PER_HOUR were written in that window; else it waits,
   *  and a timer tries again once the window makes room. True when a record
   *  changed. */
  private placeCards(): boolean {
    if (!this.cards) return false;
    const now = this.now();
    const window = ACCESS_REQUEST_LIMITS.CARD_BOT_MS;
    // Cards written in the window: the records' and this run's own (a card
    // whose records were dropped still counts until its hour is up).
    const recent = (): Map<string, { botId: string; workspaceId: string; at: number }> => {
      const byCard = new Map<string, { botId: string; workspaceId: string; at: number }>();
      for (const [id, w] of this.writes) if (w.at + window > now) byCard.set(id, w);
      for (const r of this.records) {
        if (r.cardId && r.cardAt !== undefined && r.cardAt + window > now && !byCard.has(r.cardId)) byCard.set(r.cardId, { botId: r.botId, workspaceId: r.workspaceId, at: r.cardAt });
      }
      return byCard;
    };
    let changed = false;
    const refresh = new Map<string, string>(this.pendingRefresh);
    const waiting = this.records.filter((r) => r.state === 'open' && !r.cardId).sort((a, b) => a.lastAt - b.lastAt);
    for (const rec of waiting) {
      const cards = recent();
      const join = [...cards].filter(([, w]) => w.botId === rec.botId && w.workspaceId === rec.workspaceId).sort((a, b) => b[1].at - a[1].at)[0];
      if (join) {
        rec.cardId = join[0];
        rec.cardAt = join[1].at;
        refresh.set(join[0], rec.workspaceId);
        changed = true;
        continue;
      }
      if (cards.size >= ACCESS_REQUEST_LIMITS.CARDS_PER_HOUR) continue;
      let id: string | null = null;
      try {
        id = this.cards.post({ ...rec, ref: { ...rec.ref } });
      } catch (err) {
        this.log('card not written', err);
      }
      if (!id || !CARD_ID_RE.test(id)) continue;
      rec.cardId = id;
      rec.cardAt = now;
      this.writes.set(id, { botId: rec.botId, workspaceId: rec.workspaceId, at: now });
      changed = true;
    }
    for (const [cardId, workspaceId] of refresh) {
      // A retried refresh never reopens a card none of whose asks is open.
      if (this.records.some((r) => r.cardId === cardId && r.state === 'open')) this.refreshCard(workspaceId, cardId);
      else this.pendingRefresh.delete(cardId);
    }
    for (const [id, w] of this.writes) if (w.at + window <= now) this.writes.delete(id);
    this.scheduleWaiting(recent());
    return changed;
  }

  /** While an ask waits for the hourly cap, try again when the oldest card
   *  of the window ages out. */
  private scheduleWaiting(cards: Map<string, { at: number }>): void {
    if (this.timer || !this.records.some((r) => r.state === 'open' && !r.cardId)) return;
    const oldest = Math.min(...[...cards.values()].map((w) => w.at));
    const ms = Number.isFinite(oldest) ? Math.max(1_000, oldest + ACCESS_REQUEST_LIMITS.CARD_BOT_MS - this.now()) : 60_000;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.sweep();
      if (this.placeCards()) this.changed();
    }, ms);
  }

  /** Close each card none of whose asks is open any more; one whose close
   *  did not land is tried again on the next pass. */
  private closeCards(): void {
    if (!this.cards) return;
    const open = new Set(this.records.filter((r) => r.state === 'open' && r.cardId).map((r) => r.cardId));
    const done = new Map<string, string>();
    for (const r of this.records) if (r.cardId && !open.has(r.cardId) && !this.closed.has(r.cardId)) done.set(r.cardId, r.workspaceId);
    for (const [cardId, workspaceId] of this.pendingClose) if (!open.has(cardId)) done.set(cardId, workspaceId);
    for (const [cardId, workspaceId] of done) {
      let ok = false;
      try {
        ok = this.cards.close(workspaceId, cardId);
      } catch (err) {
        this.log('card not closed', err);
      }
      if (ok) {
        this.closed.add(cardId);
        this.pendingClose.delete(cardId);
      } else this.pendingClose.set(cardId, workspaceId);
    }
  }

  /** A card that still shows an open ask after one of its rows closed:
   *  mark it changed so the owner's views read it again. */
  private refreshOpenCard(cardId: string | undefined): void {
    if (!cardId) return;
    const open = this.records.find((r) => r.cardId === cardId && r.state === 'open');
    if (open) this.refreshCard(open.workspaceId, cardId);
  }

  private refreshCard(workspaceId: string, cardId: string): void {
    if (!this.cards) return;
    this.closed.delete(cardId);
    this.pendingClose.delete(cardId);
    let ok = false;
    try {
      ok = this.cards.refresh(workspaceId, cardId);
    } catch (err) {
      this.log('card not refreshed', err);
    }
    if (ok) this.pendingRefresh.delete(cardId);
    else this.pendingRefresh.set(cardId, workspaceId);
  }

  /** Keep at most KEPT_MAX records that are not denied (oldest closed ones
   *  go first; open ones are bounded by their own caps) and DENIED_MAX
   *  denials (oldest decision first). */
  private evict(): void {
    const denied = this.records.filter((r) => r.state === 'denied').sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0));
    const rest = this.records.filter((r) => r.state !== 'denied');
    const open = rest.filter((r) => r.state === 'open');
    const closed = rest.filter((r) => r.state !== 'open').sort((a, b) => (b.decidedAt ?? b.lastAt) - (a.decidedAt ?? a.lastAt));
    const keptClosed = closed.slice(0, Math.max(0, ACCESS_REQUEST_LIMITS.KEPT_MAX - open.length));
    const keep = new Set([...open, ...keptClosed, ...denied.slice(0, ACCESS_REQUEST_LIMITS.DENIED_MAX)].map((r) => r.id));
    if (keep.size !== this.records.length) this.records = this.records.filter((r) => keep.has(r.id));
  }

  private changed(): void {
    void this.persister.schedule().catch((err) => this.log('not saved', err));
  }

  private snapshot(): unknown {
    const now = this.now();
    const cardWrites = [...this.writes].filter(([, w]) => w.at + ACCESS_REQUEST_LIMITS.CARD_BOT_MS > now).map(([id, w]) => ({ id, ...w }));
    return { version: FILE_VERSION, requests: this.records, ...(cardWrites.length > 0 ? { cardWrites } : {}) };
  }
}

let store: AccessRequestStore | null = null;

export function setAccessRequestStore(s: AccessRequestStore | null): void {
  store = s;
}

export function getAccessRequestStore(): AccessRequestStore | null {
  return store;
}
