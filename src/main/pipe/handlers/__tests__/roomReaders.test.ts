// Who reads what in a room: one test per row of the rule, through the room
// module as main starts it (createRoomModule), with a real group store. What
// the task ledger and the handoff router hold is given, and can be pruned.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotBinding, BotProfile } from '../../../../shared/bot';
import { DEFAULT_BOT_BUDGETS } from '../../../../shared/bot';
import type { Fact } from '../../../../shared/facts';
import type { RoomCard, ThreadId } from '../../../../shared/room';
import type { RpcContext } from '../../../../shared/rpc';
import type { TaskLedger } from '../../../../daemon/ledger/TaskLedger';
import { setTaskLedgerForTests } from '../../../deck/taskLedgerHost';
import { setBotWorkflowStore, type BotWorkflowStore } from '../../../factory/botWorkflow';
import { threadTail } from '../../../factory/factoryWiring';
import { GroupStore, groupsFilePath } from '../../../factory/groupStore';
import { setHandoffRouter, type HandoffRouter } from '../../../factory/handoffRouter';
import { OTHERS_THREAD_REFUSAL, botThreadRefusal, getRoomWriter, ofOthersThreads, setFactoryRoomPorts, type FactoryRoomPorts } from '../../../factory/roomWriter';
import { __resetGuestWorkspacesForTesting, noteGuestRecordWorkspaces } from '../../../factory/guestWorkspaces';
import { handleFactPoll } from '../fact.rpc';
import { createHandoffModule } from '../handoff.rpc';
import { createRoomModule, handleRoomRead, handleRoomSearch } from '../room.rpc';

const GROUP_REASON = 'a group chat is read only by the bots in it';
const WORK_REASON = 'nothing to read there: there is no such work, or another bot\'s 1:1 or a group chat started it and you take no part in it';

const bot = (n: number, workspaceId: string, template: BotProfile['template'] = 'developer'): BotProfile => ({
  version: 1, id: `bot-${String(n).padStart(8, '0')}`, workspaceId, role: template === 'coordinator' ? 'moa' : 'lead', template, name: `Bot ${n}`,
  engine: { kind: 'claude-sdk' }, triggers: [], budget: { ...DEFAULT_BOT_BUDGETS.lead }, enabled: true, createdAt: n, updatedAt: n,
});
const [member, other, outsider, part] = [bot(1, 'ws1'), bot(2, 'ws1'), bot(3, 'ws1'), bot(4, 'ws1')];
const [abroad, hq] = [bot(5, 'ws2'), bot(6, 'hq', 'coordinator')];
const all = [member, other, outsider, part, abroad, hq];

let dir = '';
let now = 0;
let groups: GroupStore;
let ports: Partial<FactoryRoomPorts>;
let turn: Map<string, ThreadId>;
/** The tasks a bot's running turn is about. */
let about: Map<string, string[]>;
/** The handoff it delivers. */
let hop: Map<string, string>;
/** Handoffs on record that have their result. */
const closedHops = new Set<string>();
let records: { tasks: Map<string, unknown>; handoffs: Map<string, unknown> };
let mod: ReturnType<typeof createRoomModule>;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-room-readers-'));
  now = 1_000;
  turn = new Map();
  about = new Map();
  hop = new Map();
  closedHops.clear();
  records = { tasks: new Map(), handoffs: new Map() };
  groups = new GroupStore(groupsFilePath(dir), { now: () => now, bots: () => all.map((b) => ({ id: b.id, workspaceId: b.workspaceId, createdAt: b.createdAt })), log: () => undefined });
  groups.load();
  ports = {
    groups,
    bots: { listEnabled: () => all, get: (id) => all.find((b) => b.id === id) ?? null },
    currentWakeThread: (id) => turn.get(id) ?? null,
    currentWake: (id) => (about.has(id) || hop.has(id) ? { wakeId: 'w-1', attempt: 1, taskIds: about.get(id), handoffId: hop.get(id) } : null),
  };
  setFactoryRoomPorts(() => ports);
  setTaskLedgerForTests({ get: (id: string) => records.tasks.get(id) ?? null, list: () => [...records.tasks.values()] } as unknown as TaskLedger);
  setHandoffRouter({ get: (id: string) => records.handoffs.get(id) ?? null, workOpen: (t: string) => { const id = t.slice('handoff:'.length); return records.handoffs.has(id) && !closedHops.has(id); } } as unknown as HandoffRouter);
  mod = createRoomModule({ wmuxDir: () => dir, getMainWindow: () => null }, () => ports);
  mod.start?.();
});

afterEach(async () => {
  void mod.dispose?.();
  setHandoffRouter(null);
  setBotWorkflowStore(null);
  setTaskLedgerForTests(null);
  setFactoryRoomPorts(() => ({}));
  await groups.flush().catch(() => undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

const as = (b: BotProfile): RpcContext => ({ origin: 'local', bot: { workspaceId: b.workspaceId, botId: b.id, role: b.role } as BotBinding });
const deps = () => ({ writer: getRoomWriter, ports: () => ports, wmuxDir: () => dir, signedIn: () => false });
const write = (threadId: ThreadId, title: string, by: BotProfile | 'owner' | 'main' = 'owner', more: Partial<RoomCard> = {}, workspaceId = 'ws1') => getRoomWriter()!.append({
  workspaceId, threadId, title, at: now, kind: by === 'owner' ? 'human' : by === 'main' ? 'fact' : 'status',
  actor: by === 'owner' ? { kind: 'human' } : by === 'main' ? { kind: 'system' } : { kind: 'bot', workspaceId: by.workspaceId, botId: by.id }, ...more,
})!;
/** What the bot gets of one thread, or why it does not; and that the whole
 *  room and a search give it the same. */
function reads(b: BotProfile, threadId: ThreadId, ws = 'ws1'): string[] | string {
  const params = b.workspaceId === ws ? {} : { workspaceId: ws };
  const r = handleRoomRead({ ...params, threadId }, as(b), deps()) as { ok: boolean; message?: string; cards?: RoomCard[] };
  const whole = (handleRoomRead(params, as(b), deps()) as { cards: RoomCard[] }).cards.filter((c) => c.threadId === threadId).map((c) => c.title);
  const titles = r.ok ? r.cards!.map((c) => c.title) : [];
  expect(whole, 'the whole room').toEqual(titles);
  // A search is of the bot's own room only.
  if (b.workspaceId === ws) {
    const found = (handleRoomSearch({ query: 'plum', limit: 50 }, as(b), deps()) as { hits: Array<{ cardId: string; threadId: string }> }).hits.filter((h) => h.threadId === threadId).map((h) => getRoomWriter()!.get(ws, h.cardId)?.title).reverse();
    expect(found, 'a search').toEqual(titles.filter((t) => t.includes('plum')));
  }
  return r.ok ? titles : r.message!;
}
const group = (ws = 'ws1', members = [member, other]) => { const g = groups.create({ workspaceId: ws, name: 'Ship', memberIds: members.map((b) => b.id) }); if (!g.ok) throw new Error(g.message); return g.group; };
const generalGroup = (ws = 'ws1', members = [member, other]) => groups.adoptRoom(ws, members.map((b) => b.id))!;
const party = (b: BotProfile) => ({ kind: 'bot', workspaceId: b.workspaceId, botId: b.id, role: b.role });
const task = (id: string, by: BotProfile, threadId?: ThreadId, askedAt: number | null = now) => records.tasks.set(id, { id, ownerWorkspaceId: by.workspaceId, dispatch: { origin: { kind: 'bot', botId: by.id }, ...(threadId ? { threadId } : {}), ...(askedAt !== null ? { askedAt } : {}) } });
const handoff = (id: string, from: BotProfile, to: BotProfile, openedIn?: ThreadId, more = {}) => records.handoffs.set(id, { id, from: party(from), to: party(to), status: 'delivered', threadId: `handoff:${id}`, askedAt: now, opensThread: true, ...(openedIn ? { openedIn } : {}), ...more });
const prune = () => { records.tasks.clear(); records.handoffs.clear(); };

describe('who reads what in a room', () => {
  it('1: a 1:1 is its bot\'s', () => {
    const dm = `dm:${member.id}` as ThreadId;
    write(dm, 'plum');
    expect(reads(member, dm)).toEqual(['plum']);
    for (const b of [other, hq]) expect(reads(b, dm)).toBe('another bot\'s 1:1 with the owner is read only by that bot');
  });

  it('2 to 4: a group chat is its members\' and a Coordinator\'s, what called a bot in is that bot\'s while its turn runs, and a deleted one is nobody\'s', () => {
    const g = group();
    write(g.threadId, 'plum one');
    expect([reads(member, g.threadId), reads(hq, g.threadId)]).toEqual([['plum one'], ['plum one']]);
    expect(reads(outsider, g.threadId)).toBe(GROUP_REASON);
    write(g.threadId, 'plum for you', member, { refs: { botIds: [outsider.id] } });
    write(g.threadId, 'plum which one', outsider);
    write(g.threadId, 'plum two');
    expect(reads(outsider, g.threadId)).toEqual(['plum which one']);
    turn.set(outsider.id, g.threadId);
    expect(reads(outsider, g.threadId)).toEqual(['plum for you', 'plum which one']);
    const asked = getRoomWriter()!.find('ws1', (c) => c.title === 'plum which one')!.id;
    getRoomWriter()!.append({ workspaceId: 'ws1', threadId: g.threadId, kind: 'status', actor: { kind: 'bot', workspaceId: 'ws1', botId: member.id }, title: 'plum the second', at: now }, { replyTo: asked });
    expect(reads(outsider, g.threadId)).toEqual(['plum for you', 'plum which one', 'plum the second']);
    turn.clear();
    expect(reads(outsider, g.threadId)).toEqual(['plum which one']);
    groups.remove(g.id);
    // Their own cards there too, also in a turn that still runs in it.
    for (const b of [member, outsider, hq]) expect(reads(b, g.threadId)).toBe(GROUP_REASON);
    for (const b of [member, outsider]) {
      expect(threadTail(getRoomWriter(), 'ws1', g.threadId, 8, { dmReader: b.id })?.cards).toEqual([]);
      expect(getRoomWriter()!.find('ws1', (c) => c.title.includes('plum'), { dmReader: b.id, turnThread: g.threadId })).toBeNull();
      turn.set(b.id, g.threadId);
      expect(reads(b, g.threadId)).toBe(GROUP_REASON);
    }
    // The owner's view keeps them.
    expect(getRoomWriter()!.read('ws1', { threadId: g.threadId, owner: true }).cards).toHaveLength(5);
  });

  it('3 and 4: a bot taken out of a live chat still reads what it wrote there', () => {
    const g = group('ws1', [member, other, outsider]);
    write(g.threadId, 'plum mine', outsider);
    write(g.threadId, 'plum two');
    expect(groups.update(g.id, { memberIds: [member.id, other.id] })).toMatchObject({ ok: true });
    expect(reads(outsider, g.threadId)).toEqual(['plum mine']);
  });

  it('5 to 8: General is the room\'s, but for what is said while it is a group chat', () => {
    write('general', 'plum before');
    expect([reads(outsider, 'general'), reads(hq, 'general')]).toEqual([['plum before'], ['plum before']]);
    const g = generalGroup();
    write('general', 'plum two', other);
    write('general', 'plum to you', member, { refs: { botIds: [outsider.id] } });
    write('general', 'plum mine', outsider);
    // Main's notices that hold nobody's words, and its cards that do.
    write('general', 'Bot 1 has no workers', 'main', { notice: { code: 'workers.off', args: { bot: 'Bot 1' } }, refs: { botId: member.id } });
    write('general', 'Routine missed: plum the invoice', 'main', { refs: { routineId: 'r-1', botId: member.id } });
    write('general', 'Worker for plum could not start', 'main', { notice: { code: 'worker.startFailed', args: { title: 'plum' } }, refs: { factId: 'f-1', botId: member.id } });
    write('general', 'What the turn was told: plum', 'main');
    const own = ['plum to you', 'plum mine', 'Bot 1 has no workers'];
    expect(reads(outsider, 'general')).toEqual(own);
    expect([reads(member, 'general'), reads(hq, 'general')].map((x) => x.length)).toEqual([8, 8]);
    now = 2_000;
    groups.remove(g.id);
    now = 3_000;
    write('general', 'plum after');
    for (const b of [member, outsider, hq]) expect(reads(b, 'general'), b.name).toEqual(['plum after']);
    expect(threadTail(getRoomWriter(), 'ws1', 'general', 8, { dmReader: outsider.id })?.cards.map((c) => c.title)).toEqual(['plum after']);
  });

  it('9: while the group chats cannot be read, no bot reads General, its own cards and those naming it neither', async () => {
    const g = generalGroup();
    write('general', 'plum');
    write('general', 'plum mine', outsider);
    write('general', 'plum to you', member, { refs: { botIds: [outsider.id] } });
    write('general', 'Bot 1 has no workers', 'main', { notice: { code: 'workers.off', args: { bot: 'Bot 1' } }, refs: { botId: member.id } });
    now = 2_000;
    groups.remove(g.id);
    await groups.flush();
    const whole = fs.readFileSync(groupsFilePath(dir), 'utf8');
    fs.writeFileSync(groupsFilePath(dir), 'not json');
    groups.load();
    now = 3_000;
    write('general', 'plum since', outsider);
    turn.set(outsider.id, 'general');
    for (const b of [member, outsider, hq]) expect(reads(b, 'general'), b.name).toEqual([]);
    // Once it can be read again, what was said after the deletion is there.
    fs.writeFileSync(groupsFilePath(dir), whole);
    groups.load();
    for (const b of [member, outsider, hq]) expect(reads(b, 'general'), b.name).toEqual(['plum since']);
  });

  it('9: with an entry of the file unreadable, the General it may have been is closed the same', async () => {
    write('general', 'plum');
    fs.mkdirSync(path.join(dir, 'factory'), { recursive: true });
    fs.writeFileSync(groupsFilePath(dir), JSON.stringify({ version: 1, migrated: true, groups: [{ id: 'broken', workspaceId: 'ws1' }, { id: 'grp-0000beef', workspaceId: 'ws2', threadId: 'group:grp-0000beef' }] }));
    groups.load();
    expect(reads(outsider, 'general')).toEqual([]);
    // Another room's stays open, and the broken entry is kept by the next save.
    write('general', 'plum', 'owner', {}, 'ws2');
    expect(reads(abroad, 'general', 'ws2')).toEqual(['plum']);
    await groups.flush();
    groups.load();
    expect(reads(outsider, 'general')).toEqual([]);
    // A second one of the same id is not loaded either.
    const whole = { id: 'grp-0000cafe', workspaceId: 'ws1', name: 'Ship', memberIds: [member.id, other.id], threadId: 'general', createdAt: 1, updatedAt: 1 };
    fs.writeFileSync(groupsFilePath(dir), JSON.stringify({ version: 1, migrated: true, groups: [whole, { ...whole, workspaceId: 'ws2' }] }));
    groups.load();
    expect([reads(member, 'general'), reads(abroad, 'general', 'ws2')]).toEqual([['plum'], []]);
    fs.writeFileSync(groupsFilePath(dir), JSON.stringify({ version: 1, migrated: true, groups: {} }));
    groups.load();
    expect(reads(abroad, 'general', 'ws2')).toEqual([]);
  });

  it('10 and 16: a PR\'s thread is the room\'s, and so is work asked for there', () => {
    const pr = 'pr:github.com/acme/app#12' as ThreadId;
    write(pr, 'plum', 'main', { refs: { threadId: `dm:${member.id}` } });
    task('t-1', member, pr);
    write('task:t-1', 'plum stopped', 'main');
    for (const b of [outsider, hq]) expect([reads(b, pr), reads(b, 'task:t-1')]).toEqual([['plum'], ['plum stopped']]);
  });

  it('11 and 19: work from a 1:1 is its bot\'s and those\' that take part, also once its record is gone', () => {
    handoff('h-1', member, part, `dm:${member.id}`);
    task('t-1', part, 'handoff:h-1');
    write('handoff:h-1', 'plum report', part);
    write('task:t-1', 'plum stopped', 'main');
    for (const pruned of [false, true]) {
      if (pruned) prune();
      for (const t of ['handoff:h-1', 'task:t-1'] as ThreadId[]) {
        for (const b of [outsider, hq]) expect(reads(b, t), `${t} ${pruned}`).toBe(WORK_REASON);
        for (const b of [member, part]) expect(reads(b, t), `${t} ${pruned}`).toHaveLength(1);
      }
    }
    // A refusal makes nobody part, on a card or in the record.
    handoff('h-2', member, outsider, `dm:${member.id}`, { status: 'refused' });
    write('handoff:h-2', 'plum refused', 'main', { kind: 'refusal', refs: { botId: outsider.id } });
    expect(reads(outsider, 'handoff:h-2')).toBe(WORK_REASON);
  });

  it('12, 13 and 19: work from a group chat is its members\', those\' that take part and a Coordinator\'s; of a deleted one only theirs that take part, until it is closed', () => {
    const g = group();
    task('t-1', part, g.threadId);
    write('task:t-1', 'plum stopped', 'main');
    write('task:t-1', 'plum noted', part);
    const both = ['plum stopped', 'plum noted'];
    const row = records.tasks.get('t-1') as { status?: string };
    for (const pruned of [false, true]) {
      if (pruned) prune();
      for (const b of [member, part, hq]) expect(reads(b, 'task:t-1'), b.name).toEqual(both);
      expect(reads(outsider, 'task:t-1')).toBe(WORK_REASON);
    }
    groups.remove(g.id);
    records.tasks.set('t-1', row);
    for (const b of [member, outsider, hq]) expect(reads(b, 'task:t-1')).toBe(WORK_REASON);
    for (const status of ['working', 'input_required', 'review_requested', 'failed']) {
      row.status = status;
      expect(reads(part, 'task:t-1'), status).toEqual(both);
    }
    for (const status of ['completed', 'cancelled']) {
      row.status = status;
      expect(reads(part, 'task:t-1'), status).toBe(WORK_REASON);
      // The turn that its end starts reads it.
      turn.set(part.id, 'task:t-1');
      expect(reads(part, 'task:t-1'), status).toEqual(both);
      turn.clear();
    }
    // A question in it that waits keeps it open; once the row is gone it is closed.
    const asked = write('task:t-1', 'plum which', part, { kind: 'question', state: 'open' });
    expect(asked.state).toBe('open');
    expect(reads(part, 'task:t-1')).toEqual([...both, 'plum which']);
    getRoomWriter()!.setState('ws1', asked.id, 'resolved');
    expect(reads(part, 'task:t-1')).toBe(WORK_REASON);
    prune();
    expect(reads(part, 'task:t-1')).toBe(WORK_REASON);
  });

  it('13: work on work from a deleted group chat is as that, each by its own end; work that came from elsewhere as well stays', () => {
    const g = group();
    handoff('h-1', member, part, g.threadId);
    task('t-1', part, 'handoff:h-1');
    write('handoff:h-1', 'plum asked', part);
    write('task:t-1', 'plum done', part);
    task('t-2', part, `dm:${part.id}`);
    write('task:t-2', 'plum own', part);
    write('task:t-2', 'plum linked', 'main', { refs: { threadId: g.threadId } });
    groups.remove(g.id);
    expect([reads(part, 'handoff:h-1'), reads(part, 'task:t-1')]).toEqual([['plum asked'], ['plum done']]);
    // The one that asked reads the work of the handoff it is an end of.
    expect(reads(member, 'task:t-1')).toEqual(['plum done']);
    // The handoff has its result: it goes on with the task started on it.
    records.handoffs.clear();
    expect([reads(part, 'handoff:h-1'), reads(part, 'task:t-1'), reads(member, 'task:t-1')]).toEqual([['plum asked'], ['plum done'], ['plum done']]);
    (records.tasks.get('t-1') as { status?: string }).status = 'completed';
    for (const t of ['handoff:h-1', 'task:t-1'] as ThreadId[]) for (const b of [part, member]) expect(reads(b, t), t).toBe(WORK_REASON);
    expect(reads(part, 'task:t-2')).toEqual(['plum own', 'plum linked']);
  });

  it('13: a plan from a deleted group chat stays its bot\'s while a worker of it runs, and in the turn that worker\'s end starts', () => {
    const g = group();
    const plan = write('plan:p-1', 'plum plan', member, { kind: 'plan', state: 'open', work: { bots: [member.id], from: g.threadId, ws: 'ws1', at: now } });
    getRoomWriter()!.setState('ws1', plan.id, 'resolved');
    for (const id of ['t-1', 't-2']) task(id, member, 'plan:p-1');
    write('task:t-1', 'plum one', 'main');
    groups.remove(g.id);
    const end = (id: string) => { (records.tasks.get(id) as { status?: string }).status = 'completed'; };
    end('t-1');
    // The part that is done is of the plan, which goes on.
    expect([reads(member, 'plan:p-1'), reads(member, 'task:t-1')]).toEqual([['plum plan'], ['plum one']]);
    end('t-2');
    expect([reads(member, 'plan:p-1'), reads(member, 'task:t-1')]).toEqual([WORK_REASON, WORK_REASON]);
    about.set(member.id, ['t-1']);
    expect([reads(member, 'plan:p-1'), reads(member, 'task:t-1')]).toEqual([['plum plan'], ['plum one']]);
    about.clear();
    // What it may name is as before: its own work, also once it is closed.
    const names = (b: BotProfile, t: ThreadId) => botThreadRefusal(ports, { workspaceId: 'ws1', botId: b.id }, t);
    for (const t of ['plan:p-1', 'task:t-1'] as ThreadId[]) expect([names(member, t), names(outsider, t)], t).toEqual([null, OTHERS_THREAD_REFUSAL]);
  });

  it('4 and 13: what main tells in a deleted chat of work that goes on is read by its bot in the turn there', () => {
    const g = group();
    task('t-1', part, g.threadId);
    write(g.threadId, 'plum asked');
    write(g.threadId, 'plum mine', part);
    groups.remove(g.id);
    now = 2_000;
    write(g.threadId, 'plum reported', 'main', { refs: { taskId: 't-1', botId: part.id } });
    for (const b of [part, member, hq]) expect(reads(b, g.threadId), b.name).toBe(GROUP_REASON);
    turn.set(part.id, g.threadId);
    expect(reads(part, g.threadId)).toEqual(['plum reported']);
    // Also once it has ended, in the turn that is about it.
    (records.tasks.get('t-1') as { status?: string }).status = 'cancelled';
    expect(reads(part, g.threadId)).toBe(GROUP_REASON);
    about.set(part.id, ['t-1']);
    expect(reads(part, g.threadId)).toEqual(['plum reported']);
  });

  it('4: what the owner said in a deleted group chat comes back in no fact, to the bot it was said to neither', () => {
    const g = group();
    const fact = (kind: string, more = {}): Fact => ({ id: 'f', seq: 1, kind, at: now, dedupeKey: 'k', workspaceId: 'ws1', ref: { botId: member.id }, payload: { threadId: g.threadId, text: 'plum' }, ...more }) as Fact;
    expect(ofOthersThreads(member.id)(fact('human.message'))).toBe(false);
    groups.remove(g.id);
    expect(ofOthersThreads(member.id)(fact('human.message'))).toBe(true);
    // What another bot said to it there neither; how its task stands does.
    expect(['handoff.received', 'task.done'].map((k) => ofOthersThreads(member.id)(fact(k)))).toEqual([true, false]);
    // In General by when it was said.
    const general = generalGroup();
    now = 2_000;
    groups.remove(general.id);
    const said = [1_500, 2_500].map((at) => fact('human.message', { at, payload: { text: 'plum' } }));
    expect(said.map(ofOthersThreads(member.id))).toEqual([true, false]);
    // In work from there, until that is closed.
    handoff('h-1', part, member, g.threadId);
    write('handoff:h-1', 'plum', member);
    const told = ['human.message', 'handoff.received'].map((k) => fact(k, { at: 2_500, ref: { botId: member.id, handoffId: 'h-1' }, payload: { threadId: 'handoff:h-1', text: 'plum' } }));
    expect(told.map(ofOthersThreads(member.id))).toEqual([false, false]);
    records.handoffs.clear();
    expect(told.map(ofOthersThreads(member.id))).toEqual([true, true]);
    // While the list cannot be read, nobody can tell.
    fs.mkdirSync(path.join(dir, 'factory'), { recursive: true });
    fs.writeFileSync(groupsFilePath(dir), 'not json');
    groups.load();
    expect([said[1], fact('human.message')].map(ofOthersThreads(member.id))).toEqual([true, true]);
  });

  it('13: the turn a result starts reads the work it is of; a step of a workflow that still runs is open', () => {
    const g = group();
    handoff('h-1', member, part, g.threadId);
    handoff('h-2', part, member, undefined, { opensThread: undefined, threadId: 'handoff:h-1', kind: 'result', replyTo: 'h-1' });
    task('t-1', part, 'handoff:h-1');
    write('handoff:h-1', 'plum asked', member);
    write('task:t-1', 'plum done', part);
    const row = records.tasks.get('t-1') as { status?: string; dispatch: { workflow?: object } };
    row.status = 'completed';
    groups.remove(g.id);
    closedHops.add('h-1').add('h-2');
    for (const t of ['handoff:h-1', 'task:t-1'] as ThreadId[]) expect(reads(member, t), t).toBe(WORK_REASON);
    hop.set(member.id, 'h-2');
    expect([reads(member, 'handoff:h-1'), reads(member, 'task:t-1')]).toEqual([['plum asked'], ['plum done']]);
    hop.clear();
    expect(reads(part, 'task:t-1')).toBe(WORK_REASON);
    row.dispatch.workflow = { id: 'wf-1', step: 0 };
    let state = 'active';
    setBotWorkflowStore({ get: (id: string, botId: string) => (id === 'wf-1' && botId === part.id ? { state } : null) } as unknown as BotWorkflowStore);
    expect(reads(part, 'task:t-1')).toEqual(['plum done']);
    state = 'completed';
    expect(reads(part, 'task:t-1')).toBe(WORK_REASON);
  });

  it('9 and 15: a handoff from a deleted chat is not read in a General nobody can tell of, also while it goes on', () => {
    const g = group();
    const near = bot(7, 'ws2');
    all.push(near);
    try {
      handoff('h-1', member, abroad, undefined, { opensThread: undefined, threadId: 'general', openedIn: g.threadId });
      write('general', 'plum handed on', 'main', { refs: { handoffId: 'h-1', botId: abroad.id } }, 'ws2');
      groups.remove(g.id);
      expect([reads(abroad, 'general', 'ws2'), reads(near, 'general', 'ws2')]).toEqual([['plum handed on'], []]);
      const live = ports.groups!;
      ports.groups = { byThread: () => null, roomGroupUntil: () => Infinity, chatGone: (ws, t) => (t === 'general' ? { until: Infinity, sure: false } : live.chatGone!(ws, t)) };
      expect(reads(abroad, 'general', 'ws2')).toEqual([]);
    } finally {
      all.pop();
    }
  });

  it('4: while the list of group chats cannot be read, a group chat\'s thread is as deleted, and its work is its bots\' as before', () => {
    const g = group();
    write(g.threadId, 'plum mine', member);
    task('t-1', part, g.threadId);
    write('task:t-1', 'plum done', part);
    (records.tasks.get('t-1') as { status?: string }).status = 'completed';
    fs.mkdirSync(path.join(dir, 'factory'), { recursive: true });
    fs.writeFileSync(groupsFilePath(dir), 'not json');
    groups.load();
    expect(reads(member, g.threadId)).toBe(GROUP_REASON);
    expect([reads(part, 'task:t-1'), reads(outsider, 'task:t-1')]).toEqual([['plum done'], WORK_REASON]);
  });

  it('14: work nobody noted the time of is of the deleted chat in General only when its first card is', () => {
    const g = generalGroup();
    task('t-1', part, undefined, null);
    write('task:t-1', 'plum then', part);
    now = 2_000;
    groups.remove(g.id);
    now = 3_000;
    task('t-2', part, undefined, null);
    write('task:t-2', 'plum since', part);
    for (const id of ['t-1', 't-2']) (records.tasks.get(id) as { status?: string }).status = 'completed';
    expect([reads(part, 'task:t-1'), reads(part, 'task:t-2')]).toEqual([WORK_REASON, ['plum since']]);
  });

  it('14 and 19: work from General is as General was when it was asked for, also once its record is gone', () => {
    task('t-0', part);
    write('task:t-0', 'plum zero', 'main');
    for (const b of [outsider, hq]) expect(reads(b, 'task:t-0')).toEqual(['plum zero']);
    const g = generalGroup();
    handoff('h-1', member, part);
    task('t-1', part);
    task('t-2', part, undefined, null);
    for (const t of ['handoff:h-1', 'task:t-1', 'task:t-2'] as ThreadId[]) write(t, 'plum', 'main');
    const closed = (when: string) => { for (const t of ['handoff:h-1', 'task:t-1', 'task:t-2'] as ThreadId[]) { expect(reads(outsider, t), `${t} ${when}`).toBe(WORK_REASON); expect(reads(part, t), `${t} ${when}`).toEqual(['plum']); } };
    closed('live');
    expect(reads(member, 'task:t-1')).toEqual(['plum']);
    now = 2_000;
    groups.remove(g.id);
    closed('deleted');
    now = 3_000;
    task('t-3', part);
    write('task:t-3', 'plum after', 'main');
    prune();
    // Nothing of it goes on any more.
    for (const t of ['handoff:h-1', 'task:t-1', 'task:t-2'] as ThreadId[]) for (const b of [outsider, part, member]) expect(reads(b, t), t).toBe(WORK_REASON);
    expect(reads(outsider, 'task:t-3')).toEqual(['plum after']);
  });

  it('15: work from another room is as the conversation there', () => {
    const g = generalGroup('ws1', [member, other]);
    handoff('h-1', member, abroad);
    write('handoff:h-1', 'plum', 'main', {}, 'ws2');
    const near = bot(7, 'ws2');
    all.push(near);
    try {
      expect(reads(near, 'handoff:h-1', 'ws2')).toBe(WORK_REASON);
      expect(reads(abroad, 'handoff:h-1', 'ws2')).toEqual(['plum']);
      prune();
      expect(reads(near, 'handoff:h-1', 'ws2')).toBe(WORK_REASON);
      expect(reads(hq, 'handoff:h-1', 'ws2')).toEqual(['plum']);
      expect(groups.get(g.id)).not.toBeNull();
    } finally {
      all.pop();
    }
  });

  it('15: a handoff from another room\'s group chat told of in General is read there by its ends', () => {
    generalGroup('ws1', [member, other]);
    handoff('h-1', member, abroad, undefined, { opensThread: undefined, threadId: 'general' });
    handoff('h-2', abroad, member, undefined, { opensThread: undefined, threadId: 'general', replyTo: 'h-1' });
    for (const id of ['h-1', 'h-2']) write('general', `plum ${id}`, 'main', { refs: { handoffId: id } }, 'ws2');
    write('general', 'plum here', 'owner', {}, 'ws2');
    const near = bot(7, 'ws2');
    all.push(near);
    try {
      const told = (payload: Record<string, unknown>): Fact => ({ id: 'f', seq: 1, kind: 'handoff.received', at: now, dedupeKey: 'k', workspaceId: 'ws2', ref: { handoffId: 'h-1' }, payload: { threadId: 'general', title: 'plum', ...payload } });
      const hidden = ofOthersThreads(near.id);
      expect([told({ fromWorkspaceId: 'ws1' }), told({ fromWorkspaceId: 'ws2' }), told({}), { ...told({}), ref: {} }].map(hidden)).toEqual([true, true, true, false]);
      for (const pruned of [false, true]) {
        if (pruned) prune();
        expect(reads(near, 'general', 'ws2')).toEqual(['plum here']);
        for (const b of [abroad, hq]) expect(reads(b, 'general', 'ws2')).toHaveLength(3);
      }
    } finally {
      all.pop();
    }
  });

  it('15 and 17: what a bot starts or sends on in a turn on a handoff said in General is as the conversation that came from', () => {
    generalGroup('ws1', [member, other]);
    const [near, next] = [bot(7, 'ws2'), bot(8, 'ws2')];
    all.push(near, next);
    const plain = { opensThread: undefined, threadId: 'general' };
    const started = (id: string, handoffId: string, by = abroad) => { task(id, by); Object.assign((records.tasks.get(id) as { dispatch: object }).dispatch, { handoffId }); };
    try {
      handoff('h-1', member, abroad, undefined, plain);
      started('t-1', 'h-1');
      // Sent on without naming it: only the chain says so. And once more.
      handoff('h-2', abroad, next, undefined, { ...plain, attribution: { originator: party(member), chain: ['h-1'] } });
      started('t-2', 'h-2', next);
      // A question asked in that turn, and the owner's answer to it.
      handoff('h-3', abroad, abroad, undefined, { ...plain, kind: 'ask_person', to: { kind: 'human' }, forHop: 'h-1' });
      handoff('h-4', abroad, abroad, undefined, { ...plain, kind: 'answer', from: { kind: 'human' }, replyTo: 'h-3' });
      started('t-3', 'h-4');
      // Asked once that handoff had its result.
      handoff('h-7', abroad, abroad, undefined, { ...plain, kind: 'ask_person', to: { kind: 'human' }, turnHop: 'h-1' });
      handoff('h-8', abroad, abroad, undefined, { ...plain, kind: 'answer', from: { kind: 'human' }, replyTo: 'h-7' });
      started('t-5', 'h-8');
      // One that came in a PR's thread: what its turn says in General is the room's.
      handoff('h-5', member, abroad, undefined, { opensThread: undefined, threadId: 'pr:github.com/acme/app#7' });
      handoff('h-6', abroad, next, undefined, { ...plain, attribution: { originator: party(member), chain: ['h-5'] } });
      started('t-4', 'h-6', next);
      for (const id of ['t-1', 't-2', 't-3', 't-4', 't-5']) write(`task:${id}` as ThreadId, `plum ${id}`, 'main', {}, 'ws2');
      for (const id of ['h-2', 'h-6']) write('general', `plum ${id}`, 'main', { refs: { handoffId: id } }, 'ws2');
      const told = (id: string): Fact => ({ id: 'f', seq: 1, kind: 'handoff.received', at: now, dedupeKey: 'k', workspaceId: 'ws2', ref: { handoffId: id }, payload: { threadId: 'general', title: 'plum', fromWorkspaceId: 'ws2' } });
      // A plan proposed in such a turn, and in any other.
      const plan = (id?: string) => getRoomWriter()!.originInGeneral({ botId: next.id, workspaceId: 'ws2' }, 5, id);
      expect(plan('h-2')).toMatchObject({ bots: [next.id], from: 'general', ws: 'ws1', at: now });
      expect(plan()).toEqual({ bots: [next.id], from: 'general', ws: 'ws2', at: 5 });
      expect(plan('h-gone')).toEqual({ bots: [next.id], from: 'general', ws: 'ws2', at: 5, unsure: true });
      // The handoffs go before the rows of tasks still open.
      for (const gone of ['nothing', 'handoffs', 'all']) {
        if (gone === 'handoffs') records.handoffs.clear();
        if (gone === 'all') prune();
        if (gone !== 'nothing') {
          for (const kept of [write('task:t-1', 'plum t-1', 'main', {}, 'ws2'), write('general', 'plum h-2', 'main', { refs: { handoffId: 'h-2' } }, 'ws2')]) expect(kept.work, gone).toMatchObject({ from: 'general', ws: 'ws1' });
        }
        for (const id of ['t-1', 't-2', 't-3', 't-5']) expect(reads(near, `task:${id}` as ThreadId, 'ws2'), id).toBe(WORK_REASON);
        expect(reads(near, 'task:t-4', 'ws2')).toEqual(['plum t-4']);
        expect(reads(near, 'general', 'ws2')).toEqual(['plum h-6']);
        expect(['h-2', 'h-6'].map((id) => ofOthersThreads(near.id)(told(id)))).toEqual([true, false]);
        // Who takes part reads it, and a Coordinator of every room.
        for (const b of [abroad, hq]) expect(new Set(reads(b, 'task:t-1', 'ws2'))).toEqual(new Set(['plum t-1']));
        expect(reads(next, 'task:t-2', 'ws2')).toEqual(['plum t-2']);
      }
    } finally {
      all.splice(-2);
    }
  });

  it('14: a task whose handoff is gone counts as from its own General at the time, but only where no card says otherwise', () => {
    const [near, next] = [bot(7, 'ws2'), bot(8, 'ws2')];
    all.push(near, next);
    const started = (id: string) => { task(id, abroad); Object.assign((records.tasks.get(id) as { dispatch: object }).dispatch, { handoffId: 'h-gone' }); };
    try {
      // The worker reports for the first time once the handoff is gone.
      started('t-1');
      write('task:t-1', 'plum late', 'main', {}, 'ws2');
      expect(reads(near, 'task:t-1', 'ws2')).toEqual(['plum late']);
      generalGroup('ws2', [abroad, next]);
      expect(reads(near, 'task:t-1', 'ws2')).toBe(WORK_REASON);
      for (const b of [abroad, next]) expect(reads(b, 'task:t-1', 'ws2')).toEqual(['plum late']);
      // A card that names another room outweighs it, also for the bots of this General.
      const from = generalGroup('ws1', [member, other]);
      handoff('h-gone', member, abroad, undefined, { opensThread: undefined, threadId: from.threadId });
      started('t-2');
      write('task:t-2', 'plum early', 'main', {}, 'ws2');
      records.handoffs.clear();
      write('task:t-2', 'plum late', 'main', {}, 'ws2');
      for (const b of [near, next]) expect(reads(b, 'task:t-2', 'ws2')).toBe(WORK_REASON);
      // So is what a turn on that task starts: a task, and a plan.
      task('t-3', abroad, 'task:t-2');
      for (const c of [
        write('task:t-3', 'plum follow-up', 'main', {}, 'ws2'),
        write('plan:p-9', 'plum plan', abroad, { kind: 'plan', work: { bots: [abroad.id], from: 'task:t-2', ws: 'ws2', at: now } }, 'ws2'),
      // What they keep for good is what the card of t-2 said.
      ]) expect(c.work!.root).toEqual({ from: 'general', ws: 'ws1', at: now });
      for (const t of ['task:t-2', 'task:t-3', 'plan:p-9'] as ThreadId[]) for (const b of [near, next]) expect(reads(b, t, 'ws2'), t).toBe(WORK_REASON);
      // Where no card told it either, it stays a guess on what follows too.
      started('t-4');
      task('t-5', abroad, 'task:t-4');
      const kept = write('task:t-5', 'plum guess', 'main', {}, 'ws2').work;
      expect(kept).toMatchObject({ from: 'task:t-4', root: { from: 'general', ws: 'ws2', unsure: true } });
      expect(reads(next, 'task:t-5', 'ws2')).toEqual(['plum guess']);
      expect(reads(near, 'task:t-5', 'ws2')).toBe(WORK_REASON);
      // A plan of a turn whose own handoff is gone: its later cards keep that.
      write('plan:p-10', 'plum plan', abroad, { kind: 'plan', work: getRoomWriter()!.originInGeneral({ botId: abroad.id, workspaceId: 'ws2' }, now, 'h-gone') }, 'ws2');
      expect(write('plan:p-10', 'plum dispatch', 'main', {}, 'ws2').work).toMatchObject({ from: 'general', ws: 'ws2', unsure: true });
      expect(reads(near, 'plan:p-10', 'ws2')).toBe(WORK_REASON);
    } finally {
      all.splice(-2);
    }
  });

  it('14: what a turn on a handoff that is gone starts is as the handoff\'s own card kept it', () => {
    const [near, next] = [bot(7, 'ws2'), bot(8, 'ws2')];
    all.push(near, next);
    generalGroup('ws1', [member, other]);
    generalGroup('ws2', [abroad, next]);
    try {
      handoff('h-1', member, abroad, undefined, { opensThread: undefined, threadId: 'general' });
      write('general', 'plum handed on', 'main', { refs: { handoffId: 'h-1' } }, 'ws2');
      records.handoffs.clear();
      task('t-1', abroad);
      Object.assign((records.tasks.get('t-1') as { dispatch: object }).dispatch, { handoffId: 'h-1' });
      const from = { from: 'general', ws: 'ws1', at: now, bots: [abroad.id] };
      expect(write('task:t-1', 'plum late', 'main', {}, 'ws2').work).toEqual(from);
      expect(getRoomWriter()!.originInGeneral({ botId: abroad.id, workspaceId: 'ws2' }, 5, 'h-1')).toEqual(from);
      // The next one over it too.
      handoff('h-3', abroad, next, undefined, { opensThread: undefined, threadId: 'general', attribution: { originator: party(member), chain: ['h-1'] } });
      expect(write('general', 'plum sent on', 'main', { refs: { handoffId: 'h-3' } }, 'ws2').work).toMatchObject({ from: 'general', ws: 'ws1', at: now });
      // One that came in a thread of its own says nothing of what was started in General on purpose.
      handoff('h-2', member, abroad, `dm:${member.id}` as ThreadId);
      write('handoff:h-2', 'plum', 'main', {}, 'ws2');
      records.handoffs.clear();
      task('t-2', abroad);
      Object.assign((records.tasks.get('t-2') as { dispatch: object }).dispatch, { handoffId: 'h-2' });
      expect(write('task:t-2', 'plum', 'main', {}, 'ws2').work).toMatchObject({ from: 'general', ws: 'ws2', unsure: true });
      // Not a member of ws1's group chat, so not by this General either.
      expect(reads(next, 'task:t-1', 'ws2')).toBe(WORK_REASON);
      expect(reads(abroad, 'task:t-1', 'ws2')).toEqual(['plum late']);
    } finally {
      all.splice(-2);
    }
  });

  it('15 and 16: an answer that names General is of the thread its first hop was said in', () => {
    generalGroup('ws1', [member, other]);
    const chat = group('ws1', [member, other]);
    const near = bot(7, 'ws2');
    all.push(near);
    try {
      for (const [id, threadId] of [['pr', 'pr:github.com/acme/app#7'], ['chat', chat.threadId]]) {
        handoff(`h-${id}`, member, abroad, undefined, { opensThread: undefined, threadId });
        handoff(`h-${id}2`, abroad, member, undefined, { opensThread: undefined, threadId: 'general', replyTo: `h-${id}` });
        write('general', `plum ${id}`, 'main', { refs: { handoffId: `h-${id}2` } }, 'ws2');
      }
      expect(reads(near, 'general', 'ws2')).toEqual(['plum pr']);
      for (const b of [abroad, hq]) expect(reads(b, 'general', 'ws2')).toEqual(['plum pr', 'plum chat']);
    } finally {
      all.pop();
    }
  });

  it('a guest workspace\'s room is its own bots\', by the same rows, and a Coordinator reads its own room by them too', () => {
    const [inside, second] = [bot(8, 'ws-guest'), bot(9, 'ws-guest')];
    all.push(inside, second);
    noteGuestRecordWorkspaces(['ws-guest']);
    try {
      write('general', 'plum', 'owner', {}, 'ws-guest');
      write(`dm:${second.id}` as ThreadId, 'plum one to one', 'owner', {}, 'ws-guest');
      expect(reads(inside, 'general', 'ws-guest')).toEqual(['plum']);
      expect(reads(inside, `dm:${second.id}` as ThreadId, 'ws-guest')).toBe('another bot\'s 1:1 with the owner is read only by that bot');
      expect(handleRoomRead({ workspaceId: 'ws-guest' }, as(hq), deps())).toMatchObject({ code: 'cross_workspace', message: 'a guest workspace\'s room is read only from inside it' });
    } finally {
      __resetGuestWorkspacesForTesting();
      all.splice(-2);
    }
    const near = bot(10, 'hq');
    all.push(near);
    try {
      write(`dm:${near.id}` as ThreadId, 'plum', 'owner', {}, 'hq');
      write('general', 'plum', 'owner', {}, 'hq');
      expect(reads(hq, 'general', 'hq')).toEqual(['plum']);
      expect(reads(hq, `dm:${near.id}` as ThreadId, 'hq')).toBe('another bot\'s 1:1 with the owner is read only by that bot');
    } finally {
      all.pop();
    }
  });

  it('19: cards from before the origin was kept get it at the start from what is on record, once, and no guess', async () => {
    now = Date.now();
    const g = group();
    write('task:t-1', 'plum one', 'main');
    write('task:t-1', 'plum two', part);
    write('handoff:h-1', 'plum three', 'main');
    write('general', 'plum four', 'main', { refs: { handoffId: 'h-1' } });
    write('task:t-gone', 'plum five', 'main');
    write('pr:github.com/acme/app#1', 'plum six', 'main');
    const raw = () => fs.readFileSync(path.join(dir, 'factory', 'rooms', 'ws1.jsonl'), 'utf8');
    expect(raw()).not.toContain('"work"');
    task('t-1', part, g.threadId);
    handoff('h-1', member, part, `dm:${member.id}`);
    // A stop before its room was written leaves the file as it was.
    const before = raw();
    const stopped = getRoomWriter()!.fillWork(() => Promise.reject(new Error('quit')));
    await expect(stopped).rejects.toThrow('quit');
    expect(raw()).toBe(before);
    expect(await getRoomWriter()!.fillWork()).toBe(4);
    const after = raw();
    expect(await getRoomWriter()!.fillWork()).toBe(0);
    expect(raw()).toBe(after);
    prune();
    void mod.dispose?.();
    mod = createRoomModule({ wmuxDir: () => dir, getMainWindow: () => null }, () => ports);
    mod.start?.();
    const cards = getRoomWriter()!.read('ws1').cards;
    expect(cards.map((c) => [c.title, c.seq, c.work?.from])).toEqual([['plum one', 1, g.threadId], ['plum two', 2, g.threadId], ['plum three', 3, `dm:${member.id}`], ['plum four', 4, `dm:${member.id}`], ['plum five', 5, undefined], ['plum six', 6, undefined]]);
    for (const t of ['task:t-1', 'handoff:h-1'] as ThreadId[]) expect(reads(outsider, t)).toBe(WORK_REASON);
    expect(reads(outsider, 'task:t-gone')).toEqual(['plum five']);
  });

  it('19: the handoffs\' start fills them in', async () => {
    write('handoff:h-1', 'plum', 'main');
    handoff('h-1', member, part, `dm:${member.id}`);
    const fill = vi.spyOn(getRoomWriter()!, 'fillWork');
    const starting = createHandoffModule({ wmuxDir: () => dir }, () => ({ ...ports, wakes: { enqueue: () => null } }));
    await starting.start?.();
    expect(fill).toHaveBeenCalledTimes(1);
    await fill.mock.results[0].value;
    void starting.dispose?.();
  });

  it('a bot\'s search meets a room that the start has loaded', async () => {
    now = Date.now();
    write('general', 'plum', member);
    void mod.dispose?.();
    mod = createRoomModule({ wmuxDir: () => dir, getMainWindow: () => null }, () => ports);
    mod.start?.();
    const fill = vi.spyOn(getRoomWriter()!, 'fillWork');
    const starting = createHandoffModule({ wmuxDir: () => dir }, () => ({ ...ports, wakes: { enqueue: () => null } }));
    await starting.start?.();
    await fill.mock.results[0].value;
    // Nothing is read from the disk any more.
    fs.rmSync(path.join(dir, 'factory', 'rooms', 'ws1.jsonl'));
    expect((handleRoomSearch({ query: 'plum' }, as(member), deps()) as { hits: unknown[] }).hits).toHaveLength(1);
    void starting.dispose?.();
  });

  it('17 and 18: work from other work is as that work, and work nothing is known of is the room\'s', () => {
    handoff('h-1', member, part, `dm:${member.id}`);
    task('t-1', other, 'handoff:h-1');
    write('task:t-1', 'plum inner', 'main');
    expect(reads(outsider, 'task:t-1')).toBe(WORK_REASON);
    expect(reads(member, 'task:t-1')).toEqual(['plum inner']);
    for (const t of ['plan:p-1', 'report:r-1', 'handoff:h-9', 'task:t-9'] as ThreadId[]) {
      write(t, 'plum', member);
      expect(reads(outsider, t)).toEqual(['plum']);
    }
  });

  it('17 and 19: a task keeps where the work it is from came from, when nothing is left of that work', () => {
    handoff('h-1', member, part, `dm:${member.id}`);
    task('t-1', part, 'handoff:h-1');
    write('task:t-1', 'plum inner', 'main');
    prune();
    for (const b of [outsider, hq]) expect(reads(b, 'task:t-1')).toBe(WORK_REASON);
    for (const b of [member, part]) expect(reads(b, 'task:t-1')).toEqual(['plum inner']);
  });

  it('18: work that does not exist answers as work of others does', () => {
    for (const t of ['task:t-none', 'handoff:h-none', 'plan:p-none'] as ThreadId[]) expect(reads(outsider, t)).toBe(WORK_REASON);
    // Its own that has no card yet, and one of a guest's turn it is in, are there.
    task('t-2', outsider, `dm:${outsider.id}`);
    expect(reads(outsider, 'task:t-2')).toEqual([]);
    turn.set(outsider.id, 'handoff:h-none');
    expect(reads(outsider, 'handoff:h-none')).toEqual([]);
  });

  it('a plan is as the conversation it was proposed in, and stays so when its first card is gone', () => {
    const plan = (id: string, from: ThreadId) => write(`plan:${id}` as ThreadId, 'plum plan', member, { kind: 'plan', work: { bots: [member.id], from, ws: 'ws1', at: now } });
    const g = group();
    plan('p-1', `dm:${member.id}`);
    plan('p-2', g.threadId);
    plan('p-3', 'general');
    for (const id of ['p-1', 'p-2', 'p-3']) {
      const later = write(`plan:${id}` as ThreadId, 'plum correction');
      expect(later.work).toMatchObject({ bots: [member.id] });
    }
    expect([reads(outsider, 'plan:p-1'), reads(hq, 'plan:p-1'), reads(outsider, 'plan:p-2')]).toEqual([WORK_REASON, WORK_REASON, WORK_REASON]);
    for (const b of [member, other, hq]) expect(reads(b, 'plan:p-2')).toHaveLength(2);
    expect(reads(outsider, 'plan:p-3')).toHaveLength(2);
    // One proposed in a piece of work keeps where that came from, when nothing is left of it.
    handoff('h-1', member, part, `dm:${member.id}`);
    plan('p-4', 'handoff:h-1');
    prune();
    for (const b of [outsider, hq]) expect(reads(b, 'plan:p-4')).toBe(WORK_REASON);
    expect(reads(member, 'plan:p-4')).toEqual(['plum plan']);
    // Sent on to another room, it is as it is at home.
    expect(write('plan:p-1', 'plum dispatch', 'main', {}, 'ws2').work).toMatchObject({ from: `dm:${member.id}`, ws: 'ws1' });
  });

  it('20: a guest\'s card in a General that is a group chat is no notice', () => {
    generalGroup();
    write('general', 'plum guest', 'main', { kind: 'guest', guest: { guestId: '0b5f6a7e-1c2d-4e3f-8a9b-0c1d2e3f4a5b', name: 'G' } });
    const guests = (b: BotProfile) => getRoomWriter()!.read('ws1', { dmReader: b.id, guests: true }).cards.length;
    expect([guests(member), guests(outsider)]).toEqual([1, 0]);
  });

  it('what says where work comes from is main\'s: no bot is shown it', () => {
    now = Date.now();
    task('t-1', part);
    write('task:t-1', 'plum', 'main');
    expect(getRoomWriter()!.read('ws1', { threadId: 'task:t-1' }).cards[0]).toMatchObject({ work: { bots: [part.id], from: 'general', ws: 'ws1', at: now } });
    expect((handleRoomRead({ threadId: 'task:t-1' }, as(outsider), deps()) as { cards: RoomCard[] }).cards[0]).not.toHaveProperty('work');
    // And it is read back from the file.
    void mod.dispose?.();
    mod = createRoomModule({ wmuxDir: () => dir, getMainWindow: () => null }, () => ports);
    mod.start?.();
    expect(getRoomWriter()!.read('ws1', { threadId: 'task:t-1' }).cards[0]).toMatchObject({ work: { bots: [part.id], from: 'general', ws: 'ws1', at: now } });
  });

  it('fact_poll follows the same rows', async () => {
    generalGroup();
    handoff('h-1', member, part, `dm:${member.id}`);
    const fact = (seq: number, kind: Fact['kind'], payload: Record<string, unknown>, ref: Fact['ref'] = {}): Fact => ({ id: `f-${seq}`, seq, kind, at: now, dedupeKey: `k${seq}`, workspaceId: 'ws1', ref, payload });
    const facts = [
      fact(1, 'human.correction', { threadId: 'general', note: 'plum' }),
      fact(2, 'human.correction', { threadId: 'handoff:h-1', note: 'plum' }),
      fact(3, 'human.correction', { threadId: 'pr:github.com/acme/app#12', note: 'plum' }),
      fact(4, 'human.correction', { threadId: 'handoff:h-1', note: 'plum' }, { botId: outsider.id }),
    ];
    const log = { readWhere: (since: number, match: (f: Fact) => boolean) => ({ facts: facts.filter((f) => f.seq > since && match(f)), nextSeq: 4 }), subscribe: () => () => undefined, latestSeq: () => 4 };
    const poll = async (b: BotProfile) => ((await handleFactPoll(log as never, { sinceSeq: 0 }, as(b), () => null, (id) => id === hq.id, () => () => true)) as { facts: Fact[] }).facts.map((f) => f.seq);
    expect([await poll(outsider), await poll(part), await poll(hq)]).toEqual([[3, 4], [2, 3, 4], [1, 3]]);
    // In a turn that runs in that work.
    turn.set(outsider.id, 'handoff:h-1');
    expect(await poll(outsider)).toEqual([2, 3, 4]);
  });
});
