// ─── Secret grants — a bot's named secrets for one worker spawn ────────────
//
// A bot names the secrets a worker should get (fanout `secretNames`); main
// checks them against the store when the fan-out is accepted, then
// FanOutService mints one grant per task spawn, bound to the bot, the task,
// the owner workspace and the task's folder. The grant id travels through the
// renderer's spawn (it carries no name and no value); pty:create resolves it
// just before the daemon create. A grant resolves at most once: the first
// look consumes it, whatever the outcome. It resolves only for the fan-out
// launch of a bot's worker in the folder and owner it was minted for, and
// only within BOT_SECRET_LIMITS.GRANT_TTL_MS. The values go to the daemon as
// `secretEnv`, apart from the session env (DaemonCreateSessionParams).

import crypto from 'node:crypto';
import path from 'node:path';
import { BOT_SECRET_LIMITS, SECRET_GRANT_ID_RE, isBotSecretName, type SecretGrantId } from '../../shared/botSecret';
import { isConnectionKey } from './connectorStore';
import { keyPermitAllowedAt, keyPermitCovers, noteKeyGiven, taskKeyAllowed, taskKeyAllowedAt } from './keyPermits';
import type { Connector } from '../../shared/botConnector';
import type { SecretStore } from './secretStore';
import { LOCKED_MEANWHILE, secretRefusalText, type SecretRefusal } from './vaultAccess';
import { isVaultLocked, vaultLockGeneration } from './vaultLock';

export type SecretGrantSource = Pick<SecretStore, 'readyRefusal' | 'release' | 'markUsed' | 'launchFailed' | 'asking' | 'countAsAsking' | 'rulesRefusal' | 'accessRefusal' | 'isConnectorKey'>;

/** Who starts a task's worker again: the owner at this computer, whose click
 *  answers for a key that is asked about first; the owner from a phone, or
 *  the bot, which need the owner's yes of this run (keyPermits.ts). */
export type ResumedBy = 'owner' | 'phone' | 'bot';

interface Grant {
  botId: string;
  taskId: string;
  ownerWorkspaceId: string;
  cwd: string;
  /** Plain secrets the bot named (never a connection's key). */
  names: string[];
  /** The keys of the task's connections (each a connection's key, and one
   *  of the connections the spawn carries). */
  connectionNames: string[];
  /** For the line in the log of keys' use (vaultLog.ts). */
  title?: string;
  resume?: true;
  resumedBy?: ResumedBy;
  /** The owner's yes the fan-out took (keyPermits.ts). */
  keyPermit?: string;
  /** The connections the worker launches with. */
  connections?: readonly Connector[];
  /** Lock all voids the grants minted before it (vaultLock.ts). */
  lockGeneration: number;
  expiresAt: number;
}

export type GrantResolution =
  | { ok: true; env: Record<string, string>; botId: string; names: string[] }
  | { ok: false; reason: string };

const grants = new Map<SecretGrantId, Grant>();
/** The use each resolved grant was recorded as, until its launch settles. */
const uses = new Map<SecretGrantId, string>();
let source: (() => SecretGrantSource | null) | null = null;
let clock: () => number = Date.now;

/** The secrets module points grants at the running store. */
export function setSecretGrantSource(next: (() => SecretGrantSource | null) | null): void {
  source = next;
}

function sweep(now: number): void {
  for (const [id, g] of grants) if (g.expiresAt <= now) grants.delete(id);
}

/** Names a fan-out may carry: valid, distinct, at most NAMES_PER_FANOUT.
 *  Null when any is not. Pure. */
export function parseSecretNames(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > BOT_SECRET_LIMITS.NAMES_PER_FANOUT) return null;
  if (!raw.every(isBotSecretName)) return null;
  const names = [...new Set(raw as string[])];
  return names.length === raw.length ? names : null;
}

/** Whether the owner said yes to this worker's use of a key. */
function allowedFor(g: Pick<Grant, 'botId' | 'taskId' | 'resumedBy' | 'keyPermit' | 'connections'>): (name: string) => boolean {
  return (name) => g.resumedBy === 'owner' || keyPermitCovers(g.keyPermit, g.botId, name, g.connections) || (g.resumedBy !== undefined && taskKeyAllowed(g.taskId, g.botId, name, g.connections));
}

/** Why a worker with a key that is asked about first is not started again
 *  without the owner's own click in wmux. Pure. */
export function resumeAsksText(names: readonly string[], by: ResumedBy): string {
  return by === 'phone'
    ? `wmux asks you before each use of ${names.join(', ')}: resume this worker on the computer`
    : `the owner is asked before each use of ${names.join(', ')}, and this task has no valid yes any more: the owner can resume it with Resume, or start the work as a new task with fanout_start, which asks them`;
}

/** Why a stopped worker whose terminal still holds `held` keys is not started
 *  again in it by `by`, or null. The owner's own click answers. */
export function heldKeysRefusal(a: { taskId: string; botId: string | undefined; held: readonly string[]; by: ResumedBy }): string | null {
  if (a.by === 'owner') return null;
  const { botId } = a;
  if (!botId) return `the worker's terminal holds a key and the record of its bot cannot be read: the owner can resume it with Resume in wmux`;
  // Whether they are asked about cannot be told: as if they were.
  const unread = source?.()?.rulesRefusal() ?? null;
  if (unread) return a.by === 'phone' ? `${unread.message} Until then, resume this worker on the computer` : `the worker's terminal holds a key, and the file of the keys' rules (factory/secret-rules.json) cannot be read: the owner can resume it with Resume in wmux, or restore the file`;
  const asks = keysAskedAbout({ botId, names: a.held }).filter((n) => !taskKeyAllowed(a.taskId, botId, n));
  return asks.length > 0 ? resumeAsksText(asks, a.by) : null;
}

/** Which of these keys the owner is asked about before the bot's worker gets
 *  them. */
export function keysAskedAbout(ask: { botId: string; names: readonly string[]; connectionNames?: readonly string[] }): string[] {
  return source?.()?.asking(ask) ?? [];
}

/** Which of the keys an agent holds count as asked about before each use,
 *  whichever bot. Null: their rules cannot be read. */
export function askingKeys(names: readonly string[]): string[] | null {
  const s = source?.() ?? null;
  return !s || s.rulesRefusal() ? null : s.countAsAsking(names);
}

/** Whether the bot may use each of these keys itself, so that they can be
 *  named to it (a connection's key never is). */
export function botMayUseKeys(botId: string, names: readonly string[]): boolean {
  const s = source?.() ?? null;
  return !!s && !names.some((n) => s.isConnectorKey(n)) && s.accessRefusal({ botId, names }) === null;
}

/** Why the bot's worker cannot get these keys now (the fan-out is refused
 *  before anything starts), or null. `allowed`: whether the owner said yes to
 *  a key that is asked about first (absent: no). */
export function secretNamesRefusal(ask: { botId: string; names: readonly string[]; connectionNames?: readonly string[]; allowed?: (name: string) => boolean }): (SecretRefusal & { message: string }) | null {
  const s = source?.() ?? null;
  const r: SecretRefusal | null = s ? s.readyRefusal(ask) : { code: 'not_running', names: [...ask.names] };
  return r && { ...r, message: secretRefusalText(r, ask.connectionNames) };
}

/** Mint one single-use grant for one worker spawn, or say why not (the task
 *  is then not launched). */
export function mintSecretGrant(input: { botId: string; taskId: string; ownerWorkspaceId: string; cwd: string; names: readonly string[]; connectionNames?: readonly string[]; title?: string; resume?: true; resumedBy?: ResumedBy; keyPermit?: string; connections?: readonly Connector[] }): { ok: true; id: SecretGrantId } | { ok: false; reason: string } {
  const now = clock();
  sweep(now);
  const connectionNames = [...(input.connectionNames ?? [])];
  const all = [...input.names, ...connectionNames];
  if (!input.botId || !input.taskId || !input.ownerWorkspaceId || !input.cwd || parseSecretNames(all) === null) {
    return { ok: false, reason: 'the keys it names are not a valid list' };
  }
  // A connection's key never goes out as a plain secret, whenever it became
  // one; a connection's key list holds only connection keys.
  if (input.names.some((n) => isConnectionKey(n)) || connectionNames.some((n) => !isConnectionKey(n))) {
    return { ok: false, reason: 'a key it names changed between a bot\'s own and a connection\'s' };
  }
  const refusal = secretNamesRefusal({ botId: input.botId, names: input.names, connectionNames, allowed: allowedFor(input) });
  if (refusal) return { ok: false, reason: refusal.code === 'asks' && input.resume ? resumeAsksText(refusal.names, input.resumedBy ?? 'bot') : refusal.message };
  const id = `sg-${crypto.randomBytes(24).toString('base64url')}`;
  grants.set(id, {
    botId: input.botId,
    taskId: input.taskId,
    ownerWorkspaceId: input.ownerWorkspaceId,
    cwd: path.resolve(input.cwd),
    names: [...input.names],
    connectionNames,
    ...(input.title ? { title: input.title } : {}),
    ...(input.resume ? { resume: true as const, resumedBy: input.resumedBy ?? 'bot' } : {}),
    ...(input.keyPermit ? { keyPermit: input.keyPermit } : {}),
    ...(input.connections ? { connections: input.connections } : {}),
    lockGeneration: vaultLockGeneration(),
    expiresAt: now + BOT_SECRET_LIMITS.GRANT_TTL_MS,
  });
  return { ok: true, id };
}

/** Drop a grant that will not be used (the spawn failed before pty:create),
 *  or whose launch settled. `failed`: the launch reported a failure, noted
 *  beside the use when the keys were given out. */
export function revokeSecretGrant(id: SecretGrantId | null | undefined, failed = false): void {
  if (!id) return;
  grants.delete(id);
  const useId = uses.get(id);
  uses.delete(id);
  if (failed && useId) source?.()?.launchFailed(useId);
}

/**
 * pty:create's look-up. Consumes the grant on the first look. `spawn` is what
 * the create is: a bot worker's fan-out launch (`strictBotWorker`), its owner
 * workspace (`fanoutTaskOf`) and folder (`cwd`), and who main's in-flight
 * spawn mark says it is for (`spawns`: bot and task). Every one must match.
 */
export function resolveSecretGrant(
  id: unknown,
  spawn: { strictBotWorker: boolean; fanoutTaskOf: unknown; cwd: unknown; spawns?: ReadonlyArray<{ botId: string; taskId: string; connectors?: ReadonlyArray<{ secrets: ReadonlyArray<{ secret: string }> }> }> },
): GrantResolution {
  if (typeof id !== 'string' || !SECRET_GRANT_ID_RE.test(id)) return { ok: false, reason: 'not a secret grant' };
  const grant = grants.get(id);
  grants.delete(id);
  const now = clock();
  sweep(now);
  if (!grant) return { ok: false, reason: 'the secret grant is unknown or already used' };
  if (grant.lockGeneration !== vaultLockGeneration() && !isVaultLocked()) return { ok: false, reason: LOCKED_MEANWHILE };
  if (grant.expiresAt <= now) return { ok: false, reason: 'the secret grant expired' };
  if (!spawn.strictBotWorker) return { ok: false, reason: 'secrets go only to a bot worker\'s fan-out launch' };
  if (spawn.fanoutTaskOf !== grant.ownerWorkspaceId) return { ok: false, reason: 'the secret grant is for another workspace' };
  if (typeof spawn.cwd !== 'string' || !spawn.cwd || path.resolve(spawn.cwd) !== grant.cwd) {
    return { ok: false, reason: 'the secret grant is for another folder' };
  }
  const mark = spawn.spawns?.find((s) => s.botId === grant.botId && s.taskId === grant.taskId);
  if (!mark) return { ok: false, reason: 'the secret grant is for another bot or task' };
  if (grant.names.some((n) => isConnectionKey(n))) return { ok: false, reason: 'a key it names belongs to a connection now' };
  // A connection's key goes only to a spawn that carries that connection.
  const carried = new Set((mark.connectors ?? []).flatMap((c) => c.secrets.map((x) => x.secret)));
  if (grant.connectionNames.some((n) => !carried.has(n) || !isConnectionKey(n))) {
    return { ok: false, reason: 'a connection key it names is not one of this launch\'s connections' };
  }
  const s = source?.() ?? null;
  if (!s) return { ok: false, reason: 'the key store is not running' };
  const names = [...grant.names, ...grant.connectionNames];
  const ask = { botId: grant.botId, names: grant.names, connectionNames: grant.connectionNames };
  const asked = s.asking(ask).length > 0;
  // A bot or a phone starts a worker again under the yes its task had.
  const allowedAt = keyPermitAllowedAt(grant.keyPermit) ?? (grant.resumedBy && grant.resumedBy !== 'owner' ? taskKeyAllowedAt(grant.taskId) : null);
  const r = s.release(
    { ...ask, allowed: allowedFor(grant) },
    {
      actor: 'bot', taskId: grant.taskId, purpose: grant.resume ? 'resume' : 'worker', ...(grant.title ? { title: grant.title } : {}),
      ...(!asked ? {} : allowedAt !== null ? { allowed: { at: allowedAt } } : grant.resumedBy === 'owner' ? { allowed: { by: 'owner_resume' as const } } : {}),
    },
  );
  if (!r.ok) return { ok: false, reason: secretRefusalText(r.refusal, grant.connectionNames) };
  uses.set(id, r.useId);
  if (grant.keyPermit) noteKeyGiven(grant.keyPermit, grant.taskId);
  try {
    s.markUsed(names, grant.botId);
  } catch { /* use is best effort; the spawn goes on */ }
  return { ok: true, env: r.env, botId: grant.botId, names };
}

/** Test-only. */
export function __resetSecretGrantsForTesting(now?: () => number): void {
  grants.clear();
  uses.clear();
  clock = now ?? Date.now;
}

/**
 * pty:create's stage: the secret env for this create, or undefined when it
 * carries no grant. A grant that does not resolve throws (the create fails
 * and the renderer rolls the workspace back; the task reports not launched).
 */
export function secretEnvForCreate(
  options: { secretGrant?: unknown; fanoutTaskOf?: unknown; cwd?: unknown } | undefined,
  botWorker: { strict: boolean; spawns?: ReadonlyArray<{ botId: string; taskId: string; connectors?: ReadonlyArray<{ secrets: ReadonlyArray<{ secret: string }> }> }> } | null,
): Record<string, string> | undefined {
  if (options?.secretGrant === undefined) return undefined;
  const r = resolveSecretGrant(options.secretGrant, {
    strictBotWorker: botWorker?.strict === true,
    fanoutTaskOf: options.fanoutTaskOf,
    cwd: options.cwd,
    ...(botWorker?.spawns ? { spawns: botWorker.spawns } : {}),
  });
  if (!r.ok) throw new Error(`PTY_CREATE: ${r.reason}`);
  return r.env;
}
