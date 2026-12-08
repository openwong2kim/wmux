// ─── The mention watch's poll, pure ─────────────────────────────────────────
//
// One page of a repository's issue and PR comments (oldest update first)
// against the repository's cursor: which comments name which bots, which
// become a `mention.received` fact (the author may ask that bot) and which
// only an access request (they may not: the text is never kept), and where
// the cursor moves. The loop around it is githubMentionWatch.ts.
//
// Cursor: the (updated_at, id) of the last comment read; each read reaches
// MENTION_LIMITS.OVERLAP_MS back, and the ids seen (refused ones too) drop
// the overlap. A comment counts only once, by id, and only when it was
// created within the overlap of the cursor: an edit of an old comment never
// counts, nor one already edited when first read, nor one older than
// MENTION_LIMITS.MAX_AGE_MS. A read follows full pages (at most
// MENTION_LIMITS.PAGES), so a burst inside the overlap cannot stall it.

import type { BotProfile } from '../../shared/bot';
import type { Fact, FactDraft } from '../../shared/facts';
import { MENTION_LIMITS, botHandles, mentionPayload, parseMentions } from '../../shared/githubMention';
import { mentionAllowed, mentionDrop, type AskerDrop, type FactoryTrustApi } from './triggerEngine';

export interface MentionCursor {
  /** ISO time of the last comment read (updated_at). */
  at: string;
  id: number;
  /** Comment ids seen within the overlap, newest last. */
  seen: number[];
  /** ISO time of the baseline: nothing created before it ever counts. */
  floor?: string;
  /** The last read was cut at the page cap: the next starts at `at`, with no overlap. */
  noOverlap?: boolean;
}

export interface RawComment {
  id: number;
  body: string;
  createdAt: string;
  updatedAt: string;
  htmlUrl: string;
  author: string;
  userType: string;
  viaApp: boolean;
}

/** A REST comment as the watch reads it, or null when it is not one. Pure. */
export function parseComment(raw: unknown): RawComment | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const user = (o.user && typeof o.user === 'object' ? o.user : {}) as Record<string, unknown>;
  if (!Number.isSafeInteger(o.id) || (o.id as number) <= 0) return null;
  if (typeof o.created_at !== 'string' || typeof o.updated_at !== 'string' || typeof o.html_url !== 'string') return null;
  if (typeof user.login !== 'string' || !user.login) return null;
  return {
    id: o.id as number, body: typeof o.body === 'string' ? o.body : '', createdAt: o.created_at, updatedAt: o.updated_at,
    htmlUrl: o.html_url, author: user.login, userType: typeof user.type === 'string' ? user.type : '',
    viaApp: o.performed_via_github_app !== null && o.performed_via_github_app !== undefined,
  };
}

/** The PR or issue a comment's page is on, in this repository; null when
 *  the link names another owner/repo (an issue moved since). The host is not
 *  compared: the read already named it, and an SSH alias (`github-work`)
 *  links to github.com. Pure. */
export function commentSubject(htmlUrl: string, repoKey: string): { pr?: number; issue?: number } | null {
  const m = /^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/(pull|issues)\/(\d+)#issuecomment-\d+$/.exec(htmlUrl);
  if (!m || `${m[2]}/${m[3]}`.toLowerCase() !== repoKey.split('/').slice(1).join('/').toLowerCase()) return null;
  const n = Number(m[5]);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return m[4] === 'pull' ? { pr: n } : { issue: n };
}

export interface MentionPollResult {
  facts: FactDraft[];
  drops: AskerDrop[];
  cursor: MentionCursor;
}

/** The `since` a read asks for: the cursor less the overlap. Pure. */
export function mentionSince(cursor: MentionCursor): string {
  return new Date(readFloor(cursor)).toISOString();
}

/** The cursor less the overlap, never before the baseline. Pure. */
function readFloor(cursor: MentionCursor): number {
  const back = Date.parse(cursor.at) - (cursor.noOverlap ? 0 : MENTION_LIMITS.OVERLAP_MS);
  const base = cursor.floor ? Date.parse(cursor.floor) : NaN;
  return Number.isFinite(base) ? Math.max(back, base) : back;
}

/**
 * One page against the cursor. `bots`: every bot on the repository, enabled
 * or not (handles resolve over all of them); only enabled ones are woken or
 * recorded. Pure.
 */
export function mentionPoll(input: {
  repoKey: string;
  bots: readonly BotProfile[];
  comments: readonly RawComment[];
  cursor: MentionCursor;
  trust: FactoryTrustApi | undefined;
  now: number;
  /** The watch's own GitHub-host rule (default: by name). */
  github?: (repoKey: string) => boolean;
}): MentionPollResult {
  const { repoKey, cursor, now } = input;
  const handles = botHandles(input.bots, input.github);
  const byHandle = new Map<string, BotProfile>();
  for (const b of input.bots) {
    const h = handles.get(b.id);
    if (h?.kind === 'handle' && b.enabled) byHandle.set(h.handle, b);
  }
  const seen = new Set(cursor.seen);
  const facts: FactDraft[] = [];
  const drops: AskerDrop[] = [];
  const floor = Math.max(readFloor(cursor), now - MENTION_LIMITS.MAX_AGE_MS);
  let last = { at: cursor.at, id: cursor.id };
  for (const c of input.comments) {
    if (Date.parse(c.updatedAt) > Date.parse(last.at) || (c.updatedAt === last.at && c.id > last.id)) last = { at: c.updatedAt, id: c.id };
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    // An edit never wakes a bot: only a comment created within the overlap
    // (and the age cap), and not one already edited when first read (its
    // words may not be its author's: write access can edit others' comments).
    if (!(Date.parse(c.createdAt) >= floor) || c.updatedAt !== c.createdAt) continue;
    if (c.userType !== 'User' || c.viaApp || c.body.includes('<!-- wmux-approval:')) continue;
    const subject = commentSubject(c.htmlUrl, repoKey);
    if (!subject) continue;
    for (const m of parseMentions(c.body)) {
      const bot = byHandle.get(m.handle);
      if (!bot) continue;
      const draft = {
        kind: 'mention.received' as const,
        at: now,
        workspaceId: bot.workspaceId,
        repoKey,
        ref: { botId: bot.id, ...subject, messageId: String(c.id) },
        actor: { kind: 'github' as const, id: c.author },
        payload: mentionPayload({ author: c.author, url: c.htmlUrl, ask: m.ask, body: c.body, at: Date.parse(c.createdAt) }),
      };
      const asFact = { ...draft, id: '', seq: 0, dedupeKey: '' } as unknown as Fact;
      if (mentionAllowed(bot, asFact, input.trust)) facts.push(draft as FactDraft);
      else {
        const drop = mentionDrop(bot, asFact, input.trust);
        if (drop) drops.push(drop);
      }
    }
  }
  // Keep the overlap's ids only, at most SEEN.
  const keep = [...seen].slice(-MENTION_LIMITS.SEEN);
  return { facts, drops, cursor: { at: last.at, id: last.id, seen: keep, ...(cursor.floor ? { floor: cursor.floor } : {}) } };
}
