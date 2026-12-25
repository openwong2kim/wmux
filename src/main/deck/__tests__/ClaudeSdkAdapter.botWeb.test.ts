// A Claude SDK bot that may search the web (factory/botWeb.ts): the tool is
// in the session only where the owner switched it on, and no search goes out
// before the conversation's mark is on disk.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '/repo', getPath: () => '/home' } }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));
vi.mock('../commanderMemory', () => ({
  loadCommanderMemory: vi.fn(() => 'MEMORY'),
  loadGlobalMemory: vi.fn(() => ''),
  getMemoryRootDir: vi.fn(() => '/fake/mem'),
}));
vi.mock('../../account/accountStore', () => ({
  VENDOR_ENV_KEYS: { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' },
  isAccessibleDir: () => true,
  getAccountStore: () => ({ resolveAccountEnv: () => ({}), getBinding: () => undefined, getAccount: () => undefined, listAccounts: () => [] }),
}));
vi.mock('../../account/AccountRotationService', () => ({
  getAccountRotationService: () => ({
    getSettings: () => ({ claude: false, codex: false }),
    prepareLaunch: async () => ({ kind: 'keep' }),
    cachedVerdict: async () => null,
  }),
}));

import { ClaudeSdkAdapter } from '../ClaudeSdkAdapter';
import type { BotBinding } from '../../../shared/bot';
import { BOT_WEB_LIMITS, BotWebGate, checkWebSearchInput, clearSources, linkedSources, noteCardAfterSearch, noteSearchResults, placeSources } from '../../factory/botWeb';
import { sanitizeUsage, takeSearch, type BotUsage } from '../../factory/budget';
import { setRedactedSecrets } from '../../factory/secretRedaction';
import { WakeTaint, routineHoldsBoth, setWakeTaint } from '../../factory/wakeTaint';
import { __resetConversationMarksForTesting, conversationMarks, conversationTainted, holdSignedInForWake, markConversation, maybeSignedInNoted, noteConversationSaved, noteWordsShown, releaseWakeHold, setConversationMarkSaver, startConversation, takeMarkRefusals } from '../../factory/conversationMarks';
import { BotCommandRulesStore, __setBotCommandRulesStoreForTesting, botCommandRulesPath } from '../../factory/botCommandRules';
import type { WakeItem, WakeReason } from '../../../shared/wake';

const BINDING: BotBinding = { workspaceId: 'ws-1', botId: 'bot-0a1b2c3d', role: 'lead' };
type Hook = (input: Record<string, unknown>) => Promise<Record<string, unknown>>;

let dir = '';
let botDir = '';
/** The bot's work folder. */
let work = '';
let running: WakeItem | null = null;
const wake = (reason: WakeReason): WakeItem => ({ id: 'w-1', botId: BINDING.botId, workspaceId: BINDING.workspaceId, reason, priority: 0, enqueuedAt: 1, attempts: 1, state: 'running' });

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'botweb-adapter-')));
  botDir = path.join(dir, 'factory', 'bots', BINDING.botId);
  fs.mkdirSync(botDir, { recursive: true });
  work = path.join(dir, 'work', 'Desk');
  fs.mkdirSync(work, { recursive: true });
  const runningWake = () => (running ? { item: running, startedAt: 1 } : null);
  setWakeTaint(new WakeTaint({ facts: () => [], handoff: () => null, taskRow: () => null, runningWake }), runningWake);
  // The bot's own conversation, clean (conversationMarks.ts).
  startConversation(BINDING.botId, { tainted: false, signedIn: false });
  __setBotCommandRulesStoreForTesting(new BotCommandRulesStore(botCommandRulesPath(dir)));
  running = wake({ kind: 'human', text: 'run it', source: 'desktop' });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  setWakeTaint(null);
  __resetConversationMarksForTesting();
  __setBotCommandRulesStoreForTesting(null);
  setRedactedSecrets([]);
  running = null;
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

type Out = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: unknown } };
type HookFn = (input: Record<string, unknown>, id?: string) => Promise<Out>;

/** One turn held open: `ask` runs a call through every PreToolUse hook, as
 *  claude does (a deny from any wins). */
async function turn(opts: { web?: () => boolean; exec?: boolean; apps?: () => { id: string; name: string }[] } = {}) {
  let options: Record<string, unknown> = {};
  let end = (): void => undefined;
  const ended = new Promise<void>((resolve) => { end = resolve; });
  const adapter = new ClaudeSdkAdapter({
    bot: { binding: BINDING, cwd: botDir, wmuxDir: dir, ...(opts.web ? { web: opts.web } : {}), ...(opts.apps ? { apps: opts.apps } : {}), ...(opts.exec ? { folder: () => ({ ok: true as const, path: work }), exec: async () => ({ ok: true as const, version: '2.1.305' }) } : {}) },
    workspaceId: BINDING.workspaceId,
    mcpBundlePath: '/b.js',
    queryFn: ({ options: o = {} }) => {
      options = o;
      return { async *[Symbol.asyncIterator]() { await ended; yield { type: 'result', subtype: 'success', session_id: 's' }; } };
    },
  });
  adapter.start({ systemPrompt: 'BOT' });
  const done = (async () => { for await (const _ of adapter.send('wake')) { /* to its end */ } })();
  await vi.waitFor(() => expect(options.tools).toBeDefined(), { timeout: 5_000 });
  const ask = async (tool_input: Record<string, unknown>, id = `t-${Math.random()}`, tool_name = 'WebSearch') => {
    for (const group of (options.hooks as { PreToolUse: Array<{ hooks: HookFn[] }> }).PreToolUse) {
      for (const hook of group.hooks) {
        const out = (await hook({ tool_name, tool_input, tool_use_id: id }, id)).hookSpecificOutput;
        if (out?.permissionDecision === 'deny') return { ok: false, reason: out.permissionDecisionReason ?? '' };
        if (out?.permissionDecision === 'allow') return { ok: true, input: out.updatedInput };
      }
    }
    return { ok: false, reason: 'no hook decided' };
  };
  const can = (input: Record<string, unknown>, toolUseID: string) => (options.canUseTool as (n: string, i: unknown, o: unknown) => Promise<{ behavior: string }>)('WebSearch', input, { toolUseID });
  return { options, ask, can, adapter, finish: async () => { end(); await done; } };
}
const query = { query: 'wmux release notes' };

describe('a bot\'s web search', () => {
  it('ends after a read in a folder kept out of it, also when resumed, and in a routine that holds both', async () => {
    setConversationMarkSaver(async () => undefined);
    const t = await turn({ web: () => true });
    await noteConversationSaved(BINDING.botId, ['connectedRead']);
    expect(await t.ask(query)).toMatchObject({ ok: true });
    // The owner's turn goes on after the first search; a routine's does not.
    expect(await t.ask(query)).toMatchObject({ ok: true });
    expect(routineHoldsBoth(BINDING.botId)).toBeNull();
    running = wake({ kind: 'routine', routineId: 'r' } as unknown as WakeReason);
    expect(await t.ask(query)).toMatchObject({ ok: false, reason: expect.stringContaining('nobody watches it') });
    running = wake({ kind: 'human', text: 'run it', source: 'desktop' });
    await noteConversationSaved(BINDING.botId, ['noSearch']);
    takeMarkRefusals(BINDING.botId);
    expect(await t.ask(query)).toMatchObject({ ok: false, reason: expect.stringContaining('keeps out of web searches') });
    expect([...takeMarkRefusals(BINDING.botId)]).toEqual(['noSearch']);
    // As its saved record brings it back; a new conversation has none of it.
    startConversation(BINDING.botId, { tainted: false, signedIn: false }, { notes: ['noSearch'] });
    expect(await t.ask(query)).toMatchObject({ ok: false });
    startConversation(BINDING.botId, { tainted: false, signedIn: false }, { fresh: true });
    expect(await t.ask(query)).toMatchObject({ ok: true });
    // A wake's own conversation (a routine's, say) holds its notes too, with
    // nothing to save, and leaves the bot's own as it was.
    setConversationMarkSaver(async () => { throw new Error('nothing of it is saved'); });
    startConversation(BINDING.botId, { tainted: false, signedIn: false }, { ofWake: true });
    running = wake({ kind: 'routine', routineId: 'r' } as unknown as WakeReason);
    await noteConversationSaved(BINDING.botId, ['connectedRead']);
    markConversation(BINDING.botId, 'tainted');
    expect(routineHoldsBoth(BINDING.botId)).toContain('nobody watches it');
    expect(await t.ask(query)).toMatchObject({ ok: false, reason: expect.stringContaining('nobody watches it') });
    await noteConversationSaved(BINDING.botId, ['noSearch']);
    expect(await t.ask(query)).toMatchObject({ ok: false, reason: expect.stringContaining('keeps out of web searches') });
    startConversation(BINDING.botId, { tainted: false, signedIn: false }, { ofWake: true });
    expect(routineHoldsBoth(BINDING.botId)).toBeNull();
    await t.finish();
  });

  it('ends in a turn on a suggestion once it read a connected folder, and not in the owner\'s own words after it', async () => {
    setConversationMarkSaver(async () => undefined);
    const t = await turn({ web: () => true });
    running = wake({ kind: 'human', text: 'Summarise the receipts', source: 'desktop', suggestion: 'sg-1' });
    markConversation(BINDING.botId, 'tainted');
    expect(await t.ask(query)).toMatchObject({ ok: true });
    await noteConversationSaved(BINDING.botId, ['connectedRead']);
    expect(routineHoldsBoth(BINDING.botId)).toContain('on a suggestion');
    expect(await t.ask(query)).toMatchObject({ ok: false, reason: expect.stringContaining('starts no worker') });
    running = wake({ kind: 'human', text: 'look it up', source: 'desktop' });
    expect(routineHoldsBoth(BINDING.botId)).toBeNull();
    expect(await t.ask(query)).toMatchObject({ ok: true });
    await t.finish();
  });

  it('the pages it returned go to the turn\'s next card, the ones it links first', () => {
    const page = (n: number) => ({ title: `Page ${n}`, url: `https://s${n}.example.com/a` });
    noteSearchResults(BINDING.botId, { query: 'q', results: ['words', { tool_use_id: 't', content: [...Array.from({ length: 10 }, (_, i) => page(i)), page(0), { title: 'x', url: 'javascript:alert(1)' }] }] });
    const cited = linkedSources(BINDING.botId, 'See https://s9.example.com/a');
    expect(cited).toHaveLength(8);
    expect(cited?.slice(0, 2)).toEqual([page(9), page(0)].map((p) => ({ url: p.url, title: p.title })));
    expect(linkedSources('bot-ffffffff', 'https://s9.example.com/a')).toBeUndefined();
    noteSearchResults(BINDING.botId, 'not a result');
    // A card that links none gets none; the turn's last one does at its end.
    const setSources = vi.fn(() => null);
    expect(linkedSources(BINDING.botId, 'Still looking')).toBeUndefined();
    noteCardAfterSearch(BINDING.botId, { workspaceId: 'ws1', id: 'c-looking' }, false);
    noteSearchResults(BINDING.botId, { results: [{ content: [page(11)] }] });
    noteCardAfterSearch(BINDING.botId, { workspaceId: 'ws1', id: 'c-answer' }, false);
    placeSources(BINDING.botId, { setSources });
    expect(setSources.mock.calls).toEqual([['ws1', 'c-answer', expect.arrayContaining([page(0), page(11)].map((p) => ({ url: p.url, title: p.title })))]]);
    // Not when a card linked one, nor a card from before the last search, nor twice.
    placeSources(BINDING.botId, { setSources });
    noteSearchResults(BINDING.botId, { results: [{ content: [page(1)] }] });
    noteCardAfterSearch(BINDING.botId, { workspaceId: 'ws1', id: 'c-1' }, true);
    placeSources(BINDING.botId, { setSources });
    noteSearchResults(BINDING.botId, { results: [{ content: [page(1)] }] });
    noteCardAfterSearch(BINDING.botId, { workspaceId: 'ws1', id: 'c-1' }, false);
    noteSearchResults(BINDING.botId, { results: [{ content: [page(2)] }] });
    placeSources(BINDING.botId, { setSources });
    noteSearchResults(BINDING.botId, { results: [{ content: [page(1)] }] });
    clearSources(BINDING.botId);
    placeSources(BINDING.botId, { setSources });
    expect(setSources).toHaveBeenCalledTimes(1);
  });

  it('a day has at most 100 searches, counted over a restart', async () => {
    const DAY = 24 * 3_600_000;
    let usage: BotUsage = { turns: [], workers: [] };
    for (let i = 0; i < 100; i += 1) expect(takeSearch(usage, DAY + i)).toBe(true);
    usage = sanitizeUsage(JSON.parse(JSON.stringify(usage)));
    expect(takeSearch(usage, DAY + 200)).toBe(false);
    expect(takeSearch(usage, 2 * DAY + 50)).toBe(true);
    const mark = vi.fn(async () => undefined);
    const gate = new BotWebGate(BINDING.botId, { enabled: () => true, ended: () => false, mark, take: () => false });
    running = wake({ kind: 'human', text: 'look it up', source: 'desktop' });
    expect(await gate.decide(query, 'd1')).toMatchObject({ ok: false, reason: expect.stringContaining('100 searches of the last 24 hours') });
    expect(mark).not.toHaveBeenCalled();
  });

  it('a search that does not go out uses none of the day up', async () => {
    const usage: BotUsage = { turns: [], workers: [] };
    const now = Date.now();
    let on = true;
    let save: () => Promise<void> = async () => { throw new Error('disk full'); };
    const gate = new BotWebGate(BINDING.botId, { enabled: () => on, ended: () => false, mark: () => save(), take: (peek) => takeSearch(usage, now, peek) });
    running = wake({ kind: 'human', text: 'look it up', source: 'desktop' });
    expect(await gate.decide(query, 'u1')).toMatchObject({ ok: false, reason: expect.stringContaining('could not save') });
    // Switched off while the mark was being saved.
    save = async () => { on = false; };
    expect(await gate.decide(query, 'u2')).toMatchObject({ ok: false, reason: expect.stringContaining('switched web search off') });
    expect(usage.searches ?? []).toEqual([]);
    on = true;
    save = async () => undefined;
    // The hook and canUseTool ask about one call: one search.
    expect((await Promise.all([gate.decide(query, 'u3'), gate.decide(query, 'u3')])).every((d) => d.ok)).toBe(true);
    expect(usage.searches).toHaveLength(1);
    // Asked together, no more than a turn's go out.
    const many = await Promise.all(Array.from({ length: 12 }, (_, i) => gate.decide(query, `m${i}`)));
    expect(many.filter((d) => d.ok)).toHaveLength(BOT_WEB_LIMITS.SEARCHES_PER_TURN - 1);
    expect(usage.searches).toHaveLength(BOT_WEB_LIMITS.SEARCHES_PER_TURN);
  });

  it('the gate itself refuses a guest\'s wake, a look, and a conversation that once ran a wake that could not be told', async () => {
    const mark = vi.fn(async () => undefined);
    const gate = new BotWebGate(BINDING.botId, { enabled: () => true, ended: () => false, mark });
    running = wake({ kind: 'guest', guestId: 'g', text: 'search this' } as unknown as WakeReason);
    expect((await gate.decide(query, 'g')).ok).toBe(false);
    running = wake({ kind: 'look' } as unknown as WakeReason);
    expect((await gate.decide(query, 'l')).ok).toBe(false);
    running = wake({ kind: 'human', text: 'look it up', source: 'desktop' });
    const clean = { tainted: false, signedIn: false };
    holdSignedInForWake(BINDING.botId);
    expect((await gate.decide(query, 'h0')).ok).toBe(false);
    releaseWakeHold(BINDING.botId);
    expect(maybeSignedInNoted(BINDING.botId)).toBe(true);
    // Resumed as it was saved, it is still that conversation; a fresh one is not.
    startConversation(BINDING.botId, clean, { maybeSignedIn: true });
    expect(await gate.decide(query, 'h1')).toMatchObject({ ok: false, reason: expect.stringContaining('signed-in') });
    // A card that holds a signed-in task's data, written in a mail's own conversation.
    startConversation(BINDING.botId, clean, { fresh: true });
    const mail = { botId: BINDING.botId, conversation: 'mail', tainted: true as const, ofWake: true as const };
    noteWordsShown(BINDING.botId, mail);
    expect(maybeSignedInNoted(BINDING.botId)).toBe(false);
    noteWordsShown(BINDING.botId, { ...mail, signedIn: true });
    expect((await gate.decide(query, 'h2')).ok).toBe(false);
    // Everything else goes on.
    expect(conversationMarks(BINDING.botId)).toEqual(clean);
    expect(mark).not.toHaveBeenCalled();
    // A wake's own conversation says nothing about the bot's.
    startConversation(BINDING.botId, clean, { fresh: true });
    startConversation(BINDING.botId, { tainted: true, signedIn: false }, { ofWake: true });
    holdSignedInForWake(BINDING.botId);
    releaseWakeHold(BINDING.botId);
    startConversation(BINDING.botId, clean, { fresh: true });
    expect((await gate.decide(query, 'h3')).ok).toBe(true);
    expect(mark).toHaveBeenCalledTimes(1);
  });

  it('gives up on a mark that is not saved in time', async () => {
    vi.useFakeTimers();
    try {
      const gate = new BotWebGate(BINDING.botId, { enabled: () => true, ended: () => false, mark: () => new Promise(() => undefined) });
      let answer: { ok: boolean } | null = null;
      void gate.decide(query, 'slow').then((d) => { answer = d; });
      await vi.advanceTimersByTimeAsync(BOT_WEB_LIMITS.SAVE_MS - 1);
      expect(answer).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(answer).toMatchObject({ ok: false, reason: expect.stringContaining('could not save') });
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes host names only, counts them with the query, and finds a secret split over the parts', () => {
    const ok = (input: Record<string, unknown>) => checkWebSearchInput(input).ok;
    expect(ok({ query: 'a', allowed_domains: ['docs.example.com', 'xn--bcher-kva.example'] })).toBe(true);
    for (const d of ['localhost', 'a..b', '-a.com', 'a-.com', '.com', `${'a'.repeat(64)}.com`]) expect(ok({ query: 'a', blocked_domains: [d] })).toBe(false);
    expect(ok({ query: 'x'.repeat(390), allowed_domains: ['example.com'] })).toBe(false);
    setRedactedSecrets([{ name: 'TOKEN', value: 'hunter2-hunter2.example.com' }]);
    expect(ok({ query: 'hunter2-', allowed_domains: ['hunter2.example.com'] })).toBe(false);
  });

  it('is in the session only where the owner switched it on, also for a bot with no repository and no commands', async () => {
    for (const web of [undefined, () => false, () => { throw new Error('unreadable'); }]) {
      const off = await turn({ web });
      expect(off.options.tools).toEqual([]);
      expect(off.options.disallowedTools).toEqual(expect.arrayContaining(['WebSearch', 'WebFetch', 'mcp__wmux__web_read']));
      expect(off.options.allowedTools).not.toContain('mcp__wmux__web_read');
      expect(off.options.systemPrompt).not.toContain('web_read');
      await off.finish();
    }
    const on = await turn({ web: () => true });
    expect(on.options.tools).toEqual(['WebSearch']);
    expect(on.options.disallowedTools).toContain('WebFetch');
    expect(on.options.disallowedTools).not.toContain('mcp__wmux__web_read');
    expect(on.options.allowedTools).toContain('mcp__wmux__web_read');
    expect(on.options.systemPrompt).toContain('web_read reads one page');
    expect(on.options.disallowedTools).not.toContain('WebSearch');
    expect(on.options.allowedTools).not.toContain('WebSearch');
    await on.finish();
  });

  it('app_ask is in the session only of a bot that was given an app, which is told its apps', async () => {
    for (const apps of [undefined, () => [], () => { throw new Error('unreadable'); }]) {
      const off = await turn({ apps });
      expect(off.options.disallowedTools).toContain('mcp__wmux__app_ask');
      expect(off.options.allowedTools).not.toContain('mcp__wmux__app_ask');
      expect(off.options.systemPrompt).not.toContain('app_ask');
      await off.finish();
    }
    const on = await turn({ apps: () => [{ id: 'google-calendar', name: 'Google Calendar' }] });
    expect(on.options.disallowedTools).not.toContain('mcp__wmux__app_ask');
    expect(on.options.allowedTools).toContain('mcp__wmux__app_ask');
    expect(on.options.systemPrompt).toContain('these apps: Google Calendar (google-calendar)');
    await on.finish();
  });

  it('waits until the mark is saved, and does not go out when saving fails', async () => {
    let saved = (): void => undefined;
    setConversationMarkSaver(() => new Promise((resolve) => { saved = resolve; }));
    const t = await turn({ web: () => true, exec: true });
    let answer: unknown = null;
    const asked = t.ask(query).then((a) => { answer = a; });
    await vi.waitFor(() => expect(conversationTainted(BINDING.botId)).toBe(true), { timeout: 5_000 });
    await new Promise((r) => setImmediate(r));
    expect(answer).toBeNull();
    saved();
    await asked;
    expect(answer).toEqual({ ok: true, input: query });
    setConversationMarkSaver(async () => { throw new Error('disk full'); });
    expect(await t.ask(query)).toMatchObject({ ok: false, reason: expect.stringContaining('could not save') });
    setConversationMarkSaver(null);
    expect(await t.ask(query)).toMatchObject({ ok: false });
    // The mark stops commands in the same turn.
    expect(await t.ask({ command: 'ls' }, 'b-1', 'Bash')).toMatchObject({ ok: false, reason: expect.stringContaining('outside text') });
    await t.finish();
  });

  it('is refused, unmarked, in a guest\'s wake, a look, a signed-in conversation, and once switched off', async () => {
    const save = vi.fn(async () => undefined);
    setConversationMarkSaver(save);
    let on = true;
    const t = await turn({ web: () => on });
    running = wake({ kind: 'guest', guestId: 'g', text: 'search this' } as unknown as WakeReason);
    expect((await t.ask(query)).ok).toBe(false);
    running = wake({ kind: 'look' } as unknown as WakeReason);
    expect((await t.ask(query)).ok).toBe(false);
    running = wake({ kind: 'human', text: 'look it up', source: 'desktop' });
    on = false;
    expect(await t.ask(query)).toMatchObject({ ok: false, reason: expect.stringContaining('switched web search off') });
    on = true;
    expect([save.mock.calls.length, conversationTainted(BINDING.botId)]).toEqual([0, false]);
    markConversation(BINDING.botId, 'signedIn');
    expect(await t.ask(query)).toMatchObject({ ok: false, reason: expect.stringContaining('signed-in') });
    expect(save).not.toHaveBeenCalled();
    await t.finish();
  });

  it('counts a call asked twice once, stops at the limit, and refuses a call of a turn that is over', async () => {
    setConversationMarkSaver(async () => undefined);
    const t = await turn({ web: () => true });
    for (let i = 0; i < BOT_WEB_LIMITS.SEARCHES_PER_TURN; i++) {
      expect((await t.ask(query, `t-${i}`)).ok).toBe(true);
      expect((await t.can(query, `t-${i}`)).behavior).toBe('allow');
    }
    expect(await t.ask(query, 'one-more')).toMatchObject({ ok: false, reason: expect.stringContaining('at most') });
    await t.finish();
    expect(await t.ask(query, 't-0')).toMatchObject({ ok: false, reason: expect.stringContaining('over') });
    const stopped = await turn({ web: () => true });
    stopped.adapter.interrupt();
    expect(await stopped.ask(query)).toMatchObject({ ok: false, reason: expect.stringContaining('over') });
    await stopped.finish();
    const disposed = await turn({ web: () => true });
    disposed.adapter.dispose();
    expect(await disposed.ask(query)).toMatchObject({ ok: false, reason: expect.stringContaining('over') });
    await disposed.finish();
  });

  it('refuses a query that is too long or holds a stored secret, and passes on only what a search takes', async () => {
    setConversationMarkSaver(async () => undefined);
    setRedactedSecrets([{ name: 'TOKEN', value: 'hunter2-hunter2-hunter2' }]);
    const t = await turn({ web: () => true });
    expect((await t.ask({ query: 'x'.repeat(BOT_WEB_LIMITS.QUERY_MAX + 1) })).ok).toBe(false);
    expect((await t.ask({ query: 'what is hunter2-hunter2-hunter2' })).ok).toBe(false);
    expect((await t.ask({ query: 'a', allowed_domains: ['hunter2-hunter2-hunter2'] })).ok).toBe(false);
    expect((await t.ask({ query: 'a', allowed_domains: ['a b'] })).ok).toBe(false);
    expect((await t.ask({})).ok).toBe(false);
    expect(conversationTainted(BINDING.botId)).toBe(false);
    expect(await t.ask({ query: ' a ', allowed_domains: ['example.com'], extra: 'text' })).toEqual({ ok: true, input: { query: 'a', allowed_domains: ['example.com'] } });
    await t.finish();
  });
});
