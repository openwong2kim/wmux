// Adapted from stablyai/orca@0d01757c8 (src/shared/bots/bot-access-request.ts), MIT
//
// ─── Who can ask a bot ─────────────────────────────────────────────────────
//
// Which people's GitHub or GitLab activity may wake a bot. An asker is a
// forge identity, `host/login` (lower-case), as the repo watch read it from
// the forge: a GitHub login and a same-named GitLab user are different
// people. Each grant names the repository it was given for and matches only
// there, so a grant never follows a bot to another repository.
//
//   everyone-trusted  the default: the factory's trusted authors (Settings ›
//                     Factory) and the owner, plus this bot's `extra` grants;
//                     it gates only triggers that ask for a trusted author
//   only-me           the owner only, on every trigger with an author
//   these             the owner and `people`, on every trigger with an author
//
// A bot with no `askers` is in the default mode. A stored value this build
// cannot read is read as `only-me`: an unreadable list never widens who can
// ask.

import { normalizeRepoKey } from './repoKey';

/** The owner's access-request methods (main/pipe/handlers/access.rpc.ts). */
export const ACCESS_RPC = { list: 'access.list', decide: 'access.decide' } as const;

/** One access request as access.list returns it to the owner
 *  (main/factory/accessRequests.ts AccessRequest). */
export interface AccessRequestView {
  id: string;
  botId: string;
  workspaceId: string;
  identity: string;
  repoKey: string;
  kind: string;
  ref: { pr?: number; issue?: number; comment?: number };
  firstAt: number;
  lastAt: number;
  count: number;
  state: 'open' | 'allowed' | 'denied' | 'dismissed' | 'expired' | 'gone';
  decidedAt?: number;
  cardId?: string;
}

export const BOT_ASKER_MODES = ['everyone-trusted', 'only-me', 'these'] as const;
export type BotAskerMode = (typeof BOT_ASKER_MODES)[number];

export interface AskerGrant {
  /** `host/login`, lower-case (askerIdentity). */
  identity: string;
  /** The repository it was given for (normalised `host/owner/repo`). */
  repoKey: string;
  at: number;
}

export interface BotAskers {
  mode: BotAskerMode;
  /** Grants on top of the trusted authors (mode everyone-trusted). */
  extra?: AskerGrant[];
  /** The people besides the owner (mode these). */
  people?: AskerGrant[];
}

export const ASKER_LIMITS = {
  /** Grants in `extra` or in `people`, each. */
  GRANTS_MAX: 50,
  IDENTITY_MAX: 300,
  REPO_KEY_MAX: 300,
} as const;

/** The mode a bot without a list, or with an unreadable one, is read as. */
const CLOSED: BotAskers = Object.freeze({ mode: 'only-me' }) as BotAskers;

const GH_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITLAB_USER_RE = /^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,254}$/;
const HOST_RE = /^[a-z0-9](?:[a-z0-9.-]{0,252}[a-z0-9])?(?::\d{1,5})?$/;
const IDENTITY_RE = /^[a-z0-9](?:[a-z0-9.-]{0,252}[a-z0-9])?(?::\d{1,5})?\/[a-z0-9_.][a-z0-9_.-]{0,254}$/;

/**
 * The asker identity of `login` on the forge of `repoKey` (a normalised
 * `host/owner/repo`), or null when either is malformed. github.com logins
 * follow GitHub's shape; any other host takes a GitLab username. Pure.
 */
export function askerIdentity(repoKey: string | undefined, login: unknown): string | null {
  if (typeof repoKey !== 'string' || typeof login !== 'string') return null;
  const host = repoKey.split('/')[0]?.toLowerCase() ?? '';
  if (!HOST_RE.test(host)) return null;
  const ok = host === 'github.com' ? GH_LOGIN_RE.test(login) : GITLAB_USER_RE.test(login);
  if (!ok) return null;
  const identity = `${host}/${login.toLowerCase()}`;
  return identity.length <= ASKER_LIMITS.IDENTITY_MAX ? identity : null;
}

const GRANT_KEYS = new Set(['identity', 'repoKey', 'at']);
const ASKERS_KEYS = new Set(['mode', 'extra', 'people']);

function sanitizeGrant(raw: unknown): AskerGrant | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  // A field this build does not know may narrow the grant: refuse rather than drop it.
  if (Object.keys(r).some((k) => !GRANT_KEYS.has(k))) return null;
  if (typeof r.identity !== 'string' || r.identity.length > ASKER_LIMITS.IDENTITY_MAX || !IDENTITY_RE.test(r.identity)) return null;
  if (typeof r.repoKey !== 'string' || r.repoKey.length > ASKER_LIMITS.REPO_KEY_MAX || normalizeRepoKey(r.repoKey) !== r.repoKey) return null;
  if (!Number.isSafeInteger(r.at) || (r.at as number) < 0) return null;
  // The identity is one its repository's forge would give.
  if (askerIdentity(r.repoKey, r.identity.split('/').slice(1).join('/')) !== r.identity) return null;
  return { identity: r.identity, repoKey: r.repoKey, at: r.at as number };
}

function sanitizeGrants(raw: unknown): AskerGrant[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > ASKER_LIMITS.GRANTS_MAX) return null;
  const out: AskerGrant[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const g = sanitizeGrant(item);
    if (!g) return null;
    const key = `${g.identity} ${g.repoKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(g);
  }
  return out;
}

/**
 * A well-formed list (fresh objects), or null when malformed. `read` (a
 * stored profile): a malformed list is read as `only-me`, never dropped, so
 * a value this build cannot read never widens who can ask. Pure.
 */
export function sanitizeBotAskers(raw: unknown, opts: { read?: boolean } = {}): BotAskers | null {
  const fail = opts.read ? { ...CLOSED } : null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail;
  const r = raw as Record<string, unknown>;
  if (Object.keys(r).some((k) => !ASKERS_KEYS.has(k))) return fail;
  if (!(BOT_ASKER_MODES as readonly unknown[]).includes(r.mode)) return fail;
  const extra = sanitizeGrants(r.extra);
  const people = sanitizeGrants(r.people);
  if (!extra || !people) return fail;
  const mode = r.mode as BotAskerMode;
  return {
    mode,
    ...(mode === 'everyone-trusted' && extra.length > 0 ? { extra } : {}),
    ...(mode === 'these' && people.length > 0 ? { people } : {}),
  };
}

/** Whether a list behaves as no list at all (today's trusted-author rule). Pure. */
export function isDefaultAskers(askers: BotAskers | undefined): boolean {
  return !askers || (askers.mode === 'everyone-trusted' && !askers.extra?.length);
}

/** Whether the list gates every trigger with an author, not only those asking for a trusted one. Pure. */
export function askersGateEveryAuthor(askers: BotAskers | undefined): boolean {
  return !!askers && askers.mode !== 'everyone-trusted';
}

/** Whether `identity` holds a grant for `repoKey` in this list's own grants (the owner and trusted authors aside). Pure. */
export function askerGranted(askers: BotAskers | undefined, identity: string, repoKey: string): boolean {
  if (!askers) return false;
  const grants = askers.mode === 'everyone-trusted' ? askers.extra : askers.mode === 'these' ? askers.people : undefined;
  return !!grants?.some((g) => g.identity === identity && g.repoKey === repoKey);
}

export type AskerGrantResult =
  | { kind: 'add'; askers: BotAskers }
  /** They already hold a grant for that repository; only the request closes. */
  | { kind: 'listed' }
  | { kind: 'full' };

/**
 * The list with `identity` granted for `repoKey`: on top of the trusted
 * authors in the default mode, into `people` in `these`, and from `only-me`
 * as `these` with that one person. Pure.
 */
export function grantAsker(askers: BotAskers | undefined, identity: string, repoKey: string, at: number): AskerGrantResult {
  const cur: BotAskers = askers ?? { mode: 'everyone-trusted' };
  if (askerGranted(cur, identity, repoKey)) return { kind: 'listed' };
  const grant: AskerGrant = { identity, repoKey, at };
  if (cur.mode === 'everyone-trusted') {
    const extra = cur.extra ?? [];
    if (extra.length >= ASKER_LIMITS.GRANTS_MAX) return { kind: 'full' };
    return { kind: 'add', askers: { mode: 'everyone-trusted', extra: [...extra, grant] } };
  }
  const people = cur.mode === 'these' ? cur.people ?? [] : [];
  if (people.length >= ASKER_LIMITS.GRANTS_MAX) return { kind: 'full' };
  return { kind: 'add', askers: { mode: 'these', people: [...people, grant] } };
}
