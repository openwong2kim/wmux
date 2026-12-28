// ─── Who may use a stored key, and until when ──────────────────────────────
//
// The rules of one stored key (secretStore.ts), and the words for why it is
// not given out. A key with no rule is every bot's, with no end. Pure.

import { BOT_ID_RE } from '../../shared/bot';
import type { ConnectorKeyRefusal } from '../../shared/connectorCheck';

/** `bots`: only these bots (an empty list: none). `endsAt` (ms): not used
 *  from then on; setting the computer's clock back revives it (accepted).
 *  `ask`: the owner is asked before each use by a bot (keyAsk.ts). */
export interface SecretRule { bots?: string[]; endsAt?: number; ask?: true }

export const RULE_BOTS_MAX = 64;

/** A stored rule, or null when it holds anything this version does not know:
 *  a rule a newer wmux set is refused, never read as no rule. */
export function parseSecretRule(raw: unknown): SecretRule | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (Object.keys(r).some((k) => k !== 'bots' && k !== 'endsAt' && k !== 'ask')) return null;
  if (r.bots !== undefined && !(Array.isArray(r.bots) && r.bots.length <= RULE_BOTS_MAX && r.bots.every((b) => typeof b === 'string' && BOT_ID_RE.test(b)))) return null;
  if (r.endsAt !== undefined && !(typeof r.endsAt === 'number' && Number.isSafeInteger(r.endsAt) && r.endsAt > 0)) return null;
  if (r.ask !== undefined && r.ask !== true) return null;
  return { ...(r.bots !== undefined ? { bots: [...(r.bots as string[])] } : {}), ...(r.endsAt !== undefined ? { endsAt: r.endsAt as number } : {}), ...(r.ask === true ? { ask: true as const } : {}) };
}

export type SecretRefusalCode = 'locked' | 'missing' | 'not_yours' | 'ended' | 'rules_unreadable' | 'unknown_rule' | 'log_unwritable' | 'not_running' | 'asks';

export interface SecretRefusal { code: SecretRefusalCode; names: string[] }

/** Why `rule` keeps a key from `botId` now (undefined: the owner's own use,
 *  or a connection's key, whose connection says which bots), or null. */
export function ruleRefusal(rule: SecretRule | null, botId: string | undefined, now: number): 'unknown_rule' | 'ended' | 'not_yours' | null {
  if (rule === null) return 'unknown_rule';
  if (rule.endsAt !== undefined && now >= rule.endsAt) return 'ended';
  if (botId !== undefined && rule.bots !== undefined && !rule.bots.includes(botId)) return 'not_yours';
  return null;
}

/** The refusal as a connection's page shows it (never `not_yours`: its
 *  keys are asked for with no bot). */
export function connectorKeyRefusal(code: SecretRefusalCode): ConnectorKeyRefusal {
  switch (code) {
    case 'locked': return 'keys-locked';
    case 'ended': return 'key-ended';
    case 'unknown_rule': return 'key-rule-unknown';
    case 'rules_unreadable': return 'key-rules-unreadable';
    case 'log_unwritable': return 'not-recorded';
    default: return 'missing-key';
  }
}

/** Why nothing is given out while the owner's lock is on (vaultLock.ts). */
export const KEYS_LOCKED = 'the owner locked all keys and connection sign-ins; tell the owner, and do not ask for a key with secret_request';
/** A launch the lock overtook: its keys are not sent, unlocked since or not. */
export const LOCKED_MEANWHILE = 'the owner locked all keys while it was starting; tell the owner before you start it again';

/** The refusal as a bot reads it. A key that is not stored, or is
 *  another bot's, leads to secret_request (for the latter its card asks the
 *  owner to allow the bot, with nothing to enter), never one of
 *  `connectionNames`; the others are the owner's to change. */
export function secretRefusalText(r: SecretRefusal, connectionNames: readonly string[] = []): string {
  const names = r.names.join(', ');
  const tell = 'tell the owner; do not ask for it with secret_request';
  if (r.code === 'missing' && r.names.some((n) => connectionNames.includes(n))) {
    return `not stored: ${names} (a connection's key: ask the owner to add it in Settings › Bots › Connections)`;
  }
  switch (r.code) {
    case 'locked': return `not given out, because ${KEYS_LOCKED}`;
    case 'missing': return `not stored: ${names} (ask the owner with secret_request first, except for a key the owner said they do not have: that one is not asked for again unless the owner brings it up)`;
    case 'not_yours': return `stored, but not for you to use yet: ${names} (ask with secret_request: its card lets the owner allow you, with no new key to enter; if the owner said no, do not ask again unless they bring it up)`;
    case 'ended': return `past the end date the owner set: ${names} (${tell})`;
    case 'unknown_rule': return `kept by a rule this wmux does not know, set by a newer version: ${names} (${tell})`;
    case 'rules_unreadable': return `not given out, because the file of the keys' rules (factory/secret-rules.json) cannot be read: ${names} (${tell})`;
    case 'log_unwritable': return `not given out, because the record of their use (factory/secret-uses) cannot be written, for example on a full disk: ${names} (${tell})`;
    case 'asks': return `the owner is asked before each use: ${names} (do not ask with secret_request; start the task with fanout_start: wmux then shows the owner a card with the task's whole text, and wakes you once they allow it)`;
    case 'not_running': return 'the key store is not running';
  }
}
