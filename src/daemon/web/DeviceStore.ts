import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { scheduleTokenFileReHarden, secureWriteTokenFile } from '../../shared/security';
import { DeviceAuditLog, type DeviceActor } from './deviceAudit';
import { normalizeDeviceKind, type DeviceKind } from '../../shared/web';
import { DEVICE_GRANT_CREATE_WORKSPACE } from '../../shared/sshPcContract';
import { UNUSED_HINT_DAYS, localDate, unusedEndsAt, unusedWarningDue, warningHour } from './unusedDevices';

/**
 * M3 — the per-device credential roster for `wmux web` (`devices.json`).
 *
 * Replaces "every paired phone shares the server-wide bearer token" with a
 * credential per device that can be revoked on its own. The credential is
 * `<deviceId>.<secret>`: the id is a public handle, the secret is 256 bits of
 * CSPRNG that exists in exactly two places — the phone, and (as a salted hash)
 * `devices.json`. Parsing that string and checking the server-wide OPERATOR
 * token belong to `WebTerminalServer`; this module only ever answers about a
 * device, and never learns the operator's secret.
 *
 * ── What is on disk, and what is not ───────────────────────────────────────
 * The secret is NEVER persisted. Each record carries a per-device salt and the
 * scrypt output for that secret, so nobody can sign in as a device with what the
 * file holds. That is what lets the ACL hardening below be deferred instead of
 * blocking the write.
 *
 * It does hold the roster (names, times, grants) and each phone's push
 * registration: its APNs and Live Activity tokens and its public key. They are
 * not credentials for this server, but they are the phone's push addresses, so
 * the file is kept readable by the owner's account only: mode 0600, and on
 * Windows an owner-only ACL that is set again shortly after each rewrite.
 *
 * ── Hashing parameters, and why they are deliberately modest ───────────────
 * scrypt, N=4096 (2^12), r=8, p=1, 32-byte key, 16-byte per-device salt,
 * parameters stored PER RECORD so they can be raised later without a flag day.
 *
 * N=4096 rather than the password-grade 2^14-2^17 because the input is not a
 * password: `mint` generates 32 CSPRNG bytes (256 bits), so guessing the secret
 * from the hash is infeasible at ANY work factor, and the thing scrypt actually
 * buys here is the per-device salt — no precomputation, no cross-device or
 * cross-file reuse of work.
 *
 * Against that, cost is a real liability. Derivation is `scryptSync`, so it
 * blocks the daemon's event loop — the same loop that pumps PTY bytes to every
 * pane — and anyone who can reach the port can force one derivation per request
 * by presenting a known device id with a wrong secret. 2^12 keeps that at
 * roughly 10-15ms / 4 MiB instead of the ~60-90ms / 16 MiB of 2^14, an order of
 * magnitude less stall per hostile request for no meaningful loss against a
 * 256-bit secret. (`scryptSync` over the async form on purpose: the async one
 * runs on libuv's 4-thread pool, which is shared with every fs operation the
 * daemon makes, so saturating it would stall session writes instead. Neither
 * form is a DEFENCE — request rate limiting at the HTTP layer is — but this one
 * fails in the more predictable direction.)
 *
 * The derived-key cache below removes the cost from LEGITIMATE traffic
 * entirely: a device pays one derivation per daemon boot, then a bare SHA-256.
 */

const STATE_FILE = 'devices.json';

/**
 * What `resolve` answers, and the shape `WebTerminalServer.WebDeviceResolver`
 * consumes STRUCTURALLY — the server deliberately does not import this module,
 * so the two are bound together only where the daemon injects one into the
 * other (`src/daemon/index.ts`), which is where tsc checks they still match.
 *
 * `unknown` and `revoked` are kept distinct so the phone can say "this device
 * was removed" instead of the generic 401 a mistyped credential earns. A wrong
 * SECRET on a known device is `unknown`, never `revoked`: the answer must not
 * tell a guesser which half of the credential was right.
 *
 * `cause: 'unused'` beside `revoked`: nobody removed the device, it ended by
 * itself after 90 days without use.
 */
export type DeviceAuthResult =
  | { ok: true; deviceId: string; name?: string; allowInput: boolean; canCreateWorkspace?: true }
  | { ok: false; reason: 'unknown' | 'revoked'; cause?: 'unused' };

export type DeviceBatchRevocationCause =
  | 'token-rotation'
  | 'transport-change'
  | 'operator-stop';

interface PendingRevocationAudit {
  name?: string;
  reason?: DeviceBatchRevocationCause;
  /** Who asked, for a single-device revoke. A batch cause names itself. */
  actor?: DeviceActor;
  /**
   * The audit line was already written when the first write failed, so the
   * flush after a later successful write must not add a second one.
   */
  audited?: boolean;
}

/** Outcome of `setInput`. Fail-closed like revoke: `ok` means the grant is ON DISK. */
export interface DeviceSetInputResult {
  ok: boolean;
  reason?: 'not-found' | 'revoked' | 'persist-failed';
  /** True only when this call changed the grant the device holds in memory. */
  changed: boolean;
  /**
   * True when the grant already held this value in memory but an earlier
   * write of it failed, so this call re-attempted that write.
   */
  retried?: boolean;
}

/**
 * The operator's roster view. Carries NO secret material — not the secret, not
 * its hash, not the salt — so it is safe for any surface that can already reach
 * the daemon control pipe.
 */
export interface DeviceSummary {
  deviceId: string;
  /** Operator-chosen label, required at pair time: a roster of UUIDs is unusable. */
  name: string;
  createdAt: number;
  /** Last successful auth (in memory always; persisted at most once a minute). */
  lastSeenAt: number;
  /** Resolved input grant — what this device can actually do right now. */
  allowInput: boolean;
  /** Set once, never cleared — revocation is permanent; a device re-pairs to return. */
  revokedAt?: number;
  /** What the device said it was at pairing. Display only; `unknown` for legacy records. */
  kind: DeviceKind;
  /** Set beside `revokedAt` when the device ended by itself (see unusedDevices.ts). */
  endedBy?: 'unused';
  /** Only near the end: days without use, and how many more such days end it. */
  unused?: { days: number; daysLeft: number };
}

/**
 * The one and only time a device secret exists outside the device. Never
 * persisted, never logged, never returned twice — a phone that loses it
 * re-pairs.
 *
 * NO FIXED END, deliberately (contract §7): a TTL on a phone credential runs out
 * while the phone is in a pocket, with nobody at the desktop to re-pair — the
 * exact situation phone access exists for. It ends by revocation, or by itself
 * after 90 days without use (`checkUnused`); a device in use never ends.
 */
export interface MintedDevice {
  deviceId: string;
  deviceSecret: string;
  name: string;
  createdAt: number;
  /** The grant this device was minted with, echoed so the pairing surface can confirm it. */
  allowInput: boolean;
}

/** Outcome of `daemon.web.deviceRevoke`. Fail-closed: `ok` means PERSISTED. */
export interface DeviceRevokeResult {
  ok: boolean;
  reason?: 'not-found' | 'persist-failed';
}

/**
 * Separator between the public handle and the secret in `<deviceId>.<secret>`.
 * The server owns the parsing (it holds the private twin of this constant); the
 * store only needs it to refuse a minted or loaded id that would be ambiguous.
 */
const DEVICE_CREDENTIAL_SEPARATOR = '.';

/** 256 bits of CSPRNG. The reason the KDF work factor can stay modest. */
export const DEVICE_SECRET_BYTES = 32;
export const DEVICE_SALT_BYTES = 16;

export interface DeviceKdfParams {
  algo: 'scrypt';
  N: number;
  r: number;
  p: number;
  keylen: number;
}

/** Parameters NEW records are minted with. Existing records use their own. */
export const DEVICE_KDF: Readonly<DeviceKdfParams> = Object.freeze({
  algo: 'scrypt' as const,
  N: 4096,
  r: 8,
  p: 1,
  keylen: 32,
});

/**
 * scrypt needs 128*N*r bytes (4 MiB at our parameters); Node's default ceiling
 * is 32 MiB. Passed explicitly so a future parameter bump fails loudly at the
 * call site instead of throwing `memory limit exceeded` on a live auth.
 */
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

/**
 * How many REVOKED records ride along. Active devices are never pruned. Beyond
 * this many revocations the oldest tombstones drop, and a credential from one
 * of them resolves as `unknown` rather than `revoked` — a copy downgrade only;
 * the device is refused either way, and the audit log keeps the full history.
 */
export const REVOKED_HISTORY_CAP = 50;

/**
 * `lastSeenAt` is updated in memory on every successful auth but persisted at
 * most this often per device. Without the throttle a phone holding an SSE
 * stream open would rewrite the roster on every reconnect.
 */
export const LAST_SEEN_PERSIST_MS = 60_000;

/**
 * How long writes are batched before the deferred ACL re-harden runs.
 *
 * Each re-harden spawns PowerShell (or icacls), which costs 1.8-3.8s of
 * background work under AV. Without batching, a burst of writes — a pairing
 * followed by the new device's first `lastSeenAt`, or several devices
 * reconnecting at once — would spawn one per write. The debounce is
 * trailing-edge, so the LAST write of any burst is still hardened within this
 * window; it collapses the count, never skips the tightening.
 */
const HARDEN_DEBOUNCE_MS = 5_000;

/** Verified-secret cache bound. Far more than the devices any human pairs. */
const VERIFIED_CACHE_CAP = 64;

/** Roster labels are operator-facing, not identifiers; bound them. */
const DEVICE_NAME_MAX = 64;

/**
 * APNs device tokens are 32 bytes of hex today; Apple reserves the right to
 * grow them. Same bound the relay applies, so a token this store accepts cannot
 * be one the relay refuses.
 */
const APNS_TOKEN_PATTERN = /^[0-9a-f]{64,200}$/;
/** ActivityKit tokens: longer than a device token, no documented fixed length. */
const LIVE_ACTIVITY_TOKEN_PATTERN = /^[0-9a-f]{64,512}$/;

/** X25519 public key size. Mirrors PUSH_X25519_KEY_BYTES in pushEnvelope. */
const PUSH_PUBLIC_KEY_BYTES = 32;

/**
 * Label for a device paired without a name. Exported so the server and any
 * roster UI can recognise it rather than hard-coding the same string.
 */
export const UNNAMED_DEVICE = 'Unnamed device';

/**
 * What a device registers so the daemon can push to it. NEITHER FIELD IS A
 * SECRET, which is the whole reason push works this way.
 *
 * The APNs token is a routing handle Apple hands out and rotates; the public key
 * is the public half of a pair whose private half never leaves the phone's
 * Keychain. So adding these keeps the header's claim intact — nobody can sign in
 * as a device with what `devices.json` holds, and the deferred ACL hardening
 * stays defensible. Storing a shared push secret here instead would have voided
 * both.
 */
export interface DevicePushRegistration {
  /** APNs device token, lowercase hex. Rotates; a re-register replaces it. */
  apnsToken: string;
  /** X25519 public key, base64 of 32 raw bytes. */
  publicKey: string;
  /** When the device last told us these. */
  registeredAt: number;
  /**
   * Which APNs stage minted `apnsToken`, as the app read it out of its own
   * embedded provisioning profile's `aps-environment`.
   *
   * PER DEVICE, because the alternative does not work. A token does not say
   * which stage it came from and the two Apple hosts reject each other's, so a
   * relay configured with one answer for the whole deployment means a
   * TestFlight build and a cable-installed build on the same tailnet take turns
   * silently breaking each other's push — the symptom is a `BadDeviceToken`
   * that traces back to nothing.
   *
   * ABSENT IS NOT A DEFAULT TO FILL IN. It means the build could not name its
   * own stage (the simulator has no profile) or predates the field, and a stage
   * sent on a hunch routes the token to the wrong host. Absent is carried
   * through as absent, and the relay then uses whatever it was configured with,
   * which is exactly what happened before this field existed.
   */
  apnsEnvironment?: 'development' | 'production';
  /**
   * Push kinds the app said it can handle (`botApprovalPush`, …). A push sent
   * with `requires` reaches only devices listing it, so a registration from
   * before the field gets nothing it cannot open. Replaced with the rest of
   * the registration.
   */
  capabilities?: string[];
}

/**
 * What a device registers so the daemon can drive its Live Activity.
 *
 * TWO TOKENS, ARRIVING AT DIFFERENT TIMES, which is the whole reason this is a
 * record of its own and not more fields on `DevicePushRegistration`. iOS hands
 * the app a push-to-start token at launch and an activity token only once an
 * activity actually exists — so the route that writes this MERGES (see
 * `registerLiveActivity`), while `registerPush` replaces wholesale.
 *
 * Neither is a secret, for the same reason the push registration's fields are
 * not: they are APNs routing handles Apple mints and rotates.
 */
export interface DeviceLiveActivityRegistration {
  hostID?: string;
  /** Starts an activity the app has not created yet. Lowercase hex. */
  pushToStartToken?: string;
  /** Updates the activity that is running now. Lowercase hex. Dies with it. */
  activityToken?: string;
  /**
   * Which APNs stage minted these, read from the app's own provisioning
   * profile.
   *
   * REGISTERED HERE, not borrowed from the push registration. A phone that
   * refused notification permission has no push registration at all — Live
   * Activities are a separate permission — and a push registration replaces
   * wholesale, so a stage learned there can vanish under this one's feet.
   */
  apnsEnvironment?: 'development' | 'production';
  /** When the device last told us any of these. */
  registeredAt: number;
}

interface DeviceRecord {
  deviceId: string;
  name: string;
  /** Hex scrypt output. NOT a secret on its own — see the file header. */
  secretHash: string;
  /** Hex, per device. */
  salt: string;
  kdf: DeviceKdfParams;
  createdAt: number;
  lastSeenAt: number;
  revokedAt?: number;
  /**
   * Whether this device may type, spawn/close panes, toggle the permission
   * gate, and approve tool permissions — the one grant `--allow-input` used to
   * hand out server-wide.
   *
   * OPTIONAL, and absent means GRANTED. Every record minted since this field
   * existed writes it explicitly, so `undefined` can only be a roster written
   * before it did — a device that has been typing all along under the server
   * flag. Defaulting those to read-only would silently mute every paired phone
   * on upgrade, which is a data-loss-shaped surprise for a field nobody chose.
   * The server flag is still the ceiling, so grandfathering cannot grant more
   * than the operator already had switched on.
   */
  allowInput?: boolean;
  push?: DevicePushRegistration;
  liveActivity?: DeviceLiveActivityRegistration;
  /**
   * What the device said it was when it paired (`phone` | `computer`).
   * Additive and optional: absent on every record written before it existed,
   * which lists as `unknown`, and an older daemon reading a newer file simply
   * ignores it. Display only — never consulted by `resolve`.
   */
  kind?: Exclude<DeviceKind, 'unknown'>;
  /**
   * DEVICE_GRANT_CREATE_WORKSPACE: may spawn into a workspace id no live pane
   * runs under yet. Minted only for a computer paired through
   * `wmux web pair --kind desktop`, never for a phone. Unlike `allowInput`,
   * absent means NOT granted: no device has been creating workspaces all along.
   */
  [DEVICE_GRANT_CREATE_WORKSPACE]?: true;
  /** Counted days since the last use (unusedDevices.ts). Absent is 0. */
  unusedDays?: number;
  /** `unusedDays` when Apple accepted the first and the second warning push. Cleared by any use. */
  unusedWarnedAt?: number;
  unusedWarnedAgainAt?: number;
  /** `unusedDays` at the last counted day on which it got pushes. Cleared by any use. */
  unusedPushAt?: number;
  /** Why `revokedAt` was set, when nobody asked for it. */
  endedBy?: 'unused';
}

/** Resolve a record's grant, applying the grandfather rule in one place. */
function recordAllowsInput(record: DeviceRecord): boolean {
  return record.allowInput ?? true;
}

export interface DevicePersistedState {
  version: 1;
  devices: DeviceRecord[];
  /** The last date (`YYYY-MM-DD`, local) added to the `unusedDays` counters. */
  unusedCountedDate?: string;
}

export const EMPTY_DEVICE_STATE: Readonly<DevicePersistedState> = Object.freeze({
  version: 1 as const,
  devices: [] as DeviceRecord[],
});

export function getDeviceStatePath(wmuxDir: string): string {
  return path.join(wmuxDir, STATE_FILE);
}

/**
 * One entry of the in-memory derived-key cache. Never persisted, never logged,
 * and dropped on revoke or on any change to the stored hash.
 *
 * It holds SHA-256 of the secret that already verified, not the secret and not
 * the scrypt output: a later request can be accepted by hashing what it
 * presents (microseconds) and comparing constant-time against this, which is
 * only sound because the entry was created by a full scrypt verification in the
 * first place. `hashHex` pins it to the record it was proven against, so a
 * re-mint can never be authenticated by a stale entry.
 */
interface VerifiedSecret {
  secretDigest: Buffer;
  hashHex: string;
}

export interface DeviceStoreOptions {
  wmuxDir: string;
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void;
  /** Clock seam, so tests can age `lastSeenAt` without sleeping. */
  now?: () => number;
  /** Whether pushes are sent at all: a device that gets them is warned before it ends. */
  pushEnabled?: () => boolean;
  /**
   * Push a warning to a device that ends soon; `noteUnusedWarning` once Apple
   * accepted it. Called once a day, by day, until then. Must not throw.
   */
  warnUnused?: (deviceId: string, unusedDays: number) => void;
}

export class DeviceStore {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly log: (level: 'info' | 'warn' | 'error', msg: string) => void;
  private readonly audit: DeviceAuditLog;

  /** deviceId → record. A Map because auth MUST be a lookup, never a scan. */
  private readonly devices = new Map<string, DeviceRecord>();
  private readonly verified = new Map<string, VerifiedSecret>();
  private readonly lastSeenPersistedAt = new Map<string, number>();
  private readonly pushEnabled: () => boolean;
  private readonly warnUnused: DeviceStoreOptions['warnUnused'];
  /** The date on which a warning was last asked for, per device. */
  private readonly warnAskedOn = new Map<string, string>();
  private unusedCountedDate: string | undefined;
  /** An `unusedDays` change (or an end) is in memory and not on disk yet. */
  private unusedUnpersisted = false;
  private hardenTimer: NodeJS.Timeout | null = null;
  /**
   * Revocations blocked in memory but not yet known to be durable. The map also
   * retains their audit metadata across a failed write: `persist()` writes the
   * whole roster, then flushes every entry only after all tombstones land.
   *
   * Without this, a retry after a transient failure could report success while
   * losing the original batch cause from the audit trail.
   */
  private readonly pendingRevocationAudits = new Map<string, PendingRevocationAudit>();
  /**
   * Devices whose grant changed in memory but has not reached disk yet. A
   * same-value retry must re-attempt the write rather than answer `ok` for a
   * grant a restart would revive. Cleared by any successful write, since the
   * roster is always written whole.
   */
  private readonly unpersistedGrants = new Set<string>();
  /**
   * Grant changes whose `input-grant` audit line already says `persist-failed`.
   * When a later write lands, `persist()` appends a `grant-persisted` line for
   * each, so the trail does not record a change that is now on disk as failed
   * forever. A newer change to the same device supersedes its entry, since that
   * change writes its own `input-grant` line with its own outcome.
   */
  private readonly failedGrantAudits = new Map<
    string,
    { actor: DeviceActor; allowInput: boolean }
  >();

  // Observability for the tests: proof that the cache elides derivations, and
  // that a wrong secret is never short-circuited before one.
  private derivations = 0;
  private cacheHits = 0;

  constructor(opts: DeviceStoreOptions) {
    this.filePath = getDeviceStatePath(opts.wmuxDir);
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((): void => undefined);
    this.audit = new DeviceAuditLog(opts.wmuxDir, this.now, (level, msg) => this.log(level, msg));
    this.pushEnabled = opts.pushEnabled ?? ((): boolean => false);
    this.warnUnused = opts.warnUnused;
    const state = loadDeviceState(this.filePath, this.log);
    for (const record of state.devices) {
      this.devices.set(record.deviceId, record);
    }
    this.unusedCountedDate = state.unusedCountedDate;
  }

  // --- roster ---------------------------------------------------------------

  /** The operator's view. Never carries hashes or salts. */
  list(): DeviceSummary[] {
    return [...this.devices.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((d) => ({
        deviceId: d.deviceId,
        name: d.name,
        createdAt: d.createdAt,
        lastSeenAt: d.lastSeenAt,
        // RESOLVED, not the raw field: the roster UI must show what the device
        // can actually do, and a legacy record's absent field means granted.
        allowInput: recordAllowsInput(d),
        ...(d.revokedAt !== undefined ? { revokedAt: d.revokedAt } : {}),
        kind: d.kind ?? 'unknown',
        ...(d.endedBy !== undefined ? { endedBy: d.endedBy } : {}),
        ...this.unusedHint(d),
      }));
  }

  private unusedHint(record: DeviceRecord): Pick<DeviceSummary, 'unused'> {
    const days = record.unusedDays ?? 0;
    const endsAt = unusedEndsAt(record, this.getsPushes(record));
    if (record.revokedAt !== undefined || days === 0 || endsAt === null) return {};
    // The last whole day on which a use still saves it: the end itself comes
    // during the day after.
    const daysLeft = Math.max(0, endsAt - 1 - days);
    return daysLeft <= UNUSED_HINT_DAYS ? { unused: { days, daysLeft } } : {};
  }

  private getsPushes(record: DeviceRecord): boolean {
    return record.push !== undefined && this.pushEnabled();
  }

  /**
   * Mint a credential. Persists BEFORE returning: a secret handed to a phone
   * that the roster forgot on restart is a device that can never authenticate
   * and cannot be revoked from the roster either, so the write failing has to
   * fail the pairing. This is the only path that ever produces a device secret.
   *
   * THROWS when the roster cannot be written, rather than returning a partial
   * result — there is no half-paired device, and `/pair` turns the throw into a
   * 500 without burning the operator's code.
   *
   * `async` for the caller's sake, not ours: the work inside is synchronous
   * (`secureWriteTokenFile` shells out to icacls and has no async twin), but the
   * HTTP handler awaits this, and a promise-returning signature leaves room to
   * move the write off the event loop later without touching that call site.
   */
  async mint(params: { name?: string; allowInput?: boolean; kind?: DeviceKind; canCreateWorkspace?: boolean } = {}): Promise<MintedDevice> {
    const name = params.name ?? '';
    // Written EXPLICITLY on every new record, never left absent. That is what
    // keeps an absent field meaning "roster predates this field" rather than
    // "a recent pairing that happened not to say" — the only way the
    // grandfather rule above stays sound.
    //
    // Defaults to FALSE, which is deliberately NOT the grandfather default.
    // Those are two different questions: a record already on disk belongs to a
    // device that has been typing all along, while a fresh mint with no stated
    // grant is a caller who did not decide. Read-only is the recoverable
    // outcome — the operator grants it from the roster — where a keyboard
    // handed out by omission is not noticed until something has been typed.
    const allowInput = params.allowInput === true;
    const at = this.now();
    const secret = crypto.randomBytes(DEVICE_SECRET_BYTES).toString('base64url');
    const salt = crypto.randomBytes(DEVICE_SALT_BYTES);
    const kdf: DeviceKdfParams = { ...DEVICE_KDF };
    let deviceId = crypto.randomUUID();
    while (this.devices.has(deviceId)) deviceId = crypto.randomUUID();

    const record: DeviceRecord = {
      deviceId,
      name: sanitizeName(name),
      secretHash: derive(secret, salt, kdf).toString('hex'),
      salt: salt.toString('hex'),
      kdf,
      createdAt: at,
      lastSeenAt: at,
      allowInput,
    };
    const kind = normalizeDeviceKind(params.kind);
    if (kind !== 'unknown') record.kind = kind;
    if (params.canCreateWorkspace === true) record.canCreateWorkspace = true;
    this.derivations += 1;

    this.devices.set(deviceId, record);
    if (!this.persist()) {
      // Roll the roster back so an in-memory-only device cannot authenticate
      // against a secret nothing on disk knows about.
      this.devices.delete(deviceId);
      throw new Error('could not persist the device roster; pairing refused');
    }
    // Seed the cache from the secret we just generated, so this device's very
    // first request costs a SHA-256 rather than the boot-time scrypt.
    this.rememberVerified(deviceId, sha256(Buffer.from(secret, 'utf8')), record.secretHash);
    // Seed the lastSeenAt throttle too: the record we just wrote already says
    // `lastSeenAt === createdAt`, so letting the device's first request rewrite
    // the whole roster would buy a timestamp that is already correct.
    this.lastSeenPersistedAt.set(deviceId, at);
    this.audit.append({ event: 'pair', deviceId, name: record.name });
    this.log(
      'info',
      `[web] paired device "${record.name}" (${deviceId}) — input ${allowInput ? 'ALLOWED' : 'read-only'}` +
        (record.canCreateWorkspace ? ', may open new workspaces' : ''),
    );
    return { deviceId, deviceSecret: secret, name: record.name, createdAt: at, allowInput };
  }

  /**
   * One phone worktree creation (contract item 5): the device (empty for the
   * operator token) and the outcome tag. Never a path or a branch name.
   */
  recordGitWorktree(deviceId: string, reason: string): void {
    this.audit.append({ event: 'git-worktree', deviceId, reason });
  }

  /**
   * One file served to a phone because the pane's agent sent it with
   * `SendUserFile`: the device (empty for the operator token), the pane, the
   * basename and the size. Never the full path or the content. Repeats of the
   * same device, pane and file within `SENT_FILE_COALESCE_MS` write one line.
   */
  recordSentFile(entry: { deviceId: string; sessionId: string; file: string; bytes: number }): void {
    this.audit.append(
      {
        event: 'sent-file',
        deviceId: entry.deviceId,
        sessionId: entry.sessionId,
        file: entry.file,
        bytes: entry.bytes,
      },
      { coalesceKey: JSON.stringify([entry.deviceId, entry.sessionId, entry.file]) },
    );
  }

  /**
   * A paired device sent something to the Moa (HQ brain) pane: the device, the
   * pane, and which route (`chat` or `input`) in `reason`. Never what was sent.
   * Repeats of the same device, pane and route within `MOA_SEND_COALESCE_MS`
   * write one line.
   */
  recordMoaSend(entry: { deviceId: string; sessionId: string; route: 'chat' | 'input' | 'wake' }): void {
    this.audit.append(
      { event: 'moa-send', deviceId: entry.deviceId, sessionId: entry.sessionId, reason: entry.route },
      { coalesceKey: JSON.stringify([entry.deviceId, entry.sessionId, entry.route]) },
    );
  }

  /**
   * Revoke a device. FAIL-CLOSED: `ok` is true only once the revocation is on
   * disk, because an operator who is told "revoked" will stop worrying about
   * that phone.
   *
   * A failed write keeps the in-memory revocation anyway — the device stops
   * working NOW, and the honest report is that the change may not survive a
   * restart. Reverting it would leave a device the operator just tried to kill
   * still serving traffic in the process that is running.
   *
   * `actor` lands in the audit line. It defaults to `desktop` because that was
   * the only caller before the phone could manage devices; every web path
   * passes its own.
   */
  revoke(deviceId: string, actor: DeviceActor = 'desktop'): DeviceRevokeResult {
    const record = this.devices.get(deviceId);
    if (!record) return { ok: false, reason: 'not-found' };
    if (record.revokedAt !== undefined) {
      this.forgetVerified(deviceId);
      // Idempotent — but only report success once the tombstone is DURABLE. If
      // an earlier write failed, retry it here rather than answering `ok` for a
      // revocation that a restart would undo.
      if (this.pendingRevocationAudits.size > 0 && !this.persist()) {
        return { ok: false, reason: 'persist-failed' };
      }
      return { ok: true };
    }

    record.revokedAt = this.now();
    // Drop the cached verification FIRST: nothing may be able to authenticate
    // as this device between here and the notification, whatever the disk does.
    this.forgetVerified(deviceId);
    this.pendingRevocationAudits.set(deviceId, { name: record.name, actor });
    this.pruneRevoked();

    if (!this.persist()) {
      this.log('error', `[web] revoke of ${deviceId} could not be persisted; it is blocked in memory only`);
      // Audit NOW, as setInput does: the device is blocked in memory, and a
      // daemon that dies before the next successful write would otherwise lose
      // who revoked it. The pending entry is marked so that write does not add
      // a second line.
      this.audit.append({ event: 'revoke', deviceId, name: record.name, actor, reason: 'persist-failed' });
      const pending = this.pendingRevocationAudits.get(deviceId);
      if (pending) pending.audited = true;
      return { ok: false, reason: 'persist-failed' };
    }
    this.log('info', `[web] revoked device "${record.name}" (${deviceId})`);
    return { ok: true };
  }

  /**
   * Change one device's input grant.
   *
   * Fail-closed on the same terms as `revoke`: `ok` only once the change is on
   * disk, because an operator told "read-only now" will stop worrying about
   * that phone, and a grant that a restart resurrects is exactly the lie the
   * revoke path already refuses to tell.
   *
   * The in-memory record is updated FIRST and kept even when the write fails.
   * The two directions fail in opposite ways and only one of them is safe:
   * REVOKING input must take effect immediately whatever the disk does (the
   * next request is gated on the record, so the device stops typing now, and
   * `ok:false` tells the operator to retry before a restart). GRANTING input
   * that fails to persist is the same shape, and it is fine — the extra
   * capability evaporates on restart rather than outliving the roster.
   *
   * No cache invalidation: `verified` caches the SECRET derivation, which this
   * does not touch, and the grant is read from the record on every request.
   *
   * Audited only when the grant actually changes, and written even when the
   * persist fails: the change took effect in memory either way, and that is
   * the moment someone asking "who took this phone's keyboard away?" cares
   * about. `actor` defaults to `desktop` for the same reason as on `revoke`.
   */
  setInput(
    deviceId: string,
    allowInput: boolean,
    actor: DeviceActor = 'desktop',
  ): DeviceSetInputResult {
    const record = this.devices.get(deviceId);
    if (!record) return { ok: false, reason: 'not-found', changed: false };
    // A tombstone has no capabilities to adjust. Silently "granting" input to a
    // revoked device would put a row on screen claiming a power it cannot use.
    if (record.revokedAt !== undefined) return { ok: false, reason: 'revoked', changed: false };

    if (recordAllowsInput(record) === allowInput) {
      // Already there in memory — but only `ok` once it is also on disk. An
      // earlier change that failed to persist is retried here; answering `ok`
      // from memory alone would let a restart revive the old grant.
      const retried = this.unpersistedGrants.has(deviceId);
      // Still force the field to exist, so a legacy record stops depending on
      // the grandfather rule the moment the operator touches it.
      const legacy = record.allowInput === undefined;
      if (legacy) record.allowInput = allowInput;
      if ((retried || legacy) && !this.persist()) {
        // Remember the failure, or the next same-value PATCH (no longer legacy,
        // not marked retried) would answer `ok` without ever writing.
        this.unpersistedGrants.add(deviceId);
        return { ok: false, reason: 'persist-failed', changed: false, ...(retried ? { retried } : {}) };
      }
      return { ok: true, changed: false, ...(retried ? { retried } : {}) };
    }

    record.allowInput = allowInput;
    // This change writes its own audit line below, whatever the disk does, so
    // an older failed change to the same device must not be flushed as the
    // outcome of this write.
    this.failedGrantAudits.delete(deviceId);
    const persisted = this.persist();
    this.audit.append({
      event: 'input-grant',
      deviceId,
      name: record.name,
      actor,
      allowInput,
      ...(persisted ? {} : { reason: 'persist-failed' }),
    });
    if (!persisted) {
      this.unpersistedGrants.add(deviceId);
      this.failedGrantAudits.set(deviceId, { actor, allowInput });
      this.log(
        'error',
        `[web] input grant for ${deviceId} could not be persisted; it is ${allowInput ? 'granted' : 'blocked'} in memory only`,
      );
      return { ok: false, reason: 'persist-failed', changed: true };
    }
    this.log('info', `[web] device "${record.name}" (${deviceId}) input ${allowInput ? 'ALLOWED' : 'set read-only'}`);
    return { ok: true, changed: true };
  }

  /**
   * Revoke EVERY device still active. Backs `wmux web --new-token`, whose CLI
   * help promises exactly this ("Mint a fresh access token, revoking every
   * device already paired"), encrypted/plaintext transport transitions, and
   * explicit stop. The caller-supplied cause keeps those paths distinct in the
   * audit trail.
   *
   * That promise used to hold for free: before per-device credentials every
   * phone authenticated with the operator's own token, so rotating it locked
   * all of them out in one step. Once a device could authenticate on its own
   * `deviceId.secret`, rotation stopped touching them and the help text became
   * false — the operator was told the phones were revoked while every one of
   * them stayed authorized. This method is what makes it true again.
   *
   * ONE persist for the whole batch, not one per device: the roster is written
   * whole, and a per-device write would turn a 20-phone rotation into 20
   * synchronous writes on the daemon's event loop for no added durability.
   *
   * Fail-closed the same way `revoke` is: `ok` means the tombstones reached
   * disk. The devices are blocked in memory either way, so the caller can cut
   * their streams regardless of what the disk did.
   */
  revokeAll(
    cause: DeviceBatchRevocationCause = 'token-rotation',
  ): { ok: boolean; revoked: string[]; reason?: 'persist-failed' } {
    const at = this.now();
    const revoked: string[] = [];
    for (const record of this.devices.values()) {
      if (record.revokedAt !== undefined) continue;
      record.revokedAt = at;
      this.forgetVerified(record.deviceId);
      revoked.push(record.deviceId);
      this.pendingRevocationAudits.set(record.deviceId, { reason: cause });
    }
    if (revoked.length === 0 && this.pendingRevocationAudits.size === 0) {
      return { ok: true, revoked };
    }

    this.pruneRevoked();
    if (!this.persist()) {
      this.log(
        'error',
        `[web] revoked ${revoked.length} device(s) in memory but could not persist the roster; ` +
          'they will come back on the next daemon start',
      );
      return { ok: false, revoked, reason: 'persist-failed' };
    }
    if (revoked.length > 0) {
      this.log('info', `[web] revoked ${revoked.length} paired device(s) on ${cause}`);
    }
    return { ok: true, revoked };
  }

  /**
   * Record where to push to this device, and the key to seal for it.
   *
   * Replaces wholesale rather than merging: APNs rotates tokens and the app may
   * regenerate its key pair (a Keychain reset, a reinstall), and a half-updated
   * registration would seal to a key the phone no longer holds — a notification
   * that arrives and cannot be read, which looks exactly like a bug in the
   * extension.
   *
   * Refuses on an unknown or revoked device: a revoked phone must not be able to
   * keep itself reachable.
   */
  registerPush(
    deviceId: string,
    input: { apnsToken: string; publicKey: string; apnsEnvironment?: unknown; capabilities?: unknown },
  ): {
    ok: boolean;
    reason?: 'not-found' | 'revoked' | 'bad-token' | 'bad-key' | 'bad-apns-environment' | 'persist-failed';
  } {
    const record = this.devices.get(deviceId);
    if (!record) return { ok: false, reason: 'not-found' };
    if (record.revokedAt !== undefined) return { ok: false, reason: 'revoked' };

    const apnsToken = typeof input?.apnsToken === 'string' ? input.apnsToken.trim().toLowerCase() : '';
    if (!APNS_TOKEN_PATTERN.test(apnsToken)) return { ok: false, reason: 'bad-token' };

    const publicKey = typeof input?.publicKey === 'string' ? input.publicKey.trim() : '';
    if (!isBase64Bytes(publicKey, PUSH_PUBLIC_KEY_BYTES)) return { ok: false, reason: 'bad-key' };

    // Rejected rather than dropped when it is neither of Apple's two words: a
    // silently ignored stage is a token routed to the wrong host, and the app
    // omits the field entirely when it cannot name its own stage — so anything
    // present and unrecognised is a client bug worth saying out loud.
    const rawEnv = input?.apnsEnvironment;
    if (rawEnv !== undefined && rawEnv !== 'development' && rawEnv !== 'production') {
      return { ok: false, reason: 'bad-apns-environment' };
    }

    const capabilities = pushCapabilities(input?.capabilities);
    const previous = record.push;
    record.push = {
      apnsToken,
      publicKey,
      registeredAt: this.now(),
      ...(capabilities.length > 0 ? { capabilities } : {}),
      // A re-registration replaces the record wholesale, so an omitted stage
      // clears a previously known one rather than inheriting it. That is the
      // honest reading: the build now talking to us is the one whose token this
      // is, and it did not name a stage.
      ...(rawEnv ? { apnsEnvironment: rawEnv } : {}),
    };
    if (!this.persist()) {
      // Roll back rather than push to a token that a restart forgets: the app
      // would believe it is registered and silently receive nothing.
      if (previous) record.push = previous;
      else delete record.push;
      return { ok: false, reason: 'persist-failed' };
    }
    this.log('info', `[web] push registration updated for "${record.name}" (${deviceId})`);
    return { ok: true };
  }

  /**
   * Every device that can currently be pushed to. Revoked devices are excluded
   * here rather than filtered by the caller — a revocation that still reached a
   * phone would be the same failure as one that left its stream open.
   */
  pushTargets(): Array<{ deviceId: string; name: string; push: DevicePushRegistration }> {
    const out: Array<{ deviceId: string; name: string; push: DevicePushRegistration }> = [];
    for (const record of this.devices.values()) {
      if (record.revokedAt !== undefined || !record.push) continue;
      out.push({ deviceId: record.deviceId, name: record.name, push: { ...record.push } });
    }
    return out;
  }

  /**
   * Drop a registration whose APNs token Apple reported as dead (a 410).
   *
   * Keeping it would mean re-sending to a token Apple has already told us is
   * gone, which is exactly the traffic that gets a provider throttled.
   */
  forgetPush(deviceId: string): boolean {
    const record = this.devices.get(deviceId);
    if (!record?.push) return false;
    const previous = record.push;
    delete record.push;
    if (!this.persist()) {
      // Same failure shape as a revoke that could not be written: reporting
      // success here would mean the dead token reappears on the next start and
      // gets sent again — which is precisely the traffic this method exists to
      // stop, and the kind that gets a provider throttled. Roll back so the
      // in-memory view matches the disk rather than silently diverging.
      record.push = previous;
      this.log('error', `[web] could not persist the dead-token removal for ${deviceId}`);
      return false;
    }
    this.log('info', `[web] dropped a dead push registration for ${deviceId}`);
    return true;
  }

  // --- live activity --------------------------------------------------------

  /**
   * Record where to reach this device's Live Activity. MERGES.
   *
   * The two tokens do not arrive together: iOS issues the push-to-start token at
   * launch, and the activity token only after an activity exists — which, when
   * the daemon is the one starting it, is a round trip later. A wholesale
   * replace (what `registerPush` does) would mean each call erased whichever
   * token was not in hand, so the daemon would never hold both at once.
   *
   * So: an OMITTED field is left alone, and an explicit `null` REMOVES one.
   * `activityToken: null` is how the app says the activity is over — it ended
   * it, or the person swiped it away — and the alternative to hearing that is
   * pushing at a token until Apple answers 410.
   *
   * Refuses on an unknown or revoked device, for the same reason `registerPush`
   * does: a revoked phone must not be able to keep itself reachable.
   */
  registerLiveActivity(
    deviceId: string,
    input: {
      hostID?: unknown;
      pushToStartToken?: unknown;
      activityToken?: unknown;
      apnsEnvironment?: unknown;
    },
  ): {
    ok: boolean;
    reason?: 'not-found' | 'revoked' | 'bad-token' | 'bad-apns-environment' | 'persist-failed';
  } {
    const record = this.devices.get(deviceId);
    if (!record) return { ok: false, reason: 'not-found' };
    if (record.revokedAt !== undefined) return { ok: false, reason: 'revoked' };

    // `undefined` = leave it, `null` = drop it, a string = set it. Anything
    // else is a client bug and is said out loud rather than dropped, the same
    // way a bad stage is: a silently ignored token is a lock screen that never
    // updates and nothing to trace it to.
    const readToken = (raw: unknown): string | null | undefined | 'bad' => {
      if (raw === undefined) return undefined;
      if (raw === null) return null;
      if (typeof raw !== 'string') return 'bad';
      const token = raw.trim().toLowerCase();
      return LIVE_ACTIVITY_TOKEN_PATTERN.test(token) ? token : 'bad';
    };

    const pushToStart = readToken(input?.pushToStartToken);
    const activity = readToken(input?.activityToken);
    if (pushToStart === 'bad' || activity === 'bad') return { ok: false, reason: 'bad-token' };

    // Same allowlist as `registerPush`, handed over raw by the route so a
    // present-but-unreadable value cannot be coerced into absence.
    const rawEnv = input?.apnsEnvironment;
    if (rawEnv !== undefined && rawEnv !== 'development' && rawEnv !== 'production') {
      return { ok: false, reason: 'bad-apns-environment' };
    }

    // `null` drops the host binding, exactly as it drops a token: after a host
    // change the phone has to be able to say "the old host is not mine any
    // more" instead of leaving a stale hostID to be pushed against.
    if (input.hostID !== undefined && input.hostID !== null &&
        (typeof input.hostID !== 'string' || !/^[a-f0-9]{64}$/.test(input.hostID))) {
      return { ok: false, reason: 'bad-token' };
    }
    const previous = record.liveActivity;
    const merged: DeviceLiveActivityRegistration = {
      ...(previous ?? {}),
      registeredAt: this.now(),
    };
    if (pushToStart === null) delete merged.pushToStartToken;
    else if (pushToStart !== undefined) merged.pushToStartToken = pushToStart;
    if (activity === null) delete merged.activityToken;
    else if (activity !== undefined) merged.activityToken = activity;
    if (rawEnv !== undefined) merged.apnsEnvironment = rawEnv;
    if (input.hostID === null) delete merged.hostID;
    else if (typeof input.hostID === "string") merged.hostID = input.hostID;
    record.liveActivity = merged;

    if (!this.persist()) {
      // Roll back rather than report a registration a restart forgets — the
      // app would believe the daemon is driving its activity and watch the lock
      // screen go stale instead.
      if (previous) record.liveActivity = previous;
      else delete record.liveActivity;
      return { ok: false, reason: 'persist-failed' };
    }
    return { ok: true };
  }

  /** Every device whose Live Activity the daemon can currently reach. */
  liveActivityTargets(): Array<{
    deviceId: string;
    name: string;
    liveActivity: DeviceLiveActivityRegistration;
  }> {
    const out: Array<{
      deviceId: string;
      name: string;
      liveActivity: DeviceLiveActivityRegistration;
    }> = [];
    for (const record of this.devices.values()) {
      if (record.revokedAt !== undefined || !record.liveActivity) continue;
      out.push({
        deviceId: record.deviceId,
        name: record.name,
        liveActivity: { ...record.liveActivity },
      });
    }
    return out;
  }

  /**
   * Drop the ACTIVITY token only — what a 410 on an update means.
   *
   * Deliberately not `forgetPush`. An activity token dies every time an
   * activity ends, which is routine and frequent; treating that as "this device
   * is gone" would switch the device's approval notifications off several times
   * a day. The push-to-start token survives too, so the next pending approval
   * can start a fresh activity.
   */
  forgetLiveActivityToken(deviceId: string, token: string): boolean {
    const record = this.devices.get(deviceId);
    if (!record?.liveActivity?.activityToken) return false;
    // COMPARE-AND-DELETE. The 410 names the token the request was sent WITH,
    // and a registration can land while that request is in flight — the app
    // rotates its activity constantly. Deleting whatever is stored now would
    // throw away a token that was never refused, and the daemon would sit there
    // unable to update an activity that is alive.
    if (record.liveActivity.activityToken !== token.trim().toLowerCase()) return false;
    const previous = record.liveActivity;
    record.liveActivity = { ...previous };
    delete record.liveActivity.activityToken;
    if (!this.persist()) {
      record.liveActivity = previous;
      this.log('error', `[web] could not persist the dead activity-token removal for ${deviceId}`);
      return false;
    }
    return true;
  }

  /** Drop the PUSH-TO-START token only — what a 410 on a start means. */
  forgetPushToStartToken(deviceId: string, token: string): boolean {
    const record = this.devices.get(deviceId);
    if (!record?.liveActivity?.pushToStartToken) return false;
    // Compare-and-delete, for the reason spelled out above.
    if (record.liveActivity.pushToStartToken !== token.trim().toLowerCase()) return false;
    const previous = record.liveActivity;
    record.liveActivity = { ...previous };
    delete record.liveActivity.pushToStartToken;
    if (!this.persist()) {
      record.liveActivity = previous;
      this.log(
        'error',
        `[web] could not persist the dead push-to-start-token removal for ${deviceId}`,
      );
      return false;
    }
    return true;
  }

  // --- authentication -------------------------------------------------------

  /**
   * Resolve one device credential. Total and never throws — an unanswerable
   * roster is an auth failure, never a 500 on the route behind it.
   *
   * The server splits `<deviceId>.<secret>` and checks the operator token
   * itself; this is only ever asked about a DEVICE. Order is deliberate:
   *
   *   1. Look the device up BY ID — a Map hit, never a scan over the roster.
   *      A miss is `unknown` with no derivation at all: the id is a public
   *      handle, so answering fast leaks nothing, and a garbage id must not be
   *      a lever for CPU work.
   *   2. Revoked → `revoked` WITHOUT verifying the secret. Verifying first
   *      would be strictly worse: a revoked phone reconnects in a loop, and
   *      every retry would force a full scrypt. The reason is only reachable by
   *      someone holding the 128-bit random id we handed to that device.
   *   3. Otherwise verify constant-time (see `verify`).
   *
   * A wrong secret on a KNOWN device answers `unknown`, not `revoked` — the
   * 401 body never tells a guesser which half of the credential was right.
   */
  resolve(deviceId: string, secret: string): DeviceAuthResult {
    const record = this.devices.get(deviceId);
    if (!record) {
      // No `coalesceKey`: the id matched nothing, so it is caller-chosen text
      // and every distinct one shares a single throttling bucket. See
      // UNKNOWN_SUBJECT_KEY — keying on it is what let a rotating id turn each
      // request into a synchronous write.
      this.audit.append({ event: 'auth-failure', deviceId, reason: 'unknown' });
      return REJECT_UNKNOWN;
    }
    // Past this point the id names a real record, so the bucket is bounded by
    // the roster and per-device throttling is both safe and more useful.
    if (record.revokedAt !== undefined) {
      this.audit.append({ event: 'auth-failure', deviceId, reason: 'revoked' }, { coalesceKey: deviceId });
      return { ok: false, reason: 'revoked', ...(record.endedBy ? { cause: record.endedBy } : {}) };
    }
    if (!this.verify(record, secret)) {
      this.audit.append({ event: 'auth-failure', deviceId, reason: 'unknown' }, { coalesceKey: deviceId });
      return REJECT_UNKNOWN;
    }
    return {
      ok: true, deviceId, name: record.name, allowInput: recordAllowsInput(record),
      ...(record.canCreateWorkspace === true ? { canCreateWorkspace: true as const } : {}),
    };
  }

  /**
   * Whether this device's input grant was set explicitly. Unlike `resolve`,
   * a record written before grants existed does NOT pass: the git write
   * routes need a grant somebody chose. Revoked or unknown → false.
   */
  hasExplicitInputGrant(deviceId: string): boolean {
    const record = this.devices.get(deviceId);
    return !!record && record.revokedAt === undefined && record.allowInput === true;
  }

  /**
   * Constant-time verification of a presented secret against a stored record.
   *
   * There is NO branch on the presented secret's length anywhere on this path.
   * scrypt maps an input of any length to exactly `kdf.keylen` bytes, so the
   * comparison is fixed-length by construction and every wrong secret — empty,
   * one character, or a megabyte — costs the same derivation and reaches the
   * same `timingSafeEqual`. The one length check below is against the STORED
   * hash (a corrupt record), never against user input.
   */
  private verify(record: DeviceRecord, secret: string): boolean {
    const secretBuf = Buffer.from(secret, 'utf8');
    const digest = sha256(secretBuf);

    const cached = this.verified.get(record.deviceId);
    if (
      cached &&
      cached.hashHex === record.secretHash &&
      crypto.timingSafeEqual(digest, cached.secretDigest)
    ) {
      this.cacheHits += 1;
      return true;
    }

    let derived: Buffer;
    try {
      this.derivations += 1;
      derived = derive(secretBuf, Buffer.from(record.salt, 'hex'), record.kdf);
    } catch (err) {
      // Unusable parameters on a record we cannot verify against — refuse
      // rather than accept. Records are validated on load, so this is a
      // belt-and-braces path.
      this.log('warn', `[web] device ${record.deviceId} hash could not be derived: ${errMsg(err)}`);
      return false;
    }

    const expected = Buffer.from(record.secretHash, 'hex');
    if (expected.length !== derived.length) return false;
    const ok = crypto.timingSafeEqual(derived, expected);
    if (ok) this.rememberVerified(record.deviceId, digest, record.secretHash);
    return ok;
  }

  /**
   * What "Keep the computer awake" reads to tell whether a phone is attached
   * (phonePresence.ts): each device's kind, last request and revocation. Not
   * the roster view (`list`), so a roster lookup stays a route's own act.
   */
  presenceDevices(): Array<{ deviceId: string; kind: DeviceKind; lastSeenAt: number; revokedAt?: number }> {
    return [...this.devices.values()].map((d) => ({
      deviceId: d.deviceId,
      kind: d.kind ?? 'unknown',
      lastSeenAt: d.lastSeenAt,
      ...(d.revokedAt !== undefined ? { revokedAt: d.revokedAt } : {}),
    }));
  }

  /**
   * Note a successful auth. Always in memory; on disk at most once a minute per
   * device, because `lastSeenAt` is a convenience for the roster UI and is not
   * worth a write per request.
   *
   * `countsAsUse` false for the requests an app makes by itself (see
   * SELF_REGISTRATION_ROUTES in WebTerminalServer): they say the device was
   * seen, not that anybody uses it. A use that clears a counter is written at
   * once, or a restart would bring the old count back.
   */
  touch(deviceId: string, countsAsUse = true): void {
    const record = this.devices.get(deviceId);
    if (!record || record.revokedAt !== undefined) return;
    const at = this.now();
    record.lastSeenAt = at;
    const cleared = countsAsUse && this.clearUnused(record);
    const persistedAt = this.lastSeenPersistedAt.get(deviceId) ?? 0;
    if (!cleared && at - persistedAt < LAST_SEEN_PERSIST_MS) return;
    this.lastSeenPersistedAt.set(deviceId, at);
    // Best-effort: a lost `lastSeenAt` costs a stale timestamp in the roster,
    // nothing more, so this one does not report failure to the caller. A
    // cleared counter stays marked, and `checkUnused` writes it again.
    this.persist();
  }

  // --- unused devices (unusedDevices.ts) ------------------------------------

  /** Back to 0. True when there was something to clear. */
  private clearUnused(record: DeviceRecord): boolean {
    if (record.unusedDays === undefined && record.unusedWarnedAt === undefined) return false;
    delete record.unusedDays;
    delete record.unusedWarnedAt;
    delete record.unusedWarnedAgainAt;
    delete record.unusedPushAt;
    this.unusedUnpersisted = true;
    return true;
  }

  /**
   * The server's periodic check. `streaming` are the devices that hold a
   * stream now: that is use, and only the counter says so (`lastSeenAt` stays,
   * since it also keeps the computer awake). With `date`, a date that served
   * long enough, every other active device gets one more unused day, once per
   * date, and those past their end are revoked. Returns the devices this call
   * ended; the caller cuts their connections.
   *
   * ONE write for all of it, so the counters, the date and the ends are on
   * disk together or not at all. When that write fails, memory is ahead: an
   * ended device is refused from now on, and every later check writes again.
   * If the disk fails until the daemon restarts, the old file comes back whole:
   * the device gets in again with its older count, and ends again only after
   * the missing days are counted anew. It errs towards access, and the log
   * says so each time.
   */
  checkUnused(streaming: ReadonlySet<string>, date: string | null): string[] {
    const active = [...this.devices.values()].filter((d) => d.revokedAt === undefined);
    for (const record of active) {
      if (streaming.has(record.deviceId)) this.clearUnused(record);
    }
    const ended: DeviceRecord[] = [];
    // `!==`, not "later than": after a clock that ran ahead is set back, the
    // real dates still count.
    if (date !== null && date !== this.unusedCountedDate && active.length > 0) {
      this.unusedCountedDate = date;
      this.unusedUnpersisted = true;
      const at = this.now();
      for (const record of active) {
        if (streaming.has(record.deviceId)) continue;
        record.unusedDays = (record.unusedDays ?? 0) + 1;
        const getsPushes = this.getsPushes(record);
        if (getsPushes) record.unusedPushAt = record.unusedDays;
        const endsAt = unusedEndsAt(record, getsPushes);
        if (endsAt === null || record.unusedDays < endsAt) continue;
        record.revokedAt = at;
        record.endedBy = 'unused';
        this.forgetVerified(record.deviceId);
        this.pendingRevocationAudits.set(record.deviceId, { name: record.name, actor: 'unused' });
        ended.push(record);
      }
      if (ended.length > 0) this.pruneRevoked();
    }
    this.askForWarnings(active);
    if (!this.unusedUnpersisted) return [];
    const persisted = this.persist();
    for (const { deviceId, name } of ended) {
      if (persisted) {
        this.log('info', `[web] device "${name}" (${deviceId}) ended: not used for 90 days`);
        continue;
      }
      this.log('error', `[web] the end of unused device ${deviceId} could not be persisted; it is blocked in memory only`);
      // Audited now and marked, for the reason given in `revoke`.
      this.audit.append({ event: 'revoke', deviceId, name, actor: 'unused', reason: 'persist-failed' });
      const pending = this.pendingRevocationAudits.get(deviceId);
      if (pending) pending.audited = true;
    }
    return ended.map((d) => d.deviceId);
  }

  private askForWarnings(active: readonly DeviceRecord[]): void {
    const at = this.now();
    if (!this.warnUnused || !warningHour(at)) return;
    const today = localDate(at);
    for (const record of active) {
      if (record.revokedAt !== undefined || !this.getsPushes(record) || unusedWarningDue(record) === null) continue;
      if (this.warnAskedOn.get(record.deviceId) === today) continue;
      // Paired again, this phone registered under a newer record: the warning
      // would tell someone who uses wmux daily that they do not. The Remote
      // page shows the old record's end.
      if (active.some((d) => d !== record && d.revokedAt === undefined && d.push?.apnsToken === record.push?.apnsToken
        && d.push !== undefined && d.push.registeredAt >= (record.push?.registeredAt ?? 0))) continue;
      this.warnAskedOn.set(record.deviceId, today);
      this.warnUnused(record.deviceId, record.unusedDays ?? 0);
    }
  }

  /**
   * Apple accepted the warning push this device is due (`unusedWarningDue`);
   * with none due, nothing changes. False when there is nothing to warn about,
   * or the write failed.
   */
  noteUnusedWarning(deviceId: string): boolean {
    const record = this.devices.get(deviceId);
    if (!record || record.revokedAt !== undefined || !record.unusedDays) return false;
    const due = unusedWarningDue(record);
    if (due !== null) {
      record[due === 'first' ? 'unusedWarnedAt' : 'unusedWarnedAgainAt'] = record.unusedDays;
      this.unusedUnpersisted = true;
    }
    return !this.unusedUnpersisted || this.persist();
  }

  /** Test/diagnostic view of the KDF cache. Holds no secret material. */
  stats(): { derivations: number; cacheHits: number; cacheSize: number; devices: number } {
    return {
      derivations: this.derivations,
      cacheHits: this.cacheHits,
      cacheSize: this.verified.size,
      devices: this.devices.size,
    };
  }

  // --- internals ------------------------------------------------------------

  private rememberVerified(deviceId: string, secretDigest: Buffer, hashHex: string): void {
    this.verified.set(deviceId, { secretDigest, hashHex });
    if (this.verified.size > VERIFIED_CACHE_CAP) {
      const oldest = this.verified.keys().next();
      if (!oldest.done) this.verified.delete(oldest.value);
    }
  }

  private forgetVerified(deviceId: string): void {
    this.verified.delete(deviceId);
  }

  /** Keep every active device; keep only the newest revoked tombstones. */
  private pruneRevoked(): void {
    const revoked = [...this.devices.values()]
      .filter((d) => d.revokedAt !== undefined)
      .sort((a, b) => (b.revokedAt ?? 0) - (a.revokedAt ?? 0));
    for (const stale of revoked.slice(REVOKED_HISTORY_CAP)) {
      this.devices.delete(stale.deviceId);
      this.forgetVerified(stale.deviceId);
    }
  }

  /**
   * Write the roster. 0600 everywhere, plus a restrictive Windows DACL — but
   * NEVER a synchronous DACL rebuild on an existing file, which measured
   * 1.8-3.8s under AV (it shells out to PowerShell) and would land that stall
   * on a pairing, a revocation, or a `lastSeenAt` refresh.
   *
   *   - First creation → `secureWriteTokenFile`, which takes the fresh-file
   *     fast path (icacls, ~50-100ms) and fails CLOSED, deleting the file if it
   *     cannot lock it down. It happens once, on an operator-initiated pairing,
   *     never on the boot path (boot only reads).
   *   - Every later write → atomic tmp+rename at 0600, then
   *     `scheduleTokenFileReHarden` to tighten the new inode's DACL
   *     asynchronously.
   *
   * The deferred window is acceptable here in a way it would not be for a token
   * file: this file holds no secret. Salts and scrypt outputs are useless
   * without a 256-bit secret that is never written down, so a reader who wins
   * the race between rename and re-harden learns the roster and the push
   * registrations, not a credential.
   *
   * Returns false instead of throwing; every caller decides for itself whether
   * a failed write is fatal (`mint` and `revoke` say yes, `touch` says no).
   */
  /**
   * Batch the deferred DACL re-harden (see HARDEN_DEBOUNCE_MS). Unref'd: a
   * permission tightening must never be the reason a process stays alive, and
   * the file it protects holds no secret material.
   */
  private scheduleHarden(): void {
    if (this.hardenTimer) return;
    this.hardenTimer = setTimeout(() => {
      this.hardenTimer = null;
      scheduleTokenFileReHarden(this.filePath);
    }, HARDEN_DEBOUNCE_MS);
    this.hardenTimer.unref?.();
  }

  private flushPendingRevocationAudits(): void {
    for (const [deviceId, { audited, ...entry }] of this.pendingRevocationAudits) {
      if (!audited) this.audit.append({ event: 'revoke', deviceId, ...entry });
    }
    this.pendingRevocationAudits.clear();
  }

  private flushFailedGrantAudits(): void {
    for (const [deviceId, { actor, allowInput }] of this.failedGrantAudits) {
      const record = this.devices.get(deviceId);
      // A device revoked (or pruned) since has no grant left on disk to report.
      if (!record || record.revokedAt !== undefined) continue;
      // The name as written now: a rename may have landed with this very write.
      this.audit.append({ event: 'grant-persisted', deviceId, name: record.name, actor, allowInput });
    }
    this.failedGrantAudits.clear();
  }

  private persist(): boolean {
    const state: DevicePersistedState = {
      version: 1,
      devices: [...this.devices.values()],
      ...(this.unusedCountedDate !== undefined ? { unusedCountedDate: this.unusedCountedDate } : {}),
    };
    const payload = JSON.stringify(state, null, 2);
    const tmp = `${this.filePath}.tmp`;
    try {
      if (!fs.existsSync(this.filePath)) {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        secureWriteTokenFile(this.filePath, payload);
        this.flushPendingRevocationAudits();
        this.flushFailedGrantAudits();
        this.unpersistedGrants.clear();
        this.unusedUnpersisted = false;
        return true;
      }
      fs.writeFileSync(tmp, payload, { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
      this.flushPendingRevocationAudits();
      this.flushFailedGrantAudits();
      // The roster is written whole, so every in-memory grant is on disk now.
      this.unpersistedGrants.clear();
      this.unusedUnpersisted = false;
      this.scheduleHarden();
      return true;
    } catch (err) {
      this.log('error', `[web] could not write the device roster: ${errMsg(err)}`);
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        /* ignore cleanup errors */
      }
      return false;
    }
  }
}

/**
 * Frozen so the shared instance cannot be mutated by a caller into something
 * that reads as a success.
 */
const REJECT_UNKNOWN: DeviceAuthResult = Object.freeze({
  ok: false as const,
  reason: 'unknown' as const,
});

function derive(secret: string | Buffer, salt: Buffer, kdf: DeviceKdfParams): Buffer {
  return crypto.scryptSync(secret, salt, kdf.keylen, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    maxmem: SCRYPT_MAXMEM,
  });
}

function sha256(input: Buffer): Buffer {
  return crypto.createHash('sha256').update(input).digest();
}

/**
 * Operator-supplied labels are display text, not identifiers: trim, drop
 * control characters (this string is echoed into JSONL audit lines and an HTTP
 * response), and bound the length. An empty name would produce exactly the
 * roster-of-UUIDs the naming requirement exists to prevent, so it gets a
 * placeholder rather than being rejected — pairing must not fail on a label.
 *
 * The placeholder reads as the anomaly it is, so an operator scanning the
 * roster can tell "I never named this" apart from a real label. It is only
 * reachable from the pre-M3 pairing paths (a code minted by the lazy
 * regeneration in `handlePair`, or by `pairRefresh`, carries no pending name);
 * `daemon.web.pairStart` refuses an empty name outright.
 */
function sanitizeName(name: unknown): string {
  const raw = typeof name === 'string' ? name : '';
  const cleaned = raw
    // eslint-disable-next-line no-control-regex -- matching control characters is the point
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return UNNAMED_DEVICE;
  return cleaned.length > DEVICE_NAME_MAX ? cleaned.slice(0, DEVICE_NAME_MAX) : cleaned;
}

/**
 * Read the roster. Any failure — missing, unreadable, malformed JSON, wrong
 * types — degrades to an EMPTY roster rather than throwing: a corrupt file must
 * never keep the daemon from booting, and "no device is paired" is the safe
 * direction for a credential store. The operator re-pairs; nothing is granted.
 */
export function loadDeviceState(
  filePath: string,
  log: (level: 'info' | 'warn' | 'error', msg: string) => void = (): void => undefined,
): DevicePersistedState {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return { version: 1, devices: [] };
  }
  try {
    const parsed: unknown = JSON.parse(raw, (key, value) => {
      // Prototype pollution guard (mirrors config.ts / webStateStore).
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
      return value;
    });
    const state = coerceDeviceState(parsed);
    if (state.devices.length === 0 && raw.trim()) {
      log('warn', `[web] ${path.basename(filePath)} held no usable device records; roster is empty`);
    }
    return state;
  } catch {
    log('warn', `[web] ${path.basename(filePath)} is malformed; starting with an empty roster`);
    return { version: 1, devices: [] };
  }
}

/**
 * Per-record coercion. Unlike webStateStore's per-FIELD fallback, a record
 * missing or mangling ANY field that authentication depends on — id, hash,
 * salt, KDF parameters — is DROPPED, the discipline approvalStore uses: there
 * is no safe default for "what secret does this device hold", and a record we
 * cannot verify against correctly would reject the real device anyway while
 * occupying its id. Dropping makes it honestly `unknown`.
 */
export function coerceDeviceState(parsed: unknown): DevicePersistedState {
  if (typeof parsed !== 'object' || parsed === null) return { version: 1, devices: [] };
  const o = parsed as Record<string, unknown>;
  const rawList = Array.isArray(o['devices']) ? o['devices'] : [];
  const devices: DeviceRecord[] = [];
  const seen = new Set<string>();
  for (const raw of rawList) {
    const record = coerceDevice(raw);
    // A duplicate id would make lookup-by-id ambiguous. First occurrence wins.
    if (!record || seen.has(record.deviceId)) continue;
    seen.add(record.deviceId);
    devices.push(record);
  }
  // Unreadable is absent: at worst one date is counted twice.
  const counted = o['unusedCountedDate'];
  return {
    version: 1,
    devices,
    ...(typeof counted === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(counted) ? { unusedCountedDate: counted } : {}),
  };
}

function coerceDevice(raw: unknown): DeviceRecord | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const deviceId = typeof o['deviceId'] === 'string' ? o['deviceId'] : '';
  const secretHash = typeof o['secretHash'] === 'string' ? o['secretHash'] : '';
  const salt = typeof o['salt'] === 'string' ? o['salt'] : '';
  const kdf = coerceKdf(o['kdf']);
  const createdAt =
    typeof o['createdAt'] === 'number' && Number.isFinite(o['createdAt']) ? o['createdAt'] : NaN;
  // An id carrying the separator could never be presented unambiguously.
  if (
    !deviceId ||
    deviceId.includes(DEVICE_CREDENTIAL_SEPARATOR) ||
    !isHex(secretHash) ||
    !isHex(salt) ||
    !kdf ||
    !Number.isFinite(createdAt)
  ) {
    return null;
  }

  const record: DeviceRecord = {
    deviceId,
    name: sanitizeName(o['name']),
    secretHash,
    salt,
    kdf,
    createdAt,
    lastSeenAt:
      typeof o['lastSeenAt'] === 'number' && Number.isFinite(o['lastSeenAt'])
        ? o['lastSeenAt']
        : createdAt,
  };
  // A malformed push block is DROPPED, not defaulted: the device simply stops
  // being pushable until it re-registers, which it does on every launch. The
  // alternative — keeping a half-read registration — would seal to a key the
  // phone may not hold and deliver a notification it cannot open.
  const push = coercePush(o['push']);
  if (push) record.push = push;
  // Absent on every record written before Live Activity push existed, which is
  // simply "this device has not registered one" — the app registers on launch.
  const liveActivity = coerceLiveActivity(o['liveActivity']);
  if (liveActivity) record.liveActivity = liveActivity;
  // ABSENT and MALFORMED are different, and only the first grandfathers.
  //
  // Absent marks a record written before per-device grants existed, whose
  // device has been typing under the server flag all along — `recordAllowsInput`
  // reads that as granted so an upgrade mutes nobody.
  //
  // PRESENT-but-not-a-boolean is someone having tried to state something we
  // cannot read, and it resolves to read-only. Letting it fall through to the
  // absent branch would turn a persisted `"false"` string into a restored input
  // permission on the next boot — a corrupted or tampered record silently
  // regaining the one capability this field exists to withhold.
  if ('allowInput' in o && o['allowInput'] !== undefined) {
    record.allowInput = o['allowInput'] === true;
  }
  // Allowlisted or dropped: an unrecognised value lists as `unknown`, which is
  // all this display-only field can safely say about it.
  const kind = normalizeDeviceKind(o['kind']);
  if (kind !== 'unknown') record.kind = kind;
  // Exactly `true` or nothing: a malformed value grants nothing.
  if (o[DEVICE_GRANT_CREATE_WORKSPACE] === true) record.canCreateWorkspace = true;
  // Any truthy finite revokedAt keeps the device refused. A malformed one is
  // treated as REVOKED rather than active: fail-closed is the only safe read of
  // "this record may have been revoked".
  if ('revokedAt' in o && o['revokedAt'] !== undefined && o['revokedAt'] !== null) {
    record.revokedAt =
      typeof o['revokedAt'] === 'number' && Number.isFinite(o['revokedAt'])
        ? o['revokedAt']
        : createdAt;
    if (o['endedBy'] === 'unused') record.endedBy = 'unused';
  }
  // A counter that cannot be read starts again at 0, and a warning that cannot
  // be read was never sent: a damaged file ends nobody early.
  const unusedDays = positiveInt(o['unusedDays']);
  if (unusedDays) record.unusedDays = unusedDays;
  const warnedAt = positiveInt(o['unusedWarnedAt']);
  if (unusedDays && warnedAt && warnedAt <= unusedDays) record.unusedWarnedAt = warnedAt;
  const warnedAgainAt = positiveInt(o['unusedWarnedAgainAt']);
  if (unusedDays && warnedAgainAt && warnedAgainAt <= unusedDays) record.unusedWarnedAgainAt = warnedAgainAt;
  const pushAt = positiveInt(o['unusedPushAt']);
  if (unusedDays && pushAt && pushAt <= unusedDays) record.unusedPushAt = pushAt;
  return record;
}

function coercePush(raw: unknown): DevicePushRegistration | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const apnsToken = typeof o['apnsToken'] === 'string' ? o['apnsToken'].toLowerCase() : '';
  const publicKey = typeof o['publicKey'] === 'string' ? o['publicKey'] : '';
  if (!APNS_TOKEN_PATTERN.test(apnsToken) || !isBase64Bytes(publicKey, PUSH_PUBLIC_KEY_BYTES)) {
    return null;
  }
  const registeredAt =
    typeof o['registeredAt'] === 'number' && Number.isFinite(o['registeredAt'])
      ? o['registeredAt']
      : 0;
  // Restored, not re-derived. `persist` writes this field, so a loader that
  // dropped it would lose every device's stage on the first daemon restart and
  // silently put the whole roster back on the relay's single `APNS_ENV` — the
  // exact BadDeviceToken this field exists to prevent, reappearing at a moment
  // nobody connects to a registration.
  //
  // Anything that is not one of Apple's two words is IGNORED rather than
  // rejected: a hand-edited or half-written record must degrade to "stage
  // unknown" (which the relay already handles) instead of taking the whole
  // registration down with it, and `registerPush` is where a live client is
  // told its value was wrong.
  const rawEnv = o['apnsEnvironment'];
  const apnsEnvironment = rawEnv === 'development' || rawEnv === 'production' ? rawEnv : undefined;
  const capabilities = pushCapabilities(o['capabilities']);
  return {
    apnsToken,
    publicKey,
    registeredAt,
    ...(apnsEnvironment ? { apnsEnvironment } : {}),
    ...(capabilities.length > 0 ? { capabilities } : {}),
  };
}

const PUSH_CAPABILITY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const PUSH_CAPABILITIES_MAX = 32;

/**
 * The capability names a registration lists. Lenient on purpose: an entry
 * that is not a name is dropped and the rest kept, so a newer app's list never
 * costs it its push registration. Names this daemon does not know are kept,
 * since a later daemon may.
 */
function pushCapabilities(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const c of raw) {
    if (typeof c === 'string' && PUSH_CAPABILITY_PATTERN.test(c)) out.add(c);
    if (out.size >= PUSH_CAPABILITIES_MAX) break;
  }
  return [...out];
}

/**
 * Restore a Live Activity registration.
 *
 * PER TOKEN, not all-or-nothing. The two tokens are independent handles with
 * independent lifetimes, so a half-written or hand-edited record keeps the half
 * that still parses instead of losing both — the same reasoning that made the
 * write path a merge. A record with nothing left in it at all — no token, no
 * stage — is nothing to hold.
 *
 * A malformed stage is IGNORED rather than fatal, matching `coercePush`: "stage
 * unknown" is a state the relay already handles, and `registerLiveActivity` is
 * where a live client hears that its value was wrong.
 */
function coerceLiveActivity(raw: unknown): DeviceLiveActivityRegistration | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const readToken = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const token = value.toLowerCase();
    return LIVE_ACTIVITY_TOKEN_PATTERN.test(token) ? token : undefined;
  };
  const pushToStartToken = readToken(o['pushToStartToken']);
  const activityToken = readToken(o['activityToken']);
  const registeredAt =
    typeof o['registeredAt'] === 'number' && Number.isFinite(o['registeredAt'])
      ? o['registeredAt']
      : 0;
  const rawEnv = o['apnsEnvironment'];
  const apnsEnvironment = rawEnv === 'development' || rawEnv === 'production' ? rawEnv : undefined;
  // A stage with no tokens is still worth keeping. `registerLiveActivity`
  // MERGES, and the stage arrives on its own call — a phone that reports its
  // APNs environment before iOS has issued either token would have that answer
  // dropped on the next daemon restart and then never send it again, because
  // from the app's side it already told us. Nothing at all, though, is nothing.
  if (!pushToStartToken && !activityToken && !apnsEnvironment) return null;
  return {
    ...(typeof o["hostID"] === "string" && /^[a-f0-9]{64}$/.test(o["hostID"]) ? { hostID: o["hostID"] } : {}),
    ...(pushToStartToken ? { pushToStartToken } : {}),
    ...(activityToken ? { activityToken } : {}),
    ...(apnsEnvironment ? { apnsEnvironment } : {}),
    registeredAt,
  };
}

function coerceKdf(raw: unknown): DeviceKdfParams | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (o['algo'] !== 'scrypt') return null;
  const N = positiveInt(o['N']);
  const r = positiveInt(o['r']);
  const p = positiveInt(o['p']);
  const keylen = positiveInt(o['keylen']);
  if (!N || !r || !p || !keylen) return null;
  // Bound what we will hand scrypt: a hand-edited record must not be able to
  // ask for a derivation that stalls the daemon or blows past maxmem.
  if (N > 1 << 20 || r > 32 || p > 16 || keylen > 128) return null;
  return { algo: 'scrypt', N, r, p, keylen };
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

/** Canonical base64 decoding to exactly `bytes` bytes. */
function isBase64Bytes(value: string, bytes: number): boolean {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return false;
  const buf = Buffer.from(value, 'base64');
  // Re-encode: `Buffer.from` ignores junk, so length alone is not enough.
  return buf.length === bytes && buf.toString('base64') === value;
}

function isHex(value: string): boolean {
  return value.length > 0 && value.length % 2 === 0 && /^[0-9a-f]+$/i.test(value);
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
