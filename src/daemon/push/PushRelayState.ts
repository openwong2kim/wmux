// What the daemon remembers about a push relay between sends and restarts:
// which tokens Apple refused, the receipt the relay gave for a token, and
// whether the relay said its service has ended.
//
// Everything is keyed by the relay's address, so nothing learnt from one relay
// (a receipt least of all) is used with another. A token is part of a hash
// here, never stored: the roster (DeviceStore) is the one place that holds it.
//
// Losing this file costs one more refused send per token and one request that
// needs a new receipt, so an unreadable one simply starts empty.

import crypto from 'node:crypto';
import path from 'node:path';
import { scheduleTokenFileReHarden } from '../../shared/security';
import { atomicReadJSONSync, atomicWriteJSONSync } from '../util/atomicWrite';

export const PUSH_RELAY_STATE_FILE = 'push-relay-state.json';

/** A refused token gets one more try after this long. */
export const PUSH_REFUSAL_HOLD_MS = 24 * 3_600_000;
/** A relay whose service ended is asked again after this long. */
export const PUSH_SERVICE_ENDED_RECHECK_MS = 24 * 3_600_000;

/** A token nobody sent to for this long is forgotten. */
const TOKEN_KEEP_MS = 60 * 24 * 3_600_000;
const TOKENS_MAX = 200;
const HASH_RE = /^[0-9a-f]{64}$/;
/** An opaque receipt worth keeping. Its meaning is the relay's business. */
const RECEIPT_RE = /^[A-Za-z0-9._~-]{16,256}$/;

/** The token a push is sent to, as one relay sees it. */
export interface RelayTokenId {
  relayUrl: string;
  apnsToken: string;
  apnsEnvironment?: 'development' | 'production';
}

interface TokenState {
  /** Last change, for pruning. */
  at: number;
  refusedAt?: number;
  receipt?: string;
}

interface RelayState {
  endedAt: number;
  askedAt: number;
}

interface StateFileV1 {
  v: 1;
  tokens: Record<string, TokenState>;
  relays: Record<string, RelayState>;
}

export interface PushRelayStateOptions {
  /** The wmux data folder. Absent = kept in memory only. */
  dir?: string;
  now?: () => number;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** Test seams. */
  write?: (filePath: string, data: unknown) => void;
  scheduleHarden?: (filePath: string) => void;
}

function hash(...parts: string[]): string {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

const relayKey = (relayUrl: string): string => hash('relay', relayUrl.replace(/\/+$/, ''));

const tokenKey = (id: RelayTokenId): string =>
  hash('token', id.relayUrl.replace(/\/+$/, ''), id.apnsEnvironment ?? '', id.apnsToken.toLowerCase());

export function isRelayReceipt(value: unknown): value is string {
  return typeof value === 'string' && RECEIPT_RE.test(value);
}

export class PushRelayState {
  private readonly filePath: string | null;
  private readonly now: () => number;
  private readonly opts: PushRelayStateOptions;
  private readonly tokens = new Map<string, TokenState>();
  private readonly relays = new Map<string, RelayState>();
  private writeFailed = false;

  constructor(opts: PushRelayStateOptions = {}) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.filePath = opts.dir ? path.join(opts.dir, PUSH_RELAY_STATE_FILE) : null;
    this.load();
  }

  /** Apple refused this token less than a day ago. */
  isRefused(id: RelayTokenId): boolean {
    const at = this.tokens.get(tokenKey(id))?.refusedAt;
    return at !== undefined && this.within(at, PUSH_REFUSAL_HOLD_MS);
  }

  noteRefused(id: RelayTokenId): void {
    this.change(id, (t) => ({ ...t, refusedAt: this.now() }));
  }

  receipt(id: RelayTokenId): string | undefined {
    return this.tokens.get(tokenKey(id))?.receipt;
  }

  /** Apple accepted it: no refusal stands, and the relay may have given a receipt. */
  noteAccepted(id: RelayTokenId, receipt: string | undefined): void {
    const kept = this.tokens.get(tokenKey(id));
    const next = receipt ?? kept?.receipt;
    if (kept?.refusedAt === undefined && next === kept?.receipt) return;
    this.change(id, () => ({ at: 0, ...(next !== undefined ? { receipt: next } : {}) }));
  }

  /** The token is gone for good. */
  forget(id: RelayTokenId): void {
    if (this.tokens.delete(tokenKey(id))) this.save();
  }

  /** Since when this relay says its service has ended, or null. */
  serviceEndedSince(relayUrl: string): number | null {
    return this.relays.get(relayKey(relayUrl))?.endedAt ?? null;
  }

  /** May a send go to this relay now? Once a day while its service has ended. */
  mayAsk(relayUrl: string): boolean {
    const state = this.relays.get(relayKey(relayUrl));
    return !state || !this.within(state.askedAt, PUSH_SERVICE_ENDED_RECHECK_MS);
  }

  /** A relay whose service has ended is being asked again. Noted before the
   *  answer, so one that does not answer is not asked on every send. */
  noteAsked(relayUrl: string): void {
    const state = this.relays.get(relayKey(relayUrl));
    if (!state) return;
    state.askedAt = this.now();
    this.save();
  }

  noteServiceEnded(relayUrl: string): void {
    const key = relayKey(relayUrl);
    const at = this.now();
    this.relays.set(key, { endedAt: this.relays.get(key)?.endedAt ?? at, askedAt: at });
    this.save();
  }

  noteServiceAnswers(relayUrl: string): void {
    if (this.relays.delete(relayKey(relayUrl))) this.save();
  }

  /** A time in the future (the clock was set back) is not within anything. */
  private within(at: number, ms: number): boolean {
    const age = this.now() - at;
    return age >= 0 && age < ms;
  }

  private change(id: RelayTokenId, fn: (t: TokenState) => TokenState): void {
    const key = tokenKey(id);
    const at = this.now();
    this.tokens.set(key, { ...fn(this.tokens.get(key) ?? { at }), at });
    this.save();
  }

  private load(): void {
    if (!this.filePath) return;
    let raw: unknown;
    try {
      raw = atomicReadJSONSync<unknown>(this.filePath);
    } catch {
      return;
    }
    if (!isObject(raw) || raw['v'] !== 1) return;
    for (const [key, t] of Object.entries(isObject(raw['tokens']) ? raw['tokens'] : {})) {
      if (!HASH_RE.test(key) || !isObject(t) || !isTime(t['at'])) continue;
      this.tokens.set(key, {
        at: t['at'],
        ...(isTime(t['refusedAt']) ? { refusedAt: t['refusedAt'] } : {}),
        ...(isRelayReceipt(t['receipt']) ? { receipt: t['receipt'] } : {}),
      });
    }
    for (const [key, r] of Object.entries(isObject(raw['relays']) ? raw['relays'] : {})) {
      if (!HASH_RE.test(key) || !isObject(r) || !isTime(r['endedAt']) || !isTime(r['askedAt'])) continue;
      this.relays.set(key, { endedAt: r['endedAt'], askedAt: r['askedAt'] });
    }
  }

  private save(): void {
    const cutoff = this.now() - TOKEN_KEEP_MS;
    const newest = [...this.tokens].filter(([, t]) => t.at >= cutoff).sort((a, b) => b[1].at - a[1].at).slice(0, TOKENS_MAX);
    this.tokens.clear();
    for (const [key, t] of newest) this.tokens.set(key, t);
    if (!this.filePath) return;
    const file: StateFileV1 = { v: 1, tokens: Object.fromEntries(this.tokens), relays: Object.fromEntries(this.relays) };
    try {
      (this.opts.write ?? atomicWriteJSONSync)(this.filePath, file);
      // A receipt is not for other accounts of this machine.
      (this.opts.scheduleHarden ?? scheduleTokenFileReHarden)(this.filePath);
      this.writeFailed = false;
    } catch (err) {
      // Still right in memory; a restart costs one more try per token.
      if (!this.writeFailed) this.opts.log?.('warn', `[push] ${PUSH_RELAY_STATE_FILE} not written: ${err instanceof Error ? err.message : String(err)}`);
      this.writeFailed = true;
    }
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isTime(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}
