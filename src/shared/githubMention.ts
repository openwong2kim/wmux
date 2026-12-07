// ─── A GitHub comment that names a bot (pure) ───────────────────────────────
//
// A comment on an issue or a PR names a bot with a line that starts with
// `/wmux <handle>` (plans: PR-12). Bots have no GitHub account, so a bare
// `@name` would notify a real user; this syntax notifies no one. A match
// counts only at the start of a line, outside code fences and `>` quotes; a
// comment names at most MENTION_LIMITS.HANDLES bots.
//
// A handle is an ASCII slug of the bot's name, unique per repository across
// every workspace. Clashes resolve over all bots on the repository, disabled
// ones included, oldest first, so disabling a bot never hands its handle to
// another. Only a bot whose engine holds its tools back, and that is not on
// the owner's own Hermes, gets one.

import { botEngineGatesTools, isOwnHermesEngine, type BotProfile } from './bot';
import { clipBytes } from './googleTriggers';
import { normalizeRepoKey } from './repoKey';

export const MENTION_LIMITS = {
  HANDLE_MAX: 32,
  /** Bots one comment can name; the rest are ignored. */
  HANDLES: 3,
  /** Comments read per poll per repository. */
  PAGE: 100,
  /** JSON bytes the ask text may take in the fact's payload. */
  TEXT_BYTES: 2048,
  /** Comment ids remembered per repository (the overlap's dedupe). */
  SEEN: 2000,
  /** How far back each read reaches before the cursor. */
  OVERLAP_MS: 2 * 60_000,
  /** Pages one read follows while each comes back full. */
  PAGES: 10,
  /** A comment older than this never wakes a bot (wmux was closed, or bots off). */
  MAX_AGE_MS: 60 * 60_000,
} as const;

/** One thread's mentions wake a bot once in this window (per thread). */
export const MENTION_BATCH = { windowMs: 5 * 60_000, max: 10 } as const;

const HANDLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/** The ASCII slug of a bot's name, or null when it yields none. Pure. */
export function handleSlug(name: string): string | null {
  const slug = name.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MENTION_LIMITS.HANDLE_MAX).replace(/-+$/g, '');
  return HANDLE_RE.test(slug) ? slug : null;
}

/** Whether a bot can be named at all: an engine that holds its tools back,
 *  not the owner's own Hermes, and a repository. Pure. */
export function mentionableBot(bot: Pick<BotProfile, 'engine' | 'repo'>): boolean {
  return !!normalizeRepoKey(bot.repo?.repoKey) && botEngineGatesTools(bot.engine) && !isOwnHermesEngine(bot.engine);
}

/** Whether a repository key's host is GitHub's by name (github.com, *.ghe.com,
 *  a `github` label): the watch reads GitHub only. Main passes its own rule,
 *  which also knows GitHub Enterprise hosts the CLI is signed in to. Pure. */
export function githubByName(repoKey: string): boolean {
  const host = repoKey.split('/')[0] ?? '';
  return host === 'github.com' || host.endsWith('.ghe.com') || /(?:^|\.)github(?:\.|$)/.test(host);
}

export type HandleState =
  | { kind: 'handle'; handle: string }
  | { kind: 'none'; reason: 'no-repo' | 'forge' | 'engine' | 'no-slug' | 'clash' };

type HandleBot = Pick<BotProfile, 'id' | 'name' | 'engine' | 'repo' | 'createdAt'>;

/** Each bot's handle state over every bot (enabled or not): a clash on one
 *  repository goes to the oldest bot (createdAt, then id). Pure. */
export function botHandles(bots: readonly HandleBot[], github: (repoKey: string) => boolean = githubByName): Map<string, HandleState> {
  const out = new Map<string, HandleState>();
  const taken = new Map<string, string>();
  const ordered = [...bots].sort((a, b) => (a.createdAt - b.createdAt) || a.id.localeCompare(b.id));
  for (const b of ordered) {
    const repo = normalizeRepoKey(b.repo?.repoKey);
    if (!repo) { out.set(b.id, { kind: 'none', reason: 'no-repo' }); continue; }
    if (!github(repo)) { out.set(b.id, { kind: 'none', reason: 'forge' }); continue; }
    const slug = handleSlug(b.name);
    if (!slug) { out.set(b.id, { kind: 'none', reason: 'no-slug' }); continue; }
    const key = `${repo} ${slug}`;
    // The handle is reserved on the repository whether or not this bot can take mentions.
    if (taken.has(key)) { out.set(b.id, { kind: 'none', reason: 'clash' }); continue; }
    taken.set(key, b.id);
    out.set(b.id, mentionableBot(b) ? { kind: 'handle', handle: slug } : { kind: 'none', reason: 'engine' });
  }
  return out;
}

/** The handles a comment names, in order, at most MENTION_LIMITS.HANDLES,
 *  each with the ask that follows it on its line. Lines inside code fences
 *  and quoted lines never count. Pure. */
export function parseMentions(body: string): Array<{ handle: string; ask: string }> {
  const out: Array<{ handle: string; ask: string }> = [];
  // An open code fence (CommonMark): its character and length.
  let fence: { ch: string; len: number } | null = null;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.replace(/^ {0,3}/, '');
    if (fence) {
      const close = /^(`+|~+)[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.ch && close[1].length >= fence.len) fence = null;
      continue;
    }
    const open = /^(`{3,}|~{3,})(.*)$/.exec(line);
    // A backtick fence's info string has no backtick (else it is inline code).
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { ch: open[1][0], len: open[1].length };
      continue;
    }
    if (line.startsWith('>')) continue;
    const m = /^\/wmux[ \t]+([A-Za-z0-9-]{1,40})(?:[ \t]+(.*))?$/.exec(line.trimEnd());
    if (!m) continue;
    const handle = m[1].toLowerCase();
    if (out.some((x) => x.handle === handle)) continue;
    out.push({ handle, ask: (m[2] ?? '').trim() });
    if (out.length >= MENTION_LIMITS.HANDLES) break;
  }
  return out;
}

export interface MentionInput {
  author: string;
  url: string;
  ask: string;
  body: string;
  at: number;
}

/** A mention fact's payload: the author, the comment's link, and the ask
 *  with the comment around it, clipped so the payload's JSON stays well
 *  under the fact log's cap. Pure. */
export function mentionPayload(input: MentionInput): Record<string, unknown> {
  const text = clipBytes(input.ask ? `${input.ask}\n\n${input.body}` : input.body, MENTION_LIMITS.TEXT_BYTES);
  return { author: input.author, url: input.url, text, at: input.at };
}
