// fact.poll / fact.emit: who may call, workspace scoping, blocking, the draft
// parser, and the module's lifecycle through the real factory host + router.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RpcContext } from '../../../../shared/rpc';
import { factDedupeKey, type FactDraft } from '../../../../shared/facts';

vi.mock('../../../deck/taskLedgerHost', () => ({
  getTaskLedger: () => ({ get: (id: string) => (id === 't-docs' ? { dispatch: { readFolders: ['/docs'] } } : null), findByTaskWorkspace: () => null, onTransition: () => () => undefined }),
}));

import { handleFactEmit, handleFactPoll, parseFactDraft } from '../fact.rpc';
import { __resetConversationMarksForTesting, conversationFolders, setConversationMarkSaver, startConversation } from '../../../factory/conversationMarks';
import { createFactLog, getFactLog, type FactLog } from '../../../factory/factLog';
import { registerFactoryRpc, type FactoryHostDeps } from '../../../factory/factoryHost';
import { RpcRouter } from '../../RpcRouter';
import { mintBotToken, revokeCommanderToken } from '../../../deck/commanderTrust';
import { __resetGuestWorkspacesForTesting, noteGuestRecordWorkspaces } from '../../../factory/guestWorkspaces';
import { botSeesFact } from '../../../factory/triggerEngine';
import { fireMorningReport } from '../../../factory/morningReport';
import { RoomWriter, writeFactCards } from '../../../factory/roomWriter';
import { DEFAULT_BOT_BUDGETS, type BotBinding, type BotProfile } from '../../../../shared/bot';

const LEAD: BotBinding = { workspaceId: 'ws-a', botId: 'bot-0000000a', role: 'lead' };
const MOA: BotBinding = { workspaceId: 'ws-hq', botId: 'bot-0000000c', role: 'moa' };
const bot = (b: BotBinding): RpcContext => ({ origin: 'local', bot: b, commanderWorkspace: b.workspaceId });
const OPERATOR: RpcContext = { origin: 'local', operator: true, firstParty: true };

const draft = (taskId: string, workspaceId: string): FactDraft => ({
  kind: 'task.done', at: Date.now(), workspaceId, ref: { taskId }, payload: {},
});

let dir: string;
let log: FactLog;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-wp1-factrpc-'));
  log = createFactLog(dir, { log: () => undefined });
  log.start();
});
afterEach(() => {
  log.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('fact.poll', () => {
  it('refuses a caller that is neither a bot nor the operator (wire, plugin host)', async () => {
    for (const ctx of [undefined, { origin: 'local' as const, externalWire: true as const }, { origin: 'local' as const, firstParty: true }]) {
      expect(await handleFactPoll(log, { sinceSeq: 0 }, ctx)).toMatchObject({ ok: false, code: 'forbidden' });
    }
  });

  it('a bot reads a task\'s fact without what its worker could reach; the operator reads it', async () => {
    log.append({ ...draft('t1', 'ws-a'), payload: { title: 'Bags', reach: ['web'] } });
    const payload = async (ctx: RpcContext) => (await handleFactPoll(log, { sinceSeq: 0 }, ctx, () => null, () => false) as { facts: { payload: unknown }[] }).facts[0].payload;
    expect(await payload(bot(LEAD))).toEqual({ title: 'Bags' });
    expect(await payload(OPERATOR)).toEqual({ title: 'Bags', reach: ['web'] });
  });

  it('a bot sees only its own workspace; a Coordinator (by its live profile) and the operator see all', async () => {
    log.append(draft('t1', 'ws-a'));
    log.append(draft('t2', 'ws-b'));
    log.append({ kind: 'merge.done', at: Date.now(), repoKey: 'h/o/r', ref: { pr: 1 }, payload: {} });
    const ids = (r: unknown) => (r as { facts: { seq: number }[] }).facts.map((f) => f.seq);
    const coordinator = (id: string) => id === MOA.botId;
    expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, bot(LEAD), () => null, coordinator))).toEqual([1]);
    expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, bot(MOA), () => null, coordinator))).toEqual([1, 2, 3]);
    expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, OPERATOR))).toEqual([1, 2, 3]);
    // The role tag alone grants nothing: a `moa` binding whose profile is not
    // a Coordinator (or is unknown) reads its own workspace only.
    expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, bot(MOA), () => null, () => false))).toEqual([]);
    expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, bot(MOA)))).toEqual([]);
  });

  it('a bot that reads what a task from a connected folder came to is noted as having it; without a save it gets nothing', async () => {
    startConversation(LEAD.botId, { tainted: true, signedIn: false }, { fresh: true });
    expect(parseFactDraft({ kind: 'bot.notice', payload: { readFolders: ['/x'] } }, 1)).toMatchObject({ ok: false });
    try {
      log.append(draft('t1', 'ws-a'));
      log.append(draft('t-docs', 'ws-a'));
      setConversationMarkSaver(async () => { throw new Error('disk full'); });
      expect(await handleFactPoll(log, { sinceSeq: 0 }, bot(LEAD))).toMatchObject({ ok: false, code: 'not_now' });
      setConversationMarkSaver(async () => undefined);
      expect(await handleFactPoll(log, { sinceSeq: 0 }, bot(LEAD))).toMatchObject({ ok: true, facts: [{ ref: { taskId: 't1' } }, { ref: { taskId: 't-docs' } }] });
      expect(conversationFolders(LEAD.botId)).toEqual(['/docs']);
    } finally {
      setConversationMarkSaver(null);
      __resetConversationMarksForTesting();
    }
  });

  it('no bot reads the owner\'s words in another bot\'s 1:1; the bot they were for, and the operator, do', async () => {
    const DEV: BotBinding = { workspaceId: 'ws-a', botId: 'bot-0000000d', role: 'lead' };
    const message = (to: string, threadId: string): FactDraft => ({
      kind: 'human.message', at: Date.now(), workspaceId: 'ws-a', ref: { botId: to, messageId: `c-${to}-${threadId}:${to}` }, actor: { kind: 'human' }, payload: { text: 'the figures', threadId },
    });
    log.append(message(LEAD.botId, `dm:${LEAD.botId}`));
    log.append(message(LEAD.botId, 'general'));
    const ids = (r: unknown) => (r as { facts: { seq: number }[] }).facts.map((f) => f.seq);
    const coordinator = (id: string) => id === MOA.botId;
    // Both are addressed to LEAD, so no other bot reads either (the General
    // card itself stays readable through room_read).
    expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, bot(DEV), () => null, coordinator, () => () => true))).toEqual([]);
    expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, bot(MOA), () => null, coordinator, () => () => true))).toEqual([]);
    expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, bot(LEAD), () => null, coordinator, () => () => true))).toEqual([1, 2]);
    expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, OPERATOR))).toEqual([1, 2]);
  });

  it('what a task of a group chat came to is read by its members, its own bot and a Coordinator', async () => {
    const DEV: BotBinding = { workspaceId: 'ws-a', botId: 'bot-0000000d', role: 'lead' };
    const OUT: BotBinding = { workspaceId: 'ws-a', botId: 'bot-0000000e', role: 'lead' };
    const coordinator = (id: string) => id === MOA.botId;
    const writer = new RoomWriter({ dir: path.join(dir, 'rooms'), readsGroup: (_ws, _t, id) => id === LEAD.botId || id === MOA.botId, readsEveryRoom: coordinator, workOf: (t) => (t === 'task:t-dev' ? { bots: [DEV.botId], from: 'group:grp-0000aaaa' } : null) });
    const of = (threadId: string): FactDraft => ({ ...draft(`t-${threadId}`, 'ws-a'), ref: { taskId: `t-${threadId}`, botId: DEV.botId }, payload: { title: 'the figures', threadId } });
    log.append(of('group:grp-0000aaaa'));
    log.append(of('pr:github.com/o/r#1'));
    // By its record the group's, and one nothing is known of.
    log.append({ ...draft('t-dev', 'ws-a'), ref: { taskId: 't-dev', botId: DEV.botId } });
    log.append(draft('t-owner', 'ws-a'));
    // In a General that is a group chat: the owner's words.
    log.append({ kind: 'human.correction', at: Date.now(), workspaceId: 'ws-a', ref: { messageId: 'm-1' }, actor: { kind: 'human' }, payload: { threadId: 'general', note: 'use the other figure' } } as FactDraft);
    const ids = async (b: BotBinding) => ((await handleFactPoll(log, { sinceSeq: 0 }, bot(b), () => null, coordinator, () => () => true, () => writer)) as { facts: { seq: number }[] }).facts.map((f) => f.seq);
    expect([await ids(LEAD), await ids(DEV), await ids(MOA), await ids(OUT)]).toEqual([[1, 2, 3, 4, 5], [1, 2, 3, 4], [1, 2, 3, 4, 5], [2, 4]]);
  });

  it('a directed fact reaches only its bot: no other bot in its workspace and no Coordinator reads it; the operator does', async () => {
    const DEV: BotBinding = { workspaceId: 'ws-a', botId: 'bot-0000000d', role: 'lead' };
    const coordinator = (id: string) => id === MOA.botId;
    const ids = (r: unknown) => (r as { facts: { kind: string }[] }).facts.map((f) => f.kind);
    const kinds = ['handoff.received', 'handoff.refused', 'human.message', 'schedule.fired', 'bot.notice'] as const;
    for (const [i, kind] of kinds.entries()) {
      log.append({ kind, at: Date.now(), workspaceId: 'ws-a', ref: { botId: LEAD.botId, handoffId: `h-${i}`, messageId: `m-${i}`, scheduleId: `s-${i}` }, actor: { kind: 'system' }, payload: { title: `FOR LEAD ${i}` } } as FactDraft);
    }
    expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, bot(DEV), () => null, coordinator, () => () => true))).toEqual([]);
    expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, bot(MOA), () => null, coordinator, () => () => true))).toEqual([]);
    expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, bot(LEAD), () => null, coordinator, () => () => true))).toEqual([...kinds]);
    expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, OPERATOR))).toEqual([...kinds]);
  });

  it('a handoff to a person or a workspace names no bot: its workspace still reads it, and a bot handoff\'s room card stays readable in its thread', async () => {
    const DEV: BotBinding = { workspaceId: 'ws-a', botId: 'bot-0000000d', role: 'lead' };
    const toWorkspace = log.append({ kind: 'handoff.received', at: Date.now(), workspaceId: 'ws-a', ref: { handoffId: 'h-ws' }, actor: { kind: 'bot', id: LEAD.botId }, payload: { handoffKind: 'dispatch', title: 'for the room', threadId: 'handoff:h-ws', toWorkspaceId: 'ws-a' } });
    const toLead = log.append({ kind: 'handoff.received', at: Date.now(), workspaceId: 'ws-a', ref: { handoffId: 'h-lead', botId: LEAD.botId }, actor: { kind: 'system' }, payload: { handoffKind: 'dispatch', title: 'for the lead', threadId: 'handoff:h-lead', toWorkspaceId: 'ws-a' } });
    const polled = await handleFactPoll(log, { sinceSeq: 0 }, bot(DEV), () => null, () => false, () => () => true) as { facts: { id: string }[] };
    expect(polled.facts.map((f) => f.id)).toEqual([toWorkspace?.id]);
    const writer = new RoomWriter({ dir: path.join(dir, 'rooms') });
    if (toLead) writeFactCards(writer, toLead);
    expect(writer.read('ws-a', { threadId: 'handoff:h-lead', dmReader: DEV.botId }).cards.map((c) => c.title).join(' ')).toContain('for the lead');
  });

  it('the morning report fact carries no 1:1 thread titles: no bot in its workspace, and no other Coordinator, reads one', async () => {
    const profile = (id: string, workspaceId: string, template: 'coordinator' | 'developer', createdAt: number): BotProfile => ({
      version: 1, id, workspaceId, role: template === 'coordinator' ? 'moa' : 'lead', template, name: id, engine: { kind: 'claude-sdk' }, triggers: [],
      budget: { ...DEFAULT_BOT_BUDGETS.lead }, enabled: true, createdAt, updatedAt: 1,
    });
    const hq = profile(MOA.botId, 'ws-hq', 'coordinator', 1);
    const peer = profile('bot-0000000e', 'ws-hq', 'developer', 2);
    const other = profile('bot-0000000f', 'ws-x', 'coordinator', 3);
    const all = [hq, peer, other];
    const writer = new RoomWriter({ dir: path.join(dir, 'rooms') });
    writer.append({ workspaceId: 'ws-hq', threadId: `dm:${hq.id}`, kind: 'human', actor: { kind: 'human' }, title: 'PRIVATE TO THE COORDINATOR' });
    writer.append({ workspaceId: 'ws-hq', threadId: `dm:${peer.id}`, kind: 'human', actor: { kind: 'human' }, title: 'PRIVATE TO THE PEER' });
    writer.append({ workspaceId: 'ws-hq', threadId: 'pr:github.com/o/a#1', kind: 'status', actor: { kind: 'system' }, title: 'a public thread' });
    const fired = await fireMorningReport('morning', {
      factLog: () => log,
      bots: () => ({ listEnabled: () => all, get: (id: string) => all.find((b) => b.id === id) ?? null }) as never,
      rooms: () => writer,
      trust: async () => ({ ok: false, message: 'none' }) as never,
      repoKeyOf: async () => null,
    });
    expect(fired).toMatchObject({ ok: true });
    const coordinator = (id: string) => id === hq.id || id === other.id;
    // The report is addressed to the Coordinator it is for: no other bot reads it.
    for (const reader of [{ workspaceId: 'ws-hq', botId: peer.id, role: 'lead' }, { workspaceId: 'ws-x', botId: other.id, role: 'moa' }] as BotBinding[]) {
      const r = await handleFactPoll(log, { sinceSeq: 0 }, bot(reader), () => null, coordinator, () => () => true) as { facts: unknown[] };
      expect(r.facts, reader.botId).toEqual([]);
    }
    const own = await handleFactPoll(log, { sinceSeq: 0 }, bot(MOA), () => null, coordinator, () => () => true) as { facts: unknown[] };
    const text = JSON.stringify(own.facts);
    expect(text).toContain('a public thread');
    expect(text).not.toContain('PRIVATE');
  });

  it('the island: the Coordinator reads no guest workspace\'s facts, a guest workspace\'s bot only its own; the operator all', async () => {
    noteGuestRecordWorkspaces(['ws-g']);
    try {
      const GUEST: BotBinding = { workspaceId: 'ws-g', botId: 'bot-0000000g', role: 'lead' };
      log.append(draft('t1', 'ws-a'));
      log.append(draft('t2', 'ws-g'));
      log.append({ kind: 'merge.done', at: Date.now(), repoKey: 'h/o/r', ref: { pr: 1 }, payload: {} });
      const ids = (r: unknown) => (r as { facts: { seq: number }[] }).facts.map((f) => f.seq);
      const coordinator = (id: string) => id === MOA.botId;
      expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, bot(MOA), () => null, coordinator))).toEqual([1, 3]);
      expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, bot(GUEST), () => 'h/o/r', coordinator))).toEqual([2]);
      expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, OPERATOR))).toEqual([1, 2, 3]);
      // The trigger engine's scope, first: directed and HQ-wide facts too.
      const guestFact = { id: 'f', seq: 1, dedupeKey: 'k', kind: 'bot.error' as const, at: 1, workspaceId: 'ws-g', ref: { botId: 'bot-0000000g' }, payload: {} };
      const coord = { id: MOA.botId, workspaceId: 'ws-hq', role: 'moa' as const, template: 'coordinator' as const };
      expect(botSeesFact(coord, guestFact)).toBe(false);
      expect(botSeesFact(coord, { ...guestFact, workspaceId: 'ws-a' })).toBe(true);
      const guestBot = { id: GUEST.botId, workspaceId: 'ws-g', role: 'lead' as const, template: 'developer' as const };
      expect(botSeesFact(guestBot, { ...guestFact, kind: 'handoff.received', ref: { botId: GUEST.botId }, workspaceId: 'ws-a' })).toBe(false);
      expect(botSeesFact(guestBot, { ...guestFact, kind: 'pr.opened', workspaceId: undefined })).toBe(false);
      expect(botSeesFact(guestBot, { ...guestFact, kind: 'handoff.received', ref: { botId: GUEST.botId } })).toBe(true);
    } finally {
      __resetGuestWorkspacesForTesting();
    }
  });

  it('a bot also sees the facts of the repo its profile acts on (the directory, not a param)', async () => {
    log.append(draft('t2', 'ws-b'));
    log.append({ kind: 'merge.done', at: Date.now(), repoKey: 'github.com/o/r', ref: { pr: 1 }, payload: {} });
    log.append({ kind: 'merge.done', at: Date.now(), repoKey: 'github.com/o/other', ref: { pr: 2 }, payload: {} });
    const ids = (r: unknown) => (r as { facts: { seq: number }[] }).facts.map((f) => f.seq);
    const repoOf = (id: string) => (id === LEAD.botId ? 'github.com/o/r' : null);
    expect(ids(await handleFactPoll(log, { sinceSeq: 0, repoKey: 'github.com/o/other' }, bot(LEAD), repoOf))).toEqual([2]);
    // No repo on the profile: its own workspace only.
    expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, bot(LEAD), () => null))).toEqual([]);
  });

  it('a bot reads no fact its guest view hides; the operator reads all; judged again after a blocking wait', async () => {
    log.append(draft('t-clean', 'ws-a'));
    log.append(draft('t-guest', 'ws-a'));
    const ids = (r: unknown) => (r as { facts: { ref?: { taskId?: string } }[] }).facts.map((f) => f.ref?.taskId);
    let guestWake = false;
    const view = () => (guestWake ? () => true : (f: { ref?: { taskId?: string } }) => !f.ref?.taskId?.startsWith('t-guest'));
    expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, bot(LEAD), () => null, () => false, view))).toEqual(['t-clean']);
    expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, OPERATOR, () => null, () => false, view))).toEqual(['t-clean', 't-guest']);
    guestWake = true;
    expect(ids(await handleFactPoll(log, { sinceSeq: 0 }, bot(LEAD), () => null, () => false, view))).toEqual(['t-clean', 't-guest']);
    // Waiting in a guest-sourced wake that has ended by the time the fact comes.
    const waiting = handleFactPoll(log, { blockMs: 5_000 }, bot(LEAD), () => null, () => false, view);
    guestWake = false;
    expect(log.append(draft('t-guest-2', 'ws-a'))).not.toBeNull();
    const started = Date.now();
    expect(ids(await waiting)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it('a workspace param cannot widen a bot read', async () => {
    log.append(draft('t2', 'ws-b'));
    const r = await handleFactPoll(log, { sinceSeq: 0, workspaceId: 'ws-b' }, bot(LEAD));
    expect(r).toMatchObject({ ok: true, facts: [] });
  });

  it('pages with nextSeq and filters by kind', async () => {
    for (let i = 0; i < 3; i++) log.append(draft(`t${i}`, 'ws-a'));
    log.append({ kind: 'task.failed', at: Date.now(), workspaceId: 'ws-a', ref: { taskId: 'x' }, payload: {} });
    const page = await handleFactPoll(log, { sinceSeq: 0, limit: 2 }, bot(LEAD));
    expect(page).toMatchObject({ ok: true, nextSeq: 2 });
    const failed = await handleFactPoll(log, { sinceSeq: 0, kinds: ['task.failed'] }, bot(LEAD));
    expect(failed).toMatchObject({ ok: true, nextSeq: 4, facts: [{ kind: 'task.failed' }] });
  });

  it('omitted sinceSeq starts from now', async () => {
    log.append(draft('t1', 'ws-a'));
    expect(await handleFactPoll(log, {}, bot(LEAD))).toEqual({ ok: true, facts: [], nextSeq: 1 });
  });

  it('refuses bad params and answers unavailable without a log', async () => {
    expect(await handleFactPoll(log, { kinds: ['nope'] }, bot(LEAD))).toMatchObject({ code: 'invalid' });
    expect(await handleFactPoll(log, { sinceSeq: -1 }, bot(LEAD))).toMatchObject({ code: 'invalid' });
    expect(await handleFactPoll(null, {}, bot(LEAD))).toMatchObject({ code: 'unavailable' });
  });

  it('blocks until a matching fact arrives, ignoring other workspaces', async () => {
    const pending = handleFactPoll(log, { blockMs: 5_000 }, bot(LEAD));
    log.append(draft('other', 'ws-b'));
    log.append(draft('mine', 'ws-a'));
    expect(await pending).toMatchObject({ ok: true, nextSeq: 2, facts: [{ ref: { taskId: 'mine' } }] });
  });

  it('a blocking poll re-reads the Coordinator power when the wait ends: demoted meanwhile, its own workspace only', async () => {
    let coordinator = true;
    const pending = handleFactPoll(log, { blockMs: 5_000 }, bot(MOA), () => null, () => coordinator);
    coordinator = false;
    log.append(draft('elsewhere', 'ws-b'));
    log.append(draft('mine', 'ws-hq'));
    expect(await pending).toMatchObject({ ok: true, facts: [{ ref: { taskId: 'mine' } }] });
  });

  it('a blocking poll ends when the caller goes away', async () => {
    const ac = new AbortController();
    const pending = handleFactPoll(log, { blockMs: 60_000 }, { ...bot(LEAD), signal: ac.signal });
    ac.abort();
    expect(await pending).toEqual({ ok: true, facts: [], nextSeq: 0 });
  });
});

describe('fact.emit', () => {
  it('is the operator\'s only: bots (Moa included) and the wire are refused', async () => {
    for (const ctx of [bot(LEAD), bot(MOA), { origin: 'local' as const, externalWire: true as const }, { origin: 'local' as const, firstParty: true }, undefined]) {
      expect(await handleFactEmit(log, { kind: 'human.message', ref: { messageId: 'm1' } }, ctx)).toMatchObject({ ok: false, code: 'forbidden' });
    }
    expect(log.latestSeq()).toBe(0);
  });

  it('writes an operator fact, then refuses its duplicate', async () => {
    const params = { kind: 'human.message', workspaceId: 'ws-a', ref: { messageId: 'm1' }, payload: { text: 'hi' } };
    expect(await handleFactEmit(log, params, OPERATOR)).toMatchObject({ ok: true, fact: { seq: 1, actor: { kind: 'human' } } });
    expect(await handleFactEmit(log, params, OPERATOR)).toMatchObject({ ok: false, code: 'duplicate' });
  });

  it('refuses a draft without its key parts', async () => {
    expect(await handleFactEmit(log, { kind: 'human.message' }, OPERATOR)).toMatchObject({ ok: false, code: 'invalid' });
  });
});

describe('parseFactDraft', () => {
  it('rejects unknown fields and malformed parts', () => {
    expect(parseFactDraft({ kind: 'task.done', extra: 1 }, 0).ok).toBe(false);
    expect(parseFactDraft({ kind: 'task.done', ref: { pr: -1 } }, 0).ok).toBe(false);
    expect(parseFactDraft({ kind: 'task.done', ref: { nope: 'x' } }, 0).ok).toBe(false);
    expect(parseFactDraft({ kind: 'task.done', actor: { kind: 'root' } }, 0).ok).toBe(false);
    expect(parseFactDraft({ kind: 'task.done', payload: [] }, 0).ok).toBe(false);
    expect(parseFactDraft({ kind: 'task.done', at: 'now' }, 0).ok).toBe(false);
    // Mail and calendar facts come from wmux's own reader, never fact.emit.
    expect(parseFactDraft({ kind: 'mail.received', ref: { botId: 'bot-0000000a' }, payload: { account: 'a', messageId: 'm' } }, 0)).toMatchObject({ ok: false });
    expect(parseFactDraft({ kind: 'calendar.starting_soon' }, 0).ok).toBe(false);
  });

  it('stores the repo key in its canonical spelling, so dedupe keys match repo watch', () => {
    const a = parseFactDraft({ kind: 'merge.refused', repoKey: 'Acme/App', ref: { pr: 12, headSha: 'a'.repeat(40) } }, 1);
    const b = parseFactDraft({ kind: 'merge.refused', repoKey: 'github.com/acme/app', ref: { pr: 12, headSha: 'a'.repeat(40) } }, 1);
    expect(a.ok && a.draft.repoKey).toBe('github.com/acme/app');
    expect(a.ok && b.ok && factDedupeKey(a.draft)).toBe(b.ok ? factDedupeKey(b.draft) : 'no');
    // A value that is no repo key is kept as given.
    const local = parseFactDraft({ kind: 'merge.done', repoKey: 'local', ref: { pr: 1 } }, 1);
    expect(local.ok && local.draft.repoKey).toBe('local');
  });

  it('fills at, actor and payload', () => {
    expect(parseFactDraft({ kind: 'task.done', ref: { taskId: 't' } }, 42)).toEqual({
      ok: true, draft: { kind: 'task.done', at: 42, ref: { taskId: 't' }, actor: { kind: 'human' }, payload: {} },
    });
  });
});

describe('the facts module', () => {
  let wmuxDir: string;
  const deps = (): FactoryHostDeps => ({
    getMainWindow: () => null,
    getDaemonClient: () => null,
    fanOutService: {} as FactoryHostDeps['fanOutService'],
    invokeRendererRpc: async () => undefined,
    resolvePtyWorkspace: async () => null,
    paneCwd: () => '',
    wmuxDir: () => wmuxDir,
  });
  beforeEach(() => { wmuxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-wp1-factmod-')); });
  afterEach(() => { fs.rmSync(wmuxDir, { recursive: true, force: true }); });

  it('start opens the log and ingests; the router serves bots; dispose closes it', async () => {
    const router = new RpcRouter();
    const host = registerFactoryRpc(router, deps());
    expect(host.modules).toContain('facts');
    await host.start();
    const running = getFactLog();
    expect(running).not.toBeNull();
    const emitted = await router.dispatch(
      { id: '0', method: 'fact.emit', params: { kind: 'human.message', workspaceId: 'ws-a', ref: { messageId: 'm1' } } },
      { operator: true },
    );
    expect(emitted).toMatchObject({ ok: true, result: { ok: true, fact: { seq: 1 } } });
    const token = mintBotToken(LEAD);
    try {
      const res = await router.dispatch(
        { id: '1', method: 'fact.poll', params: { sinceSeq: 0 }, commanderToken: token },
        { externalWire: true },
      );
      expect(res).toMatchObject({ ok: true, result: { ok: true, facts: [{ kind: 'human.message', workspaceId: 'ws-a' }] } });
    } finally {
      revokeCommanderToken(token);
    }
    await host.dispose();
    expect(getFactLog()).toBeNull();
    expect(fs.readFileSync(path.join(wmuxDir, 'factory', 'facts.jsonl'), 'utf8')).toContain('human.message');
  });
});
