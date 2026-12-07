// A comment that names a bot: the parser, handles, the poll's cursor and
// skips, and the gate before anything is written.
import { describe, expect, it } from 'vitest';
import { DEFAULT_BOT_BUDGETS, type BotProfile } from '../../../shared/bot';
import type { Fact } from '../../../shared/facts';
import { factDedupeKey } from '../../../shared/facts';
import { MENTION_LIMITS, botHandles, handleSlug, mentionPayload, parseMentions } from '../../../shared/githubMention';
import { commentSubject, mentionPoll, type MentionCursor, type RawComment } from '../githubMentionCore';
import { factAuthorRefused, matchingTrigger, mentionAllowed, mentionTrigger, type FactoryTrustApi } from '../triggerEngine';
import { parseFactDraft } from '../../pipe/handlers/fact.rpc';
import { sanitizeTriggers } from '../botStore';

const REPO = 'github.com/acme/widgets';
const T0 = Date.parse('2026-12-07T10:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

function bot(over: Partial<BotProfile> = {}): BotProfile {
  return {
    version: 1, id: 'bot-0000000a', workspaceId: 'ws-1', role: 'verifier', name: 'Reviewer', engine: { kind: 'claude-sdk' },
    triggers: [], budget: { ...DEFAULT_BOT_BUDGETS.verifier }, repo: { repoKey: REPO, repoPath: '/r' }, enabled: true,
    createdAt: 1, updatedAt: 1, ...over,
  } as BotProfile;
}
// The owner is `me`; the Verifier setting is off (ownerLogin null), as the hard case.
const trust: FactoryTrustApi = { trustedAuthors: () => ['trusty'], ownerLogin: () => null, ownLogin: () => 'me' };
const comment = (id: number, over: Partial<RawComment> = {}): RawComment => ({
  id, body: '/wmux reviewer please look', createdAt: iso(T0 + id * 1000), updatedAt: iso(T0 + id * 1000),
  htmlUrl: `https://github.com/acme/widgets/issues/7#issuecomment-${id}`, author: 'trusty', userType: 'User', viaApp: false, ...over,
});
const cursor: MentionCursor = { at: iso(T0), id: 0, seen: [] };
const poll = (comments: RawComment[], c = cursor, bots = [bot()]) => mentionPoll({ repoKey: REPO, bots, comments, cursor: c, trust, now: T0 + 99_000 });

describe('parseMentions and handles', () => {
  it('takes a line that starts with /wmux <handle>, outside fences and quotes, at most three', () => {
    expect(parseMentions('hi\n/wmux reviewer check #2\n> /wmux quoted\n```\n/wmux fenced\n```\n/wmux b\n/wmux c\n/wmux d')).toEqual([
      { handle: 'reviewer', ask: 'check #2' }, { handle: 'b', ask: '' }, { handle: 'c', ask: '' },
    ]);
    expect(parseMentions('see /wmux reviewer inline')).toEqual([]);
  });
  it('follows CommonMark fences: a shorter fence inside a longer one does not close it; inline ``` code opens none', () => {
    expect(parseMentions('````\n```\n/wmux hidden\n````\n/wmux shown')).toEqual([{ handle: 'shown', ask: '' }]);
    expect(parseMentions('```js` inline\n/wmux shown')).toEqual([{ handle: 'shown', ask: '' }]);
    expect(parseMentions('~~~\n```\n/wmux hidden\n~~~')).toEqual([]);
  });
  it('slugs names to ASCII and gives a clash to the oldest bot on the repository, disabled or not', () => {
    expect(handleSlug('Code Reviewer!')).toBe('code-reviewer');
    expect(handleSlug('리뷰어')).toBeNull();
    expect(handleSlug('Résumé')).toBe('resume');
    const old = bot({ id: 'bot-00000001', name: 'Reviewer', createdAt: 1, enabled: false });
    const young = bot({ id: 'bot-00000002', name: 'reviewer', createdAt: 2 });
    const pty = bot({ id: 'bot-00000003', name: 'Builder', engine: { kind: 'claude-pty' } });
    const h = botHandles([young, old, pty]);
    expect(h.get(old.id)).toEqual({ kind: 'handle', handle: 'reviewer' });
    expect(h.get(young.id)).toEqual({ kind: 'none', reason: 'clash' });
    expect(h.get(pty.id)).toEqual({ kind: 'none', reason: 'engine' });
    const lab = bot({ id: 'bot-00000004', name: 'Lab', repo: { repoKey: 'gitlab.com/acme/widgets', repoPath: '/g' } });
    expect(botHandles([lab]).get(lab.id)).toEqual({ kind: 'none', reason: 'forge' });
  });
  it('keeps the payload under the fact log\'s cap', () => {
    const p = mentionPayload({ author: 'a', url: 'https://x', ask: 'x', body: '"\n'.repeat(5000), at: 1 });
    expect(new TextEncoder().encode(JSON.stringify(p)).length).toBeLessThan(4096);
  });
});

describe('mentionPoll', () => {
  it('turns a trusted author\'s mention into a directed fact on its issue, with a per-bot dedupe key', () => {
    const r = poll([comment(1)]);
    expect(r.facts).toHaveLength(1);
    const f = r.facts[0];
    expect(f).toMatchObject({ kind: 'mention.received', repoKey: REPO, ref: { botId: 'bot-0000000a', issue: 7, messageId: '1' }, actor: { kind: 'github', id: 'trusty' } });
    expect(factDedupeKey(f)).toBe(`mention.received:${REPO}:1:bot-0000000a`);
    expect(r.cursor).toMatchObject({ at: iso(T0 + 1000), id: 1, seen: [1] });
  });
  it('records an untrusted author as an access request with the comment id and no text', () => {
    const r = poll([comment(2, { author: 'stranger', htmlUrl: 'https://github.com/acme/widgets/pull/9#issuecomment-2' })]);
    expect(r.facts).toEqual([]);
    expect(r.drops).toEqual([{ botId: 'bot-0000000a', workspaceId: 'ws-1', identity: 'github.com/stranger', repoKey: REPO, kind: 'mention.received', ref: { pr: 9, comment: 2 } }]);
    expect(r.cursor.seen).toContain(2);
  });
  it('wakes on the owner\'s own mention with the Verifier off', () => {
    expect(poll([comment(3, { author: 'me' })]).facts).toHaveLength(1);
  });
  it('skips bots, Apps, wmux\'s own posts, other repositories, edits of old comments and ids already seen', () => {
    const r = poll([
      comment(4, { userType: 'Bot' }),
      comment(5, { viaApp: true }),
      comment(6, { body: '/wmux reviewer x\n\n<!-- wmux-approval:r1 -->' }),
      comment(7, { htmlUrl: 'https://github.com/other/repo/issues/1#issuecomment-7' }),
      comment(8, { createdAt: iso(T0 - MENTION_LIMITS.OVERLAP_MS - 1000), updatedAt: iso(T0 + 50_000) }),
    ]);
    expect(r.facts).toEqual([]);
    expect(r.drops).toEqual([]);
    // Moves past them all, so a full page of edits never stalls the cursor.
    expect(r.cursor.at).toBe(iso(T0 + 50_000));
    const again = poll([comment(1)], { at: iso(T0), id: 0, seen: [1] });
    expect(again.facts).toEqual([]);
  });
  it('never counts a comment from before the baseline, one already edited when first read, or one past the age cap', () => {
    const base = { at: iso(T0), id: 0, seen: [], floor: iso(T0) };
    expect(poll([comment(20, { createdAt: iso(T0 - 30_000), updatedAt: iso(T0 - 30_000) })], base).facts).toEqual([]);
    expect(poll([comment(21, { updatedAt: iso(T0 + 30_000) })]).facts).toEqual([]);
    const late = mentionPoll({ repoKey: REPO, bots: [bot()], comments: [comment(22)], cursor, trust, now: T0 + MENTION_LIMITS.MAX_AGE_MS + 60_000 });
    expect(late.facts).toEqual([]);
    expect(late.cursor.floor).toBeUndefined();
    expect(poll([comment(23)], base).cursor.floor).toBe(iso(T0));
  });
  it('takes two comments of the same second, and an overlap read never repeats one', () => {
    const same = iso(T0 + 5000);
    const r = poll([comment(10, { createdAt: same, updatedAt: same }), comment(11, { createdAt: same, updatedAt: same })]);
    expect(r.facts.map((f) => f.ref?.messageId)).toEqual(['10', '11']);
    expect(r.cursor).toMatchObject({ at: same, id: 11 });
    expect(poll([comment(10, { createdAt: same, updatedAt: same })], r.cursor).facts).toEqual([]);
  });
  it('uses the watch\'s own GitHub-host rule, so a GitHub Enterprise host it reads also wakes bots', () => {
    // An SSH alias main reads as GitHub; the name rule does not, and its links name github.com.
    const ghe = 'github-work/acme/x';
    const b = bot({ repo: { repoKey: ghe, repoPath: '/r' } });
    const c = comment(30, { htmlUrl: 'https://github.com/acme/x/issues/2#issuecomment-30' });
    expect(mentionPoll({ repoKey: ghe, bots: [b], comments: [c], cursor, trust, now: T0 + 99_000 }).facts).toEqual([]);
    expect(mentionPoll({ repoKey: ghe, bots: [b], comments: [c], cursor, trust, now: T0 + 99_000, github: () => true }).facts).toHaveLength(1);
  });
  it('wakes only the bot it names, not another on the same repository', () => {
    const other = bot({ id: 'bot-0000000b', name: 'Builder', createdAt: 2 });
    const r = poll([comment(12)], cursor, [bot(), other]);
    expect(r.facts.map((f) => f.ref?.botId)).toEqual(['bot-0000000a']);
  });
  it('builds the subject from the link: a PR or an issue of this repository only', () => {
    expect(commentSubject('https://github.com/acme/widgets/pull/3#issuecomment-1', REPO)).toEqual({ pr: 3 });
    expect(commentSubject('https://github.com/Acme/Widgets/issues/4#issuecomment-1', REPO)).toEqual({ issue: 4 });
    expect(commentSubject('https://github.com/x/y/issues/4#issuecomment-1', REPO)).toBeNull();
  });
});

describe('the gate', () => {
  const fact = (author: string): Fact => ({
    id: 'f', seq: 1, dedupeKey: 'k', kind: 'mention.received', at: T0, workspaceId: 'ws-1', repoKey: REPO,
    ref: { botId: 'bot-0000000a', issue: 7, messageId: '1' }, actor: { kind: 'github', id: author }, payload: { author, url: 'u', text: 't', at: T0 },
  } as Fact);
  it('routes only to the named bot on a gating engine, while its author may ask', () => {
    expect(matchingTrigger(bot(), fact('trusty'), trust)).toMatchObject({ kind: 'mention.received', filter: { authorTrusted: true } });
    expect(matchingTrigger(bot({ id: 'bot-0000000b' }), fact('trusty'), trust)).toBeNull();
    expect(matchingTrigger(bot(), fact('stranger'), trust)).toBeNull();
    expect(mentionTrigger(bot({ engine: { kind: 'claude-pty' } }), fact('trusty'))).toBeNull();
    // A bot moved to another repository no longer takes the old one's mention, queued or not.
    const moved = bot({ repo: { repoKey: 'github.com/acme/other', repoPath: '/o' } });
    expect(mentionTrigger(moved, fact('trusty'))).toBeNull();
    expect(factAuthorRefused(moved, { kind: 'mention.received' }, fact('trusty'), trust)).toBe(true);
    expect(mentionAllowed(bot(), { ...fact('trusty'), actor: { kind: 'human' } } as Fact, trust)).toBe(false);
  });
  it('re-checks a queued mention in the default mode too', () => {
    const trigger = mentionTrigger(bot(), fact('trusty'))!;
    expect(factAuthorRefused(bot(), trigger, fact('trusty'), trust)).toBe(false);
    const narrowed: FactoryTrustApi = { ...trust, trustedAuthors: () => [] };
    expect(factAuthorRefused(bot(), trigger, fact('trusty'), narrowed)).toBe(true);
    expect(factAuthorRefused(bot(), trigger, fact('me'), narrowed)).toBe(false);
    // With the owner's login unknown, only the asker check can let it run.
    const unknown: FactoryTrustApi = { trustedAuthors: () => [], ownerLogin: () => null, ownLogin: () => null };
    expect(factAuthorRefused(bot(), trigger, fact('trusty'), unknown)).toBe(true);
  });
  it('is written by wmux only: fact.emit and profile triggers refuse the kind; a queued wake keeps it', () => {
    expect(parseFactDraft({ kind: 'mention.received', workspaceId: 'ws-1', actor: { kind: 'human' }, payload: {} }, T0)).toMatchObject({ ok: false });
    expect(sanitizeTriggers([{ kind: 'mention.received' }])).toBeNull();
    expect(sanitizeTriggers([{ kind: 'mention.received' }], { wake: true })).toEqual([{ kind: 'mention.received' }]);
  });
});
