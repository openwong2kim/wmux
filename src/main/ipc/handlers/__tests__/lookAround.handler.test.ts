// The main window's look-around calls: main window only, turning on refused
// for a bot that cannot look, Look now's refusals, Dismiss, and Start
// returning the ask and recording the suggestion for the owner's next message.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotProfile } from '../../../../shared/bot';
import { createLookAroundHandlers } from '../lookAround.handler';
import { LookAroundStore } from '../../../factory/lookAround';
import { __resetLookPendingForTesting, hasPendingSuggestion } from '../../../factory/lookPending';
import { persisterWritesSettled } from '../../../factory/versionedFile';

let mainWindow = true;
vi.mock('../../mainWindowSender', () => ({ isMainWindowSender: () => mainWindow }));


const BOT = 'bot-0a1b2c3d';
const REPO = 'github.com/acme/widgets';
const bot = (over: Record<string, unknown> = {}) => ({ id: BOT, workspaceId: 'ws-1', enabled: true, engine: { kind: 'claude-sdk' }, repo: { repoKey: REPO, repoPath: '/r' }, ...over }) as unknown as BotProfile;

describe('look-around handlers', () => {
  let dir = '';
  let store: LookAroundStore;
  let profile: BotProfile;
  const queued: number[] = [];
  let running = false;
  let queuedLook = false;
  let accept = true;
  const e = {};
  const make = () => createLookAroundHandlers(() => null, {
    store: () => store,
    bot: (id) => (id === BOT ? profile : null),
    running: () => running,
    queued: () => queuedLook,
    queue: (_b, slot) => { queued.push(slot); return accept; },
    factoryOn: () => true,
    now: () => 120_500,
  });
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'look-h-'));
    store = new LookAroundStore({ file: path.join(dir, 'l.json') });
    profile = bot();
    queued.length = 0;
    running = false;
    queuedLook = false;
    accept = true;
    mainWindow = true;
    __resetLookPendingForTesting();
  });
  afterEach(async () => {
    await persisterWritesSettled();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('answers the main window only', async () => {
    mainWindow = false;
    const h = make();
    for (const r of [await h.view(e, { botId: BOT }), await h.set(e, { botId: BOT, settings: { on: true } }), await h.start(e, { botId: BOT, suggestionId: 'x' }), await h.clearDraft(e, { botId: BOT })]) {
      expect(r).toMatchObject({ ok: false, code: 'refused' });
    }
  });

  it('turns on only a bot that can look; its view says why not', async () => {
    const h = make();
    expect(await h.set(e, { botId: BOT, settings: { on: true, every: 'mornings', weekdaysOnly: true } })).toMatchObject({ ok: true, view: { settings: { on: true, every: 'mornings' }, unavailable: null } });
    profile = bot({ repo: undefined });
    expect(await h.set(e, { botId: BOT, settings: { on: true } })).toMatchObject({ ok: false, code: 'unavailable' });
    expect(await h.view(e, { botId: BOT })).toMatchObject({ ok: true, view: { unavailable: 'no_repo' } });
    // Turning it off is always allowed.
    expect(await h.set(e, { botId: BOT, settings: { on: false } })).toMatchObject({ ok: true, view: { settings: { on: false } } });
    expect(await h.view(e, { botId: 'bot-ffffffff' })).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('Look now queues one look for this minute, and is refused while one runs or for a bot that cannot look', async () => {
    const h = make();
    expect(await h.lookNow(e, { botId: BOT })).toEqual({ ok: true });
    expect(queued).toEqual([120_000]);
    running = true;
    expect(await h.lookNow(e, { botId: BOT })).toMatchObject({ ok: false, code: 'running' });
    running = false;
    profile = bot({ engine: { kind: 'acp', command: 'hermes', args: ['acp'], preset: 'hermes', mode: 'managed' } });
    expect(await h.lookNow(e, { botId: BOT })).toMatchObject({ ok: false, code: 'unavailable' });
    profile = bot({ enabled: false });
    expect(await h.lookNow(e, { botId: BOT })).toMatchObject({ ok: false, code: 'off' });
    profile = bot({ parked: { reason: 'human', at: 1 } });
    expect(await h.lookNow(e, { botId: BOT })).toMatchObject({ ok: false, code: 'off' });
    profile = bot();
    queuedLook = true;
    expect(await h.lookNow(e, { botId: BOT })).toMatchObject({ ok: false, code: 'running' });
    queuedLook = false;
    accept = false;
    expect(await h.lookNow(e, { botId: BOT })).toMatchObject({ ok: false, code: 'running' });
  });

  it('Start returns the ask and records the draft; the suggestion stays listed until the draft is sent; Dismiss removes one', async () => {
    store.suggest(BOT, 'w-1', { title: 'Review #12', why: 'Waiting on you', ask: 'Review PR #12 and say what blocks it' }, REPO);
    store.suggest(BOT, 'w-1', { title: 'Fix CI', why: 'Red since noon', ask: 'Look into the failing CI run' }, REPO);
    store.ended(BOT, 'w-1', 'done', 0);
    const [a, b] = store.suggestions(BOT);
    const h = make();
    expect(await h.start(e, { botId: BOT, suggestionId: a.id })).toEqual({ ok: true, ask: 'Review PR #12 and say what blocks it' });
    expect(hasPendingSuggestion(BOT, 120_500)).toBe(true);
    // Cleared unsent: it is still listed and can be started again.
    expect(await h.clearDraft(e, { botId: BOT, sent: false })).toEqual({ ok: true });
    expect(hasPendingSuggestion(BOT, 120_500)).toBe(false);
    expect(store.suggestions(BOT)).toHaveLength(2);
    expect(await h.start(e, { botId: BOT, suggestionId: a.id })).toMatchObject({ ok: true });
    // Sent: it leaves the list.
    expect(await h.clearDraft(e, { botId: BOT, sent: true })).toEqual({ ok: true });
    expect(store.suggestions(BOT).map((x) => x.id)).toEqual([b.id]);
    expect(await h.start(e, { botId: BOT, suggestionId: a.id })).toMatchObject({ ok: false, code: 'not_found' });
    expect(await h.dismiss(e, { botId: BOT, suggestionId: b.id })).toEqual({ ok: true });
    expect(store.suggestions(BOT)).toEqual([]);
  });
});
