// A bot's card for an app (appCards.ts): who may ask, and what the owner's
// answer does. The steps behind Connect are scripted; connectApp.os.test.ts
// runs the real ones against a stand-in service.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_BOT_BUDGETS, type BotBinding } from '../../../shared/bot';
import type { Connector } from '../../../shared/botConnector';
import type { AppCardRequest, AppOffer, AppProgress } from '../../../shared/connectApp';
import type { ConnectorService } from '../../../shared/connectorServices';
import { dmThreadId } from '../../../shared/room';
import type { RpcContext } from '../../../shared/rpc';
import type { ConnectAppResult, GiveAppResult } from '../../connectors/connectApp';
import { handleLoginRequest } from '../../pipe/handlers/botSecret.rpc';
import { AppCards, type AppCardDeps } from '../appCards';
import type { BotNoticeInput } from '../botNotices';
import { RoomWriter } from '../roomWriter';

const BOT = { workspaceId: 'ws-1', botId: 'bot-0000abcd', role: 'lead' } as BotBinding;
const service = (id: string, name: string, setup: ConnectorService['setup'] = 'oauth'): ConnectorService => ({ id, name, category: 'productivity', url: `https://${id}.example/mcp`, documentation: 'https://x.example', setup });
const OFFER: AppOffer = { id: 'app-1', botId: BOT.botId, service: 'notes', connectorId: 'con-00000001', connector: 'notes', tools: [{ name: 'search' }, { name: 'fetch' }], leftOut: 3, alsoFor: [] };

/** A bot whose engine has no app_ask: only its workers use an app. */
const OTHER = () => ({ name: 'Ada', engine: { kind: 'acp' } as never, enabled: true, template: 'custom' as const, role: 'lead' as const, budget: DEFAULT_BOT_BUDGETS.lead });

let dir = '';
let writer: RoomWriter;
let notices: BotNoticeInput[];
let now = 1_000;
let connects: string[];
let answer: (r: ConnectAppResult) => void;
let given: GiveAppResult;
let signedIn: boolean;
let canceled: string[];
let works: boolean;
let clientFrom: string | undefined;
let clients: unknown[];
let progress: AppProgress | null;
let deps: AppCardDeps;
let cards: AppCards;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-app-card-'));
  writer = new RoomWriter({ dir: path.join(dir, 'rooms'), now: () => now });
  notices = []; connects = []; canceled = []; now = 1_000; signedIn = false; works = true; clientFrom = undefined; clients = []; progress = { phase: 'sign_in' };
  given = { ok: true, connectorId: 'con-00000001', tools: 2 };
  deps = {
    writer: () => writer,
    apps: () => ({
      clientFrom: () => clientFrom,
      connect: (b, s, c) => { connects.push(`${b} ${s}`); clients.push(c); return new Promise((r) => { answer = r; }); },
      signedIn: () => signedIn, works: () => works,
      progress: () => progress, approve: () => undefined, cancel: (b, s) => { canceled.push(`${b} ${s}`); }, give: () => given,
    }),
    bot: () => ({ name: 'Ada', engine: { kind: 'claude-sdk' }, enabled: true, template: 'custom', role: 'lead', budget: DEFAULT_BOT_BUDGETS.lead }),
    connectors: () => [], turn: () => 'wake-1', tainted: () => false, signedIn: () => false, ownerCard: () => undefined,
    locked: () => false, sandbox: async () => ({ ok: true }), notice: (n) => { notices.push(n); },
    services: [service('notes', 'Notes'), service('tasks', 'Tasks'), service('files', 'Files'), service('plans', 'Plans'), service('mail', 'Mail', 'google')],
    platform: 'darwin',
  };
  cards = new AppCards(deps);
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const ask = (app: string, more: Record<string, unknown> = {}) => handleLoginRequest({ service: 'app', app, why: 'to read your notes', ...more }, { origin: 'local', bot: BOT } as unknown as RpcContext, {
  store: () => null, writer: () => writer, ports: () => ({}), guestWake: () => false, signedIn: () => false, appCards: () => cards,
}) as Promise<{ ok: boolean; code?: string; message?: string; cardId?: string; duplicate?: true }>;
const card = async (app = 'notes') => (await ask(app)).cardId!;
const act = (cardId: string, a: AppCardRequest['act'], more: Partial<AppCardRequest> = {}) => {
  const r = cards.act({ workspaceId: 'ws-1', cardId, act: a, ...more });
  if (!r.ok) throw new Error(r.code);
  return r.view;
};
const settled = () => new Promise((r) => { setImmediate(r); });

describe('who may ask', () => {
  it('writes one open card, with wmux\'s title and the bot\'s reason', async () => {
    const id = await card();
    expect(writer.get('ws-1', id)).toMatchObject({ kind: 'login_request', state: 'open', title: 'Connect Notes', body: 'to read your notes', refs: { label: 'app', appId: 'notes' } });
    expect(await ask('notes')).toMatchObject({ ok: true, cardId: id, duplicate: true });
    const [a, b] = await Promise.all([ask('tasks'), ask('tasks')]);
    expect(a.cardId).toBe(b.cardId);
  });

  it.each([
    ['an app that is not on the list', 'nowhere', {}, /^app is one of: notes, tasks, files, plans, mail$/],
    ['Windows', 'notes', { platform: 'win32' }, /Windows/],
    ['a researcher', 'notes', { bot: () => ({ name: 'Ada', engine: { kind: 'claude-sdk' }, enabled: true, template: 'researcher', role: 'lead', budget: DEFAULT_BOT_BUDGETS.lead }) }, /researcher/],
    ['a bot on another engine that may start no workers', 'notes', { bot: () => ({ name: 'Ada', engine: { kind: 'acp' } as never, enabled: true, template: 'custom', role: 'lead', budget: { ...DEFAULT_BOT_BUDGETS.lead, maxConcurrentWorkers: 0 } }) }, /worker limit is 0/],
    ['a turn nobody is there for', 'notes', { turn: () => null }, /only in a turn on the owner's own words/],
    ['a conversation with outside text', 'notes', { tainted: () => true, turn: () => null }, /new conversation/],
    ['a conversation with signed-in data', 'notes', { signedIn: () => true, turn: () => null }, /new conversation/],
    ['a computer without the sandbox, for a bot on another engine', 'notes', { bot: OTHER, sandbox: async () => ({ ok: false, reason: 'no bwrap' }) }, /no bwrap/],
    ['locked sign-ins', 'notes', { locked: () => true }, /locked/],
    ['an app the bot has', 'notes', { connectors: () => [{ name: 'notes', secrets: [], remote: { url: 'https://notes.example/mcp', headers: {} }, tools: { mode: 'listed', allowed: ['search'] } } as unknown as Connector] }, /connectors \["notes"\]/],
  ] as Array<[string, string, Partial<AppCardDeps>, RegExp]>)('refuses with a reason and no card: %s', async (_what, app, over, why) => {
    Object.assign(deps, over);
    const r = await ask(app);
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(why) });
    expect(writer.openCards('ws-1', new Set(['login_request'] as const))).toEqual([]);
  });

  it.each([
    ['outside text', () => { deps.tainted = () => true; }, /new conversation/],
    ['signed-in data', () => { deps.signedIn = () => true; }, /new conversation/],
    ['the end of the turn', () => { deps.turn = () => null; }, /own words/],
    ['another turn', () => { deps.turn = () => 'wake-2'; }, /own words/],
    ['Lock all', () => { deps.locked = () => true; }, /locked/],
    ['Stop', () => { deps.bot = () => ({ name: 'Ada', engine: { kind: 'claude-sdk' }, enabled: false, template: 'custom', role: 'lead', budget: DEFAULT_BOT_BUDGETS.lead }); }, /not running/],
  ] as Array<[string, () => void, RegExp]>)('posts no card when %s comes while it looks at the sandbox', async (_what, change, why) => {
    deps.bot = OTHER;
    deps.sandbox = async () => { change(); return { ok: true }; };
    expect(await ask('notes')).toMatchObject({ ok: false, message: expect.stringMatching(why) });
    expect(writer.openCards('ws-1', new Set(['login_request'] as const))).toEqual([]);
  });

  it('a bot on Claude may ask with no worker limit and no sandbox left: it has the app looked up itself', async () => {
    deps.bot = () => ({ name: 'Ada', engine: { kind: 'claude-sdk' }, enabled: true, template: 'custom', role: 'lead', budget: { ...DEFAULT_BOT_BUDGETS.lead, maxConcurrentWorkers: 0 } });
    deps.sandbox = async () => ({ ok: false, reason: 'no bwrap' });
    const id = await card();
    // Neither the owner nor the bot is told of workers then.
    expect(act(id, 'state')).toMatchObject({ phase: 'waiting', noWorkers: true });
    deps.connectors = () => [{ name: 'notes', secrets: [], remote: { url: 'https://notes.example/mcp', headers: {} }, tools: { mode: 'listed', allowed: ['search'] } } as unknown as Connector];
    act(id, 'state');
    expect(notices[0].body).toContain('app_ask');
    expect(notices[0].body).not.toContain('worker');
    expect((await ask('notes')).message).not.toContain('worker');
  });

  it('says both uses where a worker can run', async () => {
    const id = await card();
    const view = act(id, 'state');
    expect(view.phase).toBe('waiting');
    expect(view.noWorkers).toBeUndefined();
  });

  it('takes no address, and at most three open cards', async () => {
    expect(await ask('notes', { url: 'https://evil.example' })).toMatchObject({ ok: false, code: 'invalid' });
    for (const app of ['notes', 'tasks', 'files']) await card(app);
    expect(await ask('plans')).toMatchObject({ ok: false, code: 'not_now' });
  });

  it('after Not now, asks for that app again only once the owner wrote to it', async () => {
    const said = (at: number) => { now = at; const c = writer.append({ workspaceId: 'ws-1', threadId: dmThreadId(BOT.botId), kind: 'human', actor: { kind: 'human' }, title: 'hello' })!; deps.ownerCard = () => c.id; };
    said(1_000);
    const id = await card();
    now = 2_000;
    expect(act(id, 'decline').phase).toBe('done');
    // A message that was waiting from before does not count.
    expect(await ask('notes')).toMatchObject({ ok: false, message: expect.stringContaining('does not want to connect Notes') });
    expect(await ask('tasks')).toMatchObject({ ok: true });
    // Nor does a restart make it forget; another bot was not told no.
    writer = new RoomWriter({ dir: path.join(dir, 'rooms'), now: () => now });
    cards = new AppCards(deps);
    expect(await ask('notes')).toMatchObject({ ok: false, message: expect.stringContaining('does not want to connect Notes') });
    expect(await cards.ask({ ...BOT, botId: 'bot-0000beef' }, 'notes', () => 'written')).toMatchObject({ ok: true, written: 'written' });
    said(3_000);
    expect(await ask('notes')).toMatchObject({ ok: true });
  });
});

describe('the owner\'s answer', () => {
  it('goes from waiting to done, and tells the bot as a notice with the number of tools only', async () => {
    const id = await card();
    expect(act(id, 'state').phase).toBe('waiting');
    expect(act(id, 'connect').phase).toBe('sign_in');
    act(id, 'connect'); await settled();
    expect(connects).toEqual([`${BOT.botId} notes`]);
    answer({ ok: true, offer: OFFER }); await settled();
    expect(act(id, 'state')).toMatchObject({ phase: 'offer', offer: OFFER });
    expect(writer.get('ws-1', id)?.state).toBe('open');
    expect(act(id, 'give', { offerId: 'app-1', tools: ['search', 'fetch'] }).phase).toBe('done');
    expect(writer.get('ws-1', id)?.state).toBe('resolved');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ botId: BOT.botId, topic: 'app.answered', title: 'Notes is connected for you, with 2 tools.' });
    expect(JSON.stringify(notices[0])).not.toContain('search"');
    // Pressed again, or late: nothing more happens.
    expect(act(id, 'give', { offerId: 'app-1', tools: ['search'] }).phase).toBe('done');
    expect(act(id, 'decline').phase).toBe('done');
    expect(notices).toHaveLength(1);
  });

  it('says why it ended without a connection, and lets the owner try again', async () => {
    const id = await card();
    act(id, 'connect'); await settled(); answer({ ok: false, code: 'not_signed_in' }); await settled();
    expect(act(id, 'state')).toMatchObject({ phase: 'waiting', why: 'not_signed_in' });
    expect(act(id, 'connect').phase).toBe('sign_in');
    act(id, 'cancel');
    answer({ ok: true, offer: OFFER }); await settled();
    // What a canceled try brings is not offered.
    expect(act(id, 'state')).toEqual({ bot: 'Ada', app: { id: 'notes', name: 'Notes', broad: true }, phase: 'waiting' });
    act(id, 'connect'); await settled(); answer({ ok: true, offer: OFFER }); await settled();
    given = { ok: false, code: 'bad_tools' };
    expect(act(id, 'give', { offerId: 'app-1', tools: [] }).phase).toBe('offer');
    given = { ok: false, code: 'changed' };
    expect(act(id, 'give', { offerId: 'app-1', tools: ['search'] })).toMatchObject({ phase: 'waiting', why: 'changed' });
    expect(notices).toEqual([]);
  });

  it('gives nothing for an offer that is not the one on the card', async () => {
    const id = await card(); const other = await card('tasks');
    expect(act(id, 'give', { offerId: 'app-1', tools: ['search'] })).toMatchObject({ phase: 'waiting', why: 'no_offer' });
    act(id, 'connect'); await settled(); answer({ ok: true, offer: OFFER }); await settled();
    expect(act(other, 'give', { offerId: 'app-1', tools: ['search'] })).toMatchObject({ phase: 'waiting', why: 'no_offer' });
    expect(act(id, 'give', { offerId: 'app-2', tools: ['search'] }).phase).toBe('offer');
    expect([id, other].map((c) => writer.get('ws-1', c)!.state)).toEqual(['open', 'open']);
    expect(notices).toEqual([]);
  });

  it('closes the card when the bot got the app on the Connectors page meanwhile', async () => {
    const id = await card();
    act(id, 'connect');
    await settled();
    deps.connectors = () => [{ id: 'con-00000001', name: 'my-notes', secrets: [], remote: { url: 'https://notes.example/mcp', headers: {} }, tools: { mode: 'listed', allowed: ['search'] } } as unknown as Connector];
    expect(act(id, 'state').phase).toBe('done');
    // What still ran for the card is stopped.
    expect(canceled).toEqual([`${BOT.botId} notes`]);
    answer({ ok: false, code: 'has_it' }); await settled();
    expect(notices[0]).toMatchObject({ title: 'Notes is connected for you, with 1 tool.', body: expect.stringContaining('["my-notes"]') });
  });

  it('says before the press what Connect means: a setup of its own, a sign-in that is there', async () => {
    const own = await card('mail');
    expect(act(own, 'state')).toMatchObject({ phase: 'waiting', app: { ownClient: true } });
    signedIn = true;
    expect(act(await card(), 'state').signedIn).toBe(true);
  });

  it('says when a canceled try left a sign-in stored, and stops for a removed bot', async () => {
    const id = await card();
    act(id, 'connect'); await settled(); act(id, 'cancel');
    answer({ ok: false, code: 'canceled', signedIn: true }); await settled();
    expect(act(id, 'state')).toMatchObject({ phase: 'waiting', kept: true });
    act(id, 'connect');
    await settled();
    cards.botRemoved(BOT.botId);
    expect(canceled).toHaveLength(2);
    answer({ ok: true, offer: OFFER }); await settled();
    expect(act(id, 'state')).not.toHaveProperty('offer');
    // Its card closes when it is looked at, whatever is pressed, and nothing connects.
    deps.bot = () => null;
    const tries = connects.length;
    expect(act(id, 'connect').phase).toBe('done');
    expect(connects).toHaveLength(tries);
    expect(writer.get('ws-1', id)?.state).toBe('resolved');
    expect(notices).toEqual([]);
  });

  it('a try right after Cancel waits for the canceled one to stop', async () => {
    const id = await card();
    act(id, 'connect'); await settled();
    const first = answer;
    act(id, 'cancel'); act(id, 'connect'); await settled();
    expect(connects).toHaveLength(1);
    expect(['sign_in', 'tools']).toContain(act(id, 'state').phase);
    first({ ok: false, code: 'canceled' }); await settled();
    expect(connects).toHaveLength(2);
    answer({ ok: true, offer: OFFER }); await settled();
    expect(act(id, 'state').phase).toBe('offer');
  });

  it('an app whose sign-in is gone can be asked for again, and does not count as given', async () => {
    deps.connectors = () => [{ id: 'con-00000001', name: 'notes', secrets: [], remote: { url: 'https://notes.example/mcp', headers: {} }, tools: { mode: 'listed', allowed: ['search'] } } as unknown as Connector];
    works = false;
    const id = await card();
    expect(act(id, 'state').phase).toBe('waiting');
  });

  it('says that a sign-in made from the card stays when the owner then says Not now', async () => {
    const id = await card();
    act(id, 'connect'); await settled(); answer({ ok: true, offer: OFFER, signedIn: true }); await settled();
    act(id, 'decline');
    expect(writer.find('ws-1', (c) => c.kind === 'fact')).toMatchObject({ notice: { code: 'app.declinedKept', args: { app: 'Notes' } } });
    expect(notices[0]).toMatchObject({ title: 'The owner does not want to connect Notes now.', overCap: true });
  });

  it('says so too after Cancel while the tools were still being listed', async () => {
    const id = await card();
    progress = { phase: 'tools', signedIn: true };
    act(id, 'connect'); await settled();
    expect(act(id, 'cancel')).toMatchObject({ phase: 'waiting', kept: true });
    progress = null;
    act(id, 'decline');
    expect(writer.find('ws-1', (c) => c.kind === 'fact')).toMatchObject({ notice: { code: 'app.declinedKept' } });
  });

  it('tells nobody when the answer could not be saved, and it can be pressed again', async () => {
    const id = await card();
    const real = writer;
    deps.writer = () => ({ get: (w, c) => real.get(w, c), find: () => null, openCards: () => [], append: () => null, setState: () => null });
    expect(cards.act({ workspaceId: 'ws-1', cardId: id, act: 'decline' })).toMatchObject({ ok: false, code: 'not_saved' });
    expect(notices).toEqual([]);
    deps.writer = () => real;
    expect(act(id, 'decline').phase).toBe('done');
    expect(notices).toHaveLength(1);
  });

  it('takes the owner\'s Google client once, keeps it in main for another try, and never shows it', async () => {
    const id = await card('mail');
    const seen: unknown[] = [act(id, 'state')];
    expect(seen[0]).toMatchObject({ app: { ownClient: true, guide: true } });
    expect(seen[0]).not.toHaveProperty('client');
    for (const bad of [{ clientId: 'x', clientSecret: 'GOCSPX-12345678' }, { clientId: '1-a.apps.googleusercontent.com' }, { clientId: '1-a.apps.googleusercontent.com.evil.example', clientSecret: 'GOCSPX-12345678' }]) {
      expect(act(id, 'connect', bad)).toMatchObject({ phase: 'waiting', why: 'bad_client' });
    }
    expect(connects).toEqual([]);
    seen.push(act(id, 'connect', { clientId: ' 1-a.apps.googleusercontent.com ', clientSecret: 'GOCSPX-12345678\n' })); await settled();
    expect(clients[0]).toMatchObject({ clientId: '1-a.apps.googleusercontent.com', clientSecret: 'GOCSPX-12345678', issuer: 'https://accounts.google.com', callbackPort: 42813 });
    answer({ ok: false, code: 'not_signed_in' }); await settled();
    seen.push(act(id, 'state'));
    expect(seen.at(-1)).toMatchObject({ phase: 'waiting', why: 'not_signed_in', client: {} });
    act(id, 'connect'); await settled();
    expect(clients[1]).toEqual(clients[0]);
    expect(JSON.stringify(seen)).not.toContain('GOCSPX');
    act(id, 'decline');
    now = 9_000; const c = writer.append({ workspaceId: 'ws-1', threadId: dmThreadId(BOT.botId), kind: 'human', actor: { kind: 'human' }, title: 'again' })!; deps.ownerCard = () => c.id;
    clientFrom = 'gmail';
    expect(act(await card('mail'), 'state').client).toEqual({ from: 'gmail' });
  });

  it('takes no values while a sign-in runs, and lets go of them on Lock all and when the card closes elsewhere', async () => {
    const good = { clientId: '1-a.apps.googleusercontent.com', clientSecret: 'GOCSPX-12345678' };
    const id = await card('mail');
    act(id, 'connect', good); await settled();
    act(id, 'connect', { ...good, clientId: '2-b.apps.googleusercontent.com' });
    answer({ ok: false, code: 'client_refused' }); await settled();
    act(id, 'connect'); await settled();
    expect(clients.map((c) => (c as { clientId: string }).clientId)).toEqual([good.clientId, good.clientId]);
    answer({ ok: false, code: 'client_refused' }); await settled();
    expect(act(id, 'state').client).toEqual({});
    cards.dropClients();
    expect(act(id, 'state')).not.toHaveProperty('client');
    act(id, 'connect', good); await settled();
    writer.setState('ws-1', id, 'resolved');
    expect(act(id, 'state').phase).toBe('done');
    expect(canceled).toHaveLength(1);
    expect((cards as unknown as { clients: Map<string, unknown> }).clients.size).toBe(0);
  });

  it('answers only such a card, and is waiting again after a restart', async () => {
    const id = await card();
    expect(cards.act({ workspaceId: 'ws-1', cardId: 'nope', act: 'connect' })).toMatchObject({ ok: false, code: 'invalid_card' });
    expect(cards.act({ workspaceId: 'ws-2', cardId: id, act: 'connect' })).toMatchObject({ ok: false, code: 'invalid_card' });
    act(id, 'connect');
    cards = new AppCards(deps);
    expect(act(id, 'state').phase).toBe('waiting');
    deps.locked = () => true;
    expect(act(id, 'connect')).toMatchObject({ phase: 'waiting', why: 'locked' });
  });
});
