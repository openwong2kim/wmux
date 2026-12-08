// ─── A bot's "Who can ask", as its settings page edits it (pure) ───────────
//
// The draft of BotProfile.askers (shared/botAskers.ts) the settings page's
// Who can ask rows edit and its one Save sends in the bot.update patch: the
// mode, the people let in on top of the trusted authors (`extra`, the
// default mode) or instead of them (`people`, `these`). A person is added
// for the bot's current repository only; a grant for another repository
// (the bot moved) matches nothing and is listed so it can be removed.

import {
  ASKER_LIMITS,
  askerIdentity,
  isDefaultAskers,
  type AskerGrant,
  type BotAskerMode,
  type BotAskers,
} from '../../../shared/botAskers';
import { normalizeRepoKey } from '../../../shared/repoKey';

/** The bot's list as the editor starts from: no list is the default mode. */
export function askersDraft(askers: BotAskers | undefined): BotAskers {
  return {
    mode: askers?.mode ?? 'everyone-trusted',
    ...(askers?.extra?.length ? { extra: askers.extra.map((g) => ({ ...g })) } : {}),
    ...(askers?.people?.length ? { people: askers.people.map((g) => ({ ...g })) } : {}),
  };
}

/** The grants the mode reads: `extra` in the default mode, `people` in
 *  `these`, none in `only-me`. */
export function activeGrants(a: BotAskers): AskerGrant[] {
  return a.mode === 'everyone-trusted' ? a.extra ?? [] : a.mode === 'these' ? a.people ?? [] : [];
}

function withActive(a: BotAskers, grants: AskerGrant[]): BotAskers {
  if (a.mode === 'everyone-trusted') return { ...a, extra: grants };
  if (a.mode === 'these') return { ...a, people: grants };
  return a;
}

export function setMode(a: BotAskers, mode: BotAskerMode): BotAskers {
  return { ...a, mode };
}

/** The identity a typed login means on `repoKey`'s forge: a bare login, or
 *  `host/login` naming that same host. Null when it is neither. */
export function typedIdentity(text: string, repoKey: string): string | null {
  const s = text.trim().replace(/^@/, '');
  const host = repoKey.split('/')[0];
  const slash = s.indexOf('/');
  if (slash < 0) return askerIdentity(repoKey, s);
  if (s.slice(0, slash).toLowerCase() !== host) return null;
  return askerIdentity(repoKey, s.slice(slash + 1));
}

export type AddPerson =
  | { ok: true; askers: BotAskers }
  | { ok: false; error: 'no-repo' | 'invalid' | 'listed' | 'full' | 'only-me' };

/** Add a person for the bot's repository to the list its mode reads. */
export function addPerson(a: BotAskers, text: string, repoKey: string | undefined, at: number): AddPerson {
  if (a.mode === 'only-me') return { ok: false, error: 'only-me' };
  const repo = normalizeRepoKey(repoKey);
  if (!repo) return { ok: false, error: 'no-repo' };
  const identity = typedIdentity(text, repo);
  if (!identity) return { ok: false, error: 'invalid' };
  const grants = activeGrants(a);
  if (grants.some((g) => g.identity === identity && g.repoKey === repo)) return { ok: false, error: 'listed' };
  if (grants.length >= ASKER_LIMITS.GRANTS_MAX) return { ok: false, error: 'full' };
  return { ok: true, askers: withActive(a, [...grants, { identity, repoKey: repo, at }]) };
}

export function removeGrant(a: BotAskers, g: Pick<AskerGrant, 'identity' | 'repoKey'>): BotAskers {
  return withActive(a, activeGrants(a).filter((x) => !(x.identity === g.identity && x.repoKey === g.repoKey)));
}

/** `these` starting from the trusted authors (Settings › Factory) that name
 *  a person on the bot's forge, up to the cap; the people already listed
 *  stay. */
export function copyTrusted(a: BotAskers, trusted: readonly string[], repoKey: string | undefined, at: number): BotAskers {
  const repo = normalizeRepoKey(repoKey);
  if (!repo || a.mode !== 'these') return a;
  const grants = [...activeGrants(a)];
  const github = repo.startsWith('github.com/');
  for (const login of trusted) {
    if (grants.length >= ASKER_LIMITS.GRANTS_MAX) break;
    // A bare trusted author is a GitHub login (hostLane.ts trustedAuthorsOn):
    // never a same-named person on another forge.
    if (!github && !login.trim().includes('/')) continue;
    const identity = typedIdentity(login, repo);
    if (identity && !grants.some((g) => g.identity === identity && g.repoKey === repo)) grants.push({ identity, repoKey: repo, at });
  }
  return withActive(a, grants);
}

/** The people `next` lets ask that `prev` did not (the ones Save confirms). */
export function addedGrants(prev: BotAskers, next: BotAskers): AskerGrant[] {
  const before = new Set(activeGrants(prev).map((g) => `${g.identity} ${g.repoKey}`));
  return activeGrants(next).filter((g) => !before.has(`${g.identity} ${g.repoKey}`));
}

/** Whether two lists say the same. */
export function sameAskers(a: BotAskers, b: BotAskers): boolean {
  const key = (x: BotAskers) => JSON.stringify([x.mode, (x.extra ?? []).map((g) => [g.identity, g.repoKey]), (x.people ?? []).map((g) => [g.identity, g.repoKey])]);
  return key(a) === key(b);
}

/** bot.update's `askers`: null for the default (no list), else the list. */
export function askersPatch(a: BotAskers): BotAskers | null {
  return isDefaultAskers(a) ? null : a;
}

/** What a Save lets in that the saved list did not, for its confirm. */
export interface SaveConfirm {
  /** People newly able to ask on the bot's repository. */
  identities: string[];
  /** The save moves to Trusted authors, which lets the trusted authors in. */
  trusted: boolean;
  /** It leaves Only me. */
  onlyMe: boolean;
  /** One key per answer, compared again when Allow is pressed. */
  key: string;
}

/** Null when the save lets no one new ask; otherwise who it lets in. A
 *  repository change counts every listed grant for another repository (one
 *  may be for the new one). Pure. */
export function saveConfirm(prev: BotAskers, next: BotAskers, opts: { repoKey: string | null; repoChanged: boolean; trustedCount: number }): SaveConfirm | null {
  const identities = [...new Set([
    ...addedGrants(prev, next).filter((g) => g.repoKey === opts.repoKey),
    ...(opts.repoChanged ? activeGrants(next).filter((g) => g.repoKey !== opts.repoKey) : []),
  ].map((g) => g.identity))];
  const trusted = next.mode === 'everyone-trusted' && prev.mode !== 'everyone-trusted' && opts.trustedCount > 0;
  if (identities.length === 0 && !trusted) return null;
  const onlyMe = prev.mode === 'only-me' && next.mode !== 'only-me';
  return { identities, trusted, onlyMe, key: JSON.stringify([identities, trusted, onlyMe]) };
}
