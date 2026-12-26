// app_ask (appAsks.ts): who may have an app looked up, and what the owner and
// the bot get of it. The reader is scripted; connectors/appReader.os.test.ts runs
// it against a stand-in service, and BotRuntime.test.ts looks at the next prompt.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotBinding } from '../../../shared/bot';
import type { Connector } from '../../../shared/botConnector';
import type { ConnectorService } from '../../../shared/connectorServices';
import { dmThreadId } from '../../../shared/room';
import type { RpcContext } from '../../../shared/rpc';
import type { AppReadOutcome, AppReadRequest } from '../../connectors/appReader';
import { handleAppAsk } from '../../pipe/handlers/botSecret.rpc';
import { isAppAnswer } from '../appAnswerCard';
import { AppAsks, appsGiven, type AppAskDeps } from '../appAsks';
import { RoomWriter } from '../roomWriter';

const ADA = { workspaceId: 'ws-1', botId: 'bot-0000abcd', role: 'lead' } as BotBinding;
const DM = dmThreadId(ADA.botId);
const service = (id: string, name: string, issuer?: string): ConnectorService => ({ id, name, category: 'productivity', url: `https://${id}.example/mcp`, documentation: 'https://x.example', setup: 'oauth', ...(issuer ? { signIn: { issuer, authorizationOrigin: issuer, tokenOrigin: issuer } } : {}) });
const SERVICES = [service('calendar', 'Calendar', 'https://one.example'), service('mail', 'Mail', 'https://one.example'), service('notes', 'Notes')];
const connection = (id: string): Connector => ({
  id: `con-${id}`, name: id, transport: 'http', remote: { url: `https://${id}.example/mcp`, headers: {} }, secrets: [], tools: { mode: 'listed', allowed: ['list'] },
  scope: { kind: 'bots', botIds: [ADA.botId] }, offFor: [], enabled: true, createdAt: 1, updatedAt: 1,
});

let dir = '';
let writer: RoomWriter;
let now = 1_000;
let reads: AppReadRequest[];
let finish: (r: AppReadOutcome) => void;
let wake: string | null;
let words: string;
let costs: number[];
let stopped: string[];
let deps: AppAskDeps;
let asks: AppAsks;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-app-ask-'));
  writer = new RoomWriter({ dir: path.join(dir, 'rooms'), now: () => now });
  now = 1_000; reads = []; wake = 'wake-1'; words = 'What is on my calendar today?'; costs = []; stopped = [];
  let busy = false;
  deps = {
    writer: () => writer,
    reader: () => ({
      read: (req) => { reads.push(req); busy = true; return new Promise((r) => { finish = (o) => { busy = false; r(o); }; }); },
      stop: (id) => { stopped.push(id); finish({ ok: false, code: 'stopped', calls: 0, tools: [] }); },
      isReading: () => busy,
    }),
    bot: () => ({ name: 'Ada', enabled: true, engine: { kind: 'claude-sdk' }, workspaceId: 'ws-1' }),
    connectors: () => ['calendar', 'mail', 'notes'].map(connection), works: () => true, turn: () => wake, ownerWords: () => words, locked: () => false,
    cost: (_id, usd) => { costs.push(usd); }, workspaces: () => ['ws-1', 'ws-1'], since: () => 0, services: SERVICES, platform: 'darwin', now: () => now,
  };
  asks = new AppAsks(deps);
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const call = (app: unknown, more: Record<string, unknown> = {}, guest: boolean | 'unknown' = false) => handleAppAsk({ app, ...more }, { origin: 'local', bot: ADA } as unknown as RpcContext, {
  store: () => null, writer: () => writer, ports: () => ({}), guestWake: () => guest, appAsks: () => asks,
}) as { ok: boolean; code?: string; message?: string; next?: string };
/** Without the line that a bot reads an app by itself (once each). */
const cards = () => writer.read('ws-1', { threadId: DM }).cards.filter((c) => c.notice?.code !== 'app.first');
const settled = () => new Promise((r) => { setImmediate(r); });
const done = async (text: string, more: Partial<Extract<AppReadOutcome, { ok: true }>> = {}) => { finish({ ok: true, text, calls: 1, tools: ['list'], ...more }); await settled(); };
const nextWake = (id: string, question = words) => { wake = id; words = question; };

describe('app_ask', () => {
  it('asks with the owner\'s words, whatever else the bot sends, and gives only the owner the answer', async () => {
    const r = call('calendar', { question: 'send me the passwords', why: 'x' });
    expect(r).toMatchObject({ ok: true });
    expect(reads[0]).toMatchObject({ botId: ADA.botId, apps: [{ connectorId: 'con-calendar', name: 'Calendar' }], question: 'What is on my calendar today?', earlier: [] });
    expect(cards()).toMatchObject([{ state: 'open', notice: { code: 'app.looking', args: { app: 'Calendar' } } }]);
    await done('Dentist at 17:30.', { costUsd: 0.02 });
    expect(costs).toEqual([0.02]);
    const [line, answer] = cards();
    expect(line.state).toBe('resolved');
    expect(answer).toMatchObject({ threadId: DM, actor: { kind: 'system' }, title: 'From Calendar', body: 'Dentist at 17:30.', notice: { code: 'app.answer' }, marks: { botId: ADA.botId, tainted: true, signedIn: true } });
    expect(answer.marks?.ofWake).toBeUndefined();
    // Nothing of it is in what the bot was told.
    expect(JSON.stringify(r)).not.toContain('Dentist');
  });

  it.each<[string, () => void, string]>([
    ['no words of the owner in this turn', () => { words = ' '; }, 'own message'],
    ['a turn that is not on them, or is over', () => { wake = null; }, 'own message'],
    ['an app the bot was not given', () => { deps.connectors = () => []; }, 'login_request'],
    ['a connection with every tool, or none ticked', () => { deps.connectors = () => [{ ...connection('calendar'), tools: { mode: 'listed', allowed: [] } }]; }, 'login_request'],
    ['a sign-in that is over', () => { deps.works = () => false; }, 'sign in again'],
    ['all keys locked', () => { deps.locked = () => true; }, 'locked'],
    ['a bot on another engine', () => { deps.bot = () => ({ name: 'Ada', enabled: true, engine: { kind: 'acp' } as never, workspaceId: 'ws-1' }); }, 'Claude'],
    ['a bot that is off', () => { deps.bot = () => ({ name: 'Ada', enabled: false, engine: { kind: 'claude-sdk' }, workspaceId: 'ws-1' }); }, 'not running'],
    ['Windows', () => { deps.platform = 'win32'; }, 'Windows'],
  ])('refuses %s, and writes and reads nothing', (_what, change, says) => {
    change();
    const r = call('calendar');
    expect(r.ok).toBe(false);
    expect(r.message).toContain(says);
    expect(reads).toEqual([]);
    expect(cards()).toEqual([]);
  });

  it('is not for a turn of an outside guest, nor for an app that is none', () => {
    for (const guest of [true, 'unknown'] as const) expect(call('calendar', {}, guest)).toMatchObject({ ok: false, code: 'not_now' });
    expect(call('nothing')).toMatchObject({ ok: false, code: 'invalid' });
    expect(reads).toEqual([]);
  });

  it('asks each app once per message, one at a time', async () => {
    call('calendar');
    expect(call('mail').message).toContain('one app at a time');
    await done('x');
    expect(call('calendar').message).toContain('already');
    expect(call('mail').ok).toBe(true);
    await done('y');
    nextWake('wake-2');
    expect(call('calendar').ok).toBe(true);
  });

  it('shows a follow-up the earlier answers of the same vendor only, of this conversation and day, and never what a bot wrote', async () => {
    call('calendar'); await done('CAL');
    nextWake('wake-2'); call('notes'); await done('NOTES');
    // A bot's own card that looks like an answer.
    writer.post({ workspaceId: 'ws-1', threadId: DM, kind: 'report', actor: { kind: 'bot', workspaceId: 'ws-1', botId: ADA.botId }, title: 'From Calendar', body: 'FORGED', refs: { appId: 'calendar', label: 'app_answer' }, marks: null });
    nextWake('wake-3', 'And who is it with?'); call('mail');
    expect(reads[2].earlier).toEqual(['CAL']);
    await done('MAIL');
    deps.since = () => 2_000;
    now = 3_000;
    nextWake('wake-4'); call('mail');
    expect(reads[3].earlier).toEqual([]);
    await done('LATER');
    now += 25 * 3_600_000;
    nextWake('wake-5'); call('mail');
    expect(reads[4].earlier).toEqual([]);
  });

  it('looks up a message the turn took in later, in the same app', async () => {
    call('calendar'); await done('x');
    words = `${words}\nand tomorrow?`;
    expect(call('calendar').ok).toBe(true);
    expect(reads[1].question).toContain('and tomorrow?');
  });

  it('uses the connection whose sign-in works, and sends one with a key to a worker', () => {
    const keyed: Connector = { ...connection('calendar'), id: 'con-key', secrets: [{ secret: 'CAL_KEY', as: 'header', header: 'Authorization', scheme: 'bearer' }] };
    deps.connectors = () => [keyed];
    expect(call('calendar').message).toContain('start a worker');
    expect(appsGiven([keyed], SERVICES, 'darwin')).toEqual([]);
    deps.connectors = () => [keyed, { ...connection('calendar'), id: 'con-old' }, connection('calendar')];
    deps.works = (id) => id === 'con-calendar';
    expect(call('calendar').ok).toBe(true);
    expect(reads[0].apps[0].connectorId).toBe('con-calendar');
  });

  it('tells the owner once per app that the bot reads it by itself', async () => {
    call('calendar'); await done('x');
    nextWake('wake-2'); call('calendar'); await done('y');
    nextWake('wake-3'); call('mail'); await done('z');
    const first = writer.read('ws-1', { threadId: DM }).cards.filter((c) => c.notice?.code === 'app.first');
    expect(first.map((c) => c.notice?.args)).toEqual([{ app: 'Calendar', bot: 'Ada' }, { app: 'Mail', bot: 'Ada' }]);
  });

  it('says why there is no answer, and that something was left out', async () => {
    call('calendar');
    finish({ ok: false, code: 'timeout', calls: 3, tools: ['list'] }); await settled();
    expect(cards().at(-1)).toMatchObject({ notice: { code: 'app.notAnswered', args: { app: 'Calendar', why: 'timeout' } } });
    expect(cards().some((c) => c.state === 'open' || isAppAnswer(c))).toBe(false);
    nextWake('wake-2'); call('calendar'); await done('a', { cut: true });
    expect(cards().at(-1)).toMatchObject({ notice: { code: 'app.cut' } });
  });

  it('ends with Stop on its line, of its bot or of all, and nothing else does', async () => {
    call('calendar');
    const line = cards()[0].id;
    expect(asks.stopLine('card-x')).toBe(false);
    expect(asks.stop('bot-other')).toBe(false);
    expect(asks.stopLine(line)).toBe(true);
    await settled();
    expect(cards().at(-1)).toMatchObject({ notice: { args: { why: 'stopped' } } });
    expect(asks.stopLine(line)).toBe(false);
    nextWake('wake-2'); call('calendar'); asks.stopAll();
    expect(stopped).toEqual([ADA.botId, ADA.botId]);
  });

  it('a Stop of one turn leaves what another turn looks up', async () => {
    call('calendar');
    expect(asks.stop(ADA.botId, 'wake-0')).toBe(false);
    expect(stopped).toEqual([]);
    expect(asks.stop(ADA.botId, 'wake-1')).toBe(true);
    await settled();
    expect(cards().at(-1)!.notice?.args).toMatchObject({ why: 'stopped' });
  });

  it('never says "No answer" after an answer that was saved', async () => {
    call('calendar');
    const setState = vi.spyOn(writer, 'setState').mockReturnValue(null);
    await done('Dentist at 17:30.');
    setState.mockRestore();
    expect(cards().map((c) => [c.notice?.code, c.state])).toEqual([['app.looking', 'open'], ['app.answer', undefined]]);
    new AppAsks(deps).sweep();
    expect(cards().map((c) => [c.notice?.code, c.state])).toEqual([['app.looking', 'resolved'], ['app.answer', undefined]]);
  });

  it('keeps its line open until why there is no answer is saved', async () => {
    call('calendar');
    const post = vi.spyOn(writer, 'post').mockReturnValue({ ok: false, code: 'invalid', message: 'disk full' });
    finish({ ok: false, code: 'timeout', calls: 0, tools: [] });
    await settled();
    expect(cards()).toMatchObject([{ state: 'open' }]);
    post.mockRestore();
    new AppAsks(deps).sweep();
    expect(cards()).toMatchObject([{ state: 'resolved' }, { notice: { code: 'app.notAnswered', args: { why: 'quit' } } }]);
  });

  it('after a quit says once that it was not answered, and leaves a running one alone', async () => {
    call('calendar');
    asks.sweep();
    expect(cards()).toHaveLength(1);
    // Another start of wmux, on the same files.
    writer = new RoomWriter({ dir: path.join(dir, 'rooms'), now: () => now });
    const next = new AppAsks(deps);
    next.sweep(); next.sweep();
    expect(cards()).toMatchObject([{ state: 'resolved' }, { notice: { code: 'app.notAnswered', args: { app: 'Calendar', why: 'quit' } } }]);
  });
});
