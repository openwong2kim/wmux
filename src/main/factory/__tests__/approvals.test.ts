// Owner approvals: main writes every request from its own reads; only the
// owner (main window, phone, or the owner's own typed words in the thread)
// or a remembered rule approves; an approved merge waits out its Undo window
// and the executor asks again at run time.

import { __resetLookPendingForTesting, clearPendingSuggestion, setPendingSuggestion } from '../lookPending';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import fsDefault from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotBinding, BotProfile } from '../../../shared/bot';
import { APPROVAL_UNDO_MS, BOT_APPROVAL_RPC } from '../../../shared/botApproval';
import type { Fact, FactDraft } from '../../../shared/facts';
import type { MergeEffect } from '../../../shared/moaDecision';
import type { PrLaneFacts } from '../../../shared/prReview';
import type { RpcContext } from '../../../shared/rpc';
import { __resetConversationMarksForTesting, conversationFolders, conversationMaybeSignedIn, conversationMarks, noteConversationSaved, setConversationMarkSaver, startConversation } from '../conversationMarks';
import { APPROVAL_LIMITS, EARLIER_REASON_HIDDEN, ApprovalService, GUEST_REASON_HIDDEN, nativeToolLines, registerApprovalRpc, ruleCovers, typedApprovalSourceAllowed, typedApprovalTargets, withoutOwnerQuotes, type ApprovalActHost, type ApprovalMergeHost, type ApprovalPorts, type ApprovalWake, type StoredApproval } from '../approvals';
import type { BotNoticeInput } from '../botNotices';
import { RoomWriter } from '../roomWriter';
import { skillHash } from '../botSkills';
import { registeredFactoryModules } from '../factoryHost';

const KEY = 'github.com/o/r';
const HEAD = 'a'.repeat(40);
const HEAD2 = 'b'.repeat(40);
const WS = 'ws-1';

const bot = (id: string, over: Partial<BotProfile> = {}): BotProfile => ({
  version: 1, id, workspaceId: WS, role: 'lead', name: `Bot ${id}`, engine: { kind: 'claude-sdk' }, triggers: [],
  budget: { maxTurnsPerDay: 9, maxConcurrentWorkers: 1, maxWorkerHoursPerDay: 1, turnTimeoutMs: 1 } as BotProfile['budget'],
  repo: { repoKey: 'o/r', repoPath: '/repo' }, enabled: true, createdAt: 0, updatedAt: 0, ...over,
});
const DEV = bot('bot-0000dev1');
const OTHER = bot('bot-0000oth1');
const binding = (b: BotProfile): BotBinding => ({ workspaceId: b.workspaceId, botId: b.id, role: 'lead' });

const facts = (n: number, head = HEAD): PrLaneFacts => ({
  number: n, state: 'OPEN', isDraft: false, isCrossRepository: false, headRefOid: head, headRefName: `wtask/x-${n}`, baseRefName: 'main',
  author: 'owner', mergedAt: null, mergeCommitOid: null, labels: [], labelsTruncated: false, files: ['a.ts'], filesTruncated: false,
  checksHeadOid: head, checks: [], checksTruncated: false,
});

/** The act outbox as far as a release request reads it: the main branch's
 *  head, green, nothing else (approvalsRelease.os.test.ts runs releases). */
const releaseOnly: ApprovalActHost = {
  login: async () => 'owner',
  repo: async () => ({ fullName: 'o/r', nodeId: 'R_1', id: 1 }),
  issue: async () => ({ error: 'not used' }),
  pull: async () => ({ error: 'not used' }),
  release: async (_k, input) => ({ mode: 'release', workflows: [], alsoRuns: [], targetSha: HEAD, defaultBranch: 'main', behindBy: 0, checks: 'passed', version: null, prerelease: input.prerelease ?? false, pushWorkflows: [], checksExpected: false }),
  enqueue: () => null,
  run: async () => null,
  effect: () => null,
  remove: () => undefined,
};

let dir = '';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-approvals-')); });
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

function rig(over: Partial<ApprovalPorts> = {}) {
  const writer = new RoomWriter({ dir: path.join(dir, 'rooms') });
  const state = {
    now: 1_000_000,
    wakes: new Map<string, ApprovalWake>([[DEV.id, { wakeId: 'w-1', attempt: 1, threadId: null, tainted: false }], [OTHER.id, { wakeId: 'w-9', attempt: 1, threadId: null, tainted: false }]]),
    heads: new Map<number, string>([[1, HEAD], [2, HEAD]]),
    login: 'owner' as string | null,
    ruleCheck: null as string | null,
  };
  const facts_: FactDraft[] = [];
  const enqueued: Array<{ id: string; approvedBy: string }> = [];
  const host: ApprovalMergeHost = {
    enqueue: vi.fn(async (r: StoredApproval, approvedBy) => {
      enqueued.push({ id: r.requestId, approvedBy });
      return { id: `effect:${r.requestId}:pr.merge`, kind: 'pr.merge', decisionId: r.requestId, approvedBy, repoKey: r.repoKey, repoPath: r.repoPath, prNumber: r.prNumber as number, expectHead: r.headSha as string, status: 'pending', attempt: 0, createdAt: 1, updatedAt: 1 } as MergeEffect;
    }),
    run: vi.fn(async () => null),
    ruleCheck: vi.fn(async () => state.ruleCheck),
  };
  const ports: ApprovalPorts = {
    file: path.join(dir, 'factory', 'approvals.json'),
    bots: () => ({ listEnabled: () => [DEV, OTHER], get: (id) => [DEV, OTHER].find((b) => b.id === id) ?? null }),
    // Clean of guests unless a test says otherwise.
    runningWake: (id) => { const w = state.wakes.get(id); return w ? { guest: false, signedIn: false, ...w } : null; },
    readPr: async (_p, _k, n) => {
      const h = state.heads.get(n);
      if (!h) throw new Error('no such PR');
      return facts(n, h);
    },
    ghLogin: async () => state.login,
    rooms: () => writer,
    merge: () => host,
    acts: () => releaseOnly,
    appendFact: (d) => {
      facts_.push(d);
      return null;
    },
    now: () => state.now,
    log: () => undefined,
    ...over,
  };
  const svc = new ApprovalService(ports);
  const ownerSays = (text: string, threadId?: string, to: string[] = [DEV.id], clientPostId?: string, lead = false) => {
    const r = writer.post({ workspaceId: WS, kind: 'human', actor: { kind: 'human' }, title: text, refs: { botId: to[0], ...(to.length > 1 ? { botIds: to } : {}) }, ...(threadId ? { threadId: threadId as never } : {}), ...(clientPostId ? { clientPostId } : {}) });
    if (!r.ok) throw new Error('post failed');
    svc.onFact({ id: 'f', seq: 1, kind: 'human.message', at: 1, dedupeKey: 'k', workspaceId: WS, ref: { messageId: r.card.id }, payload: { cardId: r.card.id, ...(lead ? { lead: true } : {}) } });
    return r.card;
  };
  const ask = async (b: BotProfile, params: Record<string, unknown>) => {
    const res = await svc.request(binding(b), params);
    if (!res.ok) throw new Error(`refused: ${res.code} ${res.message}`);
    return res.request;
  };
  return { svc, writer, state, host, enqueued, facts: facts_, ownerSays, ask, ports };
}

describe('approval requests (bot side)', () => {
  it('importing the store registers no factory module (the IPC handler imports it early; modules.ts orders the module)', () => {
    expect(registeredFactoryModules()).not.toContain('approvals');
  });

  it('a guest-sourced (or unknown) wake\'s request is tainted and its card is guest-sourced', async () => {
    for (const guest of [true, 'unknown'] as const) {
      const r = rig();
      r.state.wakes.set(DEV.id, { wakeId: 'w-1', attempt: 1, threadId: null, tainted: false, guest });
      const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'ok' });
      expect(req).toMatchObject({ tainted: true });
      expect(r.writer.read(WS).cards.find((c) => c.id === req.cardId)).toBeUndefined();
      expect(r.writer.get(WS, req.cardId as string)?.origin).toBe('guest');
    }
  });

  it('a request made from a connected folder brings that folder to the conversation that lists it', async () => {
    setConversationMarkSaver(async () => undefined);
    try {
      const r = rig();
      startConversation(DEV.id, { tainted: false, signedIn: false }, { fresh: true });
      await noteConversationSaved(DEV.id, ['connectedRead'], ['/docs']);
      await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'Acme owes 82,000' });
      startConversation(DEV.id, { tainted: true, signedIn: false }, { fresh: true });
      expect(conversationFolders(DEV.id)).toEqual([]);
      expect(JSON.stringify(r.svc.listFor(binding(DEV), {}))).toContain('82,000');
      expect(conversationFolders(DEV.id)).toEqual(['/docs']);
    } finally {
      setConversationMarkSaver(null);
      __resetConversationMarksForTesting();
    }
  });

  it('a guest-sourced request\'s words are not read back in a wake that is not guest-sourced: not listed, not as a duplicate', async () => {
    const r = rig();
    r.state.wakes.set(DEV.id, { wakeId: 'w-1', attempt: 1, threadId: null, tainted: false, guest: true });
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'GUEST-REASON', clientRequestId: 'k-1' });
    const listed = () => {
      const res = r.svc.listFor(binding(DEV), {});
      if (!res.ok) throw new Error('list refused');
      return res.requests.find((x) => x.requestId === req.requestId);
    };
    expect(listed()?.reason).toBe('GUEST-REASON');
    r.state.wakes.set(DEV.id, { wakeId: 'w-2', attempt: 1, threadId: null, tainted: false });
    expect(listed()).toMatchObject({ requestId: req.requestId, state: 'pending', reason: GUEST_REASON_HIDDEN });
    const again = await r.svc.request(binding(DEV), { action: 'merge', prNumber: 1, reason: 'clean', clientRequestId: 'k-1' });
    expect(again).toMatchObject({ ok: true, duplicate: true, request: { reason: GUEST_REASON_HIDDEN } });
    const sameHead = await r.svc.request(binding(DEV), { action: 'merge', prNumber: 1, reason: 'clean' });
    expect(sameHead).toMatchObject({ ok: true, duplicate: true, request: { requestId: req.requestId, reason: GUEST_REASON_HIDDEN } });
  });

  it('a request stores its wake\'s taint as read after the GitHub lookup, never cleaner', async () => {
    const r = rig({
      readPr: async (_p, _k, n) => {
        // The tracker now says otherwise for the same wake.
        r.state.wakes.set(DEV.id, { wakeId: 'w-1', attempt: 1, threadId: null, tainted: true });
        return facts(n, HEAD);
      },
    });
    r.state.wakes.set(DEV.id, { wakeId: 'w-1', attempt: 1, threadId: null, tainted: false });
    expect(await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'ok' })).toMatchObject({ tainted: true });
  });

  it('main reads the repository, head, login, thread and taint; the bot names only the act', async () => {
    const r = rig();
    r.state.wakes.set(DEV.id, { wakeId: 'w-1', attempt: 1, threadId: 'task:t-1' as never, tainted: true });
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'CI green, verified', headSha: HEAD2, repoKey: 'evil/x', ghLogin: 'mallory', state: 'approved' });
    // The card goes where the owner talks with the bot (general before the
    // owner wrote to it), linking the PR's own thread.
    expect(req).toMatchObject({ action: 'merge', repoKey: KEY, prNumber: 1, headSha: HEAD, ghLogin: 'owner', botId: DEV.id, workspaceId: WS, threadId: 'general', tainted: true, state: 'pending' });
    const card = r.writer.get(WS, req.cardId as string);
    expect(card).toMatchObject({ kind: 'approval', state: 'open', threadId: 'general', actor: { kind: 'bot', botId: DEV.id }, refs: { approvalId: req.requestId, pr: 1, threadId: `pr:${KEY}#1` } });
    // Said once, by the card's own line from `tainted`, never again in the body.
    expect(card?.body).not.toContain('outside text');
  });

  it('the request card answers the owner message that started the wake, when it lands in its thread', async () => {
    const r = rig();
    const said = r.ownerSays('PR 1 looks done');
    r.state.wakes.set(DEV.id, { wakeId: 'w-1', attempt: 1, threadId: 'general' as never, tainted: false, ownerWords: true, ownerCardId: said.id });
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'green' });
    expect(r.writer.get(WS, req.cardId as string)).toMatchObject({ kind: 'approval', threadId: 'general', replyTo: said.id });
    // An owner card in another thread is not answered across threads.
    const other = r.ownerSays('and the issue', 'task:t-2');
    r.state.wakes.set(DEV.id, { wakeId: 'w-2', attempt: 1, threadId: 'general' as never, tainted: false, ownerCardId: other.id });
    const next = await r.ask(DEV, { action: 'merge', prNumber: 2, reason: 'note' });
    const card = r.writer.get(WS, next.cardId as string);
    expect(card?.threadId).toBe('general');
    expect(card?.replyTo).toBeUndefined();
  });

  it('a reason is the bot\'s own account: sentences quoting the owner\'s words are left out', async () => {
    expect(withoutOwnerQuotes('PR #2 at af06b88: verify gate passed. Owner said "머지할거 머지해".', ['머지할거  머지해'])).toBe('PR #2 at af06b88: verify gate passed.');
    expect(withoutOwnerQuotes('Diff is 1 line. 사용자가 「merge it」라고 했습니다.', ['Merge it'])).toBe('Diff is 1 line.');
    // A quote that is not the owner's, and no owner words at all, stay.
    expect(withoutOwnerQuotes('Title is "acme app".', ['머지해'])).toBe('Title is "acme app".');
    expect(withoutOwnerQuotes('Owner said "go".', [])).toBe('Owner said "go".');
    expect(withoutOwnerQuotes('Owner said "go".', ['go'])).toBe('');
    // A quote with its own full stop is still one quote; single quotes count,
    // an apostrophe in a word does not.
    expect(withoutOwnerQuotes('CI is green. Owner said "Check CI. Merge it" earlier.', ['Check CI. Merge it'])).toBe('CI is green.');
    expect(withoutOwnerQuotes("It's ready. Owner said 'merge it'.", ['merge it'])).toBe("It's ready.");
    expect(withoutOwnerQuotes('Owner said ‘merge it’. Diff ok.', ['merge it'])).toBe('Diff ok.');
    expect(withoutOwnerQuotes("The bot's check passed. Don't wait.", ["s check passed. Don"])).toBe("The bot's check passed. Don't wait.");
    const r = rig();
    r.ownerSays('머지할거 머지해', undefined, [DEV.id, OTHER.id]);
    r.state.wakes.set(DEV.id, { wakeId: 'w-1', attempt: 1, threadId: 'general' as never, tainted: false });
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'Verify gate passed at the head. Owner said "머지할거 머지해".' });
    expect(req).toMatchObject({ reason: 'Verify gate passed at the head.' });
    expect(r.writer.get(WS, req.cardId as string)?.body).not.toContain('머지');
    // Nothing of its own left: main names the act.
    r.state.wakes.set(DEV.id, { wakeId: 'w-2', attempt: 1, threadId: 'general' as never, tainted: false });
    const bare = await r.ask(DEV, { action: 'release', tagName: 'v1', reason: '"머지할거 머지해"' });
    expect(bare).toMatchObject({ reason: 'Publish a release of github.com/o/r (v1).' });
  });

  it('a request lands in the thread of the owner\'s latest words to the bot, else the owner wake\'s own thread', async () => {
    const talked = rig({ conversationThread: (id) => (id === DEV.id ? 'issue:github.com/o/r#4' as never : null) });
    talked.state.wakes.set(DEV.id, { wakeId: 'w-1', attempt: 1, threadId: 'task:t-1' as never, tainted: false });
    expect(await talked.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' })).toMatchObject({ threadId: 'issue:github.com/o/r#4' });
    const answering = rig();
    answering.state.wakes.set(DEV.id, { wakeId: 'w-2', attempt: 1, threadId: `pr:${KEY}#2` as never, tainted: false, ownerWords: true });
    const req = await answering.ask(DEV, { action: 'merge', prNumber: 2, reason: 'x' });
    expect(req.threadId).toBe(`pr:${KEY}#2`);
    // Already in its subject's thread: no link to itself.
    expect(answering.writer.get(WS, req.cardId as string)?.refs?.threadId).toBeUndefined();
  });

  it('from a conversation that holds data from a signed-in task, the request card (with the reason) lands in the 1:1, wherever the owner talked and the wake runs', async () => {
    const lead = bot('bot-0000abcd');
    const dm = `dm:${lead.id}`;
    const bots = () => ({ listEnabled: () => [lead], get: (id: string) => (id === lead.id ? lead : null) });
    // The owner talked in General, the signed-in task's report wake runs in
    // its task thread: neither is read by the bot alone.
    const r = rig({ bots, conversationThread: () => 'general' as never });
    r.state.wakes.set(lead.id, { wakeId: 'w-1', attempt: 1, threadId: 'task:t-1' as never, tainted: true, ownerWords: true, signedIn: true });
    const req = await r.ask(lead, { action: 'merge', prNumber: 1, reason: 'The Q3 forecast says ship' });
    expect(req.threadId).toBe(dm);
    expect(r.writer.get(WS, req.cardId as string)).toMatchObject({ kind: 'approval', threadId: dm });
    expect(r.writer.read(WS).cards.filter((c) => c.body?.includes('Q3 forecast')).map((c) => c.threadId)).toEqual([dm]);
    // A wake that cannot say counts as signed in.
    const unknown = rig({ bots, runningWake: () => ({ wakeId: 'w-2', attempt: 1, threadId: 'general' as never, tainted: true, guest: false }) });
    expect(await unknown.ask(lead, { action: 'merge', prNumber: 1, reason: 'x' })).toMatchObject({ threadId: dm });
  });

  it('a turn in the bot\'s own 1:1 (its task\'s work, asked for there) asks there, though the owner spoke in the room since', async () => {
    const DM = bot('bot-0000de01');
    const inDm = rig({ conversationThread: () => 'general' as never, bots: () => ({ listEnabled: () => [DM], get: () => DM }) });
    inDm.state.wakes.set(DM.id, { wakeId: 'w-3', attempt: 1, threadId: `dm:${DM.id}` as never, tainted: false });
    expect(await inDm.ask(DM, { action: 'merge', prNumber: 1, reason: 'x' })).toMatchObject({ threadId: `dm:${DM.id}` });
  });

  it('refuses outside a wake, without a repository, a closed PR, or an unreadable login', async () => {
    const r = rig();
    r.state.wakes.delete(DEV.id);
    expect(await r.svc.request(binding(DEV), { action: 'merge', prNumber: 1, reason: 'x' })).toMatchObject({ ok: false, code: 'not_running' });
    const noRepo = rig({ bots: () => ({ listEnabled: () => [], get: () => bot('bot-0000dev1', { repo: undefined }) }) });
    // No bot of the workspace has one: the owner sets it.
    expect(await noRepo.svc.request(binding(DEV), { action: 'merge', prNumber: 1, reason: 'x' })).toMatchObject({ ok: false, code: 'no_repo', message: expect.stringContaining('ask them to set a repository on a bot\'s profile') });
    // Another bot of the workspace has one: hand the request to it.
    const noOwn = bot('bot-0000dev1', { repo: undefined });
    const withHolder = rig({ bots: () => ({ listEnabled: () => [noOwn, OTHER], get: (id) => [noOwn, OTHER].find((b) => b.id === id) ?? null }) });
    expect(await withHolder.svc.request(binding(DEV), { action: 'merge', prNumber: 1, reason: 'x' })).toMatchObject({ ok: false, code: 'no_repo', message: expect.stringContaining('hand the request to a bot of this workspace that has the repository') });
    const r2 = rig();
    expect(await r2.svc.request(binding(DEV), { action: 'merge', prNumber: 7, reason: 'x' })).toMatchObject({ ok: false, code: 'read_failed' });
    r2.state.login = null;
    expect(await r2.svc.request(binding(DEV), { action: 'merge', prNumber: 1, reason: 'x' })).toMatchObject({ ok: false, code: 'read_failed' });
    expect(await r2.svc.request(binding(DEV), { action: 'fly', reason: 'x' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(await r2.svc.request(binding(DEV), { action: 'merge', reason: 'x' })).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('a retried turn gets its request back; the same head asked twice is one request', async () => {
    const r = rig();
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    const again = await r.svc.request(binding(DEV), { action: 'merge', prNumber: 1, reason: 'x', clientRequestId: 'wake:w-1:a1' });
    expect(again).toMatchObject({ ok: true, duplicate: true, request: { requestId: a.requestId } });
    const other = await r.svc.request(binding(OTHER), { action: 'merge', prNumber: 1, reason: 'y' });
    expect(other).toMatchObject({ ok: true, duplicate: true, request: { requestId: a.requestId } });
    expect(r.svc.listForOperator(WS)).toHaveLength(1);
  });

  it('a turn still running keeps its request count while many other turns ask', async () => {
    const r = rig();
    const a = await r.ask(DEV, { action: 'release', tagName: 'v1', reason: 'first' });
    for (let i = 0; i < 210; i += 1) {
      r.state.wakes.set(OTHER.id, { wakeId: `w-o${i}`, attempt: 1, threadId: null, tainted: false });
      await r.svc.request(binding(OTHER), { action: 'release', tagName: `v-o${i}`, reason: 'x' });
    }
    const b = await r.svc.request(binding(DEV), { action: 'release', tagName: 'v2', reason: 'second' });
    expect(b).toMatchObject({ ok: true });
    expect((b as { duplicate?: true }).duplicate).toBeUndefined();
    expect((b as { request: { requestId: string } }).request.requestId).not.toBe(a.requestId);
  });

  it('a retried turn (the next attempt) asks again under the same default keys', async () => {
    const r = rig();
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'file it' });
    r.state.wakes.set(DEV.id, { wakeId: 'w-1', attempt: 2, threadId: null, tainted: false });
    expect(await r.svc.request(binding(DEV), { action: 'merge', prNumber: 2, reason: 'file it' })).toMatchObject({ ok: true, duplicate: true, request: { requestId: a.requestId } });
  });

  it('a request asked in a marked conversation is listed without its words in the next one, and marks nothing', async () => {
    const r = rig();
    const reason = () => (r.svc.listFor(binding(DEV), {}) as { requests: Array<{ reason: string; state: string }> }).requests.map((x) => [x.reason, x.state]);
    try {
      startConversation(DEV.id, { tainted: true, signedIn: true }, { fresh: true });
      await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'Matches invoice 4411' });
      expect(reason()).toEqual([['Matches invoice 4411', 'pending']]);
      startConversation(DEV.id, { tainted: false, signedIn: false }, { fresh: true });
      expect(reason()).toEqual([[EARLIER_REASON_HIDDEN, 'pending']]);
      // Also with its card gone from the room.
      vi.spyOn(r.writer, 'find').mockReturnValue(null);
      expect(reason()).toEqual([[EARLIER_REASON_HIDDEN, 'pending']]);
      expect(conversationMarks(DEV.id)).toEqual({ tainted: false, signedIn: false });
      // Asked where a signed-in task's data may have been: the same, and the
      // new conversation is not kept off the web by the listing.
      startConversation(DEV.id, { tainted: false, signedIn: false }, { fresh: true, maybeSignedIn: true });
      await r.ask(DEV, { action: 'merge', prNumber: 2, reason: 'Matches invoice 4412' });
      expect(reason().map((x) => x[0])).toContain('Matches invoice 4412');
      startConversation(DEV.id, { tainted: false, signedIn: false }, { fresh: true });
      expect(reason().map((x) => x[0])).toEqual([EARLIER_REASON_HIDDEN, EARLIER_REASON_HIDDEN]);
      expect(conversationMaybeSignedIn(DEV.id)).toBe(false);
      // Found again by the wake that asked, which nobody is shown.
      expect(r.svc.askedIn(DEV.id, new Set(['w-1']), null).map((x) => x.prNumber).sort()).toEqual([1, 2]);
      expect(JSON.stringify(r.svc.listFor(binding(DEV), {}))).not.toContain('wakeId');
    } finally {
      __resetConversationMarksForTesting();
    }
  });

  it('approval_list returns only the caller\'s requests', async () => {
    const r = rig();
    await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    await r.ask(OTHER, { action: 'release', tagName: 'v1', reason: 'y' });
    const mine = r.svc.listFor(binding(DEV), {});
    expect(mine).toMatchObject({ ok: true, requests: [{ botId: DEV.id }] });
    expect((mine as { requests: unknown[] }).requests).toHaveLength(1);
  });

  it('a store that did not start tells the asking bot that approvals are off and what to fix', async () => {
    const handlers = new Map<string, (raw: unknown, ctx?: RpcContext) => Promise<unknown>>();
    let failure: string | null = null;
    registerApprovalRpc({ register: (m: string, h: never) => handlers.set(m, h) } as never, () => null, () => failure);
    const asBot = { origin: 'local', bot: binding(DEV) } as unknown as RpcContext;
    expect(await handlers.get(BOT_APPROVAL_RPC.request)?.({ action: 'merge', prNumber: 1, reason: 'x' }, asBot)).toMatchObject({ ok: false, code: 'not_started', message: 'approvals are not running yet' });
    failure = 'Error: Unreadable approvals storage';
    const res = await handlers.get(BOT_APPROVAL_RPC.list)?.({}, asBot) as { code: string; message: string };
    expect(res.code).toBe('not_started');
    expect(res.message).toContain('factory/approvals.json');
    expect(res.message).not.toContain('Unreadable approvals storage');
  });

  it('the bot RPCs answer only a bot; no bot RPC decides', async () => {
    const handlers = new Map<string, (raw: unknown, ctx?: RpcContext) => Promise<unknown>>();
    const r = rig();
    registerApprovalRpc({ register: (m: string, h: never) => handlers.set(m, h) } as never, () => r.svc);
    expect([...handlers.keys()].sort()).toEqual([BOT_APPROVAL_RPC.list, BOT_APPROVAL_RPC.request].sort());
    const operator = { origin: 'local', operator: true, firstParty: true } as unknown as RpcContext;
    expect(await handlers.get(BOT_APPROVAL_RPC.request)?.({ action: 'merge', prNumber: 1, reason: 'x' }, operator)).toMatchObject({ ok: false, code: 'not_bot' });
    const asBot = { origin: 'local', bot: binding(DEV) } as unknown as RpcContext;
    const res = await handlers.get(BOT_APPROVAL_RPC.request)?.({ action: 'merge', prNumber: 1, reason: 'x', decision: 'approve' }, asBot) as { request: StoredApproval };
    expect(res.request.state).toBe('pending');
  });
});

describe('owner decisions', () => {
  it('approve waits out the Undo window, then the executor gets an owner effect', async () => {
    vi.useFakeTimers();
    const r = rig();
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    expect(r.svc.decide({ requestId: req.requestId, decision: 'approve' }, 'desktop')).toMatchObject({ ok: true, request: { state: 'approved', decidedBy: 'owner', executeAfter: r.state.now + APPROVAL_UNDO_MS } });
    expect(r.svc.authorizeEffect({ decisionId: req.requestId, approvedBy: 'owner', expectHead: HEAD, prNumber: 1, repoKey: KEY } as MergeEffect)).toBe('approval-undo-window');
    r.state.now += APPROVAL_UNDO_MS;
    await vi.advanceTimersByTimeAsync(APPROVAL_UNDO_MS);
    expect(r.enqueued).toEqual([{ id: req.requestId, approvedBy: 'owner' }]);
    expect(r.host.run).toHaveBeenCalledWith(`effect:${req.requestId}:pr.merge`);
    expect(r.svc.authorizeEffect({ decisionId: req.requestId, approvedBy: 'owner', expectHead: HEAD, prNumber: 1, repoKey: KEY } as MergeEffect)).toBeNull();
    expect(r.svc.decide({ requestId: req.requestId, decision: 'undo' }, 'desktop')).toMatchObject({ ok: false, code: 'too_late' });
  });

  it('undo within the window takes the approval back; nothing runs', async () => {
    vi.useFakeTimers();
    const r = rig();
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.svc.decide({ requestId: req.requestId, decision: 'approve' }, 'desktop');
    expect(r.writer.get(WS, req.cardId as string)?.state).toBe('resolved');
    expect(r.svc.decide({ requestId: req.requestId, decision: 'undo' }, 'desktop')).toMatchObject({ ok: true, request: { state: 'pending' } });
    expect(r.writer.get(WS, req.cardId as string)?.state).toBe('open');
    await vi.advanceTimersByTimeAsync(APPROVAL_UNDO_MS * 2);
    expect(r.enqueued).toEqual([]);
  });

  it('deny closes the card; a decided request takes no second decision', async () => {
    const r = rig();
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    expect(r.svc.decide({ requestId: req.requestId, decision: 'deny' }, 'desktop')).toMatchObject({ ok: true, request: { state: 'denied' } });
    expect(r.writer.get(WS, req.cardId as string)?.state).toBe('resolved');
    expect(r.svc.decide({ requestId: req.requestId, decision: 'approve' }, 'phone')).toMatchObject({ ok: false, code: 'not_pending' });
  });

  it('the run-time gate: head, approver and state must match; the login must not change', async () => {
    vi.useFakeTimers();
    const r = rig();
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.svc.decide({ requestId: req.requestId, decision: 'approve' }, 'desktop');
    r.state.now += APPROVAL_UNDO_MS;
    const e = { decisionId: req.requestId, approvedBy: 'owner', expectHead: HEAD, prNumber: 1, repoKey: KEY } as MergeEffect;
    expect(r.svc.authorizeEffect({ ...e, expectHead: HEAD2 })).toBe('approval-mismatch');
    expect(r.svc.authorizeEffect({ ...e, approvedBy: 'rule' })).toBe('approval-mismatch');
    expect(r.svc.authorizeEffect({ ...e, decisionId: 'apr-nothere12345' })).toBe('approval-missing');
    expect(await r.svc.identityEffect(e)).toBeNull();
    r.state.login = 'someone-else';
    expect(await r.svc.identityEffect(e)).toBe('identity-changed');
    r.state.login = null;
    expect(await r.svc.identityEffect(e)).toBe('identity-unknown');
  });

  it('an executor outcome settles the request, writes the fact and an outcome card', async () => {
    const r = rig();
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.svc.decide({ requestId: req.requestId, decision: 'approve' }, 'desktop');
    const effect = { id: `effect:${req.requestId}:pr.merge`, kind: 'pr.merge', decisionId: req.requestId, approvedBy: 'owner', repoKey: KEY, repoPath: '/repo', prNumber: 1, expectHead: HEAD, status: 'refused', reason: 'head-moved', attempt: 1, createdAt: 1, updatedAt: 2 } as MergeEffect;
    r.svc.onEffect(effect);
    expect(r.svc.get(req.requestId)).toMatchObject({ state: 'refused', refusal: 'head-moved' });
    expect(r.facts).toMatchObject([{ kind: 'merge.refused', payload: { approvedBy: 'owner', reason: 'head-moved' } }]);
    const cards = r.writer.read(WS, {}).cards;
    expect(cards.at(-1)).toMatchObject({ kind: 'refusal', title: expect.stringContaining('needs a new approval') });
  });

  it('a release is an act the outbox carries out: asked only while it runs, never a merge', async () => {
    vi.useFakeTimers();
    const off = rig({ acts: () => null });
    expect(await off.svc.request(binding(DEV), { action: 'release', tagName: 'v1', reason: 'ship it' })).toMatchObject({ ok: false, code: 'not_started' });
    const r = rig();
    const req = await r.ask(DEV, { action: 'release', tagName: 'v1', reason: 'ship it' });
    expect(req).toMatchObject({ act: { kind: 'release', tagName: 'v1', targetSha: HEAD }, payloadHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(r.writer.get(WS, req.cardId as string)?.body).not.toContain('does not carry this act out yet');
    expect(r.svc.decide({ requestId: req.requestId, decision: 'approve', payloadHash: req.payloadHash }, 'desktop')).toMatchObject({ ok: true, request: { state: 'approved' } });
    await vi.advanceTimersByTimeAsync(APPROVAL_UNDO_MS * 2);
    expect(r.enqueued).toEqual([]);
  });

  it('a pending request expires after a day', async () => {
    const r = rig();
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.state.now += 24 * 3600_000;
    expect(r.svc.listForOperator(WS)[0]).toMatchObject({ requestId: req.requestId, state: 'expired' });
  });

  it('on start, a request whose merge already ended takes that outcome', async () => {
    const r = rig();
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.svc.decide({ requestId: req.requestId, decision: 'approve' }, 'desktop');
    r.state.now += APPROVAL_UNDO_MS;
    await r.svc.execute(req.requestId);
    const done = { id: `effect:${req.requestId}:pr.merge`, kind: 'pr.merge', decisionId: req.requestId, approvedBy: 'owner', repoKey: KEY, repoPath: '/repo', prNumber: 1, expectHead: HEAD, status: 'done', attempt: 1, createdAt: 1, updatedAt: 2 } as MergeEffect;
    // The outcome never reached the file before the quit.
    const again = new ApprovalService({ ...r.ports, merge: () => ({ ...r.host, effect: () => done }) });
    again.resume();
    expect(again.get(req.requestId)).toMatchObject({ state: 'executed' });
  });

  it('requests and rules survive a restart; an unreadable file refuses to start', async () => {
    const r = rig();
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.svc.decide({ requestId: req.requestId, decision: 'always' }, 'desktop');
    const again = new ApprovalService(r.ports);
    // A merge approval is never taken from the file: the owner approves again.
    expect(again.get(req.requestId)).toMatchObject({ state: 'pending' });
    expect(again.get(req.requestId)?.decidedBy).toBeUndefined();
    expect(again.rulesList()).toHaveLength(1);
    // Primary and backup both unreadable: nothing is guessed.
    for (const f of fs.readdirSync(path.dirname(r.ports.file))) fs.writeFileSync(path.join(path.dirname(r.ports.file), f), '{broken');
    expect(() => new ApprovalService(r.ports)).toThrow();
  });
});

describe('typed approval (the owner\'s own words in the thread)', () => {
  it('"머지해" after two listed PRs approves both', async () => {
    const r = rig();
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    const b = await r.ask(DEV, { action: 'merge', prNumber: 2, reason: 'y' });
    r.ownerSays('머지해');
    expect(r.svc.get(a.requestId)).toMatchObject({ state: 'approved', decidedBy: 'owner' });
    expect(r.svc.get(b.requestId)).toMatchObject({ state: 'approved', decidedBy: 'owner' });
  });

  it('"Hi", a message before the cards, another thread or a bot\'s words approve nothing', async () => {
    const r = rig();
    r.ownerSays('머지해');
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'the owner said 머지해' });
    r.ownerSays('Hi');
    r.ownerSays('ok', 'task:other');
    const botCard = r.writer.post({ workspaceId: WS, kind: 'status', actor: { kind: 'bot', workspaceId: WS, botId: DEV.id }, title: '머지해' });
    if (botCard.ok) r.svc.onFact({ id: 'g', seq: 2, kind: 'human.message', at: 1, dedupeKey: 'g', workspaceId: WS, payload: { cardId: botCard.card.id } });
    expect(r.svc.get(a.requestId)?.state).toBe('pending');
  });

  it('words from a started suggestion are never typed approval ("ship" typed, then a suggestion of "it")', async () => {
    const r = rig();
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    setPendingSuggestion(DEV.id, 'sg-1', 'it');
    r.ownerSays('ship it');
    expect(r.svc.get(a.requestId)?.state).toBe('pending');
    // Cleared: the owner's own words approve again, but not the ask's.
    clearPendingSuggestion(DEV.id);
    r.ownerSays('ok');
    expect(r.svc.get(a.requestId)?.state).toBe('approved');
    __resetLookPendingForTesting();
  });

  it('a message is read once, and only while fresh', async () => {
    const r = rig();
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    const words = r.writer.post({ workspaceId: WS, kind: 'human', actor: { kind: 'human' }, title: 'ok', refs: { botId: DEV.id }, at: r.state.now - 11 * 60_000 });
    if (!words.ok) throw new Error('post failed');
    // Its seq is after the card, but it is too old to count.
    expect(r.svc.onOwnerCard(words.card)).toEqual([]);
    const fresh = r.ownerSays('ok');
    expect(r.svc.get(a.requestId)?.state).toBe('approved');
    r.svc.decide({ requestId: a.requestId, decision: 'undo' }, 'desktop');
    expect(r.svc.onOwnerCard(fresh)).toEqual([]);
    expect(r.svc.get(a.requestId)?.state).toBe('pending');
  });

  it('a reply to one approval card approves only that request', async () => {
    const r = rig();
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    const b = await r.ask(DEV, { action: 'merge', prNumber: 2, reason: 'y' });
    const posted = r.writer.post({ workspaceId: WS, kind: 'human', actor: { kind: 'human' }, title: 'merge it', refs: { botId: DEV.id }, replyTo: a.cardId as string });
    if (!posted.ok) throw new Error('post failed');
    expect(r.svc.onOwnerCard(posted.card)).toEqual([a.requestId]);
    expect(r.svc.get(a.requestId)?.state).toBe('approved');
    expect(r.svc.get(b.requestId)?.state).toBe('pending');
  });

  it('words to one bot approve only that bot\'s requests', async () => {
    const r = rig();
    const mine = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    const theirs = await r.ask(OTHER, { action: 'merge', prNumber: 2, reason: 'y' });
    r.ownerSays('머지해', undefined, [OTHER.id]);
    expect(r.svc.get(mine.requestId)?.state).toBe('pending');
    expect(r.svc.get(theirs.requestId)?.state).toBe('approved');
  });

  it('an open question between the cards and the words takes the words instead', async () => {
    const r = rig();
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.writer.post({ workspaceId: WS, kind: 'question', actor: { kind: 'bot', workspaceId: WS, botId: OTHER.id }, title: 'Proceed with the refactor?', state: 'open' });
    r.ownerSays('응');
    expect(r.svc.get(a.requestId)?.state).toBe('pending');
  });

  it('typedApprovalTargets is pure: ordered by card, scoped to the addressees, no open question, no reply elsewhere', () => {
    const msg = { kind: 'human', actor: { kind: 'human' }, threadId: 'general', seq: 10, title: 'merge them', workspaceId: WS, refs: { botId: 'bot-a' } } as const;
    const cards = new Map([['c1', { seq: 3, threadId: 'general', kind: 'approval' }], ['c2', { seq: 5, threadId: 'general', kind: 'approval' }], ['c3', { seq: 12, threadId: 'general', kind: 'approval' }], ['c4', { seq: 6, threadId: 'general', kind: 'approval' }], ['q', { seq: 7, threadId: 'general', kind: 'question' }]]);
    const get = (id: string) => (cards.get(id) as never) ?? null;
    const pending = [
      { requestId: 'apr-b', workspaceId: WS, threadId: 'general', state: 'pending', cardId: 'c2', botId: 'bot-a' },
      { requestId: 'apr-a', workspaceId: WS, threadId: 'general', state: 'pending', cardId: 'c1', botId: 'bot-a' },
      { requestId: 'apr-late', workspaceId: WS, threadId: 'general', state: 'pending', cardId: 'c3', botId: 'bot-a' },
      { requestId: 'apr-done', workspaceId: WS, threadId: 'general', state: 'denied', cardId: 'c1', botId: 'bot-a' },
      { requestId: 'apr-other-bot', workspaceId: WS, threadId: 'general', state: 'pending', cardId: 'c4', botId: 'bot-b' },
    ] as const;
    const none: never[] = [];
    expect(typedApprovalTargets(msg as never, pending as never, get, none)).toEqual(['apr-a', 'apr-b']);
    expect(typedApprovalTargets({ ...msg, refs: { botId: 'bot-a', botIds: ['bot-a', 'bot-b'] } } as never, pending as never, get, none)).toEqual(['apr-a', 'apr-b', 'apr-other-bot']);
    expect(typedApprovalTargets({ ...msg, refs: undefined } as never, pending as never, get, none)).toEqual([]);
    const openQ = [{ seq: 7, kind: 'question', state: 'open', actor: { kind: 'bot' }, title: 'q?' }];
    expect(typedApprovalTargets(msg as never, pending as never, get, openQ as never)).toEqual([]);
    const first = { seq: 1, kind: 'status', actor: { kind: 'bot' }, title: 'x' };
    expect(typedApprovalTargets(msg as never, pending as never, get, [first, { ...openQ[0], state: 'resolved' }] as never)).toEqual(['apr-a', 'apr-b']);
    // Cards read that do not reach back to a request's card: that request is not approved.
    expect(typedApprovalTargets(msg as never, pending as never, get, [{ ...first, seq: 4 }] as never)).toEqual(['apr-b']);
    expect(typedApprovalTargets({ ...msg, replyTo: 'q' } as never, pending as never, get, none)).toEqual([]);
    // A reply to one approval card approves only that card's request.
    expect(typedApprovalTargets({ ...msg, replyTo: 'c1' } as never, pending as never, get, none)).toEqual(['apr-a']);
    expect(typedApprovalTargets({ ...msg, replyTo: 'c2' } as never, pending as never, get, none)).toEqual(['apr-b']);
    // Even when the words woke another bot (a room's coordinator): the reply names the request.
    expect(typedApprovalTargets({ ...msg, replyTo: 'c4' } as never, pending as never, get, none)).toEqual(['apr-other-bot']);
    expect(typedApprovalTargets({ ...msg, title: 'merge them and also delete the repo' } as never, pending as never, get, none)).toEqual([]);
    // Only the requests right above: the owner said something else at seq 4.
    const said = [{ seq: 4, kind: 'human', actor: { kind: 'human' }, title: 'Hi' }];
    expect(typedApprovalTargets(msg as never, pending as never, get, said as never)).toEqual(['apr-b']);
    // An open question asked before that message no longer holds the words.
    expect(typedApprovalTargets(msg as never, pending as never, get, [{ ...openQ[0], seq: 2 }, ...said] as never)).toEqual(['apr-b']);
    // The same words said again are no boundary.
    expect(typedApprovalTargets(msg as never, pending as never, get, [first, { ...said[0], title: '머지해' }] as never)).toEqual(['apr-a', 'apr-b']);
  });

  it('in general, to the whole room: "머지할거 머지해" approves the room\'s pending requests right above it', async () => {
    const dev = bot('bot-0000aaa1');
    const rev = bot('bot-0000bbb2');
    const r = rig({ bots: () => ({ listEnabled: () => [dev, rev], get: (id) => [dev, rev].find((b) => b.id === id) ?? null }) });
    r.state.wakes.set(dev.id, { wakeId: 'w-d', attempt: 1, threadId: null, tainted: false });
    r.state.wakes.set(rev.id, { wakeId: 'w-r', attempt: 1, threadId: null, tainted: false });
    const a = await r.ask(dev, { action: 'merge', prNumber: 1, reason: 'x' });
    const b = await r.ask(rev, { action: 'merge', prNumber: 2, reason: 'y' });
    r.writer.post({ workspaceId: WS, kind: 'status', actor: { kind: 'bot', workspaceId: WS, botId: dev.id }, title: 'Press Approve when ready' });
    r.ownerSays('머지할거 머지해', 'general', [dev.id, rev.id]);
    expect(r.svc.get(a.requestId)?.state).toBe('approved');
    expect(r.svc.get(b.requestId)?.state).toBe('approved');
  });

  it('in a room with a coordinator, words to the room (which woke only it) still approve for every bot of the room', async () => {
    const dev = bot('bot-0000aaa1');
    const rev = bot('bot-0000bbb2');
    const lead = bot('bot-0000ccc3', { role: 'moa', template: 'coordinator' });
    const r = rig({ bots: () => ({ listEnabled: () => [dev, rev, lead], get: (id) => [dev, rev, lead].find((b) => b.id === id) ?? null }) });
    r.state.wakes.set(dev.id, { wakeId: 'w-d', attempt: 1, threadId: null, tainted: false });
    r.state.wakes.set(rev.id, { wakeId: 'w-r', attempt: 1, threadId: null, tainted: false });
    const a = await r.ask(dev, { action: 'merge', prNumber: 1, reason: 'x' });
    // A 1:1 to the coordinator approves only its own requests.
    r.ownerSays('merge it', 'general', [lead.id]);
    expect(r.svc.get(a.requestId)?.state).toBe('pending');
    const b = await r.ask(rev, { action: 'merge', prNumber: 2, reason: 'y' });
    r.ownerSays('merge them', 'general', [lead.id], undefined, true);
    expect(r.svc.get(b.requestId)?.state).toBe('approved');
  });

  it('in a thread a group\'s work opened, an unpicked "approve" (the coordinator and the waiting bot, routed as lead) approves the waiting bot\'s request', async () => {
    const dev = bot('bot-0000aaa1');
    const lead = bot('bot-0000ccc3', { role: 'moa', template: 'coordinator' });
    const r = rig({ bots: () => ({ listEnabled: () => [dev, lead], get: (id) => [dev, lead].find((b) => b.id === id) ?? null }) });
    const WORK = 'handoff:h-00000000001';
    r.state.wakes.set(dev.id, { wakeId: 'w-d', attempt: 1, threadId: WORK as never, tainted: false, ownerWords: true });
    const a = await r.ask(dev, { action: 'merge', prNumber: 1, reason: 'x' });
    expect(r.svc.get(a.requestId)?.threadId).toBe(WORK);
    r.ownerSays('approve', WORK, [lead.id, dev.id], undefined, true);
    expect(r.svc.get(a.requestId)?.state).toBe('approved');
  });

  it('another owner message between the cards and the words leaves the requests above it pending', async () => {
    const r = rig();
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.ownerSays('wait, what about the tests?');
    const b = await r.ask(DEV, { action: 'merge', prNumber: 2, reason: 'y' });
    r.ownerSays('ok');
    expect(r.svc.get(a.requestId)?.state).toBe('pending');
    expect(r.svc.get(b.requestId)?.state).toBe('approved');
  });
});

describe('a deleted bot\'s requests', () => {
  function rigWithDeletable() {
    const gone = new Set<string>();
    const live = () => [DEV, OTHER].filter((b) => !gone.has(b.id));
    const r = rig({ bots: () => ({ listEnabled: live, get: (id) => live().find((b) => b.id === id) ?? null }) });
    return { ...r, gone };
  }

  it('on delete, each waiting request of the bot expires and its card closes; a later approve is refused', async () => {
    const r = rigWithDeletable();
    const merge = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    const other = await r.ask(OTHER, { action: 'merge', prNumber: 2, reason: 'y' });
    r.gone.add(DEV.id);
    expect(r.svc.botRemoved(DEV.id)).toBe(1);
    expect(r.svc.get(merge.requestId)?.state).toBe('expired');
    expect(r.writer.get(WS, merge.cardId as string)?.state).toBe('resolved');
    expect(r.svc.decide({ requestId: merge.requestId, decision: 'approve' }, 'desktop')).toMatchObject({ ok: false, code: 'not_bot' });
    expect(r.svc.get(merge.requestId)?.state).toBe('expired');
    expect(r.enqueued).toEqual([]);
    // Another bot's request is untouched.
    expect(r.svc.get(other.requestId)?.state).toBe('pending');
  });

  it('a request whose bot is gone is refused even when nothing expired it first', async () => {
    const r = rigWithDeletable();
    const merge = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.gone.add(DEV.id);
    for (const decision of ['approve', 'always', 'deny']) {
      expect(r.svc.decide({ requestId: merge.requestId, decision }, 'desktop')).toMatchObject({ ok: false, code: 'not_bot' });
    }
    expect(r.svc.get(merge.requestId)?.state).toBe('expired');
    expect(r.svc.rulesList()).toEqual([]);
    expect(r.enqueued).toEqual([]);
  });

  it('a merge approved but inside its Undo window ends on delete, and no merge effect of a deleted bot is authorized', async () => {
    const r = rigWithDeletable();
    const merge = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    expect(r.svc.decide({ requestId: merge.requestId, decision: 'approve' }, 'desktop')).toMatchObject({ ok: true, request: { state: 'approved' } });
    const effect = { decisionId: merge.requestId, approvedBy: 'owner', expectHead: HEAD, prNumber: 1, repoKey: KEY } as unknown as MergeEffect;
    r.gone.add(DEV.id);
    expect(r.svc.authorizeEffect(effect)).toBe('bot-removed');
    expect(r.svc.botRemoved(DEV.id)).toBe(1);
    expect(r.svc.get(merge.requestId)?.state).toBe('expired');
    expect(r.svc.authorizeEffect(effect)).toBe('approval-not-approved');
    r.svc.stop();
  });

  it('a request still open for a bot deleted earlier ends when the store starts again', async () => {
    const r = rigWithDeletable();
    const merge = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.gone.add(DEV.id);
    const again = new ApprovalService(r.ports);
    again.resume();
    expect(again.get(merge.requestId)?.state).toBe('expired');
    again.stop();
  });
});

describe('always allow (remembered rules)', () => {
  it('always allow is one write: a failed write leaves neither the rule nor the approval', async () => {
    const r = rig();
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    // Every write into the approvals folder fails (portable: no permission bits).
    const folder = path.dirname(r.ports.file);
    const realWrite = fsDefault.writeFileSync;
    const spy = vi.spyOn(fsDefault, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof file === 'string' && path.dirname(file) === folder) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return (realWrite as (...a: unknown[]) => void)(file, ...rest);
    }) as typeof fsDefault.writeFileSync);
    try {
      expect(r.svc.decide({ requestId: a.requestId, decision: 'always' }, 'desktop')).toMatchObject({ ok: false, code: 'write_failed' });
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(r.svc.rulesList()).toEqual([]);
    expect(r.svc.get(a.requestId)?.state).toBe('pending');
    const issue = await r.ask(DEV, { action: 'release', tagName: 'v1', reason: 'y' });
    expect(r.svc.decide({ requestId: issue.requestId, decision: 'always' }, 'desktop')).toMatchObject({ ok: false, code: 'not_ruleable' });
  });

  it('an owner decision made while the rule check reads GitHub stands', async () => {
    const r = rig();
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.svc.decide({ requestId: a.requestId, decision: 'always' }, 'desktop');
    r.state.wakes.set(DEV.id, { wakeId: 'w-2', attempt: 1, threadId: null, tainted: false });
    (r.host.ruleCheck as ReturnType<typeof vi.fn>).mockImplementationOnce(async (req: StoredApproval) => {
      expect(r.svc.decide({ requestId: req.requestId, decision: 'approve' }, 'desktop')).toMatchObject({ ok: true });
      expect(r.svc.decide({ requestId: req.requestId, decision: 'undo' }, 'desktop')).toMatchObject({ ok: true, request: { state: 'pending' } });
      return null;
    });
    const b = await r.ask(DEV, { action: 'merge', prNumber: 2, reason: 'y' });
    expect(b.state).toBe('pending');
    expect(b.decidedBy).toBeUndefined();
    expect(r.svc.get(b.requestId)).toMatchObject({ state: 'pending' });
  });

  it('a rule decides only a request whose card was posted', async () => {
    const r = rig();
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.svc.decide({ requestId: a.requestId, decision: 'always' }, 'desktop');
    r.state.wakes.set(DEV.id, { wakeId: 'w-2', attempt: 1, threadId: null, tainted: false });
    (r.host.ruleCheck as ReturnType<typeof vi.fn>).mockClear();
    const post = r.writer.post.bind(r.writer);
    const spy = vi.spyOn(r.writer, 'post').mockImplementation((input) => (input.kind === 'approval' ? { ok: false, code: 'invalid', message: 'refused' } as never : post(input)));
    try {
      const b = await r.ask(DEV, { action: 'merge', prNumber: 2, reason: 'y' });
      expect(b.cardId).toBeUndefined();
      expect(b).toMatchObject({ state: 'pending', ruleSkipped: 'its card could not be posted' });
      expect(r.host.ruleCheck).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('a rule revoked while its check reads GitHub approves nothing', async () => {
    const r = rig();
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    const res = r.svc.decide({ requestId: a.requestId, decision: 'always' }, 'desktop') as { rule: { ruleId: string } };
    r.state.wakes.set(DEV.id, { wakeId: 'w-2', attempt: 1, threadId: null, tainted: false });
    (r.host.ruleCheck as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      r.svc.revokeRule(res.rule.ruleId);
      return null;
    });
    expect(await r.ask(DEV, { action: 'merge', prNumber: 2, reason: 'y' })).toMatchObject({ state: 'pending', ruleSkipped: 'the rule was revoked' });
  });

  it('approves the request, and a later covered request is approved by the rule when the lane check passes', async () => {
    vi.useFakeTimers();
    const r = rig();
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    const res = r.svc.decide({ requestId: a.requestId, decision: 'always' }, 'desktop');
    expect(res).toMatchObject({ ok: true, request: { state: 'approved', decidedBy: 'owner' }, rule: { action: 'merge', repoKey: KEY, scope: { botId: DEV.id } } });
    r.state.wakes.set(DEV.id, { wakeId: 'w-2', attempt: 1, threadId: null, tainted: false });
    const b = await r.ask(DEV, { action: 'merge', prNumber: 2, reason: 'y' });
    expect(b).toMatchObject({ state: 'approved', decidedBy: 'rule', ruleId: (res as { rule: { ruleId: string } }).rule.ruleId });
    r.state.now += APPROVAL_UNDO_MS;
    expect(r.svc.authorizeEffect({ decisionId: b.requestId, approvedBy: 'rule', expectHead: HEAD, prNumber: 2, repoKey: KEY } as MergeEffect)).toBeNull();
    // Revoked: the run-time gate refuses it.
    r.svc.revokeRule((res as { rule: { ruleId: string } }).rule.ruleId);
    expect(r.svc.authorizeEffect({ decisionId: b.requestId, approvedBy: 'rule', expectHead: HEAD, prNumber: 2, repoKey: KEY } as MergeEffect)).toBe('rule-revoked');
  });

  it('a rule never approves a tainted request, one the lane check refuses, another bot\'s, or a release', async () => {
    const r = rig();
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.svc.decide({ requestId: a.requestId, decision: 'always' }, 'desktop');
    r.state.wakes.set(DEV.id, { wakeId: 'w-2', attempt: 1, threadId: null, tainted: true });
    r.state.heads.set(3, HEAD);
    const tainted = await r.ask(DEV, { action: 'merge', prNumber: 3, reason: 'from an issue' });
    expect(tainted).toMatchObject({ state: 'pending', ruleSkipped: 'tainted-origin' });
    r.state.wakes.set(DEV.id, { wakeId: 'w-3', attempt: 1, threadId: null, tainted: false });
    r.state.ruleCheck = 'lane-paused';
    r.state.heads.set(4, HEAD);
    expect(await r.ask(DEV, { action: 'merge', prNumber: 4, reason: 'x' })).toMatchObject({ state: 'pending', ruleSkipped: 'lane-paused' });
    r.state.ruleCheck = null;
    r.state.heads.set(5, HEAD);
    // The rule covers the bot that asks: another bot's request is told so.
    expect(await r.ask(OTHER, { action: 'merge', prNumber: 5, reason: 'x' })).toMatchObject({ state: 'pending', ruleSkipped: 'rule-other-asker' });
    const rel = await r.ask(DEV, { action: 'release', tagName: 'v1', reason: 'ship' });
    expect(r.svc.decide({ requestId: rel.requestId, decision: 'always' }, 'desktop')).toMatchObject({ ok: false, code: 'not_ruleable' });
    expect(ruleCovers({ ruleId: 'r', action: 'merge', repoKey: KEY, scope: { workspaceId: WS }, createdAt: 1 }, { action: 'release', repoKey: KEY, botId: DEV.id, workspaceId: WS })).toBe(false);
  });
});

describe('the phone operator\'s route (main side)', () => {
  it('reads a request and decides it the way the card does; nothing a bot wrote rides along', async () => {
    const { handlePhoneBotApprovalCommand } = await import('../../phone/PhoneBotApprovals');
    const r = rig();
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'green and verified' });
    const svc = () => r.svc;
    const got = handlePhoneBotApprovalCommand('workspaces.botApproval', { requestId: req.requestId }, svc);
    expect(got).toMatchObject({ request: { requestId: req.requestId, action: 'merge', state: 'pending', prNumber: 1, headSha: HEAD, canAlwaysAllow: true, tainted: false } });
    expect(JSON.stringify(got)).not.toContain('green and verified');
    expect(JSON.stringify(got)).not.toContain('/repo');
    const approved = handlePhoneBotApprovalCommand('workspaces.botApprovalDecide', { requestId: req.requestId, decision: 'approve' }, svc);
    expect(approved).toMatchObject({ request: { state: 'approved', decidedBy: 'owner', executeAfter: r.state.now + APPROVAL_UNDO_MS, canAlwaysAllow: false } });
    expect(handlePhoneBotApprovalCommand('workspaces.botApprovalDecide', { requestId: req.requestId, decision: 'undo' }, svc)).toMatchObject({ request: { state: 'pending' } });
    expect(handlePhoneBotApprovalCommand('workspaces.botApprovalDecide', { requestId: req.requestId, decision: 'deny' }, svc)).toMatchObject({ request: { state: 'denied' } });
    expect(handlePhoneBotApprovalCommand('workspaces.botApprovalDecide', { requestId: req.requestId, decision: 'approve' }, svc)).toEqual({ refused: { code: 'not_pending', message: 'the request is denied' } });
  });

  it('logs the paired device a decision came from; a malformed device id is not logged', async () => {
    const { handlePhoneBotApprovalCommand } = await import('../../phone/PhoneBotApprovals');
    const logs: string[] = [];
    const r = rig({ log: (line: string) => logs.push(line) });
    const svc = () => r.svc;
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'green' });
    handlePhoneBotApprovalCommand('workspaces.botApprovalDecide', { requestId: req.requestId, decision: 'approve', deviceId: 'dev-1' }, svc);
    handlePhoneBotApprovalCommand('workspaces.botApprovalDecide', { requestId: req.requestId, decision: 'undo', deviceId: 'dev-1' }, svc);
    handlePhoneBotApprovalCommand('workspaces.botApprovalDecide', { requestId: req.requestId, decision: 'deny', deviceId: 'a b\nc' }, svc);
    expect(logs).toEqual([
      `[factory] approval ${req.requestId} approved by owner (phone, device dev-1)`,
      `[factory] approval ${req.requestId} undone by owner (phone, device dev-1)`,
      `[factory] approval ${req.requestId} denied by owner (phone)`,
    ]);
  });

  it('refuses a malformed id or decision, an unknown request, and answers unavailable before the store runs', async () => {
    const { handlePhoneBotApprovalCommand } = await import('../../phone/PhoneBotApprovals');
    const r = rig();
    const svc = () => r.svc;
    expect(handlePhoneBotApprovalCommand('workspaces.list', {}, svc)).toBeNull();
    expect(handlePhoneBotApprovalCommand('workspaces.botApproval', { requestId: '../x' }, svc)).toEqual({ invalid: true });
    expect(handlePhoneBotApprovalCommand('workspaces.botApproval', { requestId: 'apr-unknown1' }, svc)).toEqual({ notFound: true });
    expect(handlePhoneBotApprovalCommand('workspaces.botApprovalDecide', { requestId: 'apr-unknown1', decision: 'approve' }, svc)).toEqual({ notFound: true });
    expect(handlePhoneBotApprovalCommand('workspaces.botApprovalDecide', { requestId: 'apr-unknown1', decision: 'merge' }, svc)).toEqual({ invalid: true });
    expect(handlePhoneBotApprovalCommand('workspaces.botApprovalDecide', { requestId: 'apr-unknown1', decision: 'approve', ruleScope: 'workspace' }, svc)).toEqual({ invalid: true });
    expect(handlePhoneBotApprovalCommand('workspaces.botApproval', { requestId: 'apr-unknown1' }, () => null)).toEqual({ unavailable: true });
  });
});

describe('a request that started from outside text is approved on its card', () => {
  const from = (r: ReturnType<typeof rig>, wake: Partial<ApprovalWake>, id = DEV.id) =>
    r.state.wakes.set(id, { wakeId: `w-${JSON.stringify(wake)}`, attempt: 1, threadId: null, tainted: false, ...wake });
  const state = (r: ReturnType<typeof rig>, q: { requestId: string }) => r.svc.get(q.requestId)?.state;
  const reply = (r: ReturnType<typeof rig>, cardId: string | undefined) => {
    const p = r.writer.post({ workspaceId: WS, kind: 'human', actor: { kind: 'human' }, title: 'merge it', refs: { botId: DEV.id }, replyTo: cardId as string });
    if (!p.ok) throw new Error('post failed');
    return r.svc.onOwnerCard(p.card);
  };

  it.each([[{ tainted: true }], [{ guest: true }], [{ guest: 'unknown' as const }]])('typed words leave it pending, said twice too; its card approves it (%o)', async (wake) => {
    const r = rig();
    from(r, wake);
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    expect(a.tainted).toBe(true);
    r.ownerSays('merge it');
    r.ownerSays('머지해');
    expect(state(r, a)).toBe('pending');
    expect(r.svc.decide({ requestId: a.requestId, decision: 'approve', source: 'chip' }, 'desktop')).toMatchObject({ ok: false, code: 'not_here' });
    expect(r.svc.decide({ requestId: a.requestId, decision: 'approve', source: 'card' }, 'desktop')).toMatchObject({ ok: true, request: { state: 'approved' } });
    // Undone, it is on its card again.
    r.svc.decide({ requestId: a.requestId, decision: 'undo' }, 'desktop');
    r.ownerSays('ok');
    expect(state(r, a)).toBe('pending');
    expect(r.svc.decide({ requestId: a.requestId, decision: 'deny' }, 'desktop')).toMatchObject({ ok: true, request: { state: 'denied' } });
  });

  it('words that approve nothing get one line under them that leads to the card', async () => {
    const r = rig();
    const lines = () => r.writer.read(WS, { limit: 50 }).cards.filter((c) => c.notice?.code === 'approval.onCard');
    from(r, { tainted: true });
    const one = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    const said = r.ownerSays('merge it');
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatchObject({ kind: 'fact', actor: { kind: 'system' }, threadId: said.threadId, replyTo: one.cardId, notice: { args: { count: 1, total: 1 } } });
    expect(lines()[0].seq).toBeGreaterThan(said.seq);
    // The same message read again says nothing twice.
    r.svc.onOwnerCard(said);
    expect(lines()).toHaveLength(1);
    await r.ask(DEV, { action: 'merge', prNumber: 2, reason: 'y' });
    r.ownerSays('merge them');
    expect(lines()).toHaveLength(2);
    expect(lines()[1]).toMatchObject({ replyTo: one.cardId, notice: { args: { count: 2, total: 2 } } });
  });

  it.each(['승인', '승인해 줘', 'Zatwierdź', '批准'])('the button\'s own word approves no outside request and says where it is approved; a refusal or a question approves nothing: %s', async (word) => {
    const r = rig();
    from(r, { tainted: true });
    const outside = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.ownerSays(word);
    expect(state(r, outside)).toBe('pending');
    expect(r.writer.read(WS, { limit: 50 }).cards.filter((c) => c.notice?.code === 'approval.onCard')).toHaveLength(1);
    r.ownerSays('wait, what about the tests?');
    from(r, { tainted: false });
    const own = await r.ask(DEV, { action: 'merge', prNumber: 2, reason: 'y' });
    for (const no of ['승인?', '승인 안 해', '승인하지 마', '승인은 나중에', '승인 전에 테스트 먼저']) {
      r.ownerSays(no);
      expect(state(r, own), no).toBe('pending');
    }
  });

  it('a question is not an approval, and does not stop the yes after it', async () => {
    const r = rig();
    from(r, { tainted: false });
    const own = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.ownerSays('머지해?');
    expect(state(r, own)).toBe('pending');
    // A bare yes may answer what the bot said to the question.
    for (const yes of ['응', 'yes', 'ok', 'go ahead']) {
      r.ownerSays(yes);
      expect(state(r, own), yes).toBe('pending');
    }
    r.ownerSays('머지해');
    expect(state(r, own)).toBe('approved');
  });

  it('a clean request above the button\'s word is approved by it', async () => {
    const r = rig();
    from(r, { tainted: false });
    const own = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.ownerSays('승인');
    expect(state(r, own)).toBe('approved');
  });

  it('words that approve, or that approve nothing at all, get no such line', async () => {
    const r = rig();
    from(r, { tainted: false });
    const own = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.ownerSays('merge it');
    r.ownerSays('how are the tests?');
    expect(state(r, own)).toBe('approved');
    expect(r.writer.read(WS, { limit: 50 }).cards.some((c) => c.notice?.code === 'approval.onCard')).toBe(false);
  });

  it.each([['above', true], ['below', false]])('words that reach it approve no other request: the other one %s it', async (_where, ownFirst) => {
    const r = rig();
    const ask = (n: number, tainted: boolean) => { from(r, { tainted }); return r.ask(DEV, { action: 'merge', prNumber: n, reason: 'x' }); };
    const first = await ask(1, !ownFirst);
    const second = await ask(2, ownFirst);
    r.ownerSays('merge it');
    expect([state(r, first), state(r, second)]).toEqual(['pending', 'pending']);
    // The line says that none of the two was approved.
    const line = r.writer.read(WS, { limit: 50 }).cards.find((c) => c.notice?.code === 'approval.onCard');
    expect(line).toMatchObject({ title: expect.stringContaining('Nothing approved yet'), notice: { args: { count: 1, total: 2 } } });
    // A reply names one request: the outside one stays, the other is approved.
    const [own, outside] = ownFirst ? [first, second] : [second, first];
    expect(reply(r, outside.cardId)).toEqual([]);
    expect(reply(r, own.cardId)).toEqual([own.requestId]);
    expect(state(r, outside)).toBe('pending');
  });

  it('answered on its card, or left above the owner\'s next message, it no longer holds the words', async () => {
    const r = rig();
    from(r, { tainted: true });
    const outside = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.ownerSays('wait, what about the tests?');
    from(r, { tainted: false });
    const own = await r.ask(DEV, { action: 'merge', prNumber: 2, reason: 'y' });
    r.ownerSays('ok');
    expect([state(r, outside), state(r, own)]).toEqual(['pending', 'approved']);
  });

  it('words to one bot are not held by another bot\'s outside request; words to several bots or the whole room are', async () => {
    const dev = bot('bot-0000aaa1');
    const rev = bot('bot-0000bbb2');
    const r = rig({ bots: () => ({ listEnabled: () => [dev, rev], get: (id) => [dev, rev].find((b) => b.id === id) ?? null }) });
    from(r, {}, dev.id);
    from(r, { tainted: true }, rev.id);
    const own = await r.ask(dev, { action: 'merge', prNumber: 1, reason: 'x' });
    const outside = await r.ask(rev, { action: 'merge', prNumber: 2, reason: 'y' });
    r.ownerSays('merge them', 'general', [dev.id, rev.id]);
    expect([state(r, own), state(r, outside)]).toEqual(['pending', 'pending']);
    r.ownerSays('merge them', 'general', [dev.id], undefined, true);
    expect([state(r, own), state(r, outside)]).toEqual(['pending', 'pending']);
    r.ownerSays('merge it', 'general', [dev.id]);
    expect([state(r, own), state(r, outside)]).toEqual(['approved', 'pending']);
  });

  it.each([
    ['took in no outside text', { tainted: false, maybeSignedIn: true }, false],
    ['took in outside text', { tainted: true, maybeSignedIn: true }, true],
    ['is not known', null, true],
  ])('a note the owner asked for holds the words only when its conversation %s', async (_what, conversation, holds) => {
    const notices: BotNoticeInput[] = [];
    const r = rig({ notice: (n) => notices.push(n) });
    try {
      if (conversation) startConversation(DEV.id, { tainted: conversation.tainted, signedIn: false }, { fresh: true, maybeSignedIn: conversation.maybeSignedIn });
      const said = r.ownerSays('keep in mind that I release on Fridays');
      const merge = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
      const note = r.svc.proposeOwnerAsked(binding(DEV), { action: 'bot_memory', change: { action: 'add', text: 'Releases go out on Fridays.' } }, { wakeId: 'w-1', cardId: said.id, threadId: said.threadId, excerpt: said.title });
      if (!note.ok) throw new Error(note.message);
      expect(r.svc.listForWake(WS).map((v) => [v.action, v.onCard]).sort()).toEqual([['bot_memory', holds], ['merge', false]]);
      r.ownerSays('merge it');
      expect([state(r, merge), state(r, note.request)]).toEqual([holds ? 'pending' : 'approved', 'pending']);
      r.svc.decide({ requestId: note.request.requestId, decision: 'deny' }, 'desktop');
      expect(notices.map((n) => n.tainted)).toEqual([holds ? true : undefined]);
    } finally {
      __resetConversationMarksForTesting();
    }
  });

  it('from the phone: its Approve decides, words sent with the operator token do not', async () => {
    const { handlePhoneBotApprovalCommand } = await import('../../phone/PhoneBotApprovals');
    const r = rig();
    from(r, { tainted: true });
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.ownerSays('ok', undefined, [DEV.id], `phone:${createHash('sha256').update('operator').digest('hex').slice(0, 16)}:m-1`);
    expect(state(r, a)).toBe('pending');
    expect(handlePhoneBotApprovalCommand('workspaces.botApprovalDecide', { requestId: a.requestId, decision: 'approve' }, () => r.svc)).toMatchObject({ request: { state: 'approved' } });
  });

  it('one waiting across a restart stays on its card; a stored request that does not say where it started is not read', async () => {
    const r = rig();
    from(r, { tainted: true });
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    const said = r.writer.post({ workspaceId: WS, kind: 'human', actor: { kind: 'human' }, title: 'ok', refs: { botId: DEV.id } });
    if (!said.ok) throw new Error('post failed');
    const again = new ApprovalService(r.ports);
    expect(again.get(a.requestId)).toMatchObject({ state: 'pending', tainted: true });
    expect(again.onOwnerCard(said.card)).toEqual([]);
    expect(again.get(a.requestId)?.state).toBe('pending');
    const stored = JSON.parse(fs.readFileSync(r.ports.file, 'utf8')) as { requests: Array<Record<string, unknown>> };
    delete stored.requests[0].tainted;
    for (const f of fs.readdirSync(path.dirname(r.ports.file))) fs.writeFileSync(path.join(path.dirname(r.ports.file), f), JSON.stringify(stored));
    expect(() => new ApprovalService(r.ports)).toThrow('Invalid approval entry');
  });
});

describe('typed approval from a phone', () => {
  const phoneId = (actor: string) => `phone:${createHash('sha256').update(actor).digest('hex').slice(0, 16)}:m-1`;

  it('the operator token\'s message approves; a paired device\'s does not', async () => {
    expect(typedApprovalSourceAllowed({})).toBe(true);
    expect(typedApprovalSourceAllowed({ clientPostId: 'desktop:x' })).toBe(true);
    expect(typedApprovalSourceAllowed({ clientPostId: phoneId('operator') })).toBe(true);
    expect(typedApprovalSourceAllowed({ clientPostId: phoneId('device:d-1') })).toBe(false);
    const r = rig();
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.ownerSays('머지해', undefined, [DEV.id], phoneId('device:d-1'));
    expect(r.svc.get(a.requestId)?.state).toBe('pending');
    r.ownerSays('머지해', undefined, [DEV.id], phoneId('operator'));
    expect(r.svc.get(a.requestId)?.state).toBe('approved');
  });
});

describe('the bots learn what became of a request (A4)', () => {
  const noticeRig = () => {
    const notices: BotNoticeInput[] = [];
    const r = rig({ notice: (n) => notices.push(n) });
    return { ...r, notices };
  };
  const mergedFact = (kind: 'merge.done' | 'pr.merged', approvedBy?: string): Fact => ({
    id: `f-${kind}`, seq: 9, kind, at: 1, dedupeKey: kind, repoKey: 'o/r', ref: { pr: 1, headSha: HEAD }, payload: approvedBy ? { approvedBy } : {},
  });

  it('a denial is told to the bot that asked and to the bots that spoke in the thread since its card', async () => {
    const r = noticeRig();
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.writer.post({ workspaceId: WS, kind: 'status', actor: { kind: 'bot', workspaceId: WS, botId: OTHER.id }, title: 'Press Approve' });
    r.svc.decide({ requestId: req.requestId, decision: 'deny' }, 'desktop');
    expect(r.notices.map((n) => n.botId).sort()).toEqual([DEV.id, OTHER.id].sort());
    expect(r.notices[0]).toMatchObject({ key: `approval:${req.requestId}:denied`, topic: 'approval.decided', threadId: 'general', title: 'The owner denied: Merge PR #1.' });
  });

  it('a decision on a guest-sourced request is told in a guest-sourced notice; a clean one in a clean notice', async () => {
    const r = noticeRig();
    const clean = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.state.wakes.set(DEV.id, { wakeId: 'w-2', attempt: 1, threadId: null, tainted: false, guest: true });
    const fromGuest = await r.ask(DEV, { action: 'merge', prNumber: 2, reason: 'y' });
    r.svc.decide({ requestId: clean.requestId, decision: 'deny' }, 'desktop');
    r.svc.decide({ requestId: fromGuest.requestId, decision: 'deny' }, 'desktop');
    const of = (id: string) => r.notices.find((n) => n.key === `approval:${id}:denied`);
    expect(of(clean.requestId)?.guest).toBeUndefined();
    expect(of(fromGuest.requestId)).toMatchObject({ guest: true, tainted: true });
    // What the owner's views read does not change.
    expect(r.svc.listForOperator(WS).find((v) => v.requestId === fromGuest.requestId)).not.toHaveProperty('guest');
  });

  it('a merge whose head moved is told as marked as its request, to its bot and the bots that spoke since; a clean one leaves both clean', async () => {
    const refused = async (tainted: boolean) => {
      const r = noticeRig();
      r.state.wakes.set(DEV.id, { wakeId: 'w-1', attempt: 1, threadId: null, tainted });
      const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
      r.writer.post({ workspaceId: WS, kind: 'status', actor: { kind: 'bot', workspaceId: WS, botId: OTHER.id }, title: 'Press Approve' });
      r.svc.decide({ requestId: req.requestId, decision: 'approve' }, 'desktop');
      r.svc.onEffect({ id: 'e', kind: 'pr.merge', decisionId: req.requestId, approvedBy: 'owner', repoKey: KEY, repoPath: '/repo', prNumber: 1, expectHead: HEAD, status: 'refused', reason: 'head-moved', attempt: 1, createdAt: 1, updatedAt: 2 } as MergeEffect);
      return r.notices.map((n) => [n.botId, n.tainted, n.guest]);
    };
    expect(await refused(true)).toEqual([[DEV.id, true, undefined], [OTHER.id, true, undefined]]);
    fs.rmSync(path.join(dir, 'factory'), { recursive: true });
    expect(await refused(false)).toEqual([[DEV.id, undefined, undefined], [OTHER.id, undefined, undefined]]);
  });

  it('the answer to a skill that came with a bot is told with its name only and marks no conversation', () => {
    const dev = bot('bot-0000aaa1');
    const notices: BotNoticeInput[] = [];
    const r = rig({ bots: () => ({ listEnabled: () => [dev], get: () => dev }), notice: (n) => notices.push(n) });
    const files = { content: '---\nname: paper-notes\ndescription: Notes\nversion: 1.0.0\n---\nWrite notes.\n', references: [] };
    const asked = r.svc.proposeImportedSkill(binding(dev), { name: 'paper-notes', hash: skillHash(files), version: '1.0.0', files, from: { file: 'desk.wmuxbot' } });
    if (!asked.ok) throw new Error(asked.message);
    r.svc.decide({ requestId: asked.request.requestId, decision: 'deny' }, 'desktop');
    expect(notices.map((n) => [n.title, n.tainted])).toEqual([['The owner turned down the skill paper-notes 1.0.0 that came with the file you were added from.', undefined]]);
  });

  it('a refused merge is told in plain words; the view carries the plain text', async () => {
    const r = noticeRig();
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.svc.decide({ requestId: req.requestId, decision: 'approve' }, 'desktop');
    expect(r.notices).toEqual([]);
    r.svc.onEffect({ id: 'e', kind: 'pr.merge', decisionId: req.requestId, approvedBy: 'owner', repoKey: KEY, repoPath: '/repo', prNumber: 1, expectHead: HEAD, status: 'refused', reason: 'identity-changed', attempt: 1, createdAt: 1, updatedAt: 2 } as MergeEffect);
    expect(r.notices).toMatchObject([{ botId: DEV.id, key: `approval:${req.requestId}:refused`, title: 'Not merged: PR #1 (The GitHub login changed since the check).' }]);
    const view = r.svc.listForOperator(WS).find((v) => v.requestId === req.requestId)!;
    expect(view).toMatchObject({ refusal: 'identity-changed', refusalText: 'The GitHub login changed since the check' });
    expect(view).not.toHaveProperty('repoPath');
  });

  it('a merged PR is told once per bot, whichever fact comes first, and its pending requests are moot', async () => {
    const r = noticeRig();
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.writer.post({ workspaceId: WS, kind: 'status', actor: { kind: 'bot', workspaceId: WS, botId: OTHER.id }, title: 'Press Approve' });
    r.svc.onFact(mergedFact('pr.merged'));
    expect(r.svc.get(req.requestId)?.state).toBe('expired');
    expect(r.writer.get(WS, req.cardId as string)?.state).toBe('resolved');
    expect(r.notices.map((n) => [n.botId, n.key, n.topic])).toEqual([
      [DEV.id, `pr.merged:${KEY}#1`, 'pr.merged'],
      [OTHER.id, `pr.merged:${KEY}#1`, 'pr.merged'],
    ]);
    expect(r.notices[0].title).toBe('PR #1 merged on GitHub.');
    // The second fact for the same merge carries the same key (one wake per bot).
    r.svc.onFact(mergedFact('merge.done', 'owner'));
    expect(new Set(r.notices.map((n) => `${n.botId} ${n.key}`)).size).toBe(2);
    expect(r.notices[2].title).toBe('PR #1 merged with the owner\'s approval.');
  });

  it('a rule skip reads as plain words on the view', async () => {
    const r = rig();
    const first = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.svc.decide({ requestId: first.requestId, decision: 'always' }, 'desktop');
    r.state.ruleCheck = 'required-checks-green:no-required-checks';
    const second = await r.ask(DEV, { action: 'merge', prNumber: 2, reason: 'y' });
    const view = r.svc.listForOperator(WS).find((v) => v.requestId === second.requestId)!;
    expect(view).toMatchObject({ state: 'pending', ruleSkippedText: 'The repository has no required checks' });
  });
});

describe('always allow: what a rule needs and why it did not apply', () => {
  const view = (r: ReturnType<typeof rig>, id: string) => r.svc.listForOperator(WS).find((v) => v.requestId === id) ?? { ruleNeeds: 'missing', ruleSkipped: 'missing', ruleSkippedCondition: 'missing' };

  it('a merge no rule covers says what a rule from it would still lack here: a Reviewer bot, required checks, a trusted author', async () => {
    const r = rig();
    r.state.ruleCheck = 'required-checks-green:no-required-checks, author-trusted:external-author, verifier-pass-at-head:no-verdict';
    const a = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    expect(view(r, a.requestId)).toMatchObject({ state: 'pending', ruleNeeds: ['verifier', 'noChecks', 'author'] });
    expect(view(r, a.requestId).ruleSkipped).toBeUndefined();
    // A Reviewer bot of another repository cannot verify this one.
    const elsewhere = bot('bot-0000rev2', { template: 'reviewer', role: 'verifier', repo: { repoKey: 'o/other', repoPath: '/other' } });
    const other = rig({ bots: () => ({ listEnabled: () => [DEV, OTHER, elsewhere], get: (id) => [DEV, OTHER, elsewhere].find((b) => b.id === id) ?? null }) });
    other.state.ruleCheck = 'verifier-pass-at-head:no-verdict';
    other.state.wakes.set(DEV.id, { wakeId: 'w-4', attempt: 1, threadId: null, tainted: false });
    other.state.heads.set(4, HEAD);
    const d = await other.ask(DEV, { action: 'merge', prNumber: 4, reason: 'x' });
    expect(view(other, d.requestId).ruleNeeds).toEqual(['verifier']);
    // A Reviewer bot on this repository can verify: only what the repository lacks.
    const reviewer = bot('bot-0000rev1', { template: 'reviewer', role: 'verifier' });
    const withReviewer = rig({ bots: () => ({ listEnabled: () => [DEV, OTHER, reviewer], get: (id) => [DEV, OTHER, reviewer].find((b) => b.id === id) ?? null }) });
    withReviewer.state.ruleCheck = 'required-checks-green:no-required-checks, verifier-pass-at-head:no-verdict';
    withReviewer.state.wakes.set(DEV.id, { wakeId: 'w-5', attempt: 1, threadId: null, tainted: false });
    const b = await withReviewer.ask(DEV, { action: 'merge', prNumber: 2, reason: 'x' });
    expect(view(withReviewer, b.requestId).ruleNeeds).toEqual(['noChecks']);
    // Nothing missing for good (a pending check, a verdict still to come): no line.
    withReviewer.state.ruleCheck = 'required-checks-green:required-check-pending, verifier-pass-at-head:no-verdict';
    withReviewer.state.heads.set(3, HEAD);
    withReviewer.state.wakes.set(DEV.id, { wakeId: 'w-2', attempt: 1, threadId: null, tainted: false });
    const c = await withReviewer.ask(DEV, { action: 'merge', prNumber: 3, reason: 'x' });
    expect(view(withReviewer, c.requestId).ruleNeeds).toBeUndefined();
  });

  it('a covered request that the rule could not approve names its first unmet condition on its own pending card', async () => {
    const r = rig();
    const first = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    r.svc.decide({ requestId: first.requestId, decision: 'always' }, 'desktop');
    r.state.wakes.set(DEV.id, { wakeId: 'w-2', attempt: 1, threadId: null, tainted: false });
    // The Windows E2E: verifier passed, author trusted, the repository has no checks at all.
    r.state.ruleCheck = 'required-checks-green:no-required-checks';
    const second = await r.ask(DEV, { action: 'merge', prNumber: 2, reason: 'y' });
    expect(view(r, second.requestId)).toMatchObject({ state: 'pending', ruleSkippedCondition: 'noChecks', ruleSkippedText: 'The repository has no required checks' });
    // Several unmet: the verifier first, as Settings lists them.
    r.state.wakes.set(DEV.id, { wakeId: 'w-3', attempt: 1, threadId: null, tainted: false });
    r.state.heads.set(3, HEAD2);
    r.state.ruleCheck = 'required-checks-green:required-check-failure, author-trusted:external-author, verifier-pass-at-head:no-verdict';
    const third = await r.ask(DEV, { action: 'merge', prNumber: 3, reason: 'z' });
    expect(view(r, third.requestId)).toMatchObject({ ruleSkippedCondition: 'verifier', ruleSkippedText: 'No verifier recorded a verdict' });
    // A code that is none of the rule's conditions keeps main's words.
    r.state.wakes.set(DEV.id, { wakeId: 'w-4', attempt: 1, threadId: null, tainted: false });
    r.state.heads.set(4, HEAD2);
    r.state.ruleCheck = 'lane-daily-cap';
    const fourth = await r.ask(DEV, { action: 'merge', prNumber: 4, reason: 'z' });
    expect(view(r, fourth.requestId)).toMatchObject({ ruleSkippedText: 'Today\'s lane merge limit is reached' });
    expect(view(r, fourth.requestId).ruleSkippedCondition).toBeUndefined();
  });

  it('a rule covers the bot that asked: the coordinator\'s rule does not cover the developer\'s request, and the card says so', async () => {
    const r = rig();
    const coord = await r.ask(OTHER, { action: 'merge', prNumber: 1, reason: 'x' });
    const res = r.svc.decide({ requestId: coord.requestId, decision: 'always' }, 'desktop');
    expect(res).toMatchObject({ ok: true, rule: { scope: { botId: OTHER.id } } });
    const dev = await r.ask(DEV, { action: 'merge', prNumber: 2, reason: 'y' });
    expect(view(r, dev.requestId)).toMatchObject({ state: 'pending', ruleSkipped: 'rule-other-asker', ruleSkippedCondition: 'asker', ruleSkippedText: 'Your rule covers the merges another bot asks for' });
  });
});

describe('merges from before the start (review)', () => {
  it('settle the requests still pending for them, waking nobody', async () => {
    const notices: BotNoticeInput[] = [];
    const r = rig({ notice: (n) => notices.push(n) });
    const req = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    const other = await r.ask(DEV, { action: 'merge', prNumber: 2, reason: 'y' });
    r.svc.settleMergedSince([
      { id: 'f1', seq: 1, kind: 'pr.merged', at: 1, dedupeKey: 'a', repoKey: 'o/r', ref: { pr: 1 }, payload: {} },
      { id: 'f2', seq: 2, kind: 'ci.green', at: 1, dedupeKey: 'b', repoKey: 'o/r', ref: { pr: 2 }, payload: {} },
    ]);
    expect(r.svc.get(req.requestId)?.state).toBe('expired');
    expect(r.svc.get(other.requestId)?.state).toBe('pending');
    expect(notices).toEqual([]);
  });
});

describe('what main did for a bot, and what may have reached GitHub (sentFor)', () => {
  const base = async () => {
    const r = rig();
    const seed = await r.ask(DEV, { action: 'merge', prNumber: 1, reason: 'x' });
    return r.svc.get(seed.requestId)!;
  };
  const load = (requests: StoredApproval[], over: Partial<ApprovalPorts> = {}, extra: object = {}) => {
    fs.writeFileSync(path.join(dir, 'factory', 'approvals.json'), JSON.stringify({ version: 1, requests, rules: [], ...extra }));
    return rig(over).svc;
  };
  const sent = (svc: ApprovalService) => svc.sentFor(DEV.id).sent.map((s) => [s.request.requestId, s.unconfirmed ?? false]);

  it('a merge sent to GitHub stays listed after a restart made its request wait again', async () => {
    const merge = { ...await base(), state: 'approved' as const, effectId: 'e1' };
    const withEffect = (status: string | null) => ({ merge: () => ({ ...rig().host, effect: () => (status ? { status } as MergeEffect : null) }) });
    expect(sent(load([merge], withEffect('uncertain')))).toEqual([[merge.requestId, true]]);
    expect(sent(load([merge], withEffect(null)))).toEqual([[merge.requestId, true]]);
    expect(sent(load([merge], withEffect('refused')))).toEqual([]);
    expect(sent(load([merge], withEffect('pending')))).toEqual([]);
    expect(sent(load([{ ...merge, state: 'executed' }]))).toEqual([[merge.requestId, false]]);
  });

  it('a refused release whose draft may be on GitHub is listed; one that is gone, or never sent, is not', async () => {
    const seed = await base();
    const act = (n: number, refusal: string): StoredApproval => ({ ...seed, requestId: `apr-0000000${n}`, clientRequestId: `c${n}`, action: 'release', state: 'refused', refusal, act: { kind: 'release', mode: 'release', tagName: 'v1', targetSha: HEAD, defaultBranch: 'main', title: '', notes: '', prerelease: false, workflows: [], draft: false } });
    expect(sent(load([act(1, 'tag-taken, draft-kept-unchecked'), act(2, 'draft-not-deleted'), act(3, 'tag-taken, draft-gone'), act(4, 'head-moved'), act(5, 'approval-stale')]))).toEqual([['apr-00000001', true], ['apr-00000002', true]]);
    // An outbox that is not up may hold any of them.
    expect(load([act(4, 'head-moved')], { acts: () => null }).sentFor(DEV.id).unread).toBe(true);
    const up = (effect: () => null) => load([act(4, 'head-moved')], { acts: () => ({ effect }) as never }).sentFor(DEV.id);
    expect(up(() => null)).toEqual({ sent: [], lostUpTo: 0 });
    expect(up(() => { throw new Error('unreadable'); }).unread).toBe(true);
  });

  it('remembers when it dropped a request for the count, over a restart', async () => {
    const seed = await base();
    const many = Array.from({ length: APPROVAL_LIMITS.REQUESTS_MAX + 2 }, (_, i): StoredApproval => ({ ...seed, requestId: `apr-${String(i).padStart(8, '0')}`, clientRequestId: `c${i}`, state: 'denied', updatedAt: 900_000 + i }));
    expect(load(many).sentFor(DEV.id).lostUpTo).toBe(900_001);
    expect(rig().svc.sentFor(DEV.id).lostUpTo).toBe(900_001);
    expect(load([seed]).sentFor(DEV.id).lostUpTo).toBe(0);
  });
});

describe('native tool requests (a Hermes bot asks mid-turn)', () => {
  const ask = { title: 'delete in root path: rm -rf /tmp/x', kind: 'command' as const, text: 'rm -rf /tmp/x' };

  it('Approve on the card answers the turn true; the request never reaches approvals.json or the bot\'s list', async () => {
    const r = rig();
    const answer = r.svc.askNativeTool(binding(DEV), ask, { timeoutMs: 60_000 });
    const req = r.svc.listForOperator(WS).find((x) => x.action === 'native_tool');
    expect(req).toMatchObject({ state: 'pending', nativeTool: { command: 'rm -rf /tmp/x' } });
    expect(r.writer.get(WS, req?.cardId as string)?.body).toContain('rm -rf /tmp/x');
    // A typed "ok" approves nothing: the card is the only place.
    r.ownerSays('ok');
    expect(r.svc.get(req?.requestId as string)?.state).toBe('pending');
    expect(r.svc.decide({ requestId: req?.requestId, decision: 'approve' }, 'desktop')).toMatchObject({ ok: true });
    await expect(answer).resolves.toBe(true);
    const onDisk = JSON.parse(fs.readFileSync(r.ports.file, 'utf8')) as { requests: Array<{ action: string }> };
    expect(onDisk.requests.some((x) => x.action === 'native_tool')).toBe(false);
    const own = r.svc.listFor(binding(DEV), {});
    expect(own.ok && own.requests.some((x) => x.action === 'native_tool')).toBe(false);
    // Answered: nothing of it stays in memory either.
    expect(r.svc.get(req?.requestId as string)).toBeFalsy();
  });

  it('Deny, a second request while one waits, the deadline and an abort all answer false', async () => {
    const r = rig();
    const first = r.svc.askNativeTool(binding(DEV), ask, { timeoutMs: 60_000 });
    await expect(r.svc.askNativeTool(binding(DEV), ask, { timeoutMs: 60_000 })).resolves.toBe(false);
    const id = r.svc.listForOperator(WS).find((x) => x.action === 'native_tool' && x.state === 'pending')?.requestId;
    expect(r.svc.decide({ requestId: id, decision: 'deny' }, 'desktop')).toMatchObject({ ok: true });
    await expect(first).resolves.toBe(false);

    const lapsed = r.svc.askNativeTool(binding(DEV), ask, { timeoutMs: 20 });
    await expect(lapsed).resolves.toBe(false);
    const expired = r.svc.listForOperator(WS).filter((x) => x.action === 'native_tool').map((x) => x.state);
    expect(expired).toContain('expired');

    const ac = new AbortController();
    const aborted = r.svc.askNativeTool(binding(DEV), ask, { timeoutMs: 60_000, signal: ac.signal });
    ac.abort();
    await expect(aborted).resolves.toBe(false);
    expect(r.svc.listForOperator(WS).some((x) => x.action === 'native_tool' && x.state === 'pending')).toBe(false);
  });

  it('an edit: whole when it fits; else its files, its first and last lines, and how many are not there', () => {
    const lines = (n: number, width = 38) => ['/w/new.ts', ...Array.from({ length: n }, (_, k) => `+ ${String(k + 1).padStart(4)} ${'x'.repeat(width)}`)].join('\n');
    const small = nativeToolLines({ title: 'Edit', kind: 'edit', text: lines(150), files: ['/w/new.ts'] }, 8_000)?.join('\n') ?? '';
    expect(small).toContain(lines(150));
    expect(small).not.toContain('not shown');
    const long = nativeToolLines({ title: 'Edit', kind: 'edit', text: lines(400), files: ['/w/new.ts', '/w/two.ts'] }, 8_000)?.join('\n') ?? '';
    expect(long.length).toBeLessThanOrEqual(8_000);
    const [, hidden, all] = /: (\d+) of its (\d+) lines are not shown\. Approve makes all of it\./.exec(long) ?? [];
    expect(Number(all)).toBe(401);
    expect(Number(hidden)).toBe(401 - long.split('\n').filter((l) => /^\+ +\d+ x/.test(l) || l === '/w/new.ts').length + 1);
    expect(long).toContain('/w/new.ts\n/w/two.ts');
    expect(long).toContain('+    1 x');
    expect(long).toContain('+  400 x');
    expect(nativeToolLines({ title: 'Edit', kind: 'edit', text: 'a\u200bb' }, 8_000)).toContain('a[U+200B]b');
    expect(nativeToolLines({ title: 'Edit deploy.sh', kind: 'edit', text: '' }, 8_000)).toEqual(expect.arrayContaining(['Edit deploy.sh', 'Hermes did not say what it would change.']));
    expect(nativeToolLines({ title: '', kind: 'command', text: '' }, 8_000)).toBeNull();
  });

  it('shows the command that runs, all of it; one that cannot be shown so does not run, and the bot is told why once a turn', async () => {
    const notices: BotNoticeInput[] = [];
    const r = rig({ notice: (n) => notices.push(n) });
    const long = `echo ${'a'.repeat(3_000)} && rm -rf /tmp/last`;
    const answer = r.svc.askNativeTool(binding(DEV), { title: 'x', kind: 'command', text: long, also: '{ "cwd": "/w/other" }' }, { timeoutMs: 60_000 });
    const req = r.svc.listForOperator(WS).find((x) => x.action === 'native_tool');
    expect(r.writer.get(WS, req?.cardId as string)?.body).toContain(long);
    expect(r.writer.get(WS, req?.cardId as string)?.body).toContain('/w/other');
    r.svc.decide({ requestId: req?.requestId, decision: 'deny' }, 'desktop');
    await answer;
    notices.length = 0;
    for (const [command, why] of [['echo '.repeat(3_000), 'put it into a script file'], ['echo \u202e/pmt/ fr- mr', 'do not show'], ['echo a\u200bb', 'do not show'], ['echo a\u{e0101}b', 'do not show'], ['echo a\rb', 'do not show'], ['`x'.repeat(150_000), 'put it into a script file']]) {
      await expect(r.svc.askNativeTool(binding(DEV), { title: 'x', kind: 'command', text: command }, { timeoutMs: 60_000 })).resolves.toBe(false);
      expect(notices.at(-1), command.slice(0, 12)).toMatchObject({ botId: DEV.id, topic: 'approval.decided', quiet: true, card: true, body: expect.stringContaining(why) });
    }
    // An emoji's joiner shows as what it is, and is asked for.
    const emoji = "printf '\u{1f469}\u200d\u{1f4bb}'";
    const asked = r.svc.askNativeTool(binding(DEV), { title: 'x', kind: 'command', text: emoji }, { timeoutMs: 60_000 });
    const card = r.svc.listForOperator(WS).find((x) => x.action === 'native_tool' && x.state === 'pending');
    expect(r.writer.get(WS, card?.cardId as string)?.body).toContain(emoji);
    r.svc.decide({ requestId: card?.requestId, decision: 'deny' }, 'desktop');
    await asked;
    // What came with it counts as the command does.
    await r.svc.askNativeTool(binding(DEV), { title: 'x', kind: 'command', text: 'make', also: 'a\u202eb' }, { timeoutMs: 60_000 });
    expect(notices.at(-1)?.body).toContain('do not show');
    await r.svc.askNativeTool(binding(DEV), { title: 'x', kind: 'command', text: 'make', also: 'b'.repeat(9_000) }, { timeoutMs: 60_000 });
    expect(notices.at(-1)?.body).toContain('put it into a script file');
    await r.svc.askNativeTool(binding(DEV), { title: 'x', kind: 'edit', text: `/w/a\n+ ${'b'.repeat(9_000)}` }, { timeoutMs: 60_000 });
    expect(notices.at(-1)).toMatchObject({ title: expect.stringMatching(/^Not made: an edit/), notice: { code: 'edit.long' }, body: expect.stringContaining('make it in smaller parts') });
    expect(new Set(notices.map((n) => n.key)).size).toBe(1);
    expect(r.svc.listForOperator(WS).some((x) => x.action === 'native_tool' && x.state === 'pending')).toBe(false);
  });
});

describe('a release refusal told before its draft was decided', () => {
  it('is amended once the draft is decided, with one more outcome card, never two', async () => {
    const r = rig();
    const req = await r.ask(DEV, { action: 'release', tagName: 'v1', reason: 'ship' });
    const effect = (reason: string): Parameters<ApprovalService['onActEffect']>[0] => ({
      id: `act:${req.requestId}`, requestId: req.requestId, action: 'release', repoKey: KEY, payloadHash: 'h', status: 'refused', attempt: 1, reason, draftId: 50, createdAt: 1, updatedAt: 1,
    });
    const outcomes = () => r.writer.read(WS, {}).cards.filter((c) => c.clientPostId?.startsWith(`approval-outcome:${req.requestId}`));
    // A quit came between the refusal and the draft's decision: the refusal is told as it stood.
    r.svc.onActEffect(effect('checks-failing'));
    expect(r.svc.get(req.requestId)).toMatchObject({ state: 'refused', refusal: 'checks-failing' });
    expect(outcomes()).toHaveLength(1);
    r.state.now += 5;
    r.svc.onActEffect(effect('checks-failing, draft-kept-tag-made'));
    expect(r.svc.get(req.requestId)).toMatchObject({ state: 'refused', refusal: 'checks-failing, draft-kept-tag-made', updatedAt: r.state.now });
    expect(outcomes()).toHaveLength(2);
    expect(outcomes()[1]).toMatchObject({
      clientPostId: `approval-outcome:${req.requestId}:draft`, title: expect.stringMatching(/^Draft release still on GitHub: /),
      body: 'The tag was already made: its draft release is kept on GitHub for you to publish or delete',
    });
    // Told again (a second emit), or with no draft code: nothing more.
    r.svc.onActEffect(effect('checks-failing, draft-kept-tag-made'));
    r.svc.onActEffect(effect('identity-changed'));
    expect(outcomes()).toHaveLength(2);
    expect(r.svc.get(req.requestId)?.refusal).toBe('checks-failing, draft-kept-tag-made');
  });

  it('an amendment that cannot be written posts no card, and the next one does', async () => {
    const r = rig();
    const req = await r.ask(DEV, { action: 'release', tagName: 'v1', reason: 'ship' });
    const effect = (reason: string): Parameters<ApprovalService['onActEffect']>[0] => ({
      id: `act:${req.requestId}`, requestId: req.requestId, action: 'release', repoKey: KEY, payloadHash: 'h', status: 'refused', attempt: 1, reason, draftId: 50, createdAt: 1, updatedAt: 1,
    });
    const outcomes = () => r.writer.read(WS, {}).cards.filter((c) => c.clientPostId?.startsWith(`approval-outcome:${req.requestId}`));
    r.svc.onActEffect(effect('checks-failing'));
    const folder = path.dirname(r.ports.file);
    const realWrite = fsDefault.writeFileSync;
    const spy = vi.spyOn(fsDefault, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof file === 'string' && path.dirname(file) === folder) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return (realWrite as (...a: unknown[]) => void)(file, ...rest);
    }) as typeof fsDefault.writeFileSync);
    try {
      r.svc.onActEffect(effect('checks-failing, draft-kept-tag-made'));
    } finally {
      spy.mockRestore();
    }
    expect(outcomes()).toHaveLength(1);
    expect(r.svc.get(req.requestId)?.refusal).toBe('checks-failing');
    r.svc.onActEffect(effect('checks-failing, draft-kept-tag-made'));
    expect(outcomes()).toHaveLength(2);
  });

  it('a refusal stored cut at 300 characters is amended all the same, its draft code kept', async () => {
    const r = rig();
    const req = await r.ask(DEV, { action: 'release', tagName: 'v1', reason: 'ship' });
    // The refusal as told first: its primary code is never dropped.
    const long = ['checks-failing', ...Array.from({ length: 30 }, (_, i) => `gh-${400 + i}-reason`)].join(', ');
    const effect = (reason: string): Parameters<ApprovalService['onActEffect']>[0] => ({
      id: `act:${req.requestId}`, requestId: req.requestId, action: 'release', repoKey: KEY, payloadHash: 'h', status: 'refused', attempt: 1, reason, draftId: 50, createdAt: 1, updatedAt: 1,
    });
    r.svc.onActEffect(effect(long));
    r.svc.onActEffect(effect(`${long}, draft-kept-tag-made`));
    const refusal = r.svc.get(req.requestId)?.refusal ?? '';
    expect(refusal.length).toBeLessThanOrEqual(300);
    expect(refusal.startsWith('checks-failing, ')).toBe(true);
    expect(refusal.endsWith(', draft-kept-tag-made')).toBe(true);
  });

  it('a draft that could not be checked is told as one that may still be there', async () => {
    const r = rig();
    const req = await r.ask(DEV, { action: 'release', tagName: 'v1', reason: 'ship' });
    const effect = (reason: string): Parameters<ApprovalService['onActEffect']>[0] => ({
      id: `act:${req.requestId}`, requestId: req.requestId, action: 'release', repoKey: KEY, payloadHash: 'h', status: 'refused', attempt: 1, reason, draftId: 50, createdAt: 1, updatedAt: 1,
    });
    r.svc.onActEffect(effect('checks-failing'));
    r.svc.onActEffect(effect('checks-failing, draft-kept-unchecked'));
    const card = r.writer.read(WS, {}).cards.find((c) => c.clientPostId === `approval-outcome:${req.requestId}:draft`);
    expect(card?.title).toMatch(/^Draft release may still be on GitHub: /);
  });
});

describe('a release refusal\'s word to the bot while its draft is decided', () => {
  const effectOf = (requestId: string, reason: string, draftOpen = false): Parameters<ApprovalService['onActEffect']>[0] => ({
    id: `act:${requestId}`, requestId, action: 'release', repoKey: KEY, payloadHash: 'h', status: 'refused', attempt: 1, reason, draftId: 50,
    ...(draftOpen ? { draftOpen: true as const } : {}), createdAt: 1, updatedAt: 1,
  });
  /** A notice port that drops a repeat key per bot, as the fact log does. */
  const deliveringRig = (over: Partial<ApprovalPorts> = {}) => {
    const delivered: BotNoticeInput[] = [];
    const seen = new Set<string>();
    const r = rig({
      notice: (n) => {
        if (seen.has(`${n.botId} ${n.key}`)) return;
        seen.add(`${n.botId} ${n.key}`);
        delivered.push(n);
      },
      ...over,
    });
    return { ...r, delivered };
  };

  it('the correction is told under a key of its own, so a store that drops repeat keys delivers it', async () => {
    const r = deliveringRig();
    const req = await r.ask(DEV, { action: 'release', tagName: 'v1', reason: 'ship' });
    r.svc.onActEffect(effectOf(req.requestId, 'checks-failing'));
    r.svc.onActEffect(effectOf(req.requestId, 'checks-failing, draft-kept-tag-made'));
    const mine = r.delivered.filter((n) => n.botId === DEV.id);
    expect(mine.map((n) => n.key)).toEqual([`approval:${req.requestId}:refused`, `approval:${req.requestId}:refused:draft`]);
    expect(mine[1]).toMatchObject({
      title: expect.stringMatching(/^Not done: .*The tag was already made/),
      body: 'Its draft release stays on GitHub until the owner publishes or deletes it: do not ask for this release again meanwhile.',
    });
  });

  it('a bot told while the draft is undecided is told to wait, then told once it is settled; never asked to ask again meanwhile', async () => {
    const r = deliveringRig();
    const req = await r.ask(DEV, { action: 'release', tagName: 'v1', reason: 'ship' });
    const outcomes = () => r.writer.read(WS, {}).cards.filter((c) => c.clientPostId?.startsWith(`approval-outcome:${req.requestId}`));
    r.svc.onActEffect(effectOf(req.requestId, 'checks-failing', true));
    const mine = () => r.delivered.filter((n) => n.botId === DEV.id);
    expect(mine()).toHaveLength(1);
    expect(mine()[0].body).toBe('Its draft release is not settled yet: do not ask for this release again until you are told it is.');
    // Still undecided (a later sweep GitHub did not answer either): nothing more.
    r.svc.onActEffect(effectOf(req.requestId, 'checks-failing', true));
    expect(mine()).toHaveLength(1);
    // Decided, deleted: no code to add, but the bot is told it is settled.
    r.svc.onActEffect(effectOf(req.requestId, 'checks-failing'));
    expect(mine().map((n) => n.key)).toEqual([`approval:${req.requestId}:refused`, `approval:${req.requestId}:refused:draft`]);
    expect(mine()[1].body).toBe('Its draft release is settled. Nothing more is tried for this request; ask again with a new request if it is still wanted.');
    expect(r.svc.get(req.requestId)).toMatchObject({ state: 'refused', refusal: 'checks-failing' });
    expect(r.svc.get(req.requestId)).not.toHaveProperty('draftWait');
    // No second card: nothing new for the owner.
    expect(outcomes()).toHaveLength(1);
    expect(r.svc.listForOperator(WS).find((x) => x.requestId === req.requestId)).not.toHaveProperty('draftWait');
  });

  it('a draft that may still be on GitHub is told so to the bot', async () => {
    const r = deliveringRig();
    const req = await r.ask(DEV, { action: 'release', tagName: 'v1', reason: 'ship' });
    r.svc.onActEffect(effectOf(req.requestId, 'checks-failing', true));
    r.svc.onActEffect(effectOf(req.requestId, 'checks-failing, draft-kept-unchecked'));
    const last = r.delivered.filter((n) => n.botId === DEV.id).at(-1);
    expect(last?.key).toBe(`approval:${req.requestId}:refused:draft`);
    expect(last?.body).toBe('Its draft release may still be on GitHub until the owner publishes or deletes it: do not ask for this release again meanwhile.');
  });

  it('a refusal told with its draft already decided says what to do from its code', async () => {
    const r = deliveringRig();
    const kept = await r.ask(DEV, { action: 'release', tagName: 'v1', reason: 'ship' });
    r.svc.onActEffect(effectOf(kept.requestId, 'checks-failing, draft-kept-tag-made'));
    const gone = await r.ask(DEV, { action: 'release', tagName: 'v2', reason: 'ship' });
    r.svc.onActEffect(effectOf(gone.requestId, 'draft-gone'));
    const of = (id: string) => r.delivered.find((n) => n.botId === DEV.id && n.key === `approval:${id}:refused`)?.body;
    expect(of(kept.requestId)).toBe('Its draft release stays on GitHub until the owner publishes or deletes it: do not ask for this release again meanwhile.');
    expect(of(gone.requestId)).toBe('Nothing more is tried for this request; ask again with a new request if it is still wanted.');
  });

  it('a refused release whose draft is undecided is kept past its retention until the draft is decided', async () => {
    const rows = new Map<string, Parameters<ApprovalService['onActEffect']>[0]>();
    const r = rig({ acts: () => ({ ...releaseOnly, effect: (id) => rows.get(id) ?? null }) });
    const req = await r.ask(DEV, { action: 'release', tagName: 'v1', reason: 'ship' });
    const undecided = effectOf(req.requestId, 'checks-failing', true);
    rows.set(undecided.id, undecided);
    r.svc.onActEffect(undecided);
    r.state.now += 31 * 24 * 3600_000;
    expect(r.svc.listForOperator(WS).some((x) => x.requestId === req.requestId)).toBe(true);
    rows.set(undecided.id, effectOf(req.requestId, 'checks-failing'));
    r.state.now += 1;
    expect(r.svc.listForOperator(WS).some((x) => x.requestId === req.requestId)).toBe(false);
  });
});
