// The bot runtime's persisted stores: bots.json (profiles + usage), the wake
// queue (ordering, batching, caps, TTL, R8 restart), budget windows and the
// factory settings file.

import { pipeProfile } from '../../pipe/handlers/bot.rpc';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BotStore, botsFilePath, parseBotProfile } from '../botStore';
import { LEGACY_TRIAGE_TRIGGERS, LEGACY_VERIFIER_TRIGGERS, defaultTriggers } from '../roleDefaults';
import { WakeQueue, sanitizeWakeReason, wakeQueuePath, WAKE_RECORD_MAX, WAKE_RECORD_RETAIN_MS, HUMAN_RETRY_WINDOW_MS, OVER_CAP_RESERVE, GUEST_WAKES_QUEUED_PER_BOT, dropQueuedGuestWakes, setWakeQueue, currentWakeId, currentWakeThread } from '../wakeQueue';
import {
  budgetLeft,
  checkTurn,
  checkWorkers,
  emptyUsage,
  nextTurnAllowedAt,
  recordTurn,
  recordWorkerEnd,
  recordWorkerStart,
  recordWorkerStateChange,
  takePage,
  takeSearch,
  workerHoursDay,
  HOUR_MS,
  hourlyCap,
  turnsUsedDay,
  workerTimeAllowedAt,
} from '../budget';
import { FactorySettingsStore, factorySettingsPath, mergeFactorySettings, DEFAULT_FACTORY_SETTINGS } from '../factorySettings';
import { __resetBotHooksForTesting, onBotHook, type BotHookEvent } from '../botHooks';
import { DEFAULT_BOT_BUDGETS, IDENTITY_SPREAD } from '../../../shared/bot';
import { WAKE_LIMITS } from '../../../shared/wake';
import { BOTS_PLAN_CONSENT_VERSION } from '../../../shared/factorySettings';
import { deliberateSleep } from '../../../test-utils/waitFor';

let dir = '';
let clock = 1_000_000;
const now = (): number => clock;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp2-stores-'));
  clock = 1_000_000;
  __resetBotHooksForTesting();
});

const pendingFlush: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(pendingFlush.splice(0).map((f) => f().catch(() => undefined)));
  fs.rmSync(dir, { recursive: true, force: true });
});

function newStore(): BotStore {
  let n = 0;
  const s = new BotStore(botsFilePath(dir), { now, newId: () => `bot-0000000${n++}`, platform: 'darwin' });
  pendingFlush.push(() => s.flush());
  return s;
}

describe('BotStore', () => {
  it('counts its own searches and pages by their times for 31 days, those it only asked about not', () => {
    const s = newStore();
    const r = s.create({ workspaceId: 'ws-1', name: 'Looker' });
    if (!r.ok) throw new Error('create');
    const change = (fn: Parameters<BotStore['mutateUsage']>[1]) => s.mutateUsage(r.bot.id, fn);
    change((u) => { takeSearch(u, clock); takeSearch(u, clock + 1, true); takePage(u, clock + 2); });
    expect(s.usageOf(r.bot.id).sent?.webUses).toEqual({ from: 1_000_000, searches: [1_000_000], pages: [1_000_002] });
    clock += 31 * 24 * 3600_000 + 1;
    change((u) => { takePage(u, clock); });
    expect(s.usageOf(r.bot.id).sent?.webUses).toEqual({ from: 1_000_000, searches: [], pages: [1_000_002, clock] });
    // A damaged count is whole only from now on, and a damaged list says so.
    const start = Date.now();
    change((u) => { u.sent = { from: 1, webUses: { from: 1, searches: ['x', 5] as never, pages: [6] }, prs: [{}] as never }; });
    const sent = s.usageOf(r.bot.id).sent;
    expect(sent).toMatchObject({ webUses: { searches: [5], pages: [6] } });
    expect(sent?.webUses?.from).toBeGreaterThanOrEqual(start);
    expect(sent?.lostUpTo).toBeGreaterThanOrEqual(start);
  });

  it('keeps when a worker of each task last ran, a resume long after its task included', () => {
    const s = newStore();
    const r = s.create({ workspaceId: 'ws-1', name: 'Runner' });
    if (!r.ok) throw new Error('create');
    const day = 24 * 3600_000;
    const ran = () => s.usageOf(r.bot.id).sent?.workers;
    const change = (fn: Parameters<BotStore['mutateUsage']>[1]) => s.mutateUsage(r.bot.id, fn);
    change((u) => recordWorkerStart(u, 't', clock));
    clock += 10;
    change((u) => { recordWorkerEnd(u, 't', clock); });
    expect(ran()).toEqual([{ taskId: 't', at: 1_000_010 }]);
    // Told of the same end again, it did not run again.
    change((u) => { recordWorkerEnd(u, 't', clock + 500); });
    expect(ran()).toEqual([{ taskId: 't', at: 1_000_010 }]);
    clock += 5 * day;
    change((u) => recordWorkerStateChange(u, 't', 'stopped', 'resumed', clock));
    expect(ran()).toEqual([{ taskId: 't', at: clock }]);
    clock += 32 * day;
    change((u) => recordWorkerStart(u, 'new', clock));
    expect(ran()).toEqual([{ taskId: 'new', at: clock }]);
  });

  it('keeps what a bot could send by itself: from its making, past a change of engine or repository, over a reload', async () => {
    const s = newStore();
    const r = s.create({ workspaceId: 'ws-1', name: 'Mover', engine: { kind: 'acp', command: 'hermes', args: ['acp'], preset: 'hermes', mode: 'managed' }, repo: { repoKey: 'o/old', repoPath: '/old' } });
    if (!r.ok) throw new Error('create');
    expect(s.usageOf(r.bot.id).sent).toEqual({ from: 1_000_000, webUses: { from: 1_000_000, searches: [], pages: [] }, repo: { repo: 'github.com/o/old', from: 1_000_000 } });
    clock += 5;
    expect(s.update(r.bot.id, { engine: { kind: 'claude-sdk' }, repo: null }).ok).toBe(true);
    clock += 5;
    s.mutateUsage(r.bot.id, (u) => { takeSearch(u, clock); u.sent = { ...u.sent, prs: [{ taskId: 't', number: 7, repo: 'github.com/o/old', at: clock }] }; });
    const kept = { from: 1_000_000, ownTools: 1_000_005, repos: [{ repo: 'github.com/o/old', from: 1_000_000, until: 1_000_005 }], web: 1_000_010, webUses: { from: 1_000_000, searches: [1_000_010], pages: [] }, prs: [{ taskId: 't', number: 7, repo: 'github.com/o/old', at: 1_000_010 }] };
    expect(s.usageOf(r.bot.id).sent).toEqual(kept);
    await s.flush();
    const again = new BotStore(botsFilePath(dir), { now, platform: 'darwin' });
    again.load();
    expect(again.usageOf(r.bot.id).sent).toEqual(kept);
  });

  it('a damaged record of what it sent is found once: later starts do not move the time on', async () => {
    const s = newStore();
    const r = s.create({ workspaceId: 'ws-1', name: 'Torn' });
    if (!r.ok) throw new Error('create');
    await s.flush();
    const file = botsFilePath(dir);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.usage[r.bot.id].sent = { from: 1, webUses: { from: 1, searches: ['x'], pages: [] }, prs: [{}] };
    fs.writeFileSync(file, JSON.stringify(raw));
    const start = async () => { const x = new BotStore(file, { now, platform: 'darwin' }); x.load(); await x.flush(); return x.usageOf(r.bot.id).sent; };
    const first = await start();
    expect(first?.lostUpTo).toBeGreaterThan(1);
    await new Promise<void>((done) => { setImmediate(done); });
    expect(await start()).toEqual(first);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).usage[r.bot.id].sent).toEqual(first);
  });

  it('a repository is the bot\'s from when it came: none, then one; and one, none, another', async () => {
    const s = newStore();
    const r = s.create({ workspaceId: 'ws-1', name: 'Late' });
    if (!r.ok) throw new Error('create');
    const sent = () => s.usageOf(r.bot.id).sent;
    const set = (repoKey: string | null) => { clock += 10; expect(s.update(r.bot.id, { repo: repoKey ? { repoKey, repoPath: '/r' } : null }).ok).toBe(true); };
    expect(sent()?.repo).toBeUndefined();
    set('o/a');
    expect(sent()).toMatchObject({ repo: { repo: 'github.com/o/a', from: 1_000_010 } });
    // Any other change leaves it.
    clock += 10;
    s.update(r.bot.id, { name: 'Later' });
    expect(sent()?.repo).toEqual({ repo: 'github.com/o/a', from: 1_000_010 });
    set(null);
    set('o/b');
    const kept = { repos: [{ repo: 'github.com/o/a', from: 1_000_010, until: 1_000_030 }], repo: { repo: 'github.com/o/b', from: 1_000_040 } };
    expect(sent()).toMatchObject(kept);
    await s.flush();
    const again = new BotStore(botsFilePath(dir), { now, platform: 'darwin' });
    again.load();
    expect(again.usageOf(r.bot.id).sent).toMatchObject(kept);
  });

  it('a bot brought over from another app keeps where it came from through turn-on and a reload', async () => {
    const s = newStore();
    const key = 'b'.repeat(64);
    const r = s.create({ workspaceId: 'ws-1', name: 'Molty', enabled: false, fromFile: true, importedFrom: { app: 'openclaw', key } });
    if (!r.ok) throw new Error('create');
    expect(s.update(r.bot.id, { enabled: true, fromFileConfirmed: true })).toMatchObject({ ok: true });
    expect(s.get(r.bot.id)).toMatchObject({ enabled: true, importedFrom: { app: 'openclaw', key } });
    expect(s.get(r.bot.id)?.fromFile).toBeUndefined();
    await s.flush();
    const again = new BotStore(botsFilePath(dir), { now, platform: 'darwin' });
    again.load();
    expect(again.get(r.bot.id)?.importedFrom).toEqual({ app: 'openclaw', key });
    // A malformed one is dropped on create.
    const bad = s.create({ workspaceId: 'ws-1', name: 'Bad', enabled: false, importedFrom: { app: 'other', key: '/Users/me/.openclaw' } });
    expect(bad.ok && bad.bot.importedFrom).toBeUndefined();
  });

  it('web search is on for a new bot on Claude, a new one on Hermes has its web use marked with no way back, and the owner\'s switch survives a restart', async () => {
    const s = new BotStore(botsFilePath(dir));
    const r = s.create({ workspaceId: 'ws-1', role: 'lead', name: 'A' });
    if (!r.ok) throw new Error(r.message);
    expect(r.bot.web).toBe(true);
    const hermes = s.create({ workspaceId: 'ws-1', role: 'lead', name: 'H', engine: { kind: 'acp', command: 'hermes', args: ['acp'], preset: 'hermes', mode: 'managed' } });
    if (!hermes.ok) throw new Error(hermes.message);
    expect(hermes.bot.web).toBe(true);
    expect(s.update(hermes.bot.id, { web: false })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(s.update(hermes.bot.id, { web: false, engine: { kind: 'claude-sdk' } }).ok).toBe(true);
    expect(s.get(hermes.bot.id)?.web).toBeUndefined();
    // Moved to Hermes it is marked, whatever its search switch said; moved back, search is its owner's to turn on.
    expect(s.update(hermes.bot.id, { engine: hermes.bot.engine })).toMatchObject({ ok: true, bot: { web: true } });
    s.update(hermes.bot.id, { engine: { kind: 'claude-sdk' } });
    expect(s.get(hermes.bot.id)?.web).toBeUndefined();
    s.update(hermes.bot.id, { web: true });
    s.update(hermes.bot.id, { engine: { kind: 'claude-sdk', model: 'haiku' } });
    expect(s.get(hermes.bot.id)?.web).toBe(true);
    const file = s.create({ workspaceId: 'ws-1', role: 'lead', name: 'F', enabled: false, fromFile: true });
    expect(file.ok && file.bot.web).toBeUndefined();
    s.update(r.bot.id, { web: false });
    expect(s.update(r.bot.id, { web: 'yes' })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(s.update(r.bot.id, { web: true })).toMatchObject({ ok: true, bot: { web: true } });
    await s.flush();
    const again = new BotStore(botsFilePath(dir));
    again.load();
    expect(again.get(r.bot.id)?.web).toBe(true);
    expect(pipeProfile(again.get(r.bot.id)!, { forBot: true }).web).toBeUndefined();
    s.update(r.bot.id, { web: false });
    expect(s.get(r.bot.id)?.web).toBeUndefined();
    await s.flush();
  });

  it('keeps a bot\'s work folder over a restart and other changes, and shows it to no other bot', async () => {
    const store = new BotStore(botsFilePath(dir));
    const r = store.create({ workspaceId: 'ws-1', role: 'lead', name: 'Desk' });
    if (!r.ok) throw new Error('create failed');
    const folder = { path: path.join(dir, 'work', 'Desk') };
    expect(store.setFolder(r.bot.id, folder)).toMatchObject({ ok: true, bot: { folder } });
    expect(store.setFolder(r.bot.id, { path: 'relative' }).ok).toBe(false);
    const connected = [{ path: path.join(dir, 'docs'), access: 'ask' as const, outside: true as const }];
    expect(store.setConnected(r.bot.id, [...connected, { path: 'relative', access: 'ask' }, { path: path.join(dir, 'new'), access: 'later' as never }])).toMatchObject({ ok: true });
    store.update(r.bot.id, { name: 'Renamed' });
    await store.flush();
    const again = new BotStore(botsFilePath(dir));
    again.load();
    // An access this build does not know is read-only.
    expect(again.get(r.bot.id)).toMatchObject({ name: 'Renamed', folder, connected: [...connected, { path: path.join(dir, 'new'), access: 'read' }] });
    expect(pipeProfile(again.get(r.bot.id)!, { forBot: true })).not.toHaveProperty('folder');
    for (const forBot of [true, false]) expect(pipeProfile(again.get(r.bot.id)!, { forBot })).not.toHaveProperty('connected');
    expect(again.setConnected(r.bot.id, []).ok).toBe(true);
    expect(again.get(r.bot.id)).not.toHaveProperty('connected');
    await again.flush();
  });

  it('a bot added from a file is created off and turned on only with the confirm, which clears the mark', async () => {
    const s = newStore();
    const r = s.create({ workspaceId: 'ws-1', name: 'From a file', enabled: false, fromFile: true });
    if (!r.ok) throw new Error('create');
    expect(r.bot).toMatchObject({ enabled: false, fromFile: true });
    expect(s.update(r.bot.id, { enabled: true })).toMatchObject({ ok: false });
    expect(s.get(r.bot.id)?.enabled).toBe(false);
    expect(s.update(r.bot.id, { enabled: true, fromFileConfirmed: true })).toMatchObject({ ok: true });
    expect(s.get(r.bot.id)?.fromFile).toBeUndefined();
    // An enabled create never carries the mark.
    const on = s.create({ workspaceId: 'ws-1', name: 'On', fromFile: true });
    expect(on.ok && on.bot.fromFile).toBeUndefined();
  });

  it('a Hermes bot round-trips through bots.json with its preset, and an unknown mode reads as managed', async () => {
    const s = newStore();
    const r = s.create({ workspaceId: 'ws-1', name: 'Herm' });
    if (!r.ok) throw new Error('create');
    expect(s.update(r.bot.id, { engine: { kind: 'acp', command: 'hermes', args: ['acp'], preset: 'hermes', mode: 'managed' } })).toMatchObject({ ok: true });
    await s.flush();
    const again = new BotStore(botsFilePath(dir), { now, platform: 'darwin' });
    again.load();
    expect(again.get(r.bot.id)?.engine).toEqual({ kind: 'acp', command: 'hermes', args: ['acp'], preset: 'hermes', mode: 'managed' });
    const stored = { ...again.get(r.bot.id)!, engine: { kind: 'acp', command: 'hermes', args: ['acp'], preset: 'hermes', mode: 'full' } };
    expect(parseBotProfile(stored)?.engine).toMatchObject({ preset: 'hermes', mode: 'managed' });
  });

  it('My Hermes round-trips with its profile; a build that does not know `own` reads it as managed', async () => {
    const s = newStore();
    const r = s.create({ workspaceId: 'ws-1', name: 'Mine', engine: { kind: 'acp', command: 'hermes', args: ['acp'], preset: 'hermes', mode: 'own' } });
    if (!r.ok) throw new Error(r.message);
    // No profile named: ~/.hermes itself.
    expect(r.bot.engine).toEqual({ kind: 'acp', command: 'hermes', args: ['acp'], preset: 'hermes', mode: 'own', profile: 'default' });
    await s.flush();
    const again = new BotStore(botsFilePath(dir), { now, platform: 'darwin' });
    again.load();
    expect(again.get(r.bot.id)?.engine).toMatchObject({ mode: 'own', profile: 'default' });
    // The stored shape keeps preset/command/args, so a build without `own`
    // keeps the bot, and its parser (origin/main botStore.ts sanitizeBotEngine:
    // any preset 'hermes' becomes mode 'managed') runs it on wmux's managed
    // Hermes, never on the owner's. This build reads an unknown mode the same way.
    const raw = JSON.parse(fs.readFileSync(botsFilePath(dir), 'utf8')) as { bots: Array<{ engine: Record<string, unknown> }> };
    expect(raw.bots[0].engine).toMatchObject({ kind: 'acp', command: 'hermes', args: ['acp'], preset: 'hermes', mode: 'own' });
    expect(parseBotProfile({ ...again.get(r.bot.id)!, engine: { ...raw.bots[0].engine, mode: 'next-mode' } })?.engine).toEqual(
      { kind: 'acp', command: 'hermes', args: ['acp'], preset: 'hermes', mode: 'managed' });
    // A malformed profile: refused on a write, managed on a read.
    expect(s.update(r.bot.id, { engine: { kind: 'acp', command: 'hermes', args: ['acp'], preset: 'hermes', mode: 'own', profile: '../x' } })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(parseBotProfile({ ...again.get(r.bot.id)!, engine: { ...raw.bots[0].engine, profile: '../x' } })?.engine).toMatchObject({ mode: 'managed' });
  });

  it('one bot per Hermes profile: a second bind names the bot already on it, on create, update and load', async () => {
    const s = newStore();
    const own = { kind: 'acp', command: 'hermes', args: ['acp'], preset: 'hermes', mode: 'own', profile: 'default' };
    const a = s.create({ workspaceId: 'ws-1', name: 'Alpha', engine: own });
    if (!a.ok) throw new Error(a.message);
    const b = s.create({ workspaceId: 'ws-1', name: 'Beta' });
    if (!b.ok) throw new Error(b.message);
    expect(s.create({ workspaceId: 'ws-1', name: 'Gamma', engine: own })).toMatchObject({ ok: false, message: expect.stringContaining('Alpha already uses ~/.hermes') });
    expect(s.update(b.bot.id, { engine: own })).toMatchObject({ ok: false, message: expect.stringContaining('Alpha') });
    // Another profile is free; the holder may keep its own.
    expect(s.update(b.bot.id, { engine: { ...own, profile: 'coder' } })).toMatchObject({ ok: true });
    expect(s.update(a.bot.id, { engine: own })).toMatchObject({ ok: true });
    expect(s.ownHermesHolder('coder')?.name).toBe('Beta');
    // A copied file with two bots on one profile: the later one is managed.
    await s.flush();
    const raw = JSON.parse(fs.readFileSync(botsFilePath(dir), 'utf8')) as { bots: Array<{ engine: Record<string, unknown> }> };
    raw.bots[1].engine = { ...own };
    fs.writeFileSync(botsFilePath(dir), JSON.stringify(raw));
    const again = new BotStore(botsFilePath(dir), { now, platform: 'darwin' });
    pendingFlush.push(() => again.flush());
    again.load();
    expect(again.get(a.bot.id)?.engine).toMatchObject({ mode: 'own', profile: 'default' });
    expect(again.get(b.bot.id)?.engine).toMatchObject({ preset: 'hermes', mode: 'managed' });
    expect(again.ownHermesHolder('default')?.id).toBe(a.bot.id);
  });

  it('keeps the owner\'s worker engine: set, cleared, validated on update and on read', async () => {
    const s = newStore();
    const r = s.create({ workspaceId: 'ws-1', name: 'Dev' });
    if (!r.ok) throw new Error('create');
    expect(r.bot.workerAgent).toBeUndefined();
    expect(s.update(r.bot.id, { workerAgent: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'low' } })).toMatchObject({ ok: true, bot: { workerAgent: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'low' } } });
    // Only an agent with a bot-worker guard; only a verified one; no unknown field.
    expect(s.update(r.bot.id, { workerAgent: { agent: 'grok' } })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(s.update(r.bot.id, { workerAgent: { agent: 'gemini' } })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(s.update(r.bot.id, { workerAgent: { agent: 'codex', unattended: true } })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(s.update(r.bot.id, { workerAgent: { agent: 'codex', model: '--yolo' } })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(s.get(r.bot.id)?.workerAgent).toEqual({ agent: 'codex', model: 'gpt-6.1-sol', effort: 'low' });
    expect(s.update(r.bot.id, { workerAgent: null })).toMatchObject({ ok: true });
    expect(s.get(r.bot.id)?.workerAgent).toBeUndefined();
    // A Windows host refuses codex workers at save, with the reason; claude stays.
    const win = new BotStore(botsFilePath(dir), { now, newId: () => 'bot-000000ff', platform: 'win32' });
    const w = win.create({ workspaceId: 'ws-1', name: 'Win' });
    if (!w.ok) throw new Error('create');
    expect(win.update(w.bot.id, { workerAgent: { agent: 'codex' } })).toMatchObject({ ok: false, code: 'invalid_argument', message: expect.stringMatching(/not available on Windows/) });
    expect(win.update(w.bot.id, { workerAgent: { agent: 'claude' } })).toMatchObject({ ok: true });
    // On read: a stored pick that no longer validates is dropped, the bot kept.
    const stored = { ...s.get(r.bot.id)!, workerAgent: { agent: 'grok' } };
    expect(parseBotProfile(stored)).toMatchObject({ id: r.bot.id });
    expect(parseBotProfile(stored)?.workerAgent).toBeUndefined();
    expect(parseBotProfile({ ...stored, workerAgent: { agent: 'codex' } })?.workerAgent).toEqual({ agent: 'codex' });
  });

  it('an old profile with no models loads unchanged (default brain, preset workers), stays version 1, and a stored model that fails the rule is kept as written', async () => {
    fs.mkdirSync(path.dirname(botsFilePath(dir)), { recursive: true });
    const old = {
      version: 1, id: 'bot-0a0a0a21', workspaceId: 'ws-1', role: 'moa', template: 'coordinator', name: 'Coordinator', hue: 5,
      engine: { kind: 'claude-sdk' }, triggers: [], budget: DEFAULT_BOT_BUDGETS.moa, enabled: true, createdAt: 1, updatedAt: 1,
    };
    const pinned = { ...old, id: 'bot-0a0a0a22', role: 'lead', template: 'developer', name: 'Dev', hue: 2, engine: { kind: 'claude-sdk', model: 'claude-opus-5-5', effort: 'high' } };
    const bad = { ...old, id: 'bot-0a0a0a23', role: 'lead', template: 'developer', name: 'Bad', hue: 4, engine: { kind: 'claude-sdk', model: 'claude opus', effort: 'low' } };
    const variant = { ...old, id: 'bot-0a0a0a24', role: 'lead', template: 'developer', name: 'Long', hue: 3, engine: { kind: 'claude-sdk', model: 'sonnet[1m]' } };
    fs.writeFileSync(botsFilePath(dir), JSON.stringify({ version: 1, bots: [old, pinned, bad, variant] }));
    const s = newStore();
    s.load();
    // No template model is put on a stored coordinator: it stays on the default.
    expect(s.get(old.id)?.engine).toEqual({ kind: 'claude-sdk' });
    expect(s.get(old.id)?.workerAgent).toBeUndefined();
    expect(s.get(pinned.id)?.engine).toEqual({ kind: 'claude-sdk', model: 'claude-opus-5-5', effort: 'high' });
    // Kept for the owner to see and fix; the engine factory does not pass it on.
    expect(s.get(bad.id)?.engine).toEqual({ kind: 'claude-sdk', model: 'claude opus', effort: 'low' });
    // A bot's own model may carry a variant suffix (an SDK option, not a shell word).
    expect(s.get(variant.id)?.engine).toEqual({ kind: 'claude-sdk', model: 'sonnet[1m]' });
    // Written back as it was read: version 1, the untouched profiles equal.
    await s.flush();
    const disk = JSON.parse(fs.readFileSync(botsFilePath(dir), 'utf8'));
    expect(disk.version).toBe(1);
    expect(disk.bots[0]).toEqual(old);
    expect(disk.bots[1]).toEqual(pinned);
    expect(disk.bots[2]).toEqual(bad);
  });

  it('stored Bedrock / Vertex model ids and long names load unchanged, the file is not rewritten, and a later write keeps them (#2272)', async () => {
    fs.mkdirSync(path.dirname(botsFilePath(dir)), { recursive: true });
    const arn = 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-5-5-20260901-v1:0';
    const long = `glm-${'x'.repeat(96)}`;
    const base = {
      version: 1, workspaceId: 'ws-1', role: 'lead', template: 'developer', triggers: [], budget: DEFAULT_BOT_BUDGETS.lead,
      enabled: true, createdAt: 1, updatedAt: 1,
    };
    const bots = [
      { ...base, id: 'bot-0a0a0a31', name: 'Bedrock', hue: 1, engine: { kind: 'claude-sdk', model: arn, effort: 'high' } },
      { ...base, id: 'bot-0a0a0a32', name: 'Long', hue: 2, engine: { kind: 'claude-sdk', model: long } },
      { ...base, id: 'bot-0a0a0a33', name: 'Vertex', hue: 3, engine: { kind: 'claude-sdk', model: 'claude-opus-5-5@20260901' } },
      { ...base, id: 'bot-0a0a0a34', name: 'Unsafe', hue: 4, engine: { kind: 'claude-sdk', model: 'opus; rm -rf ~' } },
    ];
    const text = JSON.stringify({ version: 1, bots, usage: {} });
    fs.writeFileSync(botsFilePath(dir), text);
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(botsFilePath(dir), past, past);
    const mtime = fs.statSync(botsFilePath(dir)).mtimeMs;
    const s = newStore();
    s.load();
    expect(long).toHaveLength(100);
    expect(s.get('bot-0a0a0a31')?.engine).toEqual({ kind: 'claude-sdk', model: arn, effort: 'high' });
    expect(s.get('bot-0a0a0a32')?.engine).toEqual({ kind: 'claude-sdk', model: long });
    expect(s.get('bot-0a0a0a33')?.engine).toEqual({ kind: 'claude-sdk', model: 'claude-opus-5-5@20260901' });
    expect(s.get('bot-0a0a0a34')?.engine).toEqual({ kind: 'claude-sdk', model: 'opus; rm -rf ~' });
    // Loading wrote nothing (a write it scheduled would have landed by now;
    // flush() itself writes, so it cannot be the check).
    await deliberateSleep(50, 'negative: loading schedules no write');
    expect(fs.readFileSync(botsFilePath(dir), 'utf8')).toBe(text);
    expect(fs.statSync(botsFilePath(dir)).mtimeMs).toBe(mtime);
    // An unrelated write keeps every stored model, the unsafe one included.
    expect(s.update('bot-0a0a0a32', { name: 'Longer' })).toMatchObject({ ok: true });
    await s.flush();
    const disk = JSON.parse(fs.readFileSync(botsFilePath(dir), 'utf8'));
    expect(disk.bots.map((b: { engine: { model?: string } }) => b.engine.model)).toEqual([arn, long, 'claude-opus-5-5@20260901', 'opus; rm -rf ~']);
    // An engine patch without a model (the profile's effort-only save) keeps a
    // stored model that fails the rule; it still clears one that passes.
    expect(s.update('bot-0a0a0a34', { engine: { kind: 'claude-sdk', effort: 'high' } })).toMatchObject({ ok: true, bot: { engine: { kind: 'claude-sdk', model: 'opus; rm -rf ~', effort: 'high' } } });
    expect(s.update('bot-0a0a0a33', { engine: { kind: 'claude-sdk', effort: 'high' } })).toMatchObject({ ok: true, bot: { engine: { kind: 'claude-sdk', effort: 'high' } } });
    expect(s.get('bot-0a0a0a33')?.engine).toEqual({ kind: 'claude-sdk', effort: 'high' });
    // Picking another model replaces it.
    expect(s.update('bot-0a0a0a34', { engine: { kind: 'claude-sdk', model: 'opus' } })).toMatchObject({ ok: true, bot: { engine: { kind: 'claude-sdk', model: 'opus' } } });
  });

  it('a new bot starts on its template\'s models; an explicit engine or worker agent wins; Custom has none', () => {
    const s = newStore();
    const made = (input: Parameters<BotStore['create']>[0]) => {
      const r = s.create(input);
      if (!r.ok) throw new Error(r.message);
      return r.bot;
    };
    for (const template of ['coordinator', 'issue', 'researcher'] as const) {
      const b = made({ workspaceId: 'ws-1', template });
      expect(b.engine).toEqual({ kind: 'claude-sdk', model: 'haiku' });
      expect(b.workerAgent).toBeUndefined();
    }
    for (const template of ['developer', 'reviewer'] as const) {
      const b = made({ workspaceId: 'ws-1', template });
      expect(b.engine).toEqual({ kind: 'claude-sdk' });
      expect(b.workerAgent).toEqual({ agent: 'claude', model: 'opus' });
    }
    expect(made({ workspaceId: 'ws-1', template: 'custom' })).toMatchObject({ engine: { kind: 'claude-sdk' } });
    expect(made({ workspaceId: 'ws-1', template: 'custom' }).workerAgent).toBeUndefined();
    expect(made({ workspaceId: 'ws-1', template: 'coordinator', engine: { kind: 'claude-sdk', model: 'sonnet' } }).engine).toEqual({ kind: 'claude-sdk', model: 'sonnet' });
    expect(made({ workspaceId: 'ws-1', template: 'developer', workerAgent: { agent: 'codex', model: 'gpt-6.1-sol' } }).workerAgent).toEqual({ agent: 'codex', model: 'gpt-6.1-sol' });
    // A factory default engine that already names a model keeps it.
    const own = new BotStore(botsFilePath(dir), { now, newId: () => 'bot-000000ee', defaultEngine: () => ({ kind: 'claude-sdk', model: 'claude-sonnet-5-5' }) });
    const o = own.create({ workspaceId: 'ws-2', template: 'coordinator' });
    expect(o.ok && o.bot.engine).toEqual({ kind: 'claude-sdk', model: 'claude-sonnet-5-5' });
  });

  it('refuses a bot model or worker model that fan-out would refuse, on create and on update', () => {
    const s = newStore();
    for (const model of ['--dangerously-skip-permissions', 'claude opus', '-m', 'opus;id', 'x'.repeat(257)]) {
      expect(s.create({ workspaceId: 'ws-1', engine: { kind: 'claude-sdk', model } })).toMatchObject({ ok: false, code: 'invalid_argument' });
    }
    for (const model of ['--dangerously-skip-permissions', 'claude opus', '-m', 'x'.repeat(65), 'arn:aws:bedrock:us-east-1::foundation-model/x']) {
      expect(s.create({ workspaceId: 'ws-1', workerAgent: { agent: 'claude', model } })).toMatchObject({ ok: false, code: 'invalid_argument' });
    }
    // The brain takes a Bedrock ARN or a Vertex id (an SDK argv item, never a shell word).
    for (const model of ['arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-5-5-v1:0', 'claude-opus-5-5@20260901', 'x'.repeat(256)]) {
      expect(s.create({ workspaceId: 'ws-1', engine: { kind: 'claude-sdk', model } })).toMatchObject({ ok: true, bot: { engine: { model } } });
    }
    // An empty engine model is refused (absent means the default); for a
    // worker, fan-out reads '' as "no model given".
    expect(s.create({ workspaceId: 'ws-1', engine: { kind: 'claude-sdk', model: '' } })).toMatchObject({ ok: false, code: 'invalid_argument' });
    const r = s.create({ workspaceId: 'ws-1', name: 'Dev' });
    if (!r.ok) throw new Error('create');
    expect(s.update(r.bot.id, { engine: { kind: 'claude-sdk', model: '--yolo' } })).toMatchObject({ ok: false, code: 'invalid_argument', message: expect.stringMatching(/model id/) });
    // The refusal states the brain rule as it is: / and @ allowed, up to 256.
    const refused = s.create({ workspaceId: 'ws-1', engine: { kind: 'claude-sdk', model: 'opus; rm' } });
    expect(refused).toMatchObject({ ok: false, code: 'invalid_argument', message: expect.stringContaining('. _ : / @ -') });
    expect(!refused.ok && refused.message).toMatch(/up to 256 characters.*Bedrock or Vertex id or a model ARN/);
    expect(s.update(r.bot.id, { engine: { kind: 'claude-sdk', effort: 'turbo' } })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(s.update(r.bot.id, { engine: { kind: 'claude-sdk', model: 'claude-haiku-4-5-20251001', effort: 'low' } })).toMatchObject({ ok: true, bot: { engine: { kind: 'claude-sdk', model: 'claude-haiku-4-5-20251001', effort: 'low' } } });
    expect(s.update(r.bot.id, { workerAgent: { agent: 'claude', model: 'opus', effort: 'max' } })).toMatchObject({ ok: true, bot: { workerAgent: { agent: 'claude', model: 'opus', effort: 'max' } } });
    // The brain keeps a variant suffix; a worker's model lands on a shell line, so it does not.
    expect(s.update(r.bot.id, { engine: { kind: 'claude-sdk', model: 'sonnet[1m]' } })).toMatchObject({ ok: true, bot: { engine: { kind: 'claude-sdk', model: 'sonnet[1m]' } } });
    expect(s.update(r.bot.id, { workerAgent: { agent: 'claude', model: 'sonnet[1m]' } })).toMatchObject({ ok: false, code: 'invalid_argument' });
  });

  it('a usage-limit park keeps its until across a reload; only an error park carries one', async () => {
    const s = newStore();
    const r = s.create({ workspaceId: 'ws-1', name: 'Dev' });
    if (!r.ok) throw new Error('create');
    s.setParked(r.bot.id, { reason: 'error', at: 5, until: 99 });
    expect(s.get(r.bot.id)?.parked).toEqual({ reason: 'error', at: 5, until: 99 });
    await s.flush();
    const again = newStore();
    again.load();
    expect(again.get(r.bot.id)?.parked).toEqual({ reason: 'error', at: 5, until: 99 });
    again.setParked(r.bot.id, { reason: 'human', at: 6, until: 99 });
    expect(again.get(r.bot.id)?.parked).toEqual({ reason: 'human', at: 6 });
  });

  it('creates with role defaults; any number of bots of one role share a workspace', () => {
    const s = newStore();
    const r = s.create({ workspaceId: 'ws-1', role: 'verifier' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.bot.name).toBe('Verifier');
    expect(r.bot.budget).toEqual(DEFAULT_BOT_BUDGETS.verifier);
    expect(r.bot.engine).toEqual({ kind: 'claude-sdk' });
    expect(r.bot.enabled).toBe(true);
    // No triggers given: the role's defaults (a verifier's are none: it
    // verifies on request); triggers given are kept.
    expect(r.bot.triggers).toEqual(defaultTriggers('verifier'));
    expect(r.bot.triggers).toEqual([]);
    const watching = s.create({ workspaceId: 'ws-3', role: 'verifier', triggers: [{ kind: 'pr.opened', filter: { authorTrusted: true } }] });
    expect(watching.ok && watching.bot.triggers).toEqual([{ kind: 'pr.opened', filter: { authorTrusted: true } }]);
    expect(r.bot.template).toBe('reviewer');
    expect(s.create({ workspaceId: 'ws-1', role: 'verifier' }).ok).toBe(true);
    expect(s.create({ workspaceId: 'ws-1', role: 'moa' }).ok).toBe(true);
    expect(s.create({ workspaceId: 'ws-2', role: 'moa' }).ok).toBe(true);
    expect(s.list({ workspaceId: 'ws-1' })).toHaveLength(3);
  });

  it('creates by template (the role follows), by name alone (custom), and keeps a job', () => {
    const s = newStore();
    expect(s.create({ workspaceId: 'ws-1', template: 'coordinator' })).toMatchObject({ ok: true, bot: { role: 'moa', template: 'coordinator', name: 'Coordinator' } });
    expect(s.create({ workspaceId: 'ws-1', name: 'Wmux Dev' })).toMatchObject({ ok: true, bot: { role: 'lead', template: 'custom', name: 'Wmux Dev' } });
    const j = s.create({ workspaceId: 'ws-1', template: 'issue', job: '  Find the root cause of each issue.\r\nFix it.  ' });
    expect(j).toMatchObject({ ok: true, bot: { role: 'triage', template: 'issue', name: 'Issue', job: 'Find the root cause of each issue.\nFix it.' } });
    expect(s.create({ workspaceId: 'ws-1', template: 'boss' })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(s.create({ workspaceId: 'ws-1', job: '' })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(s.create({ workspaceId: 'ws-1', job: 'a\u0007b' })).toMatchObject({ ok: false, code: 'invalid_argument' });
  });

  it('updates and clears a job and a template; setJob hands back the previous job', () => {
    const s = newStore();
    const r = s.create({ workspaceId: 'ws-1', name: 'Dev' });
    if (!r.ok) throw new Error('create');
    expect(s.update(r.bot.id, { job: 'Ship features.', template: 'developer' })).toMatchObject({ ok: true, bot: { job: 'Ship features.', template: 'developer', role: 'lead' } });
    expect(s.setJob(r.bot.id, 'Review PRs.')).toMatchObject({ ok: true, previous: 'Ship features.', bot: { job: 'Review PRs.' } });
    const cleared = s.setJob(r.bot.id, null);
    expect(cleared).toMatchObject({ ok: true, previous: 'Review PRs.' });
    expect(cleared.ok && cleared.bot.job).toBeUndefined();
    expect(s.update(r.bot.id, { template: 'wizard' })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(s.setJob(r.bot.id, 'x'.repeat(5000))).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(s.setJob('bot-ffffffff', 'x')).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('an hourly cap is optional: 0 is refused on write, null removes it, and a stored 0 reads as none', () => {
    const s = newStore();
    expect(s.create({ workspaceId: 'ws-1', role: 'lead', budget: { maxTurnsPerHour: 0 } })).toMatchObject({ ok: false, code: 'invalid_argument' });
    const r = s.create({ workspaceId: 'ws-1', role: 'lead', budget: { maxTurnsPerHour: 3 } });
    if (!r.ok) throw new Error('create');
    expect(r.bot.budget.maxTurnsPerHour).toBe(3);
    const u = s.update(r.bot.id, { budget: { maxTurnsPerHour: null } });
    expect(u.ok && u.bot.budget.maxTurnsPerHour).toBeUndefined();
    const stored = { version: 1, id: 'bot-0a0a0a0b', workspaceId: 'ws-1', role: 'lead', name: 'Lead', engine: { kind: 'claude-sdk' }, triggers: [], budget: { ...DEFAULT_BOT_BUDGETS.lead, maxTurnsPerHour: 0 }, enabled: true, createdAt: 1, updatedAt: 1 };
    expect(parseBotProfile(stored)?.budget.maxTurnsPerHour).toBeUndefined();
  });

  it('on load: a profile before templates gets its role\'s template and job-less, an old default hourly cap is dropped, an owner-set one kept; written back', async () => {
    fs.mkdirSync(path.dirname(botsFilePath(dir)), { recursive: true });
    const base = { version: 1, workspaceId: 'ws-1', name: 'Moa', engine: { kind: 'claude-sdk' }, triggers: [], enabled: true, createdAt: 1, updatedAt: 1 };
    const moa = { ...base, id: 'bot-0a0a0a11', role: 'moa', budget: { ...DEFAULT_BOT_BUDGETS.moa, maxTurnsPerHour: 12 } };
    const lead = { ...base, id: 'bot-0a0a0a12', role: 'lead', name: 'Lead', budget: { ...DEFAULT_BOT_BUDGETS.lead, maxTurnsPerHour: 3 }, job: 'a\u0000b' };
    fs.writeFileSync(botsFilePath(dir), JSON.stringify({ version: 1, bots: [moa, lead] }));
    const s = newStore();
    s.load();
    expect(s.get('bot-0a0a0a11')).toMatchObject({ template: 'coordinator', role: 'moa' });
    expect(s.get('bot-0a0a0a11')?.budget.maxTurnsPerHour).toBeUndefined();
    expect(s.get('bot-0a0a0a12')).toMatchObject({ template: 'developer', budget: { maxTurnsPerHour: 3 } });
    expect(s.get('bot-0a0a0a12')?.job).toBeUndefined();
    await s.flush();
    const disk = JSON.parse(fs.readFileSync(botsFilePath(dir), 'utf8'));
    expect(disk.version).toBe(1);
    expect(disk.bots.map((b: { template?: string }) => b.template)).toEqual(['coordinator', 'developer']);
    expect(disk.bots[0].budget.maxTurnsPerHour).toBeUndefined();
  });

  it('refuses malformed input fields instead of storing them', () => {
    const s = newStore();
    expect(s.create({ workspaceId: 'ws 1', role: 'lead' })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(s.create({ workspaceId: 'ws-1', role: 'merge' })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(s.create({ workspaceId: 'ws-1', role: 'lead', engine: { kind: 'acp', command: '' , args: [] } }).ok).toBe(false);
    expect(s.create({ workspaceId: 'ws-1', role: 'lead', budget: { maxTurnsPerHour: 10_000 } }).ok).toBe(false);
    expect(s.create({ workspaceId: 'ws-1', role: 'lead', repo: { repoKey: 'o/r', repoPath: 'relative' } }).ok).toBe(false);
    expect(s.create({ workspaceId: 'ws-1', role: 'lead', triggers: [{ kind: 'nope' }] }).ok).toBe(false);
  });

  it('update changes only updatable fields; identity is refused', () => {
    const s = newStore();
    const r = s.create({ workspaceId: 'ws-1', role: 'lead' });
    if (!r.ok) throw new Error('create');
    expect(s.update(r.bot.id, { role: 'moa' })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(s.update(r.bot.id, { workspaceId: 'ws-2' })).toMatchObject({ ok: false, code: 'invalid_argument' });
    const u = s.update(r.bot.id, { name: 'Boss', enabled: false, repo: { repoKey: 'o/r', repoPath: '/tmp/r' } });
    expect(u).toMatchObject({ ok: true, bot: { name: 'Boss', enabled: false, repo: { repoKey: 'github.com/o/r' } } });
    expect(s.listEnabled()).toEqual([]);
    expect(s.update('bot-ffffffff', { name: 'x' })).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('takes owner/repo and host/owner/repo and stores the canonical key', () => {
    const s = newStore();
    const a = s.create({ workspaceId: 'ws-1', role: 'lead', repo: { repoKey: 'Acme/App', repoPath: '/tmp/r' } });
    expect(a).toMatchObject({ ok: true, bot: { repo: { repoKey: 'github.com/acme/app' } } });
    const b = s.create({ workspaceId: 'ws-2', role: 'lead', repo: { repoKey: 'GHE.corp/acme/app', repoPath: '/tmp/r' } });
    expect(b).toMatchObject({ ok: true, bot: { repo: { repoKey: 'ghe.corp/acme/app' } } });
    expect(s.create({ workspaceId: 'ws-5', role: 'lead', repo: { repoKey: 'GitLab.corp/g/sub/app', repoPath: '/tmp/r' } }))
      .toMatchObject({ ok: true, bot: { repo: { repoKey: 'gitlab.corp/g/sub/app' } } });
    for (const repoKey of ['app', 'h/a//c', 'a b/c']) {
      expect(s.create({ workspaceId: 'ws-3', role: 'lead', repo: { repoKey, repoPath: '/tmp/r' } }), repoKey).toMatchObject({ ok: false, code: 'invalid_argument' });
    }
    const t = s.create({ workspaceId: 'ws-3', role: 'lead', triggers: [{ kind: 'pr.opened', filter: { repoKey: 'Acme/App' } }] });
    expect(t).toMatchObject({ ok: true, bot: { triggers: [{ filter: { repoKey: 'github.com/acme/app' } }] } });
    expect(s.create({ workspaceId: 'ws-4', role: 'lead', triggers: [{ kind: 'pr.opened', filter: { repoKey: 'h/a//c' } }] }).ok).toBe(false);
  });

  it('a removed bot leaves a tombstone (name, role, its stored colour slot) that survives a reload', async () => {
    const s = newStore();
    const a = s.create({ workspaceId: 'ws-1', template: 'developer', name: 'Developer' });
    const b = s.create({ workspaceId: 'ws-1', name: 'Other' });
    if (!a.ok || !b.ok) throw new Error('create');
    expect([a.bot.hue, b.bot.hue]).toEqual([IDENTITY_SPREAD[0], IDENTITY_SPREAD[1]]);
    // The store's slot wins over the remover's.
    expect(s.remove(a.bot.id, { hue: 3 })).toBe(true);
    expect(s.remove(b.bot.id, { hue: 99 })).toBe(true);
    expect(s.remove(a.bot.id)).toBe(false);
    expect(s.get(a.bot.id)).toBeNull();
    expect(s.listRemoved()).toEqual([
      { id: a.bot.id, workspaceId: 'ws-1', role: 'lead', template: 'developer', name: 'Developer', hue: IDENTITY_SPREAD[0], removedAt: clock },
      { id: b.bot.id, workspaceId: 'ws-1', role: 'lead', template: 'custom', name: 'Other', hue: IDENTITY_SPREAD[1], removedAt: clock },
    ]);
    await s.flush();
    const t = newStore();
    t.load();
    expect(t.list()).toHaveLength(0);
    expect(t.listRemoved().map((r) => [r.name, r.hue])).toEqual([['Developer', IDENTITY_SPREAD[0]], ['Other', IDENTITY_SPREAD[1]]]);
  });

  it('a new bot never takes a removed bot\'s id', async () => {
    const ids = ['bot-000000aa', 'bot-000000aa', 'bot-000000ab'];
    const s = new BotStore(botsFilePath(dir), { now, newId: () => ids.shift() ?? 'bot-000000aa', platform: 'darwin' });
    const a = s.create({ workspaceId: 'ws-1', name: 'Gone' });
    if (!a.ok) throw new Error('create');
    s.remove(a.bot.id);
    expect(s.create({ workspaceId: 'ws-1', name: 'New' })).toMatchObject({ ok: true, bot: { id: 'bot-000000ab' } });
    await s.flush();
  });

  it('clearRemoved: the tombstone stays (its name for its cards), marked out of the Archive, across a relaunch', async () => {
    const s = newStore();
    const a = s.create({ workspaceId: 'ws-1', name: 'Gone' });
    if (!a.ok) throw new Error('create');
    expect(s.clearRemoved(a.bot.id)).toBe(false);
    s.remove(a.bot.id);
    clock += 5;
    expect(s.clearRemoved(a.bot.id)).toBe(true);
    expect(s.clearRemoved('bot-unknown')).toBe(false);
    expect(s.listRemoved()).toEqual([expect.objectContaining({ id: a.bot.id, name: 'Gone', clearedAt: clock })]);
    await s.flush();
    const t = newStore();
    t.load();
    expect(t.listRemoved()).toEqual([expect.objectContaining({ id: a.bot.id, name: 'Gone', clearedAt: clock })]);
  });

  it('identity slots: kept across a relaunch after a delete, a new bot takes the freed slot, rooms count apart', async () => {
    const s = newStore();
    const made = ['A', 'B', 'C'].map((name) => {
      const r = s.create({ workspaceId: 'ws-1', name });
      if (!r.ok) throw new Error('create');
      clock += 1;
      return r.bot;
    });
    expect(made.map((b) => b.hue)).toEqual(IDENTITY_SPREAD.slice(0, 3));
    expect(s.remove(made[0].id)).toBe(true);
    await s.flush();
    const t = newStore();
    t.load();
    // The survivors keep their characters after the relaunch.
    expect(t.list().map((b) => [b.name, b.hue])).toEqual([['B', IDENTITY_SPREAD[1]], ['C', IDENTITY_SPREAD[2]]]);
    // A new bot takes the removed bot's slot (the tombstone does not block it).
    const d = t.create({ workspaceId: 'ws-1', name: 'D' });
    const other = t.create({ workspaceId: 'ws-2', name: 'E' });
    if (!d.ok || !other.ok) throw new Error('create');
    expect(d.bot.hue).toBe(IDENTITY_SPREAD[0]);
    expect(other.bot.hue).toBe(IDENTITY_SPREAD[0]);
  });

  it('identity slots: a file from before slots gets them once, in creation order, written back', async () => {
    const base = { version: 1, role: 'lead', template: 'custom', engine: { kind: 'claude-sdk' }, triggers: [], budget: DEFAULT_BOT_BUDGETS.lead, enabled: true, updatedAt: 1 };
    fs.mkdirSync(path.dirname(botsFilePath(dir)), { recursive: true });
    fs.writeFileSync(botsFilePath(dir), JSON.stringify({
      version: 1,
      bots: [
        { ...base, id: 'bot-0a0a0a03', workspaceId: 'ws-1', name: 'Third', createdAt: 30 },
        { ...base, id: 'bot-0a0a0a01', workspaceId: 'ws-1', name: 'First', createdAt: 10 },
        { ...base, id: 'bot-0a0a0a02', workspaceId: 'ws-1', name: 'Second', createdAt: 20, hue: IDENTITY_SPREAD[0] },
      ],
    }));
    const s = newStore();
    s.load();
    expect(Object.fromEntries(s.list().map((b) => [b.name, b.hue]))).toEqual({ Second: IDENTITY_SPREAD[0], First: IDENTITY_SPREAD[1], Third: IDENTITY_SPREAD[2] });
    await s.flush();
    const onDisk = JSON.parse(fs.readFileSync(botsFilePath(dir), 'utf8')) as { bots: Array<{ name: string; hue?: number }> };
    expect(onDisk.bots.every((b) => b.hue !== undefined)).toBe(true);
  });

  it('persists profiles and usage, and refuses a file of another version', async () => {
    const s = newStore();
    const r = s.create({ workspaceId: 'ws-1', role: 'triage' });
    if (!r.ok) throw new Error('create');
    s.mutateUsage(r.bot.id, (u) => recordTurn(u, clock));
    await s.flush();
    const t = newStore();
    t.load();
    expect(t.get(r.bot.id)?.role).toBe('triage');
    expect(t.usageOf(r.bot.id).turns).toEqual([clock]);
    fs.writeFileSync(botsFilePath(dir), JSON.stringify({ version: 2, bots: [] }));
    expect(() => newStore().load()).toThrow(/version/);
  });

  it('moves a triage bot on the old default triggers to the current defaults on load; edited triggers stay', async () => {
    fs.mkdirSync(path.dirname(botsFilePath(dir)), { recursive: true });
    const base = { version: 1, workspaceId: 'ws-1', role: 'triage', name: 'Triage', engine: { kind: 'claude-sdk' }, budget: DEFAULT_BOT_BUDGETS.triage, enabled: true, createdAt: 1, updatedAt: 1 };
    const legacy = { ...base, id: 'bot-0a0a0a01', triggers: LEGACY_TRIAGE_TRIGGERS };
    const custom = { ...base, id: 'bot-0a0a0a02', workspaceId: 'ws-2', triggers: [{ kind: 'issue.opened' }] };
    const lead = { ...base, id: 'bot-0a0a0a03', role: 'lead', name: 'Lead', triggers: LEGACY_TRIAGE_TRIGGERS };
    fs.writeFileSync(botsFilePath(dir), JSON.stringify({ version: 1, bots: [legacy, custom, lead] }));
    const s = newStore();
    s.load();
    expect(s.get('bot-0a0a0a01')?.triggers).toEqual(defaultTriggers('triage'));
    expect(s.get('bot-0a0a0a01')?.triggers.every((t) => t.filter?.authorTrusted === true)).toBe(true);
    expect(s.get('bot-0a0a0a02')?.triggers).toEqual([{ kind: 'issue.opened' }]);
    expect(s.get('bot-0a0a0a03')?.triggers).toEqual(LEGACY_TRIAGE_TRIGGERS);
    expect(s.migratedTriageBots()).toEqual(['bot-0a0a0a01']);
    // Issue wakes queued under the old triggers never run; others are kept.
    const q = new WakeQueue(wakeQueuePath(dir), { now });
    pendingFlush.push(() => q.flush());
    const oldWake = q.enqueue({ botId: 'bot-0a0a0a01', workspaceId: 'ws-1', reason: { kind: 'facts', factIds: ['f1'], trigger: { kind: 'issue.opened' } }, priority: 2 });
    const trusted = q.enqueue({ botId: 'bot-0a0a0a01', workspaceId: 'ws-1', reason: { kind: 'facts', factIds: ['f2'], trigger: { kind: 'issue.opened', filter: { authorTrusted: true } } }, priority: 2 });
    const human = q.enqueue({ botId: 'bot-0a0a0a01', workspaceId: 'ws-1', reason: { kind: 'human', text: 'hi', source: 'desktop' }, priority: 0 });
    expect(q.dropUnfilteredIssueWakes('bot-0a0a0a01')).toBe(1);
    expect(q.get(oldWake?.id ?? '')).toMatchObject({ state: 'dropped', dropped: { code: 'expired' } });
    expect(q.get(trusted?.id ?? '')?.state).toBe('queued');
    expect(q.get(human?.id ?? '')?.state).toBe('queued');
    // Written back, and a second load leaves the new defaults alone.
    await s.flush();
    const t = newStore();
    t.load();
    expect(t.get('bot-0a0a0a01')?.triggers).toEqual(defaultTriggers('triage'));
    expect(JSON.parse(fs.readFileSync(botsFilePath(dir), 'utf8')).bots[0].triggers).toEqual(defaultTriggers('triage'));
  });

  it('moves a verifier on the old PR-event triggers to on-request (none) on load, and drops its queued PR-event wakes; edited triggers stay', async () => {
    fs.mkdirSync(path.dirname(botsFilePath(dir)), { recursive: true });
    const base = { version: 1, workspaceId: 'ws-1', role: 'verifier', name: 'Reviewer', engine: { kind: 'claude-sdk' }, budget: DEFAULT_BOT_BUDGETS.verifier, enabled: true, createdAt: 1, updatedAt: 1 };
    // As 4.6.1 wrote it to disk.
    const legacy = { ...base, id: 'bot-0b0b0b01', triggers: JSON.parse(JSON.stringify(LEGACY_VERIFIER_TRIGGERS)) };
    const custom = { ...base, id: 'bot-0b0b0b02', workspaceId: 'ws-2', triggers: [{ kind: 'pr.opened', filter: { authorTrusted: true } }] };
    const lead = { ...base, id: 'bot-0b0b0b03', role: 'lead', name: 'Lead', triggers: LEGACY_VERIFIER_TRIGGERS };
    fs.writeFileSync(botsFilePath(dir), JSON.stringify({ version: 1, bots: [legacy, custom, lead] }));
    const s = newStore();
    s.load();
    expect(s.get('bot-0b0b0b01')?.triggers).toEqual([]);
    expect(s.get('bot-0b0b0b02')?.triggers).toEqual([{ kind: 'pr.opened', filter: { authorTrusted: true } }]);
    expect(s.get('bot-0b0b0b03')?.triggers).toEqual(LEGACY_VERIFIER_TRIGGERS);
    expect(s.migratedTriageBots()).toEqual([]);
    // PR-event wakes queued under the old triggers never run; a request does.
    const q = new WakeQueue(wakeQueuePath(dir), { now });
    pendingFlush.push(() => q.flush());
    const opened = q.enqueue({ botId: 'bot-0b0b0b01', workspaceId: 'ws-1', reason: { kind: 'facts', factIds: ['f1'], trigger: { kind: 'pr.opened', filter: { authorTrusted: true } } }, priority: 2 });
    const moved = q.enqueue({ botId: 'bot-0b0b0b01', workspaceId: 'ws-1', reason: { kind: 'facts', factIds: ['f2'], trigger: { kind: 'pr.head_moved', filter: { authorTrusted: true } } }, priority: 2 });
    const gated = q.enqueue({ botId: 'bot-0b0b0b01', workspaceId: 'ws-1', reason: { kind: 'facts', factIds: ['f3'], trigger: { kind: 'task.done' } }, priority: 2 });
    const failed = q.enqueue({ botId: 'bot-0b0b0b01', workspaceId: 'ws-1', reason: { kind: 'facts', factIds: ['f4'], trigger: { kind: 'ci.failed', filter: { authorTrusted: true } } }, priority: 2 });
    // Parked by a provider limit: it would run once the park lifts.
    expect(q.park(failed?.id ?? '')?.state).toBe('parked');
    const human = q.enqueue({ botId: 'bot-0b0b0b01', workspaceId: 'ws-1', reason: { kind: 'human', text: 'verify #1', source: 'desktop' }, priority: 0 });
    // A bot that still has a PR-event trigger keeps those wakes.
    expect(q.dropPrEventWakes('bot-0b0b0b01', new Set(['pr.opened', 'pr.head_moved', 'ci.failed']))).toBe(0);
    expect(q.dropPrEventWakes('bot-0b0b0b01', new Set((s.get('bot-0b0b0b01')?.triggers ?? []).map((t) => t.kind)))).toBe(3);
    expect(q.get(failed?.id ?? '')).toMatchObject({ state: 'dropped', dropped: { code: 'expired' } });
    expect(q.get(opened?.id ?? '')).toMatchObject({ state: 'dropped', dropped: { code: 'expired' } });
    expect(q.get(moved?.id ?? '')).toMatchObject({ state: 'dropped', dropped: { code: 'expired' } });
    expect(q.get(gated?.id ?? '')?.state).toBe('queued');
    expect(q.get(human?.id ?? '')?.state).toBe('queued');
    // Written back, and a second load moves nothing.
    await s.flush();
    const t = newStore();
    t.load();
    expect(t.get('bot-0b0b0b01')?.triggers).toEqual([]);
  });

  it('a cap the owner saved after templates survives a reload, even at an old default; an unknown template is Custom', async () => {
    const s = newStore();
    const r = s.create({ workspaceId: 'ws-1', role: 'verifier', budget: { maxTurnsPerHour: 12 } });
    if (!r.ok) throw new Error('create');
    await s.flush();
    const t = newStore();
    t.load();
    expect(t.get(r.bot.id)?.budget.maxTurnsPerHour).toBe(12);
    const bad = { version: 1, id: 'bot-0a0a0a21', workspaceId: 'ws-1', role: 'moa', template: 'overlord', name: 'Moa', engine: { kind: 'claude-sdk' }, triggers: [], budget: DEFAULT_BOT_BUDGETS.moa, enabled: true, createdAt: 1, updatedAt: 1 };
    expect(parseBotProfile(bad)?.template).toBe('custom');
  });

  it('drops a malformed profile on load and keeps the rest', () => {
    fs.mkdirSync(path.dirname(botsFilePath(dir)), { recursive: true });
    const good = { version: 1, id: 'bot-0a0a0a0a', workspaceId: 'ws-1', role: 'lead', name: 'Lead', engine: { kind: 'claude-sdk' }, triggers: [], budget: DEFAULT_BOT_BUDGETS.lead, enabled: true, createdAt: 1, updatedAt: 1 };
    fs.writeFileSync(botsFilePath(dir), JSON.stringify({ version: 1, bots: [good, { ...good, id: 'nope' }] }));
    const s = newStore();
    s.load();
    expect(s.list().map((b) => b.id)).toEqual(['bot-0a0a0a0a']);
    expect(parseBotProfile({ ...good, role: 'merge' })).toBeNull();
  });
});

describe('budget windows', () => {
  const budget = { ...DEFAULT_BOT_BUDGETS.maintainer, maxTurnsPerHour: 2 }; // 2/hour, 4/day, 1 worker, 1 worker-hour

  it('without an hourly cap only the day counts, and turnsHour reads null', () => {
    const open = { ...DEFAULT_BOT_BUDGETS.maintainer }; // 4/day, no hourly cap
    expect(open.maxTurnsPerHour).toBeUndefined();
    const u = emptyUsage();
    for (let i = 0; i < 3; i++) recordTurn(u, i);
    expect(checkTurn(open, u, 5)).toEqual({ ok: true });
    expect(nextTurnAllowedAt(open, u, 5)).toBe(5);
    expect(budgetLeft(open, u, 5)).toMatchObject({ turnsHour: null, turnsDay: 1 });
    recordTurn(u, 4);
    expect(checkTurn(open, u, 5)).toEqual({ ok: false, reason: 'turns_day' });
  });

  it('workerTimeAllowedAt: now under the cap, else when enough of the last day\'s worker time leaves it', () => {
    const u = emptyUsage(); // cap: 1 worker-hour a day
    recordWorkerStart(u, 'a', 0);
    recordWorkerEnd(u, 'a', 30 * 60_000);
    expect(workerTimeAllowedAt(budget, u, HOUR_MS)).toBe(HOUR_MS);
    recordWorkerStart(u, 'b', HOUR_MS);
    recordWorkerEnd(u, 'b', 2 * HOUR_MS);
    const now = 3 * HOUR_MS;
    // 1.5 h used: under the cap once the first run and the start of the
    // second have left the day.
    const at = workerTimeAllowedAt(budget, u, now);
    expect(Math.abs(at - 25 * HOUR_MS)).toBeLessThanOrEqual(1_000);
    expect(checkWorkers(budget, u, 0, 1, at).ok).toBe(true);
    expect(checkWorkers(budget, u, 0, 1, at - 2_000).ok).toBe(false);
    expect(workerTimeAllowedAt({ ...budget, maxWorkerHoursPerDay: 0 }, u, now)).toBe(Infinity);
  });

  it('nextTurnAllowedAt: now when a turn is allowed, else when the window that refuses frees one', () => {
    const u = emptyUsage();
    expect(nextTurnAllowedAt(budget, u, 100)).toBe(100);
    recordTurn(u, 10);
    expect(nextTurnAllowedAt(budget, u, 100)).toBe(100);
    recordTurn(u, 20);
    // Hour full: free when the older of the two leaves the hour.
    expect(nextTurnAllowedAt(budget, u, 100)).toBe(10 + HOUR_MS);
    expect(checkTurn(budget, u, 10 + HOUR_MS).ok).toBe(true);
    expect(checkTurn(budget, u, 10 + HOUR_MS - 1).ok).toBe(false);
    // Day full (4): free when the oldest leaves the day, later than the hour.
    recordTurn(u, 2 * HOUR_MS);
    recordTurn(u, 3 * HOUR_MS);
    const at = 3 * HOUR_MS + 5;
    expect(nextTurnAllowedAt(budget, u, at)).toBe(10 + 24 * HOUR_MS);
    expect(checkTurn(budget, u, 10 + 24 * HOUR_MS).ok).toBe(true);
    // A day cap of 0 never frees by itself; an hourly 0 is no hourly cap.
    expect(nextTurnAllowedAt({ ...budget, maxTurnsPerDay: 0 }, emptyUsage(), 5)).toBe(Infinity);
    expect(nextTurnAllowedAt({ ...budget, maxTurnsPerHour: 0 }, emptyUsage(), 5)).toBe(5);
  });

  it('no hourly cap: absent or a stored 0 never refuses by the hour, and turnsHour reads null', () => {
    const u = emptyUsage();
    for (let i = 0; i < 4; i++) recordTurn(u, 10 + i);
    for (const b of [{ ...budget, maxTurnsPerHour: undefined }, { ...budget, maxTurnsPerHour: 0 }]) {
      expect(hourlyCap(b)).toBeNull();
      expect(checkTurn(b, u, 20)).toEqual({ ok: false, reason: 'turns_day' });
      expect(budgetLeft(b, u, 20).turnsHour).toBeNull();
    }
    expect(checkTurn({ ...budget, maxTurnsPerHour: undefined, maxTurnsPerDay: 10 }, u, 20).ok).toBe(true);
    expect(turnsUsedDay(u, 20)).toBe(4);
    expect(turnsUsedDay(u, 12 + 24 * HOUR_MS)).toBe(1);
  });

  it('refuses turns over the hourly then the daily window, and clears as it slides', () => {
    const u = emptyUsage();
    recordTurn(u, 0);
    recordTurn(u, 10);
    expect(checkTurn(budget, u, 20)).toEqual({ ok: false, reason: 'turns_hour' });
    expect(checkTurn(budget, u, HOUR_MS + 11).ok).toBe(true);
    recordTurn(u, HOUR_MS + 11);
    recordTurn(u, HOUR_MS + 12);
    expect(checkTurn(budget, u, 3 * HOUR_MS)).toEqual({ ok: false, reason: 'turns_day' });
    expect(budgetLeft(budget, u, 3 * HOUR_MS)).toMatchObject({ turnsHour: 2, turnsDay: 0 });
  });

  it('counts concurrent workers and worker-hours inside the day', () => {
    const u = emptyUsage();
    expect(checkWorkers(budget, u, 1, 1, 0)).toEqual({ ok: false, reason: 'concurrent_workers' });
    recordWorkerStart(u, 't1', 0);
    expect(recordWorkerEnd(u, 't1', HOUR_MS)).toBe(true);
    expect(recordWorkerEnd(u, 't1', HOUR_MS)).toBe(false);
    expect(workerHoursDay(u, HOUR_MS)).toBe(1);
    expect(checkWorkers(budget, u, 0, 1, HOUR_MS)).toEqual({ ok: false, reason: 'worker_hours_day' });
    expect(checkWorkers(budget, u, 0, 1, 26 * HOUR_MS).ok).toBe(true);
  });

  it('an end recorded before the start leaves no interval that never ends', () => {
    const u = emptyUsage();
    expect(recordWorkerEnd(u, 't1', HOUR_MS)).toBe(false);
    recordWorkerStart(u, 't1', 2 * HOUR_MS);
    expect(u.workers.filter((w) => w.endedAt === undefined)).toHaveLength(0);
    expect(workerHoursDay(u, 10 * HOUR_MS)).toBe(0);
  });

  it('a resumed worker opens a new interval after its earlier one ended, never two at once', () => {
    const u = emptyUsage();
    recordWorkerStart(u, 't1', 0);
    recordWorkerEnd(u, 't1', HOUR_MS);
    recordWorkerStart(u, 't1', 2 * HOUR_MS);
    expect(u.workers).toHaveLength(1);
    recordWorkerStart(u, 't1', 2 * HOUR_MS, { resumed: true });
    recordWorkerStart(u, 't1', 2 * HOUR_MS, { resumed: true });
    expect(u.workers).toHaveLength(2);
    expect(recordWorkerEnd(u, 't1', 3 * HOUR_MS)).toBe(true);
    expect(workerHoursDay(u, 3 * HOUR_MS)).toBe(2);
  });
});

describe('worker time across a pause (recordWorkerStateChange)', () => {
  it('a pause stops the clock of a first run, and a resume starts a new interval', () => {
    const u = emptyUsage();
    recordWorkerStart(u, 't1', 0);
    // Paused for its report after one hour: stopping, then stopped.
    recordWorkerStateChange(u, 't1', 'stopping', 'stopped', HOUR_MS);
    expect(workerHoursDay(u, 3 * HOUR_MS)).toBe(1);
    // Resumed two hours later: a new interval, counted from the resume.
    recordWorkerStateChange(u, 't1', 'stopped', 'resumed', 3 * HOUR_MS);
    expect(u.workers.filter((w) => w.taskId === 't1')).toHaveLength(2);
    expect(workerHoursDay(u, 4 * HOUR_MS)).toBe(2);
    // Stopped again: the clock stops again.
    recordWorkerStateChange(u, 't1', 'resumed', 'stopped', 4 * HOUR_MS);
    expect(workerHoursDay(u, 6 * HOUR_MS)).toBe(2);
  });

  it('a resumed run keeps counting while its stop is under way, and ends at the confirmed stop', () => {
    const u = emptyUsage();
    recordWorkerStateChange(u, 't1', 'stopped', 'resumed', 0);
    // The reclaim records `stopping` before it signals the agent.
    recordWorkerStateChange(u, 't1', 'resumed', 'stopping', HOUR_MS);
    expect(workerHoursDay(u, 2 * HOUR_MS)).toBe(2);
    recordWorkerStateChange(u, 't1', 'stopping', 'stopped', 2 * HOUR_MS);
    expect(workerHoursDay(u, 4 * HOUR_MS)).toBe(2);
  });

  it('a stop that stopped nothing goes back to resumed without a gap or a second run', () => {
    const u = emptyUsage();
    recordWorkerStateChange(u, 't1', 'stopped', 'resumed', 0);
    recordWorkerStateChange(u, 't1', 'resumed', 'stopping', HOUR_MS);
    recordWorkerStateChange(u, 't1', 'stopping', 'resumed', HOUR_MS);
    expect(u.workers.filter((w) => w.taskId === 't1')).toHaveLength(1);
    expect(workerHoursDay(u, 3 * HOUR_MS)).toBe(3);
  });

  it('a stop still under way leaves the run counting', () => {
    const u = emptyUsage();
    recordWorkerStart(u, 't1', 0);
    recordWorkerStateChange(u, 't1', 'stopped', 'stopping', HOUR_MS);
    expect(workerHoursDay(u, 2 * HOUR_MS)).toBe(2);
  });
});

describe('WakeQueue', () => {
  const trigger = { kind: 'pr.opened' as const, batch: { windowMs: 20_000, max: 3 } };
  let n = 0;
  const newQueue = (opts: { isBotEnabled?: (id: string) => boolean } = {}): WakeQueue => {
    const q = new WakeQueue(wakeQueuePath(dir), { now, newId: () => `w-${n++}`, ...opts });
    pendingFlush.push(() => q.flush());
    return q;
  };

  it('drops a wake that names a workspace other than its bot\'s own (cross_workspace) and keeps its record', async () => {
    const q = new WakeQueue(wakeQueuePath(dir), { now, newId: () => `w-${n++}`, botWorkspace: (id) => (id === 'bot-1' ? 'ws-g' : null) });
    pendingFlush.push(() => q.flush());
    expect(q.enqueue({ botId: 'bot-1', workspaceId: 'ws-a', reason: { kind: 'human', text: 'hi', source: 'desktop' }, priority: 0 })).toBeNull();
    expect(q.enqueue({ botId: 'bot-9', workspaceId: 'ws-a', reason: { kind: 'human', text: 'hi', source: 'desktop' }, priority: 0 })).toBeNull();
    expect(q.list().map((i) => i.dropped?.code)).toEqual(['cross_workspace', 'cross_workspace']);
    expect(q.enqueue({ botId: 'bot-1', workspaceId: 'ws-g', reason: { kind: 'human', text: 'hi', source: 'desktop' }, priority: 0 })?.state).toBe('queued');
    // The record reads back after a restart.
    await q.flush();
    const again = new WakeQueue(wakeQueuePath(dir), { now });
    again.load();
    expect(again.list().filter((i) => i.dropped?.code === 'cross_workspace')).toHaveLength(2);
  });

  it('orders by priority then age, holding batched facts until their window closes', () => {
    const q = newQueue();
    const facts = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'facts', factIds: ['f1'], trigger }, priority: 2 });
    clock += 1;
    q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'handoff', handoffId: 'h-1' }, priority: 1 });
    clock += 1;
    const human = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'human', text: 'hi', source: 'desktop' }, priority: 0 });
    expect(q.next('bot-1')?.id).toBe(human?.id);
    q.start(human!.id);
    q.finish(human!.id);
    expect(q.next('bot-1')?.reason.kind).toBe('handoff');
    q.drop(q.next('bot-1')!.id, 'duplicate');
    expect(q.next('bot-1')).toBeNull(); // the facts item is held
    expect(q.nextHeldAt('bot-1')).toBe(facts!.notBefore);
    clock = facts!.notBefore!;
    expect(q.next('bot-1')?.id).toBe(facts?.id);
  });

  it('merges facts of one trigger up to the batch max and drops repeats as duplicates', () => {
    const q = newQueue();
    const a = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'facts', factIds: ['f1'], trigger }, priority: 2 });
    const b = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'facts', factIds: ['f2', 'f3'], trigger }, priority: 2 });
    expect(b?.id).toBe(a?.id);
    expect(b?.reason).toMatchObject({ factIds: ['f1', 'f2', 'f3'] });
    const c = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'facts', factIds: ['f4'], trigger }, priority: 2 });
    expect(c?.id).not.toBe(a?.id); // over max: a new item
    expect(q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'facts', factIds: ['f2'], trigger }, priority: 2 })).toBeNull();
    expect(q.list({ botId: 'bot-1', states: ['dropped'] })[0].dropped).toEqual({ code: 'duplicate' });
  });

  it('keeps the routine, mention and intro reasons across a reload, deduped by their keys', async () => {
    const q = newQueue();
    const intro = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'intro' }, priority: 0 });
    expect(q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'intro' }, priority: 0 })?.id).toBe(intro?.id);
    const routine = { kind: 'routine' as const, routineId: 'r-abcdefgh', dueAt: 42 };
    const r1 = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: routine, priority: 1 });
    expect(q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { ...routine }, priority: 1 })?.id).toBe(r1?.id);
    const mention = { kind: 'mention' as const, cardId: 'c-1', handoffId: 'h-9', fromBotId: 'bot-0a1b2c3d' };
    q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: mention, priority: 1 });
    await q.flush();
    const again = newQueue();
    again.load();
    expect(again.list({ botId: 'bot-1' }).map((i) => i.reason).sort((a, b) => a.kind.localeCompare(b.kind)))
      .toEqual([{ kind: 'intro' }, mention, routine]);
  });

  it('an owner message keeps its run and room flag; a malformed one is dropped', () => {
    const base = { kind: 'human', text: 'Hi', source: 'desktop', clientMessageId: 'cm-1' };
    expect(sanitizeWakeReason({ ...base, runId: 'run-c-1', room: true })).toEqual({ ...base, runId: 'run-c-1', room: true });
    expect(sanitizeWakeReason(base)).toEqual(base);
    expect(sanitizeWakeReason({ ...base, runId: 'x'.repeat(201) })).toBeNull();
    expect(sanitizeWakeReason({ ...base, runId: 5 })).toBeNull();
    expect(sanitizeWakeReason({ ...base, room: false })).toBeNull();
    expect(sanitizeWakeReason({ ...base, lead: true })).toEqual({ ...base, lead: true });
    expect(sanitizeWakeReason({ ...base, lead: 'yes' })).toBeNull();
    const three = { ...base, suggestion: 'sg-1', noSearch: true, drafted: true };
    expect(sanitizeWakeReason(three)).toEqual(three);
    for (const k of ['noSearch', 'drafted']) expect(sanitizeWakeReason({ ...three, [k]: 'yes' }), k).toBeNull();
  });

  it('a routine wake that waited past the fact TTL is dropped expired, like facts', () => {
    const q = newQueue();
    const item = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'routine', routineId: 'r-abcdefgh', dueAt: 1 }, priority: 2 });
    clock += WAKE_LIMITS.FACT_TTL_MS + 1;
    expect(q.next('bot-1')).toBeNull();
    expect(q.get(item?.id ?? '')).toMatchObject({ state: 'dropped', dropped: { code: 'expired' } });
  });

  it('drops a malformed routine or mention reason on read', () => {
    expect(sanitizeWakeReason({ kind: 'routine', routineId: 'r-1' })).toBeNull();
    expect(sanitizeWakeReason({ kind: 'mention', cardId: 'c', handoffId: 'h', fromBotId: 'moa' })).toBeNull();
    expect(sanitizeWakeReason({ kind: 'intro', extra: 1 })).toEqual({ kind: 'intro' });
  });

  it('caps the per-bot queue and refuses disabled bots, recording why', () => {
    const q = newQueue({ isBotEnabled: (id) => id !== 'bot-off' });
    for (let i = 0; i < WAKE_LIMITS.PER_BOT_QUEUE_CAP; i++) {
      expect(q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'manual', by: 'human' }, priority: 1 })).not.toBeNull();
    }
    expect(q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'manual', by: 'human' }, priority: 1 })).toBeNull();
    expect(q.enqueue({ botId: 'bot-off', workspaceId: 'ws', reason: { kind: 'manual', by: 'human' }, priority: 1 })).toBeNull();
    const codes = q.list({ states: ['dropped'] }).map((i) => i.dropped?.code).sort();
    expect(codes).toEqual(['bot_disabled', 'queue_full']);
  });

  it('a keyed wake (handoff id, human clientMessageId) is queued once and a repeat returns that item', () => {
    const q = newQueue();
    const h = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'handoff', handoffId: 'h-1' }, priority: 1 });
    expect(q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'handoff', handoffId: 'h-1' }, priority: 1 })?.id).toBe(h?.id);
    // Finished: still the same wake, never a second turn.
    q.start(h!.id);
    q.finish(h!.id);
    expect(q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'handoff', handoffId: 'h-1' }, priority: 1 })).toMatchObject({ id: h?.id, state: 'done' });
    const m = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'human', text: 'hi', source: 'phone', clientMessageId: 'cm-1' }, priority: 0 });
    expect(q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'human', text: 'hi', source: 'phone', clientMessageId: 'cm-1' }, priority: 0 })?.id).toBe(m?.id);
    expect(q.list({ botId: 'bot-1' })).toHaveLength(2);
    // Another bot's handoff of the same id is its own wake.
    expect(q.enqueue({ botId: 'bot-2', workspaceId: 'ws', reason: { kind: 'handoff', handoffId: 'h-1' }, priority: 1 })?.id).not.toBe(h?.id);
  });

  it('a dropped keyed wake does not block a later one of the same key', () => {
    const q = newQueue();
    for (let i = 0; i < WAKE_LIMITS.PER_BOT_QUEUE_CAP; i++) q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'manual', by: 'human' }, priority: 1 });
    const human = { botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'human' as const, text: 'hi', source: 'desktop' as const, clientMessageId: 'cm-9' }, priority: 0 as const };
    expect(q.enqueue(human)).toBeNull();
    q.drop(q.next('bot-1')!.id, 'expired');
    expect(q.enqueue(human)).toMatchObject({ state: 'queued' });
  });

  it('an overCap wake goes past the cap by at most its kind\'s reserve; other wakes do not', () => {
    const q = newQueue();
    for (let i = 0; i < WAKE_LIMITS.PER_BOT_QUEUE_CAP; i++) q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'manual', by: 'human' }, priority: 1 });
    expect(q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'human', text: 'x', source: 'desktop' }, priority: 0 })).toBeNull();
    expect(q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'manual', by: 'human' }, priority: 1, overCap: true })).toBeNull();
    for (let i = 0; i < OVER_CAP_RESERVE.human!; i++) {
      expect(q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'human', text: `m${i}`, source: 'desktop' }, priority: 0, overCap: true })).not.toBeNull();
    }
    expect(q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'human', text: 'one more', source: 'desktop' }, priority: 0, overCap: true })).toBeNull();
    // Answers have their own, larger reserve.
    let answers = 0;
    while (q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'handoff', handoffId: `h-${answers}` }, priority: 1, overCap: true })) answers++;
    expect(WAKE_LIMITS.PER_BOT_QUEUE_CAP + OVER_CAP_RESERVE.human! + answers).toBe(WAKE_LIMITS.PER_BOT_QUEUE_CAP + OVER_CAP_RESERVE.handoff!);
    expect(q.depth('bot-1')).toBe(WAKE_LIMITS.PER_BOT_QUEUE_CAP + OVER_CAP_RESERVE.handoff!);
  });

  it('a facts wake that takes one fact is joined by no other notice and joins none', () => {
    const q = newQueue();
    const put = (id: string, alone: boolean) => q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'facts', factIds: [id], trigger: { kind: 'bot.notice', ...(alone ? { batch: { windowMs: 0, max: 1 } } : {}) } }, priority: 1 })!;
    const [a, b, c, d] = [put('f1', false), put('f2', true), put('f3', false), put('f4', true)];
    expect(c.id).toBe(a.id);
    expect(new Set([a.id, b.id, d.id]).size).toBe(3);
  });

  it('expires facts wakes past the TTL but never a human message', () => {
    const q = newQueue();
    const f = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'facts', factIds: ['f1'], trigger: { kind: 'ci.failed' } }, priority: 2 });
    const h = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'human', text: 'later', source: 'phone' }, priority: 0 });
    clock += WAKE_LIMITS.FACT_TTL_MS + 1;
    expect(q.next('bot-1')?.id).toBe(h?.id);
    expect(q.get(f!.id)?.dropped).toEqual({ code: 'expired' });
  });

  it('R8: a running item becomes interrupted on restart, is not replayed, and emits a hook', async () => {
    const hooks: BotHookEvent[] = [];
    onBotHook((e) => hooks.push(e));
    const q = newQueue();
    const item = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'manual', by: 'human' }, priority: 1, threadId: 'task:long' });
    q.start(item!.id);
    const queued = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'handoff', handoffId: 'h-2' }, priority: 1 });
    await q.flush();
    const r = newQueue();
    const interrupted = r.load();
    expect(interrupted.map((i) => i.id)).toEqual([item!.id]);
    expect(r.get(item!.id)?.state).toBe('interrupted');
    expect(r.next('bot-1')?.id).toBe(queued?.id);
    // The hook names the wake's thread, so its card lands there.
    expect(hooks).toEqual([{ type: 'wake.interrupted', botId: 'bot-1', workspaceId: 'ws', wakeId: item!.id, threadId: 'task:long', at: clock }]);
  });

  it('carries the thread: facts merge only within one thread, and it persists', async () => {
    const q = newQueue();
    const a = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'facts', factIds: ['f1'], trigger }, priority: 2, threadId: 'pr:o/r#1' });
    const b = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'facts', factIds: ['f2'], trigger }, priority: 2, threadId: 'pr:o/r#2' });
    // Another spelling of the same PR thread merges too.
    const c = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'facts', factIds: ['f3'], trigger }, priority: 2, threadId: 'pr:O/R#1' as never });
    expect(b?.id).not.toBe(a?.id);
    expect(c?.id).toBe(a?.id);
    const bad = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'manual', by: 'human' }, priority: 1, threadId: 'nope' as never });
    expect(bad?.threadId).toBeUndefined();
    await q.flush();
    const r = newQueue();
    r.load();
    expect(r.get(a!.id)?.threadId).toBe('pr:github.com/o/r#1');
  });

  it('exposes the running wake id and thread of a bot', () => {
    const q = newQueue();
    setWakeQueue(q);
    try {
      const item = q.enqueue({ botId: 'bot-1', workspaceId: 'ws', reason: { kind: 'human', text: 'hi', source: 'desktop' }, priority: 0, threadId: 'task:wtask-1' });
      expect(currentWakeId('bot-1')).toBeNull();
      q.start(item!.id);
      expect(currentWakeId('bot-1')).toBe(item!.id);
      expect(currentWakeThread('bot-1')).toBe('task:wtask-1');
      q.finish(item!.id);
      expect(currentWakeThread('bot-1')).toBeNull();
    } finally {
      setWakeQueue(null);
    }
  });

  it.each([
    ['human', { kind: 'human' as const, text: 'hi', source: 'phone' as const, clientMessageId: 'cm-old' }],
    ['guest', { kind: 'guest' as const, guestId: '0b5f6a7e-1c2d-4e3f-8a9b-0c1d2e3f4a5b', guestName: 'G', cardId: 'c-old', text: 'hi' }],
  ])('a taken %s message keeps its record past the count cap for the retry window, so a retry finds it; then it counts', (_kind, reason) => {
    const q = newQueue();
    const human = { botId: 'bot-h', workspaceId: 'ws', reason, priority: 0 as const };
    const first = q.enqueue(human)!;
    q.start(first.id);
    q.finish(first.id);
    for (let i = 0; i < WAKE_RECORD_MAX + 10; i++) {
      q.enqueue({ botId: `bot-${i}`, workspaceId: 'ws', reason: { kind: 'manual', by: 'human' }, priority: 1 });
      const it = q.next(`bot-${i}`)!;
      q.start(it.id);
      q.finish(it.id);
    }
    expect(q.enqueue(human)?.id).toBe(first.id);
    // Past the retry window the full count cap prunes it, the oldest record.
    clock += HUMAN_RETRY_WINDOW_MS + 1;
    q.enqueue({ botId: 'bot-x', workspaceId: 'ws', reason: { kind: 'manual', by: 'human' }, priority: 1 });
    expect(q.get(first.id)).toBeNull();
  });

  it('a guest flood holds at most GUEST_WAKES_QUEUED_PER_BOT; the bot\'s fact and handoff wakes still queue', () => {
    const q = newQueue();
    const guest = (n: number) => ({ botId: 'bot-g', workspaceId: 'ws', priority: 2 as const,
      reason: { kind: 'guest' as const, guestId: '0b5f6a7e-1c2d-4e3f-8a9b-0c1d2e3f4a5b', guestName: 'G', cardId: `c-${n}`, text: 'hi' } });
    for (let i = 0; i < WAKE_LIMITS.PER_BOT_QUEUE_CAP + 5; i++) q.enqueue(guest(i));
    expect(q.queuedGuestWakes('bot-g')).toBe(GUEST_WAKES_QUEUED_PER_BOT);
    expect(q.enqueue({ botId: 'bot-g', workspaceId: 'ws', priority: 1, reason: { kind: 'handoff', handoffId: 'h-1' } })).not.toBeNull();
    expect(q.enqueue({ botId: 'bot-g', workspaceId: 'ws', priority: 1, reason: { kind: 'facts', factIds: ['f-1'], trigger: { kind: 'task.done' } } })).not.toBeNull();
  });

  it('dropQueuedGuestWakes drops one guest\'s wakes, or every guest\'s', () => {
    const q = newQueue();
    setWakeQueue(q);
    try {
      const wake = (guestId: string, cardId: string, botId: string) => q.enqueue({ botId, workspaceId: 'ws', priority: 2, reason: { kind: 'guest', guestId, guestName: 'G', cardId, text: 'hi' } });
      const G1 = '0b5f6a7e-1c2d-4e3f-8a9b-0c1d2e3f4a5b';
      const G2 = '1b5f6a7e-1c2d-4e3f-8a9b-0c1d2e3f4a5b';
      wake(G1, 'c-1', 'bot-a');
      const other = wake(G2, 'c-2', 'bot-a')!;
      wake(G1, 'c-3', 'bot-b');
      q.enqueue({ botId: 'bot-a', workspaceId: 'ws', priority: 1, reason: { kind: 'handoff', handoffId: 'h-1' } });
      expect(dropQueuedGuestWakes(G1)).toBe(2);
      expect(q.list({ states: ['queued'] }).map((i) => i.id).filter((id) => q.get(id)?.reason.kind === 'guest')).toEqual([other.id]);
      expect(dropQueuedGuestWakes()).toBe(1);
      expect(q.list({ states: ['queued'] }).map((i) => i.reason.kind)).toEqual(['handoff']);
    } finally {
      setWakeQueue(null);
    }
  });

  it('a guest wake running at a revoke runs no attempt more; a retry or park past the guest cap drops it', () => {
    const q = newQueue();
    setWakeQueue(q);
    try {
      const G = '0b5f6a7e-1c2d-4e3f-8a9b-0c1d2e3f4a5b';
      const wake = (cardId: string) => q.enqueue({ botId: 'bot-r', workspaceId: 'ws', priority: 2, reason: { kind: 'guest', guestId: G, guestName: 'G', cardId, text: 'hi' } })!;
      const running = wake('c-0');
      q.start(running.id);
      dropQueuedGuestWakes(G);
      expect(q.retry(running.id)?.state).toBe('dropped');
      expect(q.next('bot-r')).toBeNull();
      // Three queued and one running: its retry, or a park lifted later, does not make four.
      const again = wake('c-1');
      q.start(again.id);
      for (const c of ['c-2', 'c-3', 'c-4']) wake(c);
      expect(q.retry(again.id)).toMatchObject({ state: 'dropped', dropped: { code: 'queue_full' } });
      expect(q.queuedGuestWakes('bot-r')).toBe(GUEST_WAKES_QUEUED_PER_BOT);
      const parked = q.next('bot-r')!;
      q.start(parked.id);
      q.park(parked.id);
      wake('c-5');
      q.unparkAll('bot-r');
      expect(q.queuedGuestWakes('bot-r')).toBe(GUEST_WAKES_QUEUED_PER_BOT);
      expect(q.get(parked.id)).toMatchObject({ state: 'dropped', dropped: { code: 'queue_full' } });
    } finally {
      setWakeQueue(null);
    }
  });

  it('prunes finished records past the cap', () => {
    const q = newQueue();
    for (let i = 0; i < WAKE_RECORD_MAX + 10; i++) {
      q.enqueue({ botId: `bot-${i}`, workspaceId: 'ws', reason: { kind: 'manual', by: 'human' }, priority: 1 });
      const it = q.next(`bot-${i}`)!;
      q.start(it.id);
      q.finish(it.id);
    }
    expect(q.list().length).toBe(WAKE_RECORD_MAX);
  });
});

describe('factory settings', () => {
  it('defaults to off and keeps only well-formed fields', async () => {
    const s = new FactorySettingsStore(factorySettingsPath(dir));
    expect(s.load()).toMatchObject({ enabled: false, verifierOnOwnerPrs: true, globalConcurrentBots: 3 });
    const next = await s.update({ enabled: true, planConsent: { version: 1, at: '2026-10-15T00:00:00.000Z' }, globalConcurrentBots: 9, trustedAuthors: ['owner', 'bad login'], morning: { hour: 7, weekdays: [5, 1, 9] } });
    expect(next).toMatchObject({ enabled: true, globalConcurrentBots: 3, trustedAuthors: ['owner'], morning: { hour: 7, weekdays: [1, 5] } });
    const t = new FactorySettingsStore(factorySettingsPath(dir));
    expect(t.load().enabled).toBe(true);
    expect(mergeFactorySettings({ ...DEFAULT_FACTORY_SETTINGS, trustedAuthors: [], morning: { hour: 9, weekdays: [] } }, { defaultEngine: { kind: 'acp', command: 'hermes', args: ['acp'] } }).defaultEngine)
      .toEqual({ kind: 'acp', command: 'hermes', args: ['acp'] });
  });

  it('a trusted author may be a GitLab account written host/username', () => {
    const base = { ...DEFAULT_FACTORY_SETTINGS, trustedAuthors: [], morning: { hour: 9, weekdays: [] } };
    expect(mergeFactorySettings(base, { trustedAuthors: ['alice', 'gitlab.example.com/carol.b', 'gitlab.example.com/a/b', '/x', 'host/'] }).trustedAuthors)
      .toEqual(['alice', 'gitlab.example.com/carol.b']);
  });

  it('turning bots on needs the plan consent: refused without it, taken with it (main\'s time), and bots on from before it stay on', async () => {
    const s = new FactorySettingsStore(factorySettingsPath(dir));
    s.load();
    await expect(s.update({ enabled: true })).rejects.toThrow('turn bots on in the wmux app first');
    expect(s.get()).toMatchObject({ enabled: false });
    expect(s.get().planConsent).toBeUndefined();
    const before = Date.now();
    const on = await s.update({ enabled: true, planConsent: { version: BOTS_PLAN_CONSENT_VERSION, at: '2000-01-01T00:00:00.000Z' } });
    expect(on).toMatchObject({ enabled: true, planConsent: { version: BOTS_PLAN_CONSENT_VERSION } });
    expect(Date.parse(on.planConsent!.at)).toBeGreaterThanOrEqual(before);
    // A settings file from before the consent: the bots stay on and other changes still apply.
    fs.writeFileSync(factorySettingsPath(dir), JSON.stringify({ version: 1, enabled: true }));
    const legacy = new FactorySettingsStore(factorySettingsPath(dir));
    expect(legacy.load()).toMatchObject({ enabled: true });
    expect(legacy.get().planConsent).toBeUndefined();
    await expect(legacy.update({ laneDailyCap: 3 })).resolves.toMatchObject({ enabled: true, laneDailyCap: 3 });
  });

  it('the command reviewer is on by default (a file from before it too) and takes a boolean only', async () => {
    fs.mkdirSync(path.dirname(factorySettingsPath(dir)), { recursive: true });
    fs.writeFileSync(factorySettingsPath(dir), JSON.stringify({ version: 1, enabled: true }));
    const s = new FactorySettingsStore(factorySettingsPath(dir));
    expect(s.load().botCommandReviewer).toBe(true);
    expect((await s.update({ botCommandReviewer: 'no' })).botCommandReviewer).toBe(true);
    expect((await s.update({ botCommandReviewer: false })).botCommandReviewer).toBe(false);
    expect(new FactorySettingsStore(factorySettingsPath(dir)).load().botCommandReviewer).toBe(false);
  });
});
