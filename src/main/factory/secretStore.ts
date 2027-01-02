// ─── The bot secret store — `<wmuxDir>/factory/secrets.json` ───────────────
//
// What the owner types into a bot's secret-request modal, kept as Electron
// safeStorage ciphertext (the OS keychain / DPAPI / the Linux secret
// service) in a 0600 file: `{version:1, secrets:[{name, cipher, label?,
// requestedBy?, createdAt, updatedAt, lastUsed?:{botId, at}}], retired?:
// [{name, cipher, at}], deleted?: [{name, at, bots, connector?}]}`
// (`retired`: replaced and deleted values, encrypted the same way, so they
// stay redacted across restarts; `deleted`: the names the owner deleted and
// the bots that asked for or last used each, so their wakes are told until
// the key is stored again). Main decrypts
// the values once, after the app is ready, and holds them in memory for the
// two uses it has: a worker spawn's env (secretGrants.ts) and redaction
// (secretRedaction.ts). Nothing here returns a value to a caller outside
// main: `list()` is names and use only.
//
// A key with a rule (vaultAccess.ts: which bots, until when) is not in
// `secrets`. Its record, ciphertext and rule are in `secret-rules.json`
// beside this file, `{version:1, items:[{...record, rule}]}`, and its
// ciphertext alone is among `retired` here: a wmux from before the rules
// reads the same version 1 file, masks the value and never hands it out.
// That older wmux drops a retired value after 30 days, so its `at` is kept
// fresh; the key itself is never lost by it.
//
// Lock all (`lock`) is `locked: {at}` in `secret-rules.json`. While it is on
// every key is kept there as one with a rule is (`rule: {}` when it has
// none), so an older wmux gives none of them out either. (Past RETIRED_MAX
// keys that older one masks only the newest; it still gives none out.) A
// copy of `locked` in `secrets.json` keeps the lock when the rules file is
// lost or cannot be read: it is on while either file has it. An unlock takes
// the copy away first, the one in the rules file last.
//
// `release` is the one way a value leaves: it checks the rules, writes the
// use to the log (vaultLog.ts), then gives the values.
//
// Storing is refused when encryption is unavailable or, on Linux, when the
// safeStorage backend is `basic_text` (a hard-coded key, not a keychain):
// the owner is told why, and nothing is written.

import fs from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';
import { BOT_SECRET_LIMITS, isBotSecretName, keyLooksCut, type BotSecretEntry } from '../../shared/botSecret';
import { CONNECTOR_ID_RE } from '../../shared/botConnector';
import { isRedactableSecretValue, secretForms, setRedactedSecrets } from './secretRedaction';
import { parseSecretRule, RULE_BOTS_MAX, ruleRefusal, type SecretRefusal, type SecretRefusalCode, type SecretRule } from './vaultAccess';
import { setVaultLocked } from './vaultLock';
import { SECRET_USES_DIRNAME, SecretUseLog, type SecretUse } from './vaultLog';

export const SECRETS_FILE_VERSION = 1 as const;
const RULES_FILE_VERSION = 1 as const;

/** Why the store cannot encrypt, or 'ok'. */
export type SecretCryptoState = 'ok' | 'unavailable' | 'basic_text';

/** The encryption the store uses (Electron safeStorage in the app). */
export interface SecretCrypto {
  state(): SecretCryptoState;
  encrypt(plain: string): Buffer;
  decrypt(cipher: Buffer): string;
}

/** Electron safeStorage. Call only after the app is ready. */
export function electronSecretCrypto(): SecretCrypto {
  return {
    state() {
      if (!safeStorage?.isEncryptionAvailable?.()) return 'unavailable';
      if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text') return 'basic_text';
      return 'ok';
    },
    encrypt: (plain) => safeStorage.encryptString(plain),
    decrypt: (cipher) => safeStorage.decryptString(cipher),
  };
}

interface StoredSecret {
  name: string;
  /** base64 of the safeStorage ciphertext. */
  cipher: string;
  label?: string;
  requestedBy?: string;
  /** The connection the key was entered for (shared/botConnector.ts): a
   *  connection's key, never handed to a worker as a plain secret. */
  connectorId?: string;
  createdAt: number;
  updatedAt: number;
  lastUsed?: { botId: string; at: number };
}

interface Held {
  record: StoredSecret;
  /** As stored, so a rule a newer wmux set is written back whole. Absent:
   *  every bot's, with no end. */
  rule?: unknown;
  /** null: the ciphertext could not be decrypted on this machine/user. */
  value: string | null;
}

export type SecretSetResult =
  | { ok: true; entry: BotSecretEntry }
  | { ok: false; code: 'encryption_unavailable' | 'basic_text' | 'invalid_name' | 'invalid_value' | 'too_many' | 'write_failed' | 'not_loaded' | 'store_unreadable'; message: string };

export interface SecretStoreOptions {
  /** `<wmuxDir>/factory/secrets.json` */
  file: string;
  crypto: SecretCrypto;
  now?: () => number;
  log?: (msg: string) => void;
  /** Told after every change (the BOT_EVENT `secrets-changed` push). */
  onChange?: () => void;
  /** Where each use is recorded (default: `secret-uses/` beside `file`). */
  uses?: SecretUseLog;
}

/** What is asked for: plain keys by name for `botId`, and keys of the
 *  connections in play (their connection says which bots). No `botId`: the
 *  owner's own use. */
export interface SecretAsk {
  names: readonly string[];
  connectionNames?: readonly string[];
  botId?: string;
  /** Whether the owner said yes to this use of a key that is asked about
   *  first (keyAsk.ts). Absent: no. */
  allowed?: (name: string) => boolean;
}

export type SecretRelease =
  | { ok: true; env: Record<string, string>; useId: string; /** The values as they are now under the same rules, with no new line in the log: for a lease that asks on every request. Null: refused now. */ again: () => Record<string, string> | null }
  | { ok: false; refusal: SecretRefusal };

const RULES_FILENAME = 'secret-rules.json';
/** A restricted key's masking entry is written again when it is older. */
const REFRESH_MS = 24 * 3600_000;

const BOT_ID_MAX = 128;
/** Replaced or deleted values still redacted (workers started before may hold them). */
const RETIRED_MAX = 64;
/** A retired value stays redacted this long after it was replaced. */
const RETIRED_KEEP_MS = 30 * 24 * 3600_000;

/** `value` null: not decryptable in this run; its ciphertext is kept for a
 *  run that can read it. */
interface Retired { name: string; value: string | null; cipher: string; at: number }

function isStoredRetired(raw: unknown): raw is { name: string; cipher: string; at: number } {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return isBotSecretName(r.name) && typeof r.cipher === 'string' && r.cipher.length > 0 && typeof r.at === 'number';
}
const LABEL_MAX = BOT_SECRET_LIMITS.LABEL_MAX;

/** A key the owner deleted: its name only, the bots told about it, and
 *  whether it was a connection's key (entered again in its connection, not
 *  through secret_request). */
interface Deleted { name: string; at: number; bots: string[]; connector?: true }
/** Deleted keys remembered for the bots' wakes (only ones a bot used), the
 *  oldest dropped first. */
const DELETED_MAX = 32;
/** Bots remembered per deleted key. */
const DELETED_BOTS_MAX = 8;

/** A deleted key as a bot's wake reads it. */
export interface DeletedKey { name: string; connector?: true }

function isStoredDeleted(raw: unknown): raw is Deleted {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return isBotSecretName(r.name) && typeof r.at === 'number' && Array.isArray(r.bots) && r.bots.length > 0 && r.bots.length <= DELETED_BOTS_MAX
    && r.bots.every((b) => typeof b === 'string' && b.length > 0 && b.length <= BOT_ID_MAX)
    && (r.connector === undefined || r.connector === true);
}

function isStored(raw: unknown): raw is StoredSecret {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return isBotSecretName(r.name) && typeof r.cipher === 'string' && r.cipher.length > 0 &&
    typeof r.createdAt === 'number' && typeof r.updatedAt === 'number';
}

function cleanRecord(r: StoredSecret): StoredSecret {
  const lastUsed = r.lastUsed && typeof r.lastUsed.botId === 'string' && typeof r.lastUsed.at === 'number'
    ? { botId: r.lastUsed.botId.slice(0, BOT_ID_MAX), at: r.lastUsed.at }
    : undefined;
  return {
    name: r.name,
    cipher: r.cipher,
    ...(typeof r.label === 'string' && r.label ? { label: r.label.slice(0, LABEL_MAX) } : {}),
    ...(typeof r.requestedBy === 'string' && r.requestedBy ? { requestedBy: r.requestedBy.slice(0, BOT_ID_MAX) } : {}),
    ...(typeof r.connectorId === 'string' && CONNECTOR_ID_RE.test(r.connectorId) ? { connectorId: r.connectorId } : {}),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    ...(lastUsed ? { lastUsed } : {}),
  };
}

function entryOf({ record: r, rule }: Pick<Held, 'record' | 'rule'>): BotSecretEntry {
  const known = rule === undefined ? null : parseSecretRule(rule);
  return {
    name: r.name,
    ...(r.label ? { label: r.label } : {}),
    ...(r.requestedBy ? { requestedBy: r.requestedBy } : {}),
    ...(r.connectorId ? { connectorId: r.connectorId } : {}),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    ...(r.lastUsed ? { lastUsed: { ...r.lastUsed } } : {}),
    ...(known ?? {}),
  };
}

/** A rule with nothing in it is no rule. */
function ruleOrNone(rule: SecretRule): SecretRule | undefined {
  return rule.bots !== undefined || rule.endsAt !== undefined || rule.ask ? rule : undefined;
}

const RULES_UNREADABLE: Extract<SecretSetResult, { ok: false }> = {
  ok: false, code: 'store_unreadable', message: `The file of the keys' rules cannot be read, so nothing is saved over it. factory/${RULES_FILENAME} may hold your keys: removing it deletes them. Restore it instead.`,
};

export class SecretStore {
  private held = new Map<string, Held>();
  private loaded = false;
  /** Values replaced or deleted: still redacted, since a worker started
   *  before keeps them in its environment. Kept (encrypted) in the file. */
  private retired: Retired[] = [];
  /** Keys the owner deleted, for the wakes of the bots that used them. */
  private deleted: Deleted[] = [];
  /** The file exists but could not be read: nothing is written over it. */
  private unreadable = false;
  /** The rules file exists but could not be read: it is not written over,
   *  and every name that may have had a rule is refused. */
  private rulesUnreadable = false;
  /** When the owner locked all keys; null: not locked. */
  private lockedAt: number | null = null;
  /** The lock is on disk (false: it may not outlast this run). */
  private lockSaved = false;
  /** A write that failed may have left the lock on disk all the same: an
   *  unlock then has to be written too. */
  private lockMayBeOnDisk = false;
  private lockGeneration = 0;
  private readonly rulesFile: string;
  private readonly uses: SecretUseLog;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;

  constructor(private readonly opts: SecretStoreOptions) {
    this.now = opts.now ?? Date.now;
    this.rulesFile = path.join(path.dirname(opts.file), RULES_FILENAME);
    this.uses = opts.uses ?? new SecretUseLog(path.join(path.dirname(opts.file), SECRET_USES_DIRNAME), this.now);
    this.log = opts.log ?? ((m) => console.warn(`[factory] secrets: ${m}`));
  }

  /** Why storing is refused now, or null. */
  storeRefusal(): Extract<SecretSetResult, { ok: false }> | null {
    if (this.unreadable) {
      return { ok: false, code: 'store_unreadable', message: 'The saved keys file cannot be read, so nothing is saved over it. Fix or remove factory/secrets.json.' };
    }
    return this.cryptoRefusal();
  }

  private cryptoRefusal(): Extract<SecretSetResult, { ok: false }> | null {
    let state: SecretCryptoState;
    try {
      state = this.opts.crypto.state();
    } catch {
      state = 'unavailable';
    }
    if (state === 'unavailable') {
      return { ok: false, code: 'encryption_unavailable', message: 'This system offers no encrypted storage for wmux, so the key was not saved.' };
    }
    if (state === 'basic_text') {
      return { ok: false, code: 'basic_text', message: 'No keyring (such as GNOME Keyring or KWallet) is available, so wmux cannot encrypt the key and did not save it.' };
    }
    return null;
  }

  /** Read and decrypt the file (after the app is ready). A missing file is
   *  an empty store; an unreadable one is logged and treated as empty (and
   *  is not overwritten until a change is made). */
  load(): void {
    this.held.clear();
    this.retired = [];
    this.deleted = [];
    this.unreadable = false;
    this.rulesUnreadable = false;
    let raw: unknown = null;
    let exists = true;
    try {
      raw = JSON.parse(fs.readFileSync(this.opts.file, 'utf8'));
    } catch (err) {
      exists = (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
    }
    const readable = raw && typeof raw === 'object' && (raw as { version?: unknown }).version === SECRETS_FILE_VERSION
      && Array.isArray((raw as { secrets?: unknown }).secrets);
    if (exists && !readable) {
      // Never written over: the owner recovers or removes the file.
      this.unreadable = true;
      this.log(`${path.basename(this.opts.file)} is unreadable or of another version; no secrets are loaded and none are saved until it is fixed`);
    }
    let rewrite = false;
    const list = readable ? (raw as { secrets: unknown[] }).secrets : [];
    // Asked only once there is a value to decrypt: on macOS the first
    // safeStorage call goes to the keychain and blocks the main thread while
    // it answers, so a store with nothing in it never touches it at startup.
    let decryptable: boolean | undefined;
    const canDecrypt = () => (decryptable ??= (readable || !exists) && this.cryptoRefusal() === null);
    const valueOf = (r: { cipher: string }): string | null => {
      if (!canDecrypt()) return null;
      try {
        return this.opts.crypto.decrypt(Buffer.from(r.cipher, 'base64'));
      } catch {
        return null;
      }
    };
    const { items: ruled, lock } = this.readRules();
    const copy = readable ? (raw as { locked?: { at?: unknown } | null }).locked?.at : undefined;
    const lockedAt = lock ?? (typeof copy === 'number' ? copy : null);
    // Only one of the files has it: written to both.
    if (lockedAt !== null && !this.rulesUnreadable && (lock !== lockedAt || copy !== lockedAt)) rewrite = true;
    this.lockedAt = lockedAt;
    this.lockSaved = this.lockMayBeOnDisk = lockedAt !== null;
    setVaultLocked(lockedAt !== null);
    // A key kept there only by the lock has no rule of its own.
    const ruleOf = (rule: unknown): unknown => (lockedAt !== null && rule && typeof rule === 'object' && !Array.isArray(rule) && Object.keys(rule).length === 0 ? undefined : rule);
    const withRule = (rule: unknown): { rule?: unknown } => (ruleOf(rule) === undefined ? {} : { rule });
    for (const item of Array.isArray(list) ? list : []) {
      if (!isStored(item) || this.held.has(item.name)) continue;
      let record = cleanRecord(item);
      // In both files (an older wmux stored the name again, or a move was cut
      // short): the rule stays, with the value stored last.
      const own = ruled.get(record.name);
      if (own) {
        if (own.record.updatedAt >= record.updatedAt) record = own.record;
        ruled.delete(record.name);
        rewrite = true;
      } else if (lockedAt !== null && !this.rulesUnreadable) rewrite = true;
      const value = valueOf(record);
      if (value === null) this.log(`${record.name} cannot be decrypted here; enter it again to use it`);
      this.held.set(record.name, { record, value, ...(own ? withRule(own.rule) : {}) });
    }
    const retired = readable ? (raw as { retired?: unknown }).retired : undefined;
    for (const { record, rule } of ruled.values()) {
      const value = valueOf(record);
      if (value === null) this.log(`${record.name} cannot be decrypted here; enter it again to use it`);
      this.held.set(record.name, { record, value, ...withRule(rule) });
    }
    const now = this.now();
    const masked = new Map((Array.isArray(retired) ? retired : []).filter(isStoredRetired).map((r) => [r.cipher, r.at]));
    const ownCiphers = new Set<string>();
    for (const h of this.held.values()) {
      if (!this.apart(h)) continue;
      ownCiphers.add(h.record.cipher);
      const at = masked.get(h.record.cipher);
      if (at === undefined || now - at > REFRESH_MS) rewrite = true;
    }
    const since = now - RETIRED_KEEP_MS;
    const rest = (Array.isArray(retired) ? retired : []).filter(isStoredRetired).filter((r) => !ownCiphers.has(r.cipher));
    // While the rules cannot be read, an entry may be a restricted key's.
    for (const item of this.rulesUnreadable ? rest : rest.slice(-RETIRED_MAX)) {
      if (item.at < since && !this.rulesUnreadable) continue;
      this.retired.push({ name: item.name, value: valueOf(item), cipher: item.cipher, at: item.at });
    }
    const deleted = readable ? (raw as { deleted?: unknown }).deleted : undefined;
    for (const item of Array.isArray(deleted) ? deleted.slice(-DELETED_MAX) : []) {
      if (!isStoredDeleted(item) || this.held.has(item.name)) continue;
      this.deleted.push({ name: item.name, at: item.at, bots: [...item.bots], ...(item.connector ? { connector: true as const } : {}) });
    }
    this.loaded = true;
    this.publish(false);
    if (rewrite && !this.unreadable) this.persist(this.held);
  }

  /** Kept in the rules file, not in the keys file: it has a rule, or all
   *  keys are locked (never moved there while that file cannot be read). */
  private apart(h: Held, lockedAt = this.lockedAt): boolean {
    return h.rule !== undefined || (lockedAt !== null && !this.rulesUnreadable);
  }

  /** The keys of the rules file, by name, and the owner's lock as it says
   *  (null: none, no such file, or it cannot be read). */
  private readRules(): { items: Map<string, { record: StoredSecret; rule: unknown }>; lock: number | null } {
    const out = new Map<string, { record: StoredSecret; rule: unknown }>();
    try {
      const raw = JSON.parse(fs.readFileSync(this.rulesFile, 'utf8')) as { version?: unknown; items?: unknown; locked?: unknown } | null;
      const items = raw && typeof raw === 'object' && raw.version === RULES_FILE_VERSION && Array.isArray(raw.items) ? raw.items : null;
      if (!items) throw new Error('not a rules file');
      for (const item of items) {
        const rule = (item as { rule?: unknown } | null)?.rule;
        if (!isStored(item) || rule === undefined || rule === null || out.has(item.name)) throw new Error('not a rules entry');
        out.set(item.name, { record: cleanRecord(item), rule });
      }
      const at = raw?.locked === undefined ? null : (raw.locked as { at?: unknown } | null)?.at;
      if (at !== null && typeof at !== 'number') throw new Error('not a lock');
      return { items: out, lock: at };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { items: new Map(), lock: null };
      this.rulesUnreadable = true;
      this.log(`${RULES_FILENAME} is unreadable or of another version; the keys it restricts are not given out until it is fixed`);
      return { items: new Map(), lock: null };
    }
  }

  /** Why keys with rules are not shown, used or saved now, or null. */
  rulesRefusal(): Extract<SecretSetResult, { ok: false }> | null {
    return this.rulesUnreadable ? RULES_UNREADABLE : null;
  }

  /** May have had a rule: its value is masked and the rules cannot be read
   *  (a key replaced lately is refused with them; a connection's key in the
   *  keys file is not, as its connection says which bots). */
  ruleLost(name: string): boolean {
    return this.rulesUnreadable && !this.isConnectorKey(name) && this.retired.some((r) => r.name === name);
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  /** Names and use, never values; oldest first. */
  list(): BotSecretEntry[] {
    return [...this.held.values()].map(entryOf).sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Entered for a connection (its record names one). */
  isConnectorKey(name: string): boolean {
    return !!this.held.get(name)?.record.connectorId;
  }

  /** Stored and usable (decrypted) here. */
  has(name: string): boolean {
    return this.held.get(name)?.value != null;
  }

  /** Stored without the line breaks its key file had: it does not work. */
  looksCut(name: string): boolean {
    return keyLooksCut(this.held.get(name)?.value ?? '');
  }

  /** Stored with line breaks: no header can hold it. */
  hasLines(name: string): boolean {
    return /[\r\n]/.test(this.held.get(name)?.value ?? '');
  }

  /** Store (or replace) one value. */
  set(name: unknown, value: unknown, meta: { label?: string; requestedBy?: string; connectorId?: string } = {}): SecretSetResult {
    if (!this.loaded) return { ok: false, code: 'not_loaded', message: 'The key store is not running yet.' };
    if (!isBotSecretName(name)) {
      return { ok: false, code: 'invalid_name', message: 'The name must be an upper-case env name that reads as a credential (for example NPM_TOKEN or OPENAI_API_KEY).' };
    }
    if (typeof value !== 'string' || value.length < BOT_SECRET_LIMITS.VALUE_MIN || value.length > BOT_SECRET_LIMITS.VALUE_MAX
      || value.includes('\0') || !isRedactableSecretValue(value)) {
      return { ok: false, code: 'invalid_value', message: `The value must be ${BOT_SECRET_LIMITS.VALUE_MIN} to ${BOT_SECRET_LIMITS.VALUE_MAX} characters.` };
    }
    const refusal = this.storeRefusal();
    if (refusal) return refusal;
    const prior = this.held.get(name);
    // A new key is for the bot that asked. One that is stored keeps its rule,
    // and the bot whose card it was entered on may use it too; a value
    // entered after the end date starts without one.
    const asker = meta.connectorId ? undefined : meta.requestedBy;
    let rule = prior ? prior.rule : asker ? { bots: [asker] } : undefined;
    const known = prior && rule !== undefined ? parseSecretRule(rule) : null;
    if (known) {
      const { endsAt, bots, ask } = known;
      rule = ruleOrNone({
        ...(bots ? { bots: asker ? [...new Set([...bots, asker])].slice(-RULE_BOTS_MAX) : bots } : {}),
        ...(endsAt !== undefined && endsAt > this.now() ? { endsAt } : {}),
        ...(ask ? { ask } : {}),
      });
    }
    if (this.ruleLost(name) || (rule !== undefined && this.rulesUnreadable)) return RULES_UNREADABLE;
    if (!prior && this.held.size >= BOT_SECRET_LIMITS.STORED_MAX) {
      return { ok: false, code: 'too_many', message: `At most ${BOT_SECRET_LIMITS.STORED_MAX} keys are kept; delete one first.` };
    }
    let cipher: string;
    try {
      cipher = this.opts.crypto.encrypt(value).toString('base64');
    } catch {
      return { ok: false, code: 'encryption_unavailable', message: 'The key could not be encrypted, so it was not saved.' };
    }
    const at = this.now();
    // A label that holds the value itself is dropped, never kept in clear.
    const forms = secretForms(value);
    const labelOf = (l: string | undefined) => (l && !forms.some((f) => l.includes(f)) ? l : undefined);
    const label = labelOf(meta.label) ?? labelOf(prior?.record.label);
    const record = cleanRecord({
      name,
      cipher,
      ...(label ? { label } : {}),
      ...(prior?.record.requestedBy ? { requestedBy: prior.record.requestedBy } : meta.requestedBy ? { requestedBy: meta.requestedBy } : {}),
      ...(meta.connectorId ? { connectorId: meta.connectorId } : prior?.record.connectorId ? { connectorId: prior.record.connectorId } : {}),
      createdAt: prior?.record.createdAt ?? at,
      updatedAt: at,
      ...(prior?.record.lastUsed ? { lastUsed: prior.record.lastUsed } : {}),
    });
    const next = new Map(this.held);
    const held: Held = { record, value, ...(rule !== undefined ? { rule } : {}) };
    next.set(name, held);
    const retired = prior && prior.value !== value ? this.retiring(name, prior.value, prior.record.cipher) : this.retired;
    // Stored again: no longer a deleted key.
    const deleted = this.deleted.filter((d) => d.name !== name);
    if (!this.persist(next, retired, deleted)) return { ok: false, code: 'write_failed', message: 'The key could not be written to disk.' };
    this.retired = retired;
    this.deleted = deleted;
    this.held = next;
    this.publish(true);
    return { ok: true, entry: entryOf(held) };
  }

  /** Change a stored key's rule: null takes a part of it away (`bots: null`,
   *  every bot; `endsAt: null`, no end; `ask: false`), an absent part stays. */
  setRule(name: string, patch: { bots?: readonly string[] | null; endsAt?: number | null; ask?: boolean }): SecretSetResult {
    const prior = this.held.get(name);
    if (!this.loaded || !prior) return { ok: false, code: 'not_loaded', message: `${name} is not stored.` };
    const refusal = this.storeRefusal();
    if (refusal) return refusal;
    if (this.rulesUnreadable) return RULES_UNREADABLE;
    const known = prior.rule === undefined ? {} : parseSecretRule(prior.rule);
    if (!known) return { ok: false, code: 'store_unreadable', message: `${name} has a rule from a newer wmux. Update wmux to change it.` };
    const bots = patch.bots === undefined ? known.bots : patch.bots ?? undefined;
    const endsAt = patch.endsAt === undefined ? known.endsAt : patch.endsAt ?? undefined;
    const ask = patch.ask === undefined ? known.ask : patch.ask;
    const rule = parseSecretRule({ ...(bots ? { bots: [...new Set(bots)] } : {}), ...(endsAt !== undefined ? { endsAt } : {}), ...(ask ? { ask } : {}) });
    if (!rule) return { ok: false, code: 'invalid_value', message: `A key takes at most ${RULE_BOTS_MAX} bots and a real end date.` };
    const stored = ruleOrNone(rule);
    // Each restricted key needs its masking entry in the keys file, which an
    // older wmux reads only RETIRED_MAX of.
    if (stored && prior.rule === undefined && [...this.held.values()].filter((h) => h.rule !== undefined).length >= RETIRED_MAX) {
      return { ok: false, code: 'too_many', message: `At most ${RETIRED_MAX} keys can have a rule; delete one or open one to every bot first.` };
    }
    // An older wmux reads STORED_MAX of the keys file and drops the rest.
    if (!stored && prior.rule !== undefined && [...this.held.values()].filter((h) => h.rule === undefined).length >= BOT_SECRET_LIMITS.STORED_MAX) {
      return { ok: false, code: 'too_many', message: `At most ${BOT_SECRET_LIMITS.STORED_MAX} keys can be every bot's; delete one first.` };
    }
    const next = new Map(this.held);
    const held: Held = { record: prior.record, value: prior.value, ...(stored ? { rule: stored } : {}) };
    next.set(name, held);
    if (!this.persist(next)) return { ok: false, code: 'write_failed', message: 'The change could not be written to disk.' };
    this.held = next;
    this.publish(true);
    return { ok: true, entry: entryOf(held) };
  }

  /** The owner's lock over every key and sign-in, and whether it is on disk. */
  get locked(): { at: number; saved: boolean } | null {
    return this.lockedAt === null ? null : { at: this.lockedAt, saved: this.lockSaved };
  }

  /** Lock all: at once in this run, then on disk (`saved` false: it could not
   *  be written, so it may end with this run). Unlocking a lock that is on disk
   *  is refused when it cannot be written: it would come back. */
  lock(on: boolean): { ok: true; saved: boolean } | Extract<SecretSetResult, { ok: false }> {
    if (!this.loaded) return { ok: false, code: 'not_loaded', message: 'The key store is not running yet.' };
    if (on) {
      if (this.lockedAt === null) {
        this.lockedAt = this.now();
        this.lockGeneration += 1;
        setVaultLocked(true);
      }
      if (!this.lockSaved && !this.unreadable) this.persist(this.held);
    } else if (this.lockedAt !== null) {
      if (this.lockMayBeOnDisk && (this.unreadable || !this.persist(this.held, this.retired, this.deleted, null))) {
        return { ok: false, code: 'write_failed', message: 'The keys stay locked: the change could not be written to disk.' };
      }
      this.lockedAt = null;
      setVaultLocked(false);
    }
    this.publish(true);
    return { ok: true, saved: this.lockSaved || !on };
  }

  /** Delete one secret. False when it was not stored or the write failed. */
  delete(name: string): boolean {
    if (!this.loaded || this.unreadable || !this.held.has(name) || this.ruleLost(name)) return false;
    const prior = this.held.get(name);
    const next = new Map(this.held);
    next.delete(name);
    const retired = prior ? this.retiring(name, prior.value, prior.record.cipher) : this.retired;
    // Told to the bots that used it until it is stored again; a key no bot
    // used is not remembered.
    const bots = this.botsOf(name);
    const kept = this.deleted.filter((d) => d.name !== name);
    const deleted = bots.length > 0
      ? [...kept, { name, at: this.now(), bots, ...(prior?.record.connectorId ? { connector: true as const } : {}) }].slice(-DELETED_MAX)
      : kept;
    if (!this.persist(next, retired, deleted)) return false;
    this.retired = retired;
    this.deleted = deleted;
    this.held = next;
    this.publish(true);
    return true;
  }

  /** The bots that asked for or last used `name`: whom its deletion is told
   *  to. Empty when it is not stored. */
  botsOf(name: string): string[] {
    const h = this.held.get(name);
    const rule = h?.rule === undefined ? null : parseSecretRule(h.rule);
    return [...new Set([h?.record.requestedBy, h?.record.lastUsed?.botId, ...(rule?.bots ?? [])].filter((b): b is string => !!b))].slice(0, DELETED_BOTS_MAX);
  }

  /** The keys the owner deleted that `botId` asked for or last used, oldest
   *  first: names only. */
  deletedFor(botId: string): DeletedKey[] {
    return this.deleted.filter((d) => d.bots.includes(botId)).map((d) => ({ name: d.name, ...(d.connector ? { connector: true as const } : {}) }));
  }

  /** Why the keys are not given out now, or null: the lock, the rules and
   *  the owner's yes, no value read and nothing recorded. Locked also with no key
   *  named: the use is then a sign-in's. */
  refusal(ask: SecretAsk): SecretRefusal | null {
    if (this.lockedAt !== null) return { code: 'locked', names: [...ask.names, ...(ask.connectionNames ?? [])] };
    return this.accessRefusal(ask) ?? this.askRefusal(ask);
  }

  /** The keys of a bot's use the owner has not said yes to. The owner's own
   *  use (no `botId`) is never asked about. */
  private askRefusal(ask: SecretAsk): SecretRefusal | null {
    const names = this.asking(ask).filter((n) => !ask.allowed?.(n));
    return names.length > 0 ? { code: 'asks', names } : null;
  }

  /** The keys of a bot's use that the owner is asked about first. */
  asking(ask: SecretAsk): string[] {
    if (ask.botId === undefined) return [];
    return [...ask.names, ...(ask.connectionNames ?? [])].filter((n) => {
      const rule = this.held.get(n)?.rule;
      return rule !== undefined && parseSecretRule(rule)?.ask === true;
    });
  }

  /** Those of `names` that count as asked about first for an agent that holds
   *  their values already: also one that is not stored any more, or whose rule
   *  this version does not know. */
  countAsAsking(names: readonly string[]): string[] {
    return names.filter((n) => {
      const h = this.held.get(n);
      if (!h) return true;
      if (h.rule === undefined) return false;
      const rule = parseSecretRule(h.rule);
      return !rule || rule.ask === true;
    });
  }

  /** The keys' own rules, whether all keys are locked or not: who may use
   *  one, for the owner's cards and Settings. A key that is asked about
   *  first is one its bot may use. */
  accessRefusal(ask: SecretAsk): SecretRefusal | null {
    const at = this.now();
    const why = new Map<SecretRefusalCode, string[]>();
    const check = (names: readonly string[], botId: string | undefined): void => {
      for (const n of names) {
        const h = this.held.get(n);
        const code: SecretRefusalCode | null = this.ruleLost(n) ? 'rules_unreadable'
          : h?.value == null ? 'missing'
            : h.rule === undefined ? null : ruleRefusal(parseSecretRule(h.rule), botId, at);
        if (code) why.set(code, [...(why.get(code) ?? []), n]);
      }
    };
    check(ask.names, ask.botId);
    check(ask.connectionNames ?? [], undefined);
    // Missing last: a request for a new key is no way past the others.
    const order: SecretRefusalCode[] = ['rules_unreadable', 'unknown_rule', 'ended', 'not_yours', 'missing'];
    const code = order.find((c) => why.has(c));
    return code ? { code, names: why.get(code)! } : null;
  }

  /** `refusal`, and whether a use could be recorded now: asked before
   *  anything is prepared. */
  readyRefusal(ask: SecretAsk): SecretRefusal | null {
    return this.refusal(ask) ?? (this.uses.writable() ? null : { code: 'log_unwritable', names: [...ask.names, ...(ask.connectionNames ?? [])] });
  }

  /** Give the keys out: the rules again, then the use on disk, then the
   *  values. */
  release(ask: SecretAsk, use: Pick<SecretUse, 'actor' | 'purpose' | 'taskId' | 'title' | 'signIns' | 'allowed'>): SecretRelease {
    const refused = this.refusal(ask);
    if (refused) return { ok: false, refusal: refused };
    const items = [...ask.names, ...(ask.connectionNames ?? [])];
    const useId = this.uses.record({ ...use, ...(ask.botId ? { botId: ask.botId } : {}), items });
    if (useId === null) return { ok: false, refusal: { code: 'log_unwritable', names: items } };
    const generation = this.lockGeneration;
    return { ok: true, env: this.values(items), useId, again: () => (generation !== this.lockGeneration || this.refusal(ask) ? null : this.values(items)) };
  }

  /** The launch the use `useId` was for reported a failure. Best effort. */
  launchFailed(useId: string): void {
    this.uses.launchFailed(useId);
  }

  /** Changes when any of the keys is replaced or removed; holds no value. */
  revision(names: readonly string[]): string {
    return names.map((n) => this.held.get(n)?.record.cipher ?? '').join(' ');
  }

  /** The values of `names`, each checked by `refusal`. */
  private values(names: readonly string[]): Record<string, string> {
    return Object.fromEntries(names.map((n) => [n, this.held.get(n)!.value!]));
  }

  /** Record that a bot's worker received `names`. Best effort. */
  markUsed(names: readonly string[], botId: string): void {
    if (!this.loaded || this.unreadable) return;
    const at = this.now();
    const next = new Map(this.held);
    let changed = false;
    for (const n of names) {
      const h = next.get(n);
      if (!h) continue;
      next.set(n, { ...h, record: { ...h.record, lastUsed: { botId: botId.slice(0, BOT_ID_MAX), at } } });
      changed = true;
    }
    if (!changed || !this.persist(next)) return;
    this.held = next;
    this.publish(true);
  }

  /** The retired list with one more value (the newest kept, one entry per
   *  value). */
  private retiring(name: string, value: string | null, cipher: string): Retired[] {
    const since = this.now() - RETIRED_KEEP_MS;
    const same = (r: Retired) => r.cipher === cipher || (value !== null && r.value === value);
    const next = [...this.retired.filter((r) => !same(r) && (r.at >= since || this.rulesUnreadable)), { name, value, cipher, at: this.now() }];
    return this.rulesUnreadable ? next : next.slice(-RETIRED_MAX);
  }

  private publish(changed: boolean): void {
    const entries: Array<{ name: string; value: string }> = [];
    for (const r of this.retired) if (r.value != null) entries.push({ name: r.name, value: r.value });
    for (const [name, h] of this.held) if (h.value != null) entries.push({ name, value: h.value });
    setRedactedSecrets(entries);
    if (changed) {
      try {
        this.opts.onChange?.();
      } catch { /* a listener never fails a store write */ }
    }
  }

  /** Write both files. The rules file goes first, still holding what `map`
   *  no longer keeps there (and a lock that is being taken off), and is cut
   *  down last: stopped at any point, a key in both files keeps its rule and
   *  a lock holds. False: what is in memory still stands. */
  private persist(map: ReadonlyMap<string, Held>, retired: readonly Retired[] = this.retired, deleted: readonly Deleted[] = this.deleted, lockedAt: number | null = this.lockedAt): boolean {
    // What is on disk now: a lock this run could not write is not.
    const before = this.lockMayBeOnDisk ? this.lockedAt : null;
    const apart = [...map.values()].filter((h) => this.apart(h, lockedAt));
    const prior = [...this.held.values()].filter((h) => this.apart(h, before));
    const leaving = prior.filter((h) => {
      const next = map.get(h.record.name);
      return !next || !this.apart(next, lockedAt);
    });
    const rules = (list: readonly Held[], at: number | null) => ({ version: RULES_FILE_VERSION, ...(at !== null ? { locked: { at } } : {}), items: list.map((h) => ({ ...h.record, rule: h.rule ?? {} })) });
    const at = this.now();
    // The ones kept apart last: an older wmux keeps the newest of the list.
    const masked = [...retired.map((r) => ({ name: r.name, cipher: r.cipher, at: r.at })), ...apart.map((h) => ({ name: h.record.name, cipher: h.record.cipher, at }))];
    // A rules file that cannot be read is not written over.
    const first = !this.rulesUnreadable && (apart.length > 0 || lockedAt !== null);
    if (first && !this.write(this.rulesFile, rules([...apart, ...leaving], lockedAt ?? before))) return false;
    if (lockedAt !== null) this.lockMayBeOnDisk = true;
    const written = this.write(this.opts.file, {
      version: SECRETS_FILE_VERSION,
      secrets: [...map.values()].filter((h) => !this.apart(h, lockedAt)).map((h) => h.record),
      ...(lockedAt !== null ? { locked: { at: lockedAt } } : {}),
      ...(masked.length > 0 ? { retired: masked } : {}),
      ...(deleted.length > 0 ? { deleted: deleted.map((d) => ({ name: d.name, at: d.at, bots: d.bots, ...(d.connector ? { connector: true } : {}) })) } : {}),
    });
    if (!written) {
      if ((!first || this.write(this.rulesFile, rules(prior, before))) && before === null) this.lockMayBeOnDisk = false;
      return false;
    }
    if (!this.rulesUnreadable && (leaving.length > 0 || (lockedAt === null && before !== null)) && !this.write(this.rulesFile, rules(apart, lockedAt))) return false;
    this.lockSaved = this.lockMayBeOnDisk = lockedAt !== null;
    return true;
  }

  private write(file: string, content: unknown): boolean {
    const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      // Synced before it takes the file's name: a power cut leaves the old
      // file or the whole new one, never an empty one.
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(content)}\n`, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, file);
      try {
        fs.chmodSync(file, 0o600);
      } catch { /* Windows: ACLs, not modes */ }
      return true;
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* never written */ }
      this.log(`${path.basename(file)} not written: ${(err as NodeJS.ErrnoException)?.code ?? 'error'}`);
      return false;
    }
  }
}

let current: SecretStore | null = null;

/** The running app's store (set by the secrets module's start), or null. */
export function getSecretStore(): SecretStore | null {
  return current;
}

export function setSecretStore(next: SecretStore | null): void {
  current = next;
  if (!next) {
    setRedactedSecrets([]);
    setVaultLocked(false);
  }
}
