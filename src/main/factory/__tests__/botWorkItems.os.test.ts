import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BotWorkItemStore, botAdd, botLink, fileBytes, linkStartedTask, ownerStatus, parseWorkItems, taskItemRefusal, workItemsFile } from '../botWorkItems';
import { registerWorkItemRpc, WORK_ITEM_TEXT_REFUSAL, type WorkItemPorts } from '../botWorkItemsModule';
import { __resetFactoryStopForTesting } from '../factoryStop';
import { WORK_ITEM_LIMITS, WORK_ITEM_RPC, type WorkItemsFile } from '../../../shared/botWorkItem';
import type { BotProfile } from '../../../shared/bot';
import type { Handoff } from '../../../shared/handoff';
import type { BotTaskPr } from '../../../shared/botTask';
import type { LedgerEntry } from '../../../shared/ledger';
import type { RpcContext } from '../../../shared/rpc';
import type { FactoryRouter } from '../factoryHost';
import type { GuestProvenance } from '../wakeTaint';
import { __resetConversationMarksForTesting, conversationFolders, conversationNoted, conversationRemembers, foldersOfOrigins, noteConversationSaved, noteWordsShown, setConversationMarkSaver, setSavedTextFolders, startConversation, takeMarkRefusals } from '../conversationMarks';
import { getSavedFrom } from '../savedFrom';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false, on: vi.fn() }, ipcMain: { handle: vi.fn(), on: vi.fn() } }));

const BOT = 'bot-0000000a';
const OTHER = 'bot-0000000b';
const WS = 'ws-owner';
const context: RpcContext = { origin: 'local', commanderWorkspace: WS, bot: { botId: BOT, workspaceId: WS, role: 'maintainer' } };

let dir: string;
let guest: GuestProvenance;
let wakeTainted: () => boolean;
let convTainted: boolean;
let wakeId: string;
let rows: Partial<LedgerEntry>[];
let handoffs: Map<string, Handoff | null>;
let cards: Map<string, string>;
let prs: Map<string, BotTaskPr>;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-items-'));
  guest = false; wakeTainted = () => false; convTainted = false; wakeId = 'wake-1';
  rows = []; handoffs = new Map(); cards = new Map(); prs = new Map();
  __resetFactoryStopForTesting();
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const ask = (id: string, from: string, status: Handoff['status'] = 'delivered'): Handoff => ({
  version: 1, id, runId: 'r', threadId: 'general', depth: 0, hopsInRun: 0,
  from: { kind: 'bot', botId: from, workspaceId: WS }, to: { kind: 'human' }, kind: 'ask_person',
  attribution: { originator: { kind: 'human' }, chain: [] }, landing: 'room', payload: { title: 'q', body: 'b' }, status, createdAt: 1, updatedAt: 1,
} as Handoff);

function harness(store = new BotWorkItemStore(dir)) {
  const ports: WorkItemPorts = {
    store,
    profile: (id) => ({ id, workspaceId: WS, enabled: true } as BotProfile),
    turn: () => ({ wakeId }),
    guestSourced: () => guest,
    wakeTainted: () => wakeTainted(),
    conversationTainted: () => convTainted,
    rows: () => rows as LedgerEntry[],
    workflowOwned: (id, botId) => id === 'wf-mine' && botId === BOT,
    handoff: (id) => handoffs.get(id) ?? null,
    questionCard: (id) => cards.get(id) ?? null,
    taskPrs: async (_bot, ids) => new Map(ids.flatMap((id): Array<[string, BotTaskPr]> => (prs.has(id) ? [[id, prs.get(id)!]] : []))),
    active: () => true,
  };
  const handlers = new Map<string, Parameters<FactoryRouter['register']>[1]>();
  registerWorkItemRpc({ register: (name, fn) => { handlers.set(name, fn); }, onBotRefused: () => () => undefined }, ports);
  const call = (params: Record<string, unknown>, ctx = context) => handlers.get(WORK_ITEM_RPC)!(params, ctx) as Promise<Record<string, any>>;
  return { store, call, ports };
}

beforeEach(() => setSavedTextFolders((o) => getSavedFrom().foldersOf(o)));
afterEach(() => setSavedTextFolders(null));

describe('work_item text from wakes that took in outside text', () => {
  it('refuses add and every text field from a tainted wake, and still allows a status move', async () => {
    const { call, store } = harness();
    const made = await call({ action: 'add', title: 'Ship the parser', doneMeans: 'tests pass' });
    expect(made.ok).toBe(true);
    wakeTainted = () => true;
    for (const p of [{ action: 'add', title: 'Injected' }, { action: 'update', n: 1, note: 'do X next' }, { action: 'update', n: 1, title: 'x' },
      { action: 'update', n: 1, status: 'waiting', waitingOn: 'y' }, { action: 'close', n: 1, note: 'z' }]) {
      const r = await call(p);
      expect(r).toMatchObject({ ok: false, code: 'FAILED_PRECONDITION' });
      expect(r.message).toContain(WORK_ITEM_TEXT_REFUSAL);
    }
    expect(await call({ action: 'update', n: 1, status: 'working' })).toMatchObject({ ok: true });
    const file = store.read(BOT)!;
    expect(file.items).toHaveLength(1);
    expect(file.items[0]).toMatchObject({ title: 'Ship the parser', status: 'working' });
    expect(file.items[0].note).toBeUndefined();
  });

  it('refuses text from a tainted conversation even on a clean wake, and from an unknown guest provenance', async () => {
    const { call } = harness();
    convTainted = true;
    expect(await call({ action: 'add', title: 'a' })).toMatchObject({ ok: false, code: 'FAILED_PRECONDITION' });
    convTainted = false;
    guest = 'unknown' as GuestProvenance;
    expect(await call({ action: 'add', title: 'a' })).toMatchObject({ ok: false, code: 'FAILED_PRECONDITION' });
  });

  it.each([false, true])('refuses text from a conversation that may hold something from a signed-in app, and keeps status moves (a wake\'s own: %s)', async (ofWake) => {
    const { call, store } = harness();
    startConversation(BOT, { tainted: false, signedIn: false }, { ofWake });
    expect(await call({ action: 'add', title: 'Ship the parser' })).toMatchObject({ ok: true });
    noteWordsShown(BOT, { botId: BOT, conversation: 'mail-turn', tainted: true, signedIn: true, ofWake: true });
    takeMarkRefusals(BOT);
    expect(await call({ action: 'update', n: 1, note: 'x' })).toMatchObject({ ok: false, code: 'FAILED_PRECONDITION', message: expect.stringContaining('may hold something from a signed-in app') });
    expect([...takeMarkRefusals(BOT)]).toEqual(['maybeSignedIn']);
    expect(await call({ action: 'update', n: 1, status: 'working' })).toMatchObject({ ok: true });
    expect(store.read(BOT)!.items[0].note).toBeUndefined();
    __resetConversationMarksForTesting();
  });

  it('fails closed when the gate throws, and judges the gate again inside the write', async () => {
    const { call, store } = harness();
    wakeTainted = () => { throw new Error('boom'); };
    expect(await call({ action: 'add', title: 'a' })).toMatchObject({ ok: false });
    let calls = 0;
    // Clean at the first check, tainted by the time the write runs.
    wakeTainted = () => (calls++ === 0 ? false : true);
    expect(await call({ action: 'add', title: 'a' })).toMatchObject({ ok: false, code: 'FAILED_PRECONDITION' });
    expect(store.read(BOT)!.items).toHaveLength(0);
  });

  it('masks or refuses secrets in text', async () => {
    const { call } = harness();
    const r = await call({ action: 'add', title: 'key', note: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789' });
    expect(r).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' });
  });
});

describe('work_item links', () => {
  it('links only the bot\'s own tasks, workflows and questions', async () => {
    const { call } = harness();
    await call({ action: 'add', title: 'a' });
    rows = [
      { id: 'task-mine', ownerWorkspaceId: WS, dispatch: { origin: { kind: 'bot', botId: BOT } } } as Partial<LedgerEntry>,
      { id: 'task-other', ownerWorkspaceId: WS, dispatch: { origin: { kind: 'bot', botId: OTHER } } } as Partial<LedgerEntry>,
      { id: 'task-owner', ownerWorkspaceId: WS, dispatch: { origin: { kind: 'owner' } } } as Partial<LedgerEntry>,
    ];
    handoffs.set('h-mine', ask('h-mine', BOT)).set('h-other', ask('h-other', OTHER));
    for (const [kind, id] of [['task', 'task-other'], ['task', 'task-owner'], ['task', 'task-none'], ['workflow', 'wf-other'], ['ask', 'h-other']]) {
      expect(await call({ action: 'link', n: 1, link: { kind, id } })).toMatchObject({ ok: false, code: 'NOT_AUTHORIZED' });
    }
    for (const [kind, id] of [['task', 'task-mine'], ['workflow', 'wf-mine'], ['ask', 'h-mine']]) {
      expect(await call({ action: 'link', n: 1, link: { kind, id } })).toMatchObject({ ok: true });
    }
    // A pruned task reads back as gone; the item stays.
    rows = [];
    const listed = await call({ action: 'list' });
    expect(listed.items[0].links).toContainEqual({ kind: 'task', id: 'task-mine', gone: true });
  });

  it('needs_you needs an open question; its card is found once raised; the item goes back to working when it closes', async () => {
    const { call } = harness();
    await call({ action: 'add', title: 'a', status: 'working' });
    expect(await call({ action: 'update', n: 1, status: 'needs_you' })).toMatchObject({ ok: false, code: 'invalid' });
    // Queued behind the thread's open decision: no card yet.
    handoffs.set('h-1', ask('h-1', BOT, 'queued'));
    expect(await call({ action: 'link', n: 1, link: { kind: 'ask', id: 'h-1' } })).toMatchObject({ ok: true });
    const moved = await call({ action: 'update', n: 1, status: 'needs_you' });
    expect(moved.item.status).toBe('needs_you');
    expect(moved.item.links[0].cardId).toBeUndefined();
    cards.set('h-1', 'card-9');
    expect((await call({ action: 'list' })).items[0].links[0]).toMatchObject({ cardId: 'card-9' });
    handoffs.set('h-1', ask('h-1', BOT, 'answered'));
    const after = await call({ action: 'list' });
    expect(after.items[0].status).toBe('working');
  });
});

describe('work item caps', () => {
  it('refuses a new open item past the open cap rather than evicting', async () => {
    const { call, store } = harness();
    for (let i = 0; i < WORK_ITEM_LIMITS.open; i++) {
      wakeId = `wake-${Math.floor(i / 20)}`;
      expect((await call({ action: 'add', title: `item ${i}` })).ok).toBe(true);
    }
    wakeId = 'wake-last';
    expect(await call({ action: 'add', title: 'one more' })).toMatchObject({ ok: false, code: 'full' });
    expect(store.read(BOT)!.items).toHaveLength(WORK_ITEM_LIMITS.open);
  });

  it('caps the writes of one wake', async () => {
    const { call } = harness();
    for (let i = 0; i < WORK_ITEM_LIMITS.writesPerWake; i++) expect((await call({ action: 'add', title: `t${i}` })).ok).toBe(true);
    expect(await call({ action: 'add', title: 'over' })).toMatchObject({ ok: false, code: 'RESOURCE_EXHAUSTED' });
  });

  it('does not let two concurrent closes share the last write of a wake', async () => {
    const { call } = harness();
    expect((await call({ action: 'add', title: 'a' })).ok).toBe(true);
    expect((await call({ action: 'add', title: 'b' })).ok).toBe(true);
    for (let i = 2; i < WORK_ITEM_LIMITS.writesPerWake - 1; i++) expect((await call({ action: 'add', title: `t${i}` })).ok).toBe(true);
    // One write left; both closes await the PR lookup before writing.
    const [first, second] = await Promise.all([call({ action: 'close', n: 1 }), call({ action: 'close', n: 2 })]);
    expect([first.ok, second.ok].sort()).toEqual([false, true]);
    expect([first, second].find((r) => !r.ok)).toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
  });

  it('refuses a bot write past the byte cap', async () => {
    const store = new BotWorkItemStore(dir);
    const big: WorkItemsFile = { version: 1, nextN: 1, items: [] };
    // Closed items, kept for their days, fill most of the file.
    for (let i = 0; i < 80; i++) {
      botAdd(big, { title: `t${i}`, note: '한'.repeat(WORK_ITEM_LIMITS.noteChars) }, 'planned', Date.now());
      Object.assign(big.items[i], { status: 'done', closedAt: Date.now() });
    }
    fs.mkdirSync(path.dirname(workItemsFile(dir, BOT)!), { recursive: true });
    fs.writeFileSync(workItemsFile(dir, BOT)!, JSON.stringify(big));
    const { call } = harness(store);
    for (let i = 0; i < 20; i++) {
      const r = await call({ action: 'add', title: `more ${i}`, note: '한'.repeat(WORK_ITEM_LIMITS.noteChars) });
      if (!r.ok) { expect(r.code).toBe('full'); return; }
    }
    throw new Error('the byte cap never refused');
  });

  it('a flood of closes cannot push out an item the owner cancelled, nor can the bot reopen or re-add it', async () => {
    const { call, store } = harness();
    await call({ action: 'add', title: 'Rewrite the build' });
    const rev = store.read(BOT)!.items[0].revision;
    expect(await store.mutate(BOT, 'owner', (file, at) => ownerStatus(file, [{ n: 1, expectedRevision: rev }], 'cancelled', at))).toMatchObject({ ok: true });
    for (let i = 0; i < 90; i++) {
      wakeId = `flood-${Math.floor(i / 10)}`;
      const made = await call({ action: 'add', title: `f${i}` });
      await call({ action: 'close', n: made.item.n });
    }
    const kept = store.read(BOT)!.items.find((i) => i.n === 1);
    expect(kept).toMatchObject({ status: 'cancelled', cancelledByOwner: true });
    wakeId = 'after';
    expect(await call({ action: 'update', n: 1, status: 'working' })).toMatchObject({ ok: false, code: 'not_authorized' });
    expect(await call({ action: 'add', title: '  rewrite THE build ' })).toMatchObject({ ok: false, code: 'not_authorized' });
  });

  it('expires closed items after their days, never open ones, and never reuses a number', async () => {
    let now = 1_000;
    const store = new BotWorkItemStore(dir, () => now);
    const { call } = harness(store);
    await call({ action: 'add', title: 'open one' });
    await call({ action: 'add', title: 'closed one' });
    await call({ action: 'close', n: 2 });
    now += (WORK_ITEM_LIMITS.closedDays + 1) * 86_400_000;
    const made = await call({ action: 'add', title: 'new one' });
    expect(made.item.n).toBe(3);
    expect(store.read(BOT)!.items.map((i) => i.n)).toEqual([1, 3]);
  });
});

describe('the work items file', () => {
  it('is written 0600, never overwritten when unreadable, and goes with the bot', async () => {
    const { call, store } = harness();
    await call({ action: 'add', title: 'a' });
    const file = workItemsFile(dir, BOT)!;
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.writeFileSync(file, '{not json');
    const fresh = new BotWorkItemStore(dir);
    const r = await fresh.mutate(BOT, 'bot', (f, at) => botAdd(f, { title: 'b' }, 'planned', at));
    expect(r).toMatchObject({ ok: false, code: 'unavailable' });
    expect(fs.readFileSync(file, 'utf8')).toBe('{not json');
    await store.remove(BOT);
    expect(fs.existsSync(file)).toBe(false);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reads a directory it cannot search as unreadable, not as an empty list', async () => {
    const { call } = harness();
    await call({ action: 'add', title: 'a' });
    const folder = path.dirname(workItemsFile(dir, BOT)!);
    fs.chmodSync(folder, 0o000);
    try {
      expect(new BotWorkItemStore(dir).read(BOT)).toBeNull();
    } finally {
      fs.chmodSync(folder, 0o700);
    }
    expect(new BotWorkItemStore(dir).read(BOT)!.items).toHaveLength(1);
    expect(new BotWorkItemStore(dir).read('bot-0000000b')!.items).toEqual([]);
  });

  it('a refused change writes nothing of itself', async () => {
    const { call, store } = harness();
    await call({ action: 'add', title: 'a' });
    expect(await call({ action: 'update', n: 1, title: 'changed', status: 'needs_you' })).toMatchObject({ ok: false });
    expect(store.read(BOT)!.items[0].title).toBe('a');
  });
});

describe('review regressions', () => {
  it('the bot may not rename an item the owner cancelled and then add its title again', async () => {
    const { call, store } = harness();
    await call({ action: 'add', title: 'Rewrite the build' });
    const rev = store.read(BOT)!.items[0].revision;
    await store.mutate(BOT, 'owner', (file, at) => ownerStatus(file, [{ n: 1, expectedRevision: rev }], 'cancelled', at));
    expect(await call({ action: 'update', n: 1, title: 'Something else' })).toMatchObject({ ok: false, code: 'not_authorized' });
    expect(await call({ action: 'update', n: 1, note: 'x' })).toMatchObject({ ok: false, code: 'not_authorized' });
    expect(await call({ action: 'add', title: 'Rewrite the build' })).toMatchObject({ ok: false, code: 'not_authorized' });
  });

  it('the owner may not reopen past the open cap', async () => {
    const store = new BotWorkItemStore(dir);
    const { call } = harness(store);
    await call({ action: 'add', title: 'closed' });
    await call({ action: 'close', n: 1 });
    for (let i = 0; i < WORK_ITEM_LIMITS.open; i++) { wakeId = `w-${Math.floor(i / 20)}`; await call({ action: 'add', title: `o${i}` }); }
    const rev = store.read(BOT)!.items.find((i) => i.n === 1)!.revision;
    expect(await store.mutate(BOT, 'owner', (file, at) => ownerStatus(file, [{ n: 1, expectedRevision: rev }], 'working', at))).toMatchObject({ ok: false, code: 'full' });
  });

  it('an item the owner cancelled outlives the closed-item days, cut down to its title', async () => {
    let now = 1_000;
    const store = new BotWorkItemStore(dir, () => now);
    const { call } = harness(store);
    await call({ action: 'add', title: 'Rewrite the build', note: 'long words' });
    const rev = store.read(BOT)!.items[0].revision;
    await store.mutate(BOT, 'owner', (file, at) => ownerStatus(file, [{ n: 1, expectedRevision: rev }], 'cancelled', at));
    now += (WORK_ITEM_LIMITS.closedDays + 1) * 86_400_000;
    wakeId = 'later';
    expect(await call({ action: 'add', title: 'rewrite the build' })).toMatchObject({ ok: false, code: 'not_authorized' });
    const kept = store.read(BOT)!.items[0];
    expect(kept).toMatchObject({ n: 1, title: 'Rewrite the build', cancelledByOwner: true, events: [] });
    expect(kept.note).toBeUndefined();
  });

  it('measures the file as it is written, and lets the bot close items when the file is full', async () => {
    const big: WorkItemsFile = { version: 1, nextN: 1, items: [] };
    for (let i = 0; i < 2; i++) botAdd(big, { title: `t${i}` }, 'planned', 1);
    expect(fileBytes(big)).toBe(Buffer.byteLength(JSON.stringify(big, null, 2)));
    const store = new BotWorkItemStore(dir);
    const filled: WorkItemsFile = { version: 1, nextN: 1, items: [] };
    for (let i = 0; i < 90; i++) {
      botAdd(filled, { title: `t${i}`, note: '한'.repeat(WORK_ITEM_LIMITS.noteChars) }, 'planned', Date.now());
      if (i > 0) Object.assign(filled.items[i], { status: 'done', closedAt: Date.now() });
    }
    expect(fileBytes(filled)).toBeGreaterThan(WORK_ITEM_LIMITS.fileBytes);
    fs.mkdirSync(path.dirname(workItemsFile(dir, BOT)!), { recursive: true });
    fs.writeFileSync(workItemsFile(dir, BOT)!, JSON.stringify(filled));
    const { call } = harness(store);
    expect(await call({ action: 'add', title: 'more' })).toMatchObject({ ok: false, code: 'full' });
    expect(await call({ action: 'close', n: 1 })).toMatchObject({ ok: true });
  });

  it('removes the writer\'s backup with the bot', async () => {
    const { call, store } = harness();
    await call({ action: 'add', title: 'a' });
    await call({ action: 'add', title: 'b' });
    const file = workItemsFile(dir, BOT)!;
    expect(fs.existsSync(`${file}.bak`)).toBe(true);
    await store.remove(BOT);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(`${file}.bak`)).toBe(false);
  });
});

describe('a bot closing an item as done over open work', () => {
  const task = (id: string, status: LedgerEntry['status']) =>
    ({ id, status, ownerWorkspaceId: WS, dispatch: { origin: { kind: 'bot', botId: BOT } } }) as Partial<LedgerEntry>;
  async function linked(...ids: string[]) {
    const h = harness();
    await h.call({ action: 'add', title: 'ship it', status: 'working' });
    for (const id of ids) expect(await h.call({ action: 'link', n: 1, link: { kind: 'task', id } })).toMatchObject({ ok: true });
    return h;
  }

  it('is refused while a linked worker runs or its PR is open, naming each link', async () => {
    rows = [task('t-run', 'working'), task('t-pr', 'completed')];
    const { call } = await linked('t-run', 't-pr');
    prs.set('t-pr', { number: 456, state: 'open' });
    const r = await call({ action: 'close', n: 1 });
    expect(r).toEqual({ ok: false, code: 'open_work', message: '#1 still has open work: worker t-run is running; PR #456 is open. Finish it, or pass force with a reason.' });
    expect(await call({ action: 'update', n: 1, status: 'done' })).toMatchObject({ ok: false, code: 'open_work' });
    // Cancelling is not guarded.
    expect(await call({ action: 'close', n: 1, status: 'cancelled' })).toMatchObject({ ok: true });
  });

  it('passes once the worker ended and the PR merged or closed, and when state is unknown', async () => {
    rows = [task('t-a', 'input_required'), task('t-b', 'completed')];
    const { call } = await linked('t-a', 't-b');
    prs.set('t-b', { number: 7, state: 'open' });
    expect(await call({ action: 'close', n: 1 })).toMatchObject({ ok: false, message: expect.stringContaining('worker t-a is running; PR #7 is open') });
    rows = [task('t-a', 'completed'), task('t-b', 'completed')];
    prs.set('t-b', { number: 7, state: 'merged' });
    expect(await call({ action: 'close', n: 1 })).toMatchObject({ ok: true, item: { status: 'done' } });

    // Closed PR passes; a task with no row or no known PR is unknown and passes.
    rows = [task('t-c', 'completed'), task('t-d', 'completed')];
    const h2 = harness();
    await h2.call({ action: 'add', title: 'second' });
    for (const id of ['t-c', 't-d']) await h2.call({ action: 'link', n: 2, link: { kind: 'task', id } });
    prs.set('t-c', { number: 8, state: 'closed' });
    rows = [task('t-c', 'completed')];
    expect(await h2.call({ action: 'close', n: 2 })).toMatchObject({ ok: true });
  });

  it('force with a reason closes it and records the reason; force without one is refused', async () => {
    rows = [task('t-run', 'working')];
    const { call, store } = await linked('t-run');
    expect(await call({ action: 'close', n: 1, force: true })).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', message: expect.stringContaining('force needs a reason') });
    expect(await call({ action: 'close', n: 1, force: true, reason: '   ' })).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
    expect(await call({ action: 'close', n: 1, reason: 'x' })).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
    expect(await call({ action: 'close', n: 1, force: true, reason: 'x'.repeat(WORK_ITEM_LIMITS.reasonChars + 1) })).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
    expect(await call({ action: 'close', n: 1, force: true, reason: ' review-only audit; the worker belongs to the owner ' })).toMatchObject({ ok: true, item: { status: 'done' } });
    const events = store.read(BOT)!.items[0].events;
    expect(events.at(-1)).toMatchObject({ by: 'bot', kind: 'status', status: 'done', forced: true, reason: 'review-only audit; the worker belongs to the owner' });
  });

  it('a tainted wake cannot store a force reason', async () => {
    rows = [task('t-run', 'working')];
    const { call } = await linked('t-run');
    wakeTainted = () => true;
    expect(await call({ action: 'close', n: 1, force: true, reason: 'because' })).toMatchObject({ ok: false, code: 'FAILED_PRECONDITION' });
  });

  it('the owner closing an item is not guarded', async () => {
    rows = [task('t-run', 'working')];
    const { store } = await linked('t-run');
    prs.set('t-run', { number: 9, state: 'open' });
    const rev = store.read(BOT)!.items[0].revision;
    const r = await store.mutate(BOT, 'owner', (file, at) => ownerStatus(file, [{ n: 1, expectedRevision: rev }], 'done', at));
    expect(r).toMatchObject({ ok: true });
    expect(store.read(BOT)!.items[0].status).toBe('done');
  });
});

describe('an open question on an item', () => {
  async function asked() {
    handoffs.set('h-1', ask('h-1', BOT));
    const h = harness();
    await h.call({ action: 'add', title: 'ship it', status: 'working' });
    expect(await h.call({ action: 'link', n: 1, link: { kind: 'ask', id: 'h-1' } })).toMatchObject({ ok: true });
    return h;
  }

  it('blocks done, forced or not, and says what to do; cancelling is not blocked', async () => {
    const { call, store } = await asked();
    cards.set('h-1', 'card-9');
    for (const p of [{ action: 'close', n: 1 }, { action: 'update', n: 1, status: 'done' }, { action: 'close', n: 1, force: true, reason: 'enough' }]) {
      expect(await call(p)).toEqual({ ok: false, code: 'open_question', message: '#1 still has an open question to the owner: card card-9. Wait for the answer, or close it by its card with question_close when it needs none.' });
    }
    // One queued behind another question of its thread is open too.
    handoffs.set('h-1', ask('h-1', BOT, 'queued'));
    cards.clear();
    expect(await call({ action: 'close', n: 1 })).toMatchObject({ ok: false, code: 'open_question', message: expect.stringContaining('has no card yet') });
    expect(store.read(BOT)!.items[0].status).toBe('working');
    expect(await call({ action: 'close', n: 1, status: 'cancelled' })).toMatchObject({ ok: true });
  });

  it.each(['answered', 'expired'] as const)('no longer blocks once it is %s', async (status) => {
    const { call } = await asked();
    handoffs.set('h-1', ask('h-1', BOT, status));
    expect(await call({ action: 'close', n: 1 })).toMatchObject({ ok: true, item: { status: 'done' } });
  });

  it('one main cannot judge does not block, and the owner may still move the item to done', async () => {
    const { call, store, ports } = await asked();
    const rev = store.read(BOT)!.items[0].revision;
    expect(await store.mutate(BOT, 'owner', (file, at) => ownerStatus(file, [{ n: 1, expectedRevision: rev }], 'done', at))).toMatchObject({ ok: true });
    expect(await call({ action: 'update', n: 1, status: 'working' })).toMatchObject({ ok: true });
    ports.handoff = () => undefined;
    expect(await call({ action: 'close', n: 1 })).toMatchObject({ ok: true });
  });
});

describe('a task main starts for an item', () => {
  it('is linked within the format an older main reads, past the bot\'s byte cap', async () => {
    const store = new BotWorkItemStore(dir);
    const full: WorkItemsFile = { version: 1, nextN: 1, items: [] };
    for (let i = 0; i < 90; i++) {
      botAdd(full, { title: `t${i}`, note: '한'.repeat(WORK_ITEM_LIMITS.noteChars) }, 'planned', Date.now());
      if (i > 0) Object.assign(full.items[i], { status: 'done', closedAt: Date.now() });
    }
    expect(fileBytes(full)).toBeGreaterThan(WORK_ITEM_LIMITS.fileBytes);
    fs.mkdirSync(path.dirname(workItemsFile(dir, BOT)!), { recursive: true });
    fs.writeFileSync(workItemsFile(dir, BOT)!, JSON.stringify(full));
    for (let i = 0; i < 7; i++) expect(await linkStartedTask(store, BOT, 1, `t-${i}`)).toBeNull();
    // The last link is a question's, so the item can still go to needs_you.
    expect(await linkStartedTask(store, BOT, 1, 't-over')).toBe('work item #1 has room for 0 more tasks (its last link is kept for a question) and this needs 1');
    handoffs.set('h-1', ask('h-1', BOT));
    const { call } = harness(store);
    expect(await store.mutate(BOT, 'system', (f, at) => botLink(f, 1, { kind: 'ask', id: 'h-1' }, at))).toMatchObject({ ok: true });
    expect(await call({ action: 'update', n: 1, status: 'needs_you' })).toMatchObject({ ok: true });
    const raw = JSON.parse(fs.readFileSync(workItemsFile(dir, BOT)!, 'utf8'));
    expect(parseWorkItems(raw)!.items[0].links).toEqual([...Array.from({ length: 7 }, (_, i) => ({ kind: 'task', id: `t-${i}` })), { kind: 'ask', id: 'h-1' }]);
  });

  it('may take the last link once the item has a question; the refusal before that says what to do, and a full item stops no launch', async () => {
    const file: WorkItemsFile = { version: 1, nextN: 1, items: [] };
    botAdd(file, { title: 'a' }, 'working', 1);
    const link = (kind: 'ask' | 'task', id: string) => expect(botLink(file, 1, { kind, id }, 1)).toMatchObject({ ok: true });
    expect(taskItemRefusal(file, 1, 7)).toBeNull();
    expect(taskItemRefusal(file, 1, 8)).toBe('work item #1 has room for 7 more tasks (its last link is kept for a question) and this needs 8. Start fewer tasks, or start without work_item.');
    link('ask', 'h-1');
    expect(taskItemRefusal(file, 1, 7)).toBeNull();
    for (let i = 0; i < 7; i++) link('task', `t-${i}`);
    expect(taskItemRefusal(file, 1, 1)).toBe('work item #1 has room for 0 more tasks and this needs 1. Start fewer tasks, or start without work_item.');
    // The bot's own link action may still use all 8 for tasks.
    file.items[0].links = [];
    for (let i = 0; i < 8; i++) link('task', `t-${i}`);
    expect(taskItemRefusal(file, 1, 0)).toBeNull();
  });
});

describe('work_item list with closed', () => {
  const task = (id: string) =>
    ({ id, status: 'completed', ownerWorkspaceId: WS, dispatch: { origin: { kind: 'bot', botId: BOT } } }) as Partial<LedgerEntry>;

  it('lists recently closed items newest first: number, title, status and a linked PR only', async () => {
    rows = [task('t-1')];
    prs.set('t-1', { number: 77, state: 'merged' });
    const { call } = harness();
    expect((await call({ action: 'add', title: 'first', note: 'private note' })).ok).toBe(true);
    expect((await call({ action: 'add', title: 'second' })).ok).toBe(true);
    expect((await call({ action: 'add', title: 'still open' })).ok).toBe(true);
    expect(await call({ action: 'link', n: 1, link: { kind: 'task', id: 't-1' } })).toMatchObject({ ok: true });
    expect((await call({ action: 'close', n: 1 })).ok).toBe(true);
    expect((await call({ action: 'close', n: 2, status: 'cancelled' })).ok).toBe(true);
    const res = await call({ action: 'list', closed: true });
    expect(res.ok).toBe(true);
    expect(res.recentlyClosed.map((i: { n: number }) => i.n).sort()).toEqual([1, 2]);
    expect(res.recentlyClosed.find((i: { n: number }) => i.n === 1)).toEqual({ n: 1, title: 'first', status: 'done', pr: 77 });
    expect(res.recentlyClosed.find((i: { n: number }) => i.n === 2)).toEqual({ n: 2, title: 'second', status: 'cancelled' });
    expect(res.items).toBeUndefined();
  });

  it('leaves out an owner-cancelled stub kept past the closed window', async () => {
    const store = new BotWorkItemStore(dir);
    const old = Date.now() - (WORK_ITEM_LIMITS.closedDays + 1) * 86_400_000;
    const stub: WorkItemsFile = { version: 1, nextN: 2, items: [
      { n: 1, title: 'old cancelled', status: 'cancelled', revision: 2, links: [], cancelledByOwner: true, createdAt: old, updatedAt: old, closedAt: old, events: [] },
    ] };
    await store.mutate(BOT, 'system', (file) => { Object.assign(file, stub); return { ok: true }; });
    const { call } = harness(store);
    expect(await call({ action: 'list', closed: true })).toMatchObject({ ok: true, recentlyClosed: [] });
  });

  it('keeps the plain list unchanged and refuses a closed flag that is not a boolean', async () => {
    const { call } = harness();
    expect((await call({ action: 'add', title: 'a' })).ok).toBe(true);
    expect(await call({ action: 'list' })).toMatchObject({ ok: true, closed: 0 });
    expect(await call({ action: 'list', closed: 'yes' })).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
  });
});

describe('work_item words from the owner\'s connected folders', () => {
  const fresh = () => startConversation(BOT, { tainted: false, signedIn: false }, { fresh: true });
  const folders = () => (conversationNoted(BOT, 'connectedRead') ? conversationFolders(BOT) : null);
  beforeEach(() => { setConversationMarkSaver(async () => undefined); fresh(); });
  afterEach(() => { setConversationMarkSaver(null); __resetConversationMarksForTesting(); });

  it('bring the folders to the conversation that is given the item, also closed; a changed one keeps them; others bring none', async () => {
    const { call } = harness();
    await call({ action: 'add', title: 'Ship the parser' });
    await call({ action: 'list' });
    expect(folders()).toBeNull();
    await noteConversationSaved(BOT, ['connectedRead'], ['/docs/Bills']);
    expect(await call({ action: 'add', title: 'Remind Acme', note: 'owes 82,000' })).toMatchObject({ ok: true });
    fresh();
    await call({ action: 'list' });
    expect([folders(), conversationRemembers(BOT)]).toEqual([['/docs/Bills'], true]);
    // Changed in a conversation that read nothing.
    fresh();
    await call({ action: 'update', n: 2, note: 'owes 82,000 since May' });
    fresh();
    expect(foldersOfOrigins(getSavedFrom().of(BOT, ['owes 82,000 since May']) ?? ['none'])).toEqual(['/docs/Bills']);
    await call({ action: 'close', n: 2 });
    fresh();
    await call({ action: 'list', closed: true });
    expect(folders()).toEqual(['/docs/Bills']);
  });

  it('are not given when that could not be saved', async () => {
    const { call } = harness();
    await noteConversationSaved(BOT, ['connectedRead'], ['/docs/Bills']);
    await call({ action: 'add', title: 'Remind Acme of the 82,000' });
    fresh();
    setConversationMarkSaver(async () => { throw new Error('disk'); });
    const r = await call({ action: 'list' });
    expect(r).toMatchObject({ ok: false });
    expect(JSON.stringify(r)).not.toContain('82,000');
  });
});
