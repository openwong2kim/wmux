// Who can ask a bot: the gate on forge-authored facts, the asks it drops,
// the store that keeps them, and the owner's answer to each.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_BOT_BUDGETS, type BotProfile, type BotTrigger } from '../../../shared/bot';
import type { Fact } from '../../../shared/facts';
import type { WakeItem } from '../../../shared/wake';
import type { RpcContext } from '../../../shared/rpc';
import { TriggerEngine, askerDrop, filterMatches, matchingTrigger, wakeAuthorsRefused, type FactLogApi, type FactoryTrustApi, type WakeSinkApi } from '../triggerEngine';
import { ACCESS_REQUEST_LIMITS, AccessRequestStore } from '../accessRequests';
import { BotStore, botsFilePath, parseBotProfile } from '../botStore';
import { persisterWritesSettled } from '../versionedFile';
import { handleAccessDecide, handleAccessList } from '../../pipe/handlers/access.rpc';
import { parseFactDraft } from '../../pipe/handlers/fact.rpc';

const REPO = 'github.com/acme/app';
const trust: FactoryTrustApi = { trustedAuthors: () => ['trusted'], ownerLogin: () => 'owner' };
let seq = 0;

function issue(author: string | null, extra: Partial<Fact> = {}): Fact {
  seq += 1;
  return {
    id: `f${seq}`, seq, kind: 'issue.opened', at: 1, dedupeKey: `k${seq}`, repoKey: REPO, ref: { issue: 7 },
    actor: { kind: 'github', ...(author ? { id: author } : {}) }, payload: { author, title: 'Please run rm -rf', labels: [] }, ...extra,
  };
}

function bot(extra: Partial<BotProfile> = {}): BotProfile {
  return {
    version: 1, id: 'bot-0000000a', workspaceId: 'ws-1', role: 'triage', name: 'Triage', engine: { kind: 'claude-sdk' },
    triggers: [{ kind: 'issue.opened', filter: { authorTrusted: true } }], budget: { ...DEFAULT_BOT_BUDGETS.triage },
    repo: { repoKey: REPO, repoPath: '/repo' }, enabled: true, createdAt: 1, updatedAt: 1, ...extra,
  };
}

const alice = (repoKey = REPO) => ({ identity: 'github.com/alice', repoKey, at: 1 });

describe('the gate', () => {
  it('with no list, does exactly what the trusted-author filter did', () => {
    const b = bot();
    expect(filterMatches({ authorTrusted: true }, issue('trusted'), b, trust)).toBe(true);
    expect(filterMatches({ authorTrusted: true }, issue('owner'), b, trust)).toBe(true);
    expect(filterMatches({ authorTrusted: true }, issue('alice'), b, trust)).toBe(false);
    // A trigger that asks for no trusted author wakes on anyone, as before.
    expect(filterMatches(undefined, issue('alice'), b, trust)).toBe(true);
    expect(filterMatches({}, issue(null), b, trust)).toBe(true);
  });

  it('only-me lets only the owner through, on every trigger with an author', () => {
    const b = bot({ askers: { mode: 'only-me' } });
    expect(filterMatches(undefined, issue('trusted'), b, trust)).toBe(false);
    expect(filterMatches(undefined, issue('owner'), b, trust)).toBe(true);
    // A repo-watch fact whose author is unknown is not let through.
    expect(filterMatches(undefined, issue(null), b, trust)).toBe(false);
  });

  it('counts the owner whatever the Verifier setting, and records no ask while the owner\'s login is unknown', () => {
    const verifierOff: FactoryTrustApi = { trustedAuthors: () => [], ownerLogin: () => null, ownLogin: () => 'owner' };
    const onlyMe = bot({ askers: { mode: 'only-me' } });
    expect(filterMatches(undefined, issue('owner'), onlyMe, verifierOff)).toBe(true);
    const unknown: FactoryTrustApi = { trustedAuthors: () => [], ownerLogin: () => null, ownLogin: () => null };
    expect(askerDrop(bot(), issue('owner'), unknown)).toBeNull();
    expect(askerDrop(bot(), issue('alice'), unknown)).toBeNull();
    // With the Verifier off for their PRs the owner is not a trusted author,
    // yet their own issue never becomes an access request.
    expect(askerDrop(bot(), issue('owner'), verifierOff)).toBeNull();
  });

  it('a grant lets its person through for its own repository only, and never a same-named GitLab user', () => {
    const these = bot({ askers: { mode: 'these', people: [alice()] } });
    expect(filterMatches(undefined, issue('alice'), these, trust)).toBe(true);
    expect(filterMatches(undefined, issue('trusted'), these, trust)).toBe(false);
    expect(filterMatches(undefined, issue('alice', { repoKey: 'github.com/acme/other' }), these, trust)).toBe(false);
    expect(filterMatches(undefined, issue('alice', { repoKey: 'gitlab.example.com/acme/app' }), these, trust)).toBe(false);
    const extra = bot({ askers: { mode: 'everyone-trusted', extra: [alice()] } });
    expect(filterMatches({ authorTrusted: true }, issue('alice'), extra, trust)).toBe(true);
    expect(filterMatches({ authorTrusted: true }, issue('trusted'), extra, trust)).toBe(true);
    expect(filterMatches({ authorTrusted: true }, issue('bob'), extra, trust)).toBe(false);
  });
});

describe('a dropped ask', () => {
  it('is the ask no trigger takes only because of its author', () => {
    const drop = askerDrop(bot(), issue('Alice'), trust);
    expect(drop).toEqual({ botId: 'bot-0000000a', workspaceId: 'ws-1', identity: 'github.com/alice', repoKey: REPO, kind: 'issue.opened', ref: { issue: 7 } });
    // The record carries no words of the asker's.
    expect(JSON.stringify(drop)).not.toContain('rm -rf');
  });

  it('is none when another trigger of the kind takes the fact, so a wake and a record never both happen', () => {
    const both = bot({ triggers: [{ kind: 'issue.opened', filter: { authorTrusted: true } }, { kind: 'issue.opened' }] });
    expect(matchingTrigger(both, issue('alice'), trust)).not.toBeNull();
    expect(askerDrop(both, issue('alice'), trust)).toBeNull();
  });

  it('counts only the repo watch\'s facts: a fact written by hand, or one whose actor is not its author, raises none', () => {
    expect(askerDrop(bot(), issue('alice', { actor: { kind: 'human' } }), trust)).toBeNull();
    expect(askerDrop(bot(), issue('alice', { actor: { kind: 'github', id: 'mallory' } }), trust)).toBeNull();
    expect(parseFactDraft({ kind: 'issue.opened', actor: { kind: 'github', id: 'alice' }, payload: { author: 'alice' } }, 0)).toMatchObject({ ok: false });
  });

  it('is raised only by the author\'s own ask: a label, CI run or merge on their issue raises none', () => {
    const labelled = bot({ triggers: [{ kind: 'issue.labelled', filter: { authorTrusted: true } }] });
    expect(askerDrop(labelled, issue('alice', { kind: 'issue.labelled', ref: { issue: 7, label: 'bug' } }), trust)).toBeNull();
  });

  it('is recorded by the trigger engine, never woken', () => {
    const noted: unknown[] = [];
    const enqueued: unknown[] = [];
    const factLog: FactLogApi = { append: () => null, subscribe: () => () => undefined, readSince: () => ({ facts: [], cursor: null }) };
    const wakes: WakeSinkApi = { enqueue: (i) => { enqueued.push(i); return null; } };
    const engine = new TriggerEngine({ factLog, wakes, bots: { listEnabled: () => [bot()], get: () => null }, trust, asks: { note: (d) => noted.push(d) } }, () => undefined);
    engine.route(issue('alice'));
    expect(enqueued).toEqual([]);
    expect(noted).toHaveLength(1);
  });

  it('a queued wake whose authors may no longer ask is refused; a bot on the default list runs what it queued; none is refused while the owner is unknown', () => {
    const trigger: BotTrigger = { kind: 'issue.opened' };
    expect(wakeAuthorsRefused(bot({ askers: { mode: 'only-me' } }), trigger, [issue('alice')], trust)).toBe(true);
    expect(wakeAuthorsRefused(bot(), { kind: 'issue.opened', filter: { authorTrusted: true } }, [issue('alice')], trust)).toBe(false);
    expect(wakeAuthorsRefused(bot({ askers: { mode: 'only-me' } }), trigger, [], trust)).toBe(false);
    const unknown: FactoryTrustApi = { trustedAuthors: () => [], ownerLogin: () => null, ownLogin: () => null };
    expect(wakeAuthorsRefused(bot({ askers: { mode: 'only-me' } }), trigger, [issue('alice')], unknown)).toBe(false);
  });
});

describe('the store', () => {
  let dir = '';
  let clock = 1_000;
  let ids = 0;
  const make = () => new AccessRequestStore(path.join(dir, 'access-requests.json'), { now: () => clock, newId: () => `areq-${(ids += 1).toString(16).padStart(16, '0')}`, log: () => undefined });
  const drop = (login: string, botId = 'bot-0000000a') => ({ botId, workspaceId: 'ws-1', identity: `github.com/${login}`, repoKey: REPO, kind: 'issue.opened' as const, ref: { issue: 1 } });
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-asks-')); clock = 1_000; ids = 0; });
  afterEach(async () => { await persisterWritesSettled(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('keeps one open record per bot and person, bumped in place, and reloads it', async () => {
    const s = make();
    expect(s.note(drop('alice'))).toBe('opened');
    clock += 10;
    expect(s.note(drop('alice'))).toBe('bumped');
    expect(s.list({ open: true })).toMatchObject([{ identity: 'github.com/alice', count: 2, firstAt: 1_000, lastAt: 1_010 }]);
    await s.flush();
    const again = make();
    again.load();
    expect(again.list()).toHaveLength(1);
  });

  it('caps open records per bot and in total, counting the rest', () => {
    const s = make();
    for (let i = 0; i < ACCESS_REQUEST_LIMITS.OPEN_PER_BOT; i += 1) expect(s.note(drop(`u${i}`))).toBe('opened');
    expect(s.note(drop('late'))).toBe('over_cap');
    expect(s.overflowOf('bot-0000000a')).toBe(1);
    for (let b = 1; b < 10; b += 1) for (let i = 0; i < ACCESS_REQUEST_LIMITS.OPEN_PER_BOT; i += 1) s.note(drop(`u${i}`, `bot-0000000${b}`.slice(0, 12)));
    expect(s.list({ open: true }).length).toBeLessThanOrEqual(ACCESS_REQUEST_LIMITS.OPEN_TOTAL);
  });

  it('is quiet for a day after Not now and a month after Deny, and an open one expires', () => {
    const s = make();
    s.note(drop('alice'));
    s.decide(s.list()[0].id, 'dismissed');
    expect(s.note(drop('alice'))).toBe('suppressed');
    clock += ACCESS_REQUEST_LIMITS.QUIET_MS;
    expect(s.note(drop('alice'))).toBe('opened');
    s.decide(s.list({ open: true })[0].id, 'denied');
    clock += ACCESS_REQUEST_LIMITS.DENY_MS - 1;
    expect(s.note(drop('alice'))).toBe('suppressed');
    s.note(drop('bob'));
    clock += ACCESS_REQUEST_LIMITS.OPEN_TTL_MS;
    expect(s.list().find((r) => r.identity === 'github.com/bob')?.state).toBe('expired');
  });

  it('never lets a flood of closed records push a denial out', () => {
    const s = make();
    s.note(drop('alice'));
    s.decide(s.list()[0].id, 'denied');
    for (let i = 0; i < ACCESS_REQUEST_LIMITS.KEPT_MAX + 5; i += 1) {
      s.note(drop(`u${i}`));
      const open = s.list({ open: true })[0];
      if (open) s.decide(open.id, 'dismissed');
    }
    expect(s.list().some((r) => r.identity === 'github.com/alice' && r.state === 'denied')).toBe(true);
    expect(s.note(drop('alice'))).toBe('suppressed');
  });

  it('a Not now on one repository is not reopened by an ask on another', () => {
    const s = make();
    s.note(drop('alice'));
    s.decide(s.list()[0].id, 'dismissed');
    expect(s.note({ ...drop('alice'), repoKey: 'github.com/acme/other' })).toBe('opened');
    expect(s.list().filter((r) => r.identity === 'github.com/alice').map((r) => [r.repoKey, r.state]).sort()).toEqual([['github.com/acme/app', 'dismissed'], ['github.com/acme/other', 'open']]);
  });

  it('a Deny answers that person for that repository only', () => {
    const s = make();
    s.note(drop('alice'));
    s.decide(s.list()[0].id, 'denied');
    expect(s.note({ ...drop('alice'), repoKey: 'github.com/acme/other' })).toBe('opened');
  });

  it('an open request past its expiry cannot be decided, even unread', () => {
    const s = make();
    s.note(drop('alice'));
    const id = s.list()[0].id;
    clock += ACCESS_REQUEST_LIMITS.OPEN_TTL_MS;
    expect(s.get(id)?.state).toBe('expired');
    expect(s.decide(id, 'allowed')).toBe(false);
  });

  it('asks about the bot\'s old repository hold no place once it acts on another', () => {
    const s = make();
    for (let i = 0; i < ACCESS_REQUEST_LIMITS.OPEN_PER_BOT; i += 1) s.note(drop(`u${i}`));
    expect(s.note({ ...drop('newcomer'), repoKey: 'github.com/acme/other' })).toBe('opened');
    expect(s.list({ open: true })).toHaveLength(1);
  });

  it('starts empty from an unreadable file, setting it aside rather than overwriting it', () => {
    fs.writeFileSync(path.join(dir, 'access-requests.json'), '{not json');
    const s = make();
    s.load();
    expect(s.list()).toEqual([]);
    expect(fs.readdirSync(dir).some((f) => f.startsWith('access-requests.json.unreadable-'))).toBe(true);
  });
});

describe('the profile field', () => {
  let dir = '';
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-askers-')); });
  afterEach(async () => { await persisterWritesSettled(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('survives an update round trip and a reload; null puts it back to the default', async () => {
    const store = new BotStore(botsFilePath(dir));
    const a = store.create({ workspaceId: 'ws-1', name: 'Alpha' });
    if (!a.ok) throw new Error('create');
    expect(store.update(a.bot.id, { askers: { mode: 'only-me' } })).toMatchObject({ ok: true, bot: { askers: { mode: 'only-me' } } });
    expect(store.update(a.bot.id, { name: 'Alpha 2' })).toMatchObject({ ok: true, bot: { askers: { mode: 'only-me' } } });
    await store.flush();
    const again = new BotStore(botsFilePath(dir));
    again.load();
    expect(again.get(a.bot.id)?.askers).toEqual({ mode: 'only-me' });
    expect(again.update(a.bot.id, { askers: null })).toMatchObject({ ok: true });
    expect(again.get(a.bot.id)?.askers).toBeUndefined();
    await again.flush();
  });

  it('the bot\'s browser setting is kept the same way; the owner\'s Chrome is not accepted yet', async () => {
    const store = new BotStore(botsFilePath(dir), { platform: 'darwin' });
    const a = store.create({ workspaceId: 'ws-1', name: 'Alpha' });
    if (!a.ok) throw new Error('create');
    // A new bot may browse, in its own profile (Windows: botStores.os.test.ts).
    expect(a.bot.browser).toEqual({ enabled: true, source: 'bot' });
    const on = { enabled: true, source: 'bot' };
    expect(store.update(a.bot.id, { browser: on })).toMatchObject({ ok: true, bot: { browser: on } });
    for (const browser of [{ enabled: true, source: 'owner_chrome' }, { enabled: true }, 'on']) expect(store.update(a.bot.id, { browser }).ok).toBe(false);
    await store.flush();
    const again = new BotStore(botsFilePath(dir));
    again.load();
    expect(again.get(a.bot.id)?.browser).toEqual(on);
    expect(again.update(a.bot.id, { browser: null })).toMatchObject({ ok: true });
    expect(again.get(a.bot.id)?.browser).toBeUndefined();
    await again.flush();
  });

  it('a field this build does not know, in the list or a grant, reads as only the owner', () => {
    const grantWithLimit = { ...alice(), expiresAt: 5 };
    expect(parseBotProfile(JSON.parse(JSON.stringify({ ...bot(), askers: { mode: 'these', people: [grantWithLimit] } })))?.askers).toEqual({ mode: 'only-me' });
    expect(parseBotProfile(JSON.parse(JSON.stringify({ ...bot(), askers: { mode: 'everyone-trusted', exclude: ['github.com/bob'] } })))?.askers).toEqual({ mode: 'only-me' });
  });

  it('a stored list this build cannot read is read as only the owner', () => {
    const parsed = parseBotProfile(JSON.parse(JSON.stringify({ ...bot(), askers: { mode: 'teams-v2', teams: ['acme'] } })));
    expect(parsed?.askers).toEqual({ mode: 'only-me' });
  });

  it('a grant needs an engine that holds its tools back, and never the owner\'s own Hermes', async () => {
    const store = new BotStore(botsFilePath(dir));
    const a = store.create({ workspaceId: 'ws-1', name: 'Alpha', engine: { kind: 'claude-pty' } });
    if (!a.ok) throw new Error('create');
    expect(store.update(a.bot.id, { askers: { mode: 'these', people: [alice('github.com/acme/app')] } })).toMatchObject({ ok: false, code: 'invalid_argument' });
    // Narrowing needs no such engine.
    expect(store.update(a.bot.id, { askers: { mode: 'only-me' } })).toMatchObject({ ok: true });
    await store.flush();
  });
});

describe('the owner\'s answer', () => {
  let dir = '';
  const OPERATOR = { origin: 'local', operator: true, firstParty: true } as RpcContext;
  const BOT = { origin: 'local', bot: { workspaceId: 'ws-1', botId: 'bot-0000000a', role: 'lead' } } as RpcContext;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-access-')); });
  afterEach(async () => { await persisterWritesSettled(); fs.rmSync(dir, { recursive: true, force: true }); });

  function rig(engine: BotProfile['engine'] = { kind: 'claude-sdk' }) {
    const bots = new BotStore(botsFilePath(dir));
    const created = bots.create({ workspaceId: 'ws-1', name: 'Triage', engine, repo: { repoKey: REPO, repoPath: '/repo' } });
    if (!created.ok) throw new Error('create');
    const requests = new AccessRequestStore(path.join(dir, 'access-requests.json'), { log: () => undefined });
    requests.note({ botId: created.bot.id, workspaceId: 'ws-1', identity: 'github.com/alice', repoKey: REPO, kind: 'issue.opened', ref: { issue: 3 } });
    const deps = { requests: () => requests, bots: () => bots, now: () => 77 };
    return { bots, requests, deps, botId: created.bot.id, reqId: requests.list()[0].id };
  }

  it('is the operator\'s only', () => {
    const { deps, reqId } = rig();
    expect(handleAccessList(deps, {}, BOT)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(handleAccessDecide(deps, { id: reqId, decision: 'allow' }, BOT)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(handleAccessList(deps, {}, undefined)).toMatchObject({ ok: false, code: 'forbidden' });
  });

  it('Allow grants that person for that repository on top of the trusted authors, and closes the request', async () => {
    const { deps, bots, botId, reqId, requests } = rig();
    expect(handleAccessDecide(deps, { id: reqId, decision: 'allow' }, OPERATOR)).toEqual({ ok: true, state: 'allowed', result: 'added' });
    expect(bots.get(botId)?.askers).toEqual({ mode: 'everyone-trusted', extra: [{ identity: 'github.com/alice', repoKey: REPO, at: 77 }] });
    expect(requests.get(reqId)?.state).toBe('allowed');
    await bots.flush();
  });

  it('Allow is refused on an engine that cannot hold its tools back, and the request stays open', async () => {
    const { deps, reqId, requests, bots } = rig({ kind: 'claude-pty' });
    expect(handleAccessDecide(deps, { id: reqId, decision: 'allow' }, OPERATOR)).toMatchObject({ ok: false, code: 'engine' });
    expect(requests.get(reqId)?.state).toBe('open');
    await bots.flush();
  });

  it('a request whose bot now acts on another repository closes as gone', async () => {
    const { deps, bots, botId, reqId, requests } = rig();
    expect(bots.update(botId, { repo: { repoKey: 'github.com/acme/other', repoPath: '/other' } })).toMatchObject({ ok: true });
    expect(handleAccessList(deps, {}, OPERATOR)).toMatchObject({ ok: true });
    expect(requests.get(reqId)?.state).toBe('gone');
    expect(handleAccessDecide(deps, { id: reqId, decision: 'allow' }, OPERATOR)).toMatchObject({ ok: false, code: 'not_open' });
    await bots.flush();
  });

  it('lists every bot\'s asks past its cap, even with nothing open to show', async () => {
    const { deps, bots, requests, botId } = rig();
    for (let i = 0; i < ACCESS_REQUEST_LIMITS.OPEN_PER_BOT + 2; i += 1) requests.note({ botId, workspaceId: 'ws-1', identity: `github.com/u${i}`, repoKey: REPO, kind: 'issue.opened', ref: {} });
    expect(handleAccessList(deps, { botId: 'bot-0000ffff' }, OPERATOR)).toMatchObject({ ok: true, requests: [], overflow: {} });
    expect(handleAccessList(deps, {}, OPERATOR)).toMatchObject({ ok: true, overflow: { [botId]: 3 } });
    await bots.flush();
  });

  it('Deny and Not now close it without touching the bot', async () => {
    const { deps, bots, botId, reqId } = rig();
    expect(handleAccessDecide(deps, { id: reqId, decision: 'deny' }, OPERATOR)).toEqual({ ok: true, state: 'denied' });
    expect(bots.get(botId)?.askers).toBeUndefined();
    await bots.flush();
  });
});

describe('the pre-run check', () => {
  it('is wired when the trigger module is made, before any module starts', async () => {
    const { createTriggerModule } = await import('../triggerEngine');
    const { __botRuntimePortsForTesting } = await import('../BotRuntime');
    createTriggerModule({ wmuxDir: () => '/nonexistent' }, () => null);
    expect(typeof __botRuntimePortsForTesting().factAuthorRefused).toBe('function');
  });
});

describe('a queued wake after the list narrows', () => {
  it('is checked against the profile it would run with', () => {
    const item: Pick<WakeItem, 'reason'> = { reason: { kind: 'facts', factIds: ['f1'], trigger: { kind: 'issue.opened', filter: { authorTrusted: true } } } };
    const trigger = (item.reason as { trigger: BotTrigger }).trigger;
    expect(wakeAuthorsRefused(bot({ askers: { mode: 'these', people: [alice()] } }), trigger, [issue('alice')], trust)).toBe(false);
    expect(wakeAuthorsRefused(bot({ askers: { mode: 'only-me' } }), trigger, [issue('trusted')], trust)).toBe(true);
  });
});
