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
} as const;

export type AccessRequestState = 'open' | 'allowed' | 'denied' | 'dismissed' | 'expired' | 'gone';

export interface AccessRequest {
  id: string;
  botId: string;
  workspaceId: string;
  identity: string;
  repoKey: string;
  kind: FactKind;
  ref: { pr?: number; issue?: number };
  firstAt: number;
  lastAt: number;
  count: number;
  state: AccessRequestState;
  decidedAt?: number;
}

const ID_RE = /^areq-[0-9a-f]{16}$/;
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
  if (!int(r.firstAt) || !int(r.lastAt) || !int(r.count, 1)) return null;
  if (typeof r.state !== 'string' || !(STATES as readonly string[]).includes(r.state)) return null;
  if (r.decidedAt !== undefined && !int(r.decidedAt)) return null;
  return {
    id: r.id, botId: r.botId, workspaceId: r.workspaceId, identity: r.identity, repoKey, kind: r.kind as FactKind, ref,
    firstAt: r.firstAt, lastAt: r.lastAt, count: r.count, state: r.state as AccessRequestState,
    ...(r.decidedAt !== undefined ? { decidedAt: r.decidedAt as number } : {}),
  };
}

export interface AccessRequestStoreOptions {
  now?: () => number;
  newId?: () => string;
  log?: (msg: string, err?: unknown) => void;
}

/** What `note` did with an ask. */
export type AccessNoteResult = 'opened' | 'bumped' | 'suppressed' | 'over_cap';

export class AccessRequestStore {
  private records: AccessRequest[] = [];
  /** Asks past a bot's open cap, counted only. */
  private overflow = new Map<string, number>();
  private readonly persister: FilePersister;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly log: (msg: string, err?: unknown) => void;

  constructor(private readonly file: string, opts: AccessRequestStoreOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.newId = opts.newId ?? (() => `areq-${randomBytes(8).toString('hex')}`);
    this.log = opts.log ?? ((m, e) => console.warn(`[factory] access requests: ${m}`, e ?? ''));
    this.persister = createFilePersister(file, () => this.snapshot());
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
    this.sweep();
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
      this.changed();
      return 'bumped';
    }
    // A Deny or Not now answers that person for that repository.
    const denied = same.find((r) => r.state === 'denied' && r.repoKey === drop.repoKey && (r.decidedAt ?? 0) + ACCESS_REQUEST_LIMITS.DENY_MS > now);
    const quiet = same.find((r) => r.state === 'dismissed' && r.repoKey === drop.repoKey && (r.decidedAt ?? 0) + ACCESS_REQUEST_LIMITS.QUIET_MS > now);
    if (denied || quiet) return 'suppressed';
    const openCount = this.records.filter((r) => r.state === 'open').length;
    const botOpen = this.records.filter((r) => r.state === 'open' && r.botId === drop.botId).length;
    if (botOpen >= ACCESS_REQUEST_LIMITS.OPEN_PER_BOT || openCount >= ACCESS_REQUEST_LIMITS.OPEN_TOTAL) {
      this.overflow.set(drop.botId, (this.overflow.get(drop.botId) ?? 0) + 1);
      return 'over_cap';
    }
    // A Not now whose quiet period passed opens again, its history kept.
    const reopen = same.find((r) => r.repoKey === drop.repoKey && (r.state === 'dismissed' || r.state === 'expired'));
    if (reopen) {
      Object.assign(reopen, { state: 'open', lastAt: now, count: reopen.count + 1, kind: drop.kind, ref: { ...drop.ref }, repoKey: drop.repoKey, workspaceId: drop.workspaceId });
      delete reopen.decidedAt;
    } else {
      this.records.push({
        id: this.newId(), botId: drop.botId, workspaceId: drop.workspaceId, identity: drop.identity, repoKey: drop.repoKey,
        kind: drop.kind, ref: { ...drop.ref }, firstAt: now, lastAt: now, count: 1, state: 'open',
      });
    }
    this.evict();
    this.changed();
    return 'opened';
  }

  get(id: string): AccessRequest | null {
    this.sweep();
    const rec = this.records.find((r) => r.id === id);
    return rec ? { ...rec, ref: { ...rec.ref } } : null;
  }

  /** Records, newest activity first; `open` only the open ones. */
  list(opts: { botId?: string; open?: boolean } = {}): AccessRequest[] {
    this.sweep();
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
    this.evict();
    this.changed();
    return true;
  }

  /** Drop every record of a removed bot. */
  dropBot(botId: string): void {
    const before = this.records.length;
    this.records = this.records.filter((r) => r.botId !== botId);
    this.overflow.delete(botId);
    if (this.records.length !== before) this.changed();
  }

  flush(): Promise<void> {
    return this.persister.settled();
  }

  /** Open records past their expiry become expired; old denials lapse. */
  private sweep(): void {
    const now = this.now();
    let changed = false;
    for (const r of this.records) {
      if (r.state === 'open' && r.lastAt + ACCESS_REQUEST_LIMITS.OPEN_TTL_MS <= now) {
        r.state = 'expired';
        r.decidedAt = now;
        changed = true;
      }
    }
    if (changed) {
      this.evict();
      this.changed();
    }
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
    return { version: FILE_VERSION, requests: this.records };
  }
}

let store: AccessRequestStore | null = null;

export function setAccessRequestStore(s: AccessRequestStore | null): void {
  store = s;
}

export function getAccessRequestStore(): AccessRequestStore | null {
  return store;
}
