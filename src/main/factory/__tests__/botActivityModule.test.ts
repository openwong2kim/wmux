// @wmux-lane unit — "win32" is only the platform argument of a pure function.
// The Activity list's module: who may ask for it, and that a task's pull
// request is kept once the task's row in the ledger is gone.
import { describe, expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, app: { getPath: () => '' }, dialog: {}, shell: {}, BrowserWindow: class {} }));
import type { BotProfile } from '../../../shared/bot';
import type { LedgerEntry } from '../../../shared/ledger';
import { activityHandler, rememberPrs, reposOf, readsItself } from '../botActivityModule';
import { CONNECTOR_SERVICES } from '../../../shared/connectorServices';
import type { Connector } from '../../../shared/botConnector';
import { emptyUsage, SENT_KEEP_MS, type BotUsage } from '../budget';

const BOT = { id: 'bot-0000000a', repo: { repoKey: 'o/r', repoPath: '/r' } } as BotProfile;
const NOW = 1_800_000_000_000;

describe('the handler', () => {
  it('answers the main window only, and only for a bot that is there', async () => {
    const frame = {};
    const contents = { id: 1, mainFrame: frame };
    const win = { isDestroyed: () => false, webContents: contents } as never;
    const list = vi.fn(async () => ({ ok: true as const, rows: [], notes: {} }));
    const h = activityHandler(() => win, (id) => (id === BOT.id ? BOT : null), list);
    const mine = { sender: contents, senderFrame: frame } as never;
    expect(await h({ sender: { id: 2 }, senderFrame: {} } as never, { botId: BOT.id })).toMatchObject({ ok: false });
    expect(await h(mine, { botId: 'bot-0000000b' })).toMatchObject({ ok: false });
    expect(await h(mine, { botId: '../x' })).toMatchObject({ ok: false });
    expect(list).not.toHaveBeenCalled();
    expect(await h(mine, { botId: BOT.id })).toMatchObject({ ok: true });
  });
});

describe('a task\'s pull request', () => {
  const row = { id: 't1', dispatch: { origin: { kind: 'bot', botId: BOT.id }, repoKey: 'github.com/o/first' } } as LedgerEntry;
  const seen = async () => new Map([['t1', { number: 7, state: 'open' as const }]]);
  it('is kept with its repository after the row is gone, for as long as the list goes back', async () => {
    const usage: BotUsage = emptyUsage();
    const store = { usageOf: () => usage, mutateUsage: vi.fn((_id: string, fn: (u: BotUsage) => void) => fn(usage)) };
    const kept = [{ taskId: 't1', number: 7, repo: 'github.com/o/first', at: NOW }];
    expect(await rememberPrs(BOT, [row], store, NOW, seen)).toEqual(kept);
    expect(await rememberPrs(BOT, [row], store, NOW + 5, seen)).toEqual(kept);
    expect(store.mutateUsage).toHaveBeenCalledTimes(1);
    const none = async () => new Map();
    expect(await rememberPrs(BOT, [], store, NOW + 20 * 24 * 3600_000, none)).toEqual(kept);
    expect(await rememberPrs(BOT, [], store, NOW + SENT_KEEP_MS, none)).toEqual([]);
  });

  it('says up to when some were dropped for their number', async () => {
    const usage = { turns: [], workers: [], sent: { prs: Array.from({ length: 500 }, (_, i) => ({ taskId: `old${i}`, number: i, repo: 'github.com/o/r', at: NOW - 1000 + i })) } } as unknown as BotUsage;
    const store = { usageOf: () => usage, mutateUsage: (_id: string, fn: (u: BotUsage) => void) => fn(usage) };
    await rememberPrs(BOT, [row], store, NOW, seen);
    expect(usage.sent?.prs).toHaveLength(500);
    expect(usage.sent?.lostUpTo).toBe(NOW - 1000);
  });
});

describe('reposOf', () => {
  it('has each repository from when it came until it went', () => {
    expect(reposOf({ repos: [{ repo: 'github.com/o/a', from: 5, until: 20 }], repo: { repo: 'github.com/o/b', from: 30 } })).toEqual([
      { repo: 'github.com/o/a', from: 5, until: 20 },
      { repo: 'github.com/o/b', from: 30, until: Infinity },
    ]);
    expect(reposOf({})).toEqual([]);
  });
});

describe('the connections a bot reads itself', () => {
  const gmail = CONNECTOR_SERVICES.find((x) => x.id === 'gmail');
  const mail = (id: string, name: string, over: object = {}) => ({ id, name, transport: 'http', secrets: [], remote: { url: gmail?.url, headers: {} }, tools: { mode: 'listed', allowed: ['search_threads'] }, ...over }) as unknown as Connector;
  const claude = { engine: { kind: 'claude-sdk' } } as never;

  it('is one for each app: the first whose sign-in works, with its last read', () => {
    const both = [mail('con-a', 'work'), mail('con-b', 'constructor')];
    expect(readsItself(claude, both, () => true, { work: 7 }, 'darwin')).toEqual([{ connectorId: 'con-a', last: 7 }]);
    // A name every object has is no read.
    expect(readsItself(claude, both, (id) => id === 'con-b', {}, 'darwin')).toEqual([{ connectorId: 'con-b' }]);
  });

  it('is none without a working sign-in, with a key, on another engine, or on Windows', () => {
    const one = [mail('con-a', 'work')];
    expect(readsItself(claude, one, () => false, {}, 'darwin')).toEqual([]);
    expect(readsItself(claude, [mail('con-a', 'work', { secrets: [{ secret: 'K', as: 'env' }] })], () => true, {}, 'darwin')).toEqual([]);
    expect(readsItself({ engine: { kind: 'acp' } } as never, one, () => true, {}, 'darwin')).toEqual([]);
    expect(readsItself(claude, one, () => true, {}, 'win32')).toEqual([]);
  });
});
