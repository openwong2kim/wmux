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
import { BOT_WEB_LIMITS } from '../../factory/botWeb';
import { setRedactedSecrets } from '../../factory/secretRedaction';
import { WakeTaint, setWakeTaint } from '../../factory/wakeTaint';
import { __resetConversationMarksForTesting, conversationTainted, markConversation, setConversationMarkSaver, startConversation } from '../../factory/conversationMarks';
import { BotCommandRulesStore, __setBotCommandRulesStoreForTesting, botCommandRulesPath } from '../../factory/botCommandRules';
import type { WakeItem, WakeReason } from '../../../shared/wake';

const BINDING: BotBinding = { workspaceId: 'ws-1', botId: 'bot-0a1b2c3d', role: 'lead' };
type Hook = (input: Record<string, unknown>) => Promise<Record<string, unknown>>;

let dir = '';
let botDir = '';
let running: WakeItem | null = null;
const wake = (reason: WakeReason): WakeItem => ({ id: 'w-1', botId: BINDING.botId, workspaceId: BINDING.workspaceId, reason, priority: 0, enqueuedAt: 1, attempts: 1, state: 'running' });

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'botweb-adapter-')));
  botDir = path.join(dir, 'factory', 'bots', BINDING.botId);
  fs.mkdirSync(botDir, { recursive: true });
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
async function turn(opts: { web?: () => boolean; exec?: boolean } = {}) {
  let options: Record<string, unknown> = {};
  let end = (): void => undefined;
  const ended = new Promise<void>((resolve) => { end = resolve; });
  const adapter = new ClaudeSdkAdapter({
    bot: { binding: BINDING, cwd: botDir, wmuxDir: dir, ...(opts.web ? { web: opts.web } : {}), ...(opts.exec ? { exec: async () => ({ ok: true as const, version: '2.1.305' }) } : {}) },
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
  it('is in the session only where the owner switched it on, also for a bot with no repository and no commands', async () => {
    for (const web of [undefined, () => false, () => { throw new Error('unreadable'); }]) {
      const off = await turn({ web });
      expect(off.options.tools).toEqual([]);
      expect(off.options.disallowedTools).toEqual(expect.arrayContaining(['WebSearch', 'WebFetch']));
      await off.finish();
    }
    const on = await turn({ web: () => true });
    expect(on.options.tools).toEqual(['WebSearch']);
    expect(on.options.disallowedTools).toContain('WebFetch');
    expect(on.options.disallowedTools).not.toContain('WebSearch');
    expect(on.options.allowedTools).not.toContain('WebSearch');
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
