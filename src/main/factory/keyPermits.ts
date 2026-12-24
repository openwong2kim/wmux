// ─── The owner's yes to one use of a key that is asked about first ─────────
//
// A key whose rule says `ask` (vaultAccess.ts) is given to a bot's worker
// only with a permit: the owner read the task on its card and pressed Allow
// (keyAsk.ts). A permit is for one bot, the items it names, and one fan-out
// (all its tasks), recognised by the fingerprint of what the card showed.
// The fan-out that starts takes it in the tick that claims its key
// (`useKeyPermit`); it is given back only while no key went out under it.
// Lock all voids it, and it lasts PERMIT_MS. Kept in memory only: after a
// restart the owner is asked again.

import { createHash, randomBytes } from 'node:crypto';
import type { Connector } from '../../shared/botConnector';
import { vaultLockGeneration } from './vaultLock';

export const PERMIT_MS = 24 * 3600_000;

/** What a permit is for: a stored key, by its name. */
export interface PermitItem { kind: 'key'; id: string }

/** A connection as the owner read it on the card: where it leads and what it
 *  is given. Pure. */
export function connectionDigest(c: Connector): string {
  return createHash('sha256').update(JSON.stringify([c.id, c.name, c.transport, c.remote ?? null, c.stdio ?? null, c.secrets, c.tools])).digest('hex');
}

type Connections = readonly Connector[];

function asShown(shown: ReadonlySet<string>, now: Connections | undefined): boolean {
  return (now ?? []).every((c) => shown.has(connectionDigest(c)));
}

interface Permit {
  botId: string;
  items: PermitItem[];
  /** The connections the card showed (connectionDigest). */
  connections: Set<string>;
  fingerprint: string;
  allowedAt: number;
  lockGeneration: number;
  /** The fan-out that took it. */
  usedBy?: string;
  /** A key went out under it. */
  given?: true;
}

const permits = new Map<string, Permit>();
/** Tasks whose worker was given keys under a permit in this run: starting
 *  such a worker again asks nothing new. */
const allowedTasks = new Map<string, { botId: string; names: Set<string>; connections: ReadonlySet<string>; lockGeneration: number }>();
let clock: () => number = Date.now;

function standing(p: Permit | undefined): p is Permit {
  return !!p && p.lockGeneration === vaultLockGeneration() && clock() - p.allowedAt < PERMIT_MS;
}

/** The owner allowed this fan-out of the bot. */
export function grantKeyPermit(input: { botId: string; items: readonly PermitItem[]; fingerprint: string; connections?: Connections }): string {
  for (const [id, p] of permits) if (!standing(p) || (!p.usedBy && p.botId === input.botId && p.fingerprint === input.fingerprint)) permits.delete(id);
  const id = `kp-${randomBytes(12).toString('hex')}`;
  permits.set(id, { botId: input.botId, items: [...input.items], connections: new Set((input.connections ?? []).map(connectionDigest)), fingerprint: input.fingerprint, allowedAt: clock(), lockGeneration: vaultLockGeneration() });
  return id;
}

/** The unused permit of exactly this fan-out, or null. */
export function findKeyPermit(botId: string, fingerprint: string): string | null {
  for (const [id, p] of permits) if (standing(p) && !p.usedBy && p.botId === botId && p.fingerprint === fingerprint) return id;
  return null;
}

/** Take the permit for the fan-out `key`. False: it is no longer there. */
export function useKeyPermit(id: string, key: string): boolean {
  const p = permits.get(id);
  if (!standing(p) || p.usedBy) return false;
  p.usedBy = key;
  return true;
}

/** The fan-out that took it started nothing: it may be used again, unless a
 *  key went out under it. */
export function giveBackKeyPermit(id: string | null | undefined): void {
  const p = id ? permits.get(id) : undefined;
  if (p && !p.given) delete p.usedBy;
}

/** Whether the owner's yes covers this key for the fan-out that took the
 *  permit. `connections`: the launch's, each still as the card showed it. */
export function keyPermitCovers(id: string | null | undefined, botId: string, name: string, connections?: Connections): boolean {
  const p = id ? permits.get(id) : undefined;
  return standing(p) && !!p.usedBy && p.botId === botId && p.items.some((i) => i.kind === 'key' && i.id === name) && asShown(p.connections, connections);
}

/** When the owner said yes, for the log of the keys' use. */
export function keyPermitAllowedAt(id: string | null | undefined): number | null {
  return (id ? permits.get(id)?.allowedAt : undefined) ?? null;
}

/** Keys went out to the task's worker under the permit. */
export function noteKeyGiven(id: string, taskId: string): void {
  const p = permits.get(id);
  if (!p) return;
  p.given = true;
  allowedTasks.set(taskId, { botId: p.botId, names: new Set(p.items.map((i) => i.id)), connections: p.connections, lockGeneration: p.lockGeneration });
}

/** Whether the owner said yes to this key for this task in this run, and
 *  the connections it starts with now are the ones they saw. */
export function taskKeyAllowed(taskId: string, botId: string, name: string, connections?: Connections): boolean {
  const t = allowedTasks.get(taskId);
  return !!t && t.botId === botId && t.lockGeneration === vaultLockGeneration() && t.names.has(name) && asShown(t.connections, connections);
}

/** End the permits `gone` says so of, one a fan-out took included: what it
 *  has not launched yet gets no key, and nothing is given back. */
export function dropKeyPermits(gone: (p: { botId: string; names: string[] }) => boolean): void {
  for (const [id, p] of permits) if (gone({ botId: p.botId, names: p.items.map((i) => i.id) })) permits.delete(id);
}

/** Test-only. */
export function __resetKeyPermitsForTesting(now?: () => number): void {
  permits.clear();
  allowedTasks.clear();
  clock = now ?? Date.now;
}
