// A Claude SDK bot that runs commands: where the OS sandbox runs, the session
// holds Bash, Write, Edit and Read (none auto-allowed), runs in the sandbox
// with the session's env unset for commands, and main decides every call
// (PreToolUse, then canUseTool) — while the workspace brain's options stay
// exactly as they were. Without the sandbox a bot holds none of them.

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

import { ClaudeSdkAdapter, DEFAULT_ALLOWED_TOOLS, DISALLOWED_TOOLS, BOT_DISALLOWED_TOOLS, BOT_EXEC_PROMPT } from '../ClaudeSdkAdapter';
import { __resetBotFileRecordsForTesting, getBotFileRecords } from '../../factory/botFileRecords';
import { GREP_CHECK_MS } from '../../factory/connectedFolders';
import type { ConnectedFolder } from '../../../shared/botConnectedFolder';
import type { WorkFolder } from '../../factory/botWorkFolder';
import type { BrainEvent } from '../BrainAdapter';
import type { BotBinding } from '../../../shared/bot';
import type { BotClaudeAuth } from '../../factory/claudeApiKey';
import { WakeTaint, noteFilesTurn, setWakeTaint } from '../../factory/wakeTaint';
import { __resetConversationMarksForTesting, conversationNoted, setConversationMarkSaver, startConversation, conversationFolders } from '../../factory/conversationMarks';
import { foldersRead, noteFolderRead } from '../../factory/lookReads';
import { BotCommandRulesStore, __setBotCommandRulesStoreForTesting, botCommandRulesPath, getBotCommandRulesStore } from '../../factory/botCommandRules';
import type { WakeItem, WakeReason } from '../../../shared/wake';

const BINDING: BotBinding = { workspaceId: 'ws-1', botId: 'bot-0a1b2c3d', role: 'lead' };
type Hook = (input: Record<string, unknown>) => Promise<Record<string, unknown>>;

let dir = '';
let botDir = '';
/** The bot's work folder. */
let work = '';
const open: ClaudeSdkAdapter[] = [];
let folderMade: WorkFolder | null = null;
let running: WakeItem | null = null;
const wake = (reason: WakeReason): WakeItem => ({ id: 'w-1', botId: BINDING.botId, workspaceId: BINDING.workspaceId, reason, priority: 0, enqueuedAt: 1, attempts: 1, state: 'running' });

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'botexec-adapter-')));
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
  for (const a of open.splice(0)) a.dispose();
  setWakeTaint(null);
  __resetConversationMarksForTesting();
  __setBotCommandRulesStoreForTesting(null);
  running = null;
  folderMade = null;
  __resetBotFileRecordsForTesting();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function drain(it: AsyncIterable<BrainEvent>): Promise<BrainEvent[]> {
  const out: BrainEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

async function botOptions(opts: { exec?: boolean; repoRoot?: string; auth?: () => BotClaudeAuth; connected?: () => ConnectedFolder[] } = {}): Promise<Record<string, unknown>> {
  let seen: Record<string, unknown> = {};
  const adapter = new ClaudeSdkAdapter({
    bot: {
      binding: BINDING,
      cwd: botDir,
      folder: () => folderMade ?? { ok: true as const, path: work },
      wmuxDir: dir,
      repoRoot: opts.repoRoot,
      auth: opts.auth,
      ...(opts.connected ? { connected: opts.connected, closedToCommands: () => opts.connected!().map((f) => f.path) } : {}),
      ...(opts.exec === undefined ? {} : { exec: async () => (opts.exec ? { ok: true as const, version: '2.1.305' } : { ok: false as const, reason: 'no sandbox' }) }),
    },
    workspaceId: BINDING.workspaceId,
    mcpBundlePath: '/b.js',
    queryFn: ({ options = {} }) => {
      seen = options;
      return { async *[Symbol.asyncIterator]() { yield { type: 'result', subtype: 'success', session_id: 's' }; } };
    },
  });
  adapter.start({ systemPrompt: 'BOT' });
  await drain(adapter.send('wake'));
  // Its gates answer while it lives: ended with the test.
  open.push(adapter);
  return seen;
}

const preHook = (o: Record<string, unknown>): Hook => {
  const last = (o.hooks as { PreToolUse: Array<{ hooks: Hook[] }> }).PreToolUse.at(-1);
  if (!last) throw new Error('no PreToolUse hook');
  return last.hooks[0];
};
interface SandboxShape {
  filesystem: { allowWrite: string[]; denyRead: string[]; allowRead: string[] };
  credentials: { envVars: Array<{ name: string; mode: string }> };
}
const canUse = (o: Record<string, unknown>) => o.canUseTool as (n: string, i: Record<string, unknown>) => Promise<Record<string, unknown>>;

describe('connected folders', () => {
  const post = (o: Record<string, unknown>) => (o.hooks as { PostToolUse: Array<{ hooks: Hook[]; timeout?: number }> }).PostToolUse[0];
  const decision = (r: unknown) => (r as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason?: string; updatedInput?: Record<string, unknown> } }).hookSpecificOutput;
  let docs: string;
  let list: ConnectedFolder[];
  beforeEach(() => {
    const top = fs.realpathSync.native(dir);
    docs = path.join(top, 'docs');
    fs.mkdirSync(path.join(docs, 'app'), { recursive: true });
    fs.writeFileSync(path.join(docs, 'a.md'), 'words');
    fs.writeFileSync(path.join(docs, 'app', '.eslintrc'), 'words');
    list = [{ path: docs, access: 'ask' }];
    setConversationMarkSaver(async () => undefined);
  });

  it('are read, not written; the repository in one keeps its own rules; commands do not reach them', async () => {
    const app = path.join(docs, 'app');
    const o = await botOptions({ exec: true, repoRoot: app, connected: () => list });
    const pre = preHook(o);
    const ask = async (tool_name: string, tool_input: Record<string, unknown>) => decision(await pre({ tool_name, tool_input }));
    expect(await ask('Read', { file_path: path.join(docs, 'a.md') })).toMatchObject({ permissionDecision: 'allow', updatedInput: { file_path: path.join(docs, 'a.md') } });
    expect(conversationNoted(BINDING.botId, 'connectedRead')).toBe(true);
    expect(await ask('Read', { file_path: path.join(app, '.eslintrc') })).toMatchObject({ permissionDecision: 'allow' });
    fs.writeFileSync(path.join(docs, '.env'), 'x');
    expect(await ask('Read', { file_path: path.join(docs, '.env') })).toMatchObject({ permissionDecision: 'deny' });
    expect(await ask('Write', { file_path: path.join(docs, 'n.md'), content: 'x' })).toMatchObject({ permissionDecision: 'deny' });
    expect((o.sandbox as SandboxShape).filesystem.denyRead).toContain(docs);
    expect((o.sandbox as SandboxShape).filesystem.allowRead).toEqual([work]);
    expect(o.systemPrompt).toContain(docs);
    // It proposes changes there, unless every folder is read only.
    expect(o.allowedTools).toContain('mcp__wmux__folder_propose');
    expect(o.systemPrompt).toContain('You may propose');
    list = [{ path: docs, access: 'read' }];
    const read = await botOptions({ exec: true, connected: () => list });
    expect([read.allowedTools, read.disallowedTools].map((l) => (l as string[]).includes('mcp__wmux__folder_propose'))).toEqual([false, true]);
    expect(read.systemPrompt).not.toContain('may propose');
    // Let go in the middle of the turn: at once.
    list = [];
    expect(await ask('Read', { file_path: path.join(docs, 'a.md') })).toMatchObject({ permissionDecision: 'deny' });
  });

  it('in a turn that a changed page started: no tool of the engine but the web search, whatever the bot has', async () => {
    running = wake({ kind: 'routine', routineId: 'r-1', dueAt: 1, page: true });
    const o = await botOptions({ exec: true, repoRoot: path.join(docs, 'app'), connected: () => list });
    // The gate stands ahead of each tool's own check.
    const pre = (o.hooks as { PreToolUse: Array<{ hooks: Hook[] }> }).PreToolUse[0].hooks[0];
    for (const [tool, input] of [['Read', { file_path: path.join(docs, 'a.md') }], ['Glob', { pattern: '*', path: docs }], ['Write', { file_path: path.join(work, 'n.md'), content: 'x' }], ['Bash', { command: 'ls' }]] as const) {
      expect(decision(await pre({ tool_name: tool, tool_input: input })), tool).toMatchObject({ permissionDecision: 'deny' });
      expect(await canUse(o)(tool, input), tool).toMatchObject({ behavior: 'deny', message: expect.stringContaining('a changed page started this turn') });
    }
    const search = await canUse(o)('WebSearch', { query: 'x' });
    expect(JSON.stringify(search)).not.toContain('a changed page started this turn');
  });

  it('in a turn that new files started: Read and Grep in their folder only, Glob in every connected one, and no other tool', async () => {
    const other = path.join(path.dirname(docs), 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'b.md'), 'words');
    list = [...list, { path: other, access: 'ask' }];
    running = wake({ kind: 'routine', routineId: 'r-1', dueAt: 1, files: true });
    const pre = preHook(await botOptions({ exec: true, repoRoot: path.join(docs, 'app'), connected: () => list }));
    const ask = async (tool_name: string, tool_input: Record<string, unknown>) => decision(await pre({ tool_name, tool_input })).permissionDecision;
    // Before its folder is known, nothing is read.
    expect(await ask('Read', { file_path: path.join(docs, 'a.md') })).toBe('deny');
    noteFilesTurn(running.id, docs);
    try {
      expect(await ask('Read', { file_path: path.join(docs, 'a.md') })).toBe('allow');
      expect(await ask('Grep', { pattern: 'x', path: docs })).toBe('allow');
      expect(await ask('Glob', { pattern: '*', path: docs })).toBe('allow');
      expect(await ask('Glob', { pattern: '*', path: other })).toBe('allow');
      expect(await ask('Read', { file_path: path.join(other, 'b.md') })).toBe('deny');
      expect(await ask('Grep', { pattern: 'x', path: other })).toBe('deny');
      expect(await ask('Glob', { pattern: '*', path: work })).toBe('deny');
      expect(await ask('Read', { file_path: path.join(docs, 'app', '.eslintrc') })).toBe('deny');
      // The folder is the bot's repository as well.
      const same = preHook(await botOptions({ exec: true, repoRoot: docs, connected: () => list }));
      const inRepo = async (tool_name: string, tool_input: Record<string, unknown>) => decision(await same({ tool_name, tool_input })).permissionDecision;
      expect(await inRepo('Read', { file_path: path.join(docs, 'a.md') })).toBe('allow');
      expect(await inRepo('Grep', { pattern: 'x', path: docs })).toBe('allow');
      expect(await inRepo('Read', { file_path: path.join(other, 'b.md') })).toBe('deny');
    } finally {
      noteFilesTurn(running.id, null);
    }
    const o = await botOptions({ exec: true, connected: () => list });
    for (const [tool, input] of [['Write', { file_path: path.join(work, 'n.md'), content: 'x' }], ['Bash', { command: 'ls' }]] as const) {
      expect(await canUse(o)(tool, input), tool).toMatchObject({ behavior: 'deny', message: expect.stringContaining('new files started this turn') });
    }
  });

  it('one connected in the middle of a turn: no command goes on in that turn', async () => {
    const before = [...list];
    const pre = preHook(await botOptions({ exec: true, connected: () => list }));
    const ls = async (hook = pre) => decision(await hook({ tool_name: 'Bash', tool_input: { command: 'ls' } }));
    expect(await ls()).toMatchObject({ permissionDecision: 'allow' });
    list = [...before, { path: path.join(docs, 'late'), access: 'ask' }];
    expect(await ls()).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('commands again in the next turn') });
    expect(await ls(preHook(await botOptions({ exec: true, connected: () => list })))).toMatchObject({ permissionDecision: 'allow' });
    // One let go closes nothing.
    list = [];
    expect(await ls()).toMatchObject({ permissionDecision: 'allow' });
  });

  it('that hold the repository are noted by its git reads as by a Read, under the repository\'s own name', async () => {
    const app = path.join(docs, 'app');
    for (const [tool_name, tool_input] of [['mcp__wmux_repo__git_show', { rev: 'abc1234', path: 'a.md' }], ['mcp__wmux_repo__git_diff', { base: 'main', head: 'abc1234' }]] as const) {
      startConversation(BINDING.botId, { tainted: false, signedIn: false }, { fresh: true });
      const o = await botOptions({ repoRoot: app, connected: () => list });
      expect(decision(await preHook(o)({ tool_name, tool_input, tool_use_id: `g-${tool_name}` }))).toMatchObject({ permissionDecision: 'allow' });
      expect(conversationFolders(BINDING.botId), tool_name).toEqual([app]);
    }
  });

  it('that hold the repository list no closed name in a Glob', async () => {
    const o = await botOptions({ repoRoot: path.join(docs, 'app'), connected: () => list });
    const { hooks: [hook] } = post(o);
    const input = { pattern: '*', path: docs };
    expect(decision(await preHook(o)({ tool_name: 'Glob', tool_input: input, tool_use_id: 'g1' }))).toMatchObject({ permissionDecision: 'allow' });
    fs.writeFileSync(path.join(docs, 'bank-password.txt'), 'dummy');
    const result = (...names: string[]) => ({ filenames: names.map((n) => path.join(docs, n)), numFiles: names.length, durationMs: 1, truncated: false });
    expect(await hook({ tool_name: 'Glob', tool_input: input, tool_use_id: 'g1', tool_response: result('a.md') })).toEqual({});
    expect(await hook({ tool_name: 'Glob', tool_input: input, tool_use_id: 'g1', tool_response: result('a.md', 'bank-password.txt') })).toMatchObject({ hookSpecificOutput: { updatedToolOutput: result('a.md') } });
    // The repository's own search is its own rules'.
    const own = { filenames: [path.join(docs, 'app', '.eslintrc')], numFiles: 1, durationMs: 1, truncated: false };
    expect(await hook({ tool_name: 'Glob', tool_input: { pattern: '*' }, tool_use_id: 'g2', tool_response: own })).toEqual({});
  });

  it('have every search result checked before the model sees it, in time for claude to wait for it', async () => {
    const o = await botOptions({ connected: () => list });
    const { hooks: [hook], timeout } = post(o);
    expect(timeout).toBeGreaterThan(GREP_CHECK_MS / 1000 + 10);
    const input = { pattern: 'x', path: docs };
    expect(decision(await preHook(o)({ tool_name: 'Grep', tool_input: input, tool_use_id: 'c1' }))).toMatchObject({ permissionDecision: 'allow' });
    const result = (content: string) => ({ mode: 'content', filenames: [], content });
    expect(await hook({ tool_name: 'Grep', tool_input: input, tool_use_id: 'c1', tool_response: result(`${path.join(docs, 'a.md')}:1:words`) })).toEqual({});
    fs.writeFileSync(path.join(docs, '.token'), 'dummy');
    for (const tool_use_id of ['c1', undefined]) {
      const kept = await hook({ tool_name: 'Grep', tool_input: input, tool_use_id, tool_response: result(`${path.join(docs, '.token')}:1:dummy`) });
      expect(kept).toMatchObject({ hookSpecificOutput: { updatedToolOutput: { mode: 'content', filenames: [], content: expect.stringContaining('left out') } } });
      expect(JSON.stringify(kept)).not.toContain('dummy');
    }
  });

  it('in the repository, count as read when a search of it takes them in', async () => {
    list = [{ path: path.join(docs, 'app'), access: 'ask', noSearch: true }];
    const pre = preHook(await botOptions({ repoRoot: docs, connected: () => list }));
    expect(decision(await pre({ tool_name: 'Read', tool_input: { file_path: path.join(docs, 'a.md') } }))).toMatchObject({ permissionDecision: 'allow' });
    expect(conversationNoted(BINDING.botId, 'noSearch')).toBe(false);
    expect(decision(await pre({ tool_name: 'Grep', tool_input: { pattern: 'x' } }))).toMatchObject({ permissionDecision: 'allow' });
    expect(conversationNoted(BINDING.botId, 'noSearch')).toBe(true);
  });

  it('in the repository, count as read by a relative path too, and in a turn that has no work folder', async () => {
    list = [{ path: path.join(docs, 'app'), access: 'ask', noSearch: true }];
    fs.mkdirSync(path.join(docs, 'app', 'sub'));
    const fresh = () => startConversation(BINDING.botId, { tainted: false, signedIn: false }, { fresh: true });
    // claude puts a relative path under the session's cwd.
    const calls: Array<[string, Record<string, unknown>]> = [['Read', { file_path: path.join(botDir, 'app', '.eslintrc') }], ['Grep', { pattern: 'x', path: path.join(botDir, 'app', 'sub') }], ['Glob', { pattern: '*', path: path.join(botDir, 'app') }]];
    for (const made of [null, { ok: false as const, reason: 'x' }]) {
      folderMade = made;
      const pre = preHook(await botOptions({ repoRoot: docs, connected: () => list }));
      for (const [tool_name, tool_input] of made ? [['Read', { file_path: path.join(docs, 'app', '.eslintrc') }] as (typeof calls)[number], ...calls.slice(1).map(([n, i]) => [n, { ...i, path: path.join(docs, 'app') }] as (typeof calls)[number])] : calls) {
        fresh();
        expect(decision(await pre({ tool_name, tool_input })), tool_name).toMatchObject({ permissionDecision: 'allow' });
        expect(conversationNoted(BINDING.botId, 'noSearch'), tool_name).toBe(true);
      }
    }
  });

  it('are read in a look around, which has no work folder, no command and no repository of need', async () => {
    running = wake({ kind: 'look', slot: 1 });
    const outside = [{ path: docs, access: 'ask' as const, outside: true as const }];
    const o = await botOptions({ exec: true, connected: () => outside });
    expect(o.tools).toEqual(['Read', 'Grep', 'Glob']);
    expect(o.systemPrompt).toContain(docs);
    expect(o.systemPrompt).not.toContain('commands do not reach it');
    const pre = preHook(o);
    const ask = async (tool_name: string, tool_input: Record<string, unknown>) => decision(await pre({ tool_name, tool_input }));
    expect(await ask('Read', { file_path: path.join(docs, 'a.md') })).toMatchObject({ permissionDecision: 'allow' });
    noteFolderRead(BINDING.botId, docs, 'w-look');
    expect([foldersRead(BINDING.botId, 'w-look'), foldersRead(BINDING.botId, 'w-next')]).toEqual([[docs], []]);
    expect(await ask('Grep', { pattern: 'x' })).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('whole path') });
    expect(await ask('Read', { file_path: path.join(work, 'a.md') })).toMatchObject({ permissionDecision: 'deny' });
    expect(await ask('Write', { file_path: path.join(docs, 'n.md'), content: 'x' })).toMatchObject({ permissionDecision: 'deny' });
    // The switch that takes the files away takes them away here too, and a mention reads none.
    await getBotCommandRulesStore().setCommandsEnabled(BINDING.botId, false);
    expect((await botOptions({ connected: () => outside })).tools).toEqual([]);
    await getBotCommandRulesStore().setCommandsEnabled(BINDING.botId, true);
    running = wake({ kind: 'mention', handoffId: 'h' } as unknown as WakeReason);
    expect(await ask('Read', { file_path: path.join(docs, 'a.md') })).toMatchObject({ permissionDecision: 'deny' });
  });

  it('are none in a turn without a work folder', async () => {
    folderMade = { ok: false, reason: 'x' };
    const o = await botOptions({ connected: () => list });
    expect(o.tools).toEqual([]);
    expect(o.systemPrompt).not.toContain(docs);
  });
});

describe('bot options with commands', () => {
  it('a stop while the sandbox is still being checked sends nothing', async () => {
    const checks: Array<() => void> = [];
    const queryFn = vi.fn(() => ({ async *[Symbol.asyncIterator]() { yield { type: 'result', subtype: 'success', session_id: 's' }; } }));
    const adapter = new ClaudeSdkAdapter({
      bot: { binding: BINDING, cwd: botDir, folder: () => ({ ok: true as const, path: work }), wmuxDir: dir, exec: () => new Promise((resolve) => { checks.push(() => resolve({ ok: true, version: '2.1.305' })); }) },
      workspaceId: BINDING.workspaceId, mcpBundlePath: '/b.js', queryFn,
    });
    adapter.start({ systemPrompt: 'BOT' });
    const turn = drain(adapter.send('wake'));
    await vi.waitFor(() => expect(checks).toHaveLength(1), { timeout: 5_000 });
    adapter.interrupt();
    checks[0]();
    expect(await turn).toEqual([]);
    expect(queryFn).not.toHaveBeenCalled();
    adapter.dispose();
  });

  it('holds Bash, Write, Edit and Read, none auto-allowed, inside the OS sandbox', async () => {
    const o = await botOptions({ exec: true });
    expect(o.tools).toEqual(['Read', 'Grep', 'Glob', 'Write', 'Edit', 'Bash']);
    expect((o.allowedTools as string[]).every((t) => t.startsWith('mcp__wmux__'))).toBe(true);
    // No web, no app of the owner's, no folder it may change: none of their tools.
    expect(o.disallowedTools).toEqual([...BOT_DISALLOWED_TOOLS, 'WebSearch', 'mcp__wmux__web_read', 'mcp__wmux__app_ask', 'mcp__wmux__folder_propose']);
    expect(o.disallowedTools).toEqual(expect.arrayContaining(['Agent', 'Task', 'NotebookEdit', 'WebFetch', 'WebSearch']));
    expect(o.cwd).toBe(botDir);
    const sandbox = o.sandbox as SandboxShape;
    expect(sandbox).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: [] },
    });
    expect(sandbox.filesystem.allowWrite).toEqual([work]);
    expect((sandbox.filesystem as { denyWrite?: string[] }).denyWrite).toEqual([botDir]);
    expect(sandbox.filesystem.denyRead).toEqual(expect.arrayContaining([dir, path.join(os.homedir(), '.claude'), path.join(os.homedir(), '.ssh')]));
    expect(sandbox.filesystem.allowRead).toEqual([work]);
    expect(sandbox.filesystem.denyRead).toContain(botDir);
    expect(o.systemPrompt).toContain(`your work folder is ${work}`);
    // The PreToolUse gates: the guest gate first, then main's decision.
    expect((o.hooks as { PreToolUse: unknown[] }).PreToolUse).toHaveLength(2);
    expect(o.systemPrompt).toContain(BOT_EXEC_PROMPT);
  });

  it('a bot on an API key: the key is unset for every command', async () => {
    const o = await botOptions({ exec: true, auth: () => ({ mode: 'apiKey', apiKey: 'sk-ant-api03-test' }) });
    expect((o.env as Record<string, string>).ANTHROPIC_API_KEY).toBe('sk-ant-api03-test');
    const unset = (o.sandbox as SandboxShape).credentials.envVars;
    expect(unset).toEqual(expect.arrayContaining([{ name: 'ANTHROPIC_API_KEY', mode: 'deny' }, { name: 'CLAUDE_CONFIG_DIR', mode: 'deny' }]));
    expect(unset.map((e) => e.name)).not.toContain('PATH');
  });

  it('without the sandbox (Windows, an old claude, no probe) a bot holds its file tools and no command', async () => {
    for (const exec of [false, undefined]) {
      const o = await botOptions({ exec });
      expect(o.tools).toEqual(['Read', 'Grep', 'Glob', 'Write', 'Edit']);
      expect(o.sandbox).toBeUndefined();
      expect(o.disallowedTools).toContain('Bash');
      expect(o.systemPrompt).not.toContain(BOT_EXEC_PROMPT);
    }
    const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'botexec-repo-')));
    try {
      const o = await botOptions({ exec: false, repoRoot: repo });
      expect(o.tools).toEqual(['Read', 'Grep', 'Glob', 'Write', 'Edit']);
      expect(o.sandbox).toBeUndefined();
      expect(o.disallowedTools).toContain('Bash');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('a bot whose commands the owner switched off holds no command tool, even with the sandbox', async () => {
    const { getBotCommandRulesStore } = await import('../../factory/botCommandRules');
    await getBotCommandRulesStore().setCommandsEnabled(BINDING.botId, false);
    const o = await botOptions({ exec: true });
    expect(o.tools).toEqual([]);
    expect(o.sandbox).toBeUndefined();
    expect(o.disallowedTools).toEqual(expect.arrayContaining(['Bash', 'Write', 'Edit', 'Read']));
    expect(o.systemPrompt).not.toContain(BOT_EXEC_PROMPT);
    // A bot with a repository keeps its repository reads, nothing more.
    const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'botexec-repo-')));
    try {
      const withRepo = await botOptions({ exec: true, repoRoot: repo });
      expect(withRepo.tools).toEqual(['Read', 'Grep', 'Glob']);
      expect(withRepo.sandbox).toBeUndefined();
      expect(await preHook(withRepo)({ tool_name: 'Read', tool_input: { file_path: path.join(botDir, 'notes.md') } })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
    // Switched off during a turn that holds the tools: the gate refuses.
    await getBotCommandRulesStore().setCommandsEnabled(BINDING.botId, true);
    const on = await botOptions({ exec: true });
    await getBotCommandRulesStore().setCommandsEnabled(BINDING.botId, false);
    expect(await preHook(on)({ tool_name: 'Bash', tool_input: { command: 'ls' } })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('switched this bot\'s commands and file tools off') } });
    expect(await canUse(on)('Write', { file_path: 'out.md', content: 'x' })).toMatchObject({ behavior: 'deny' });
  });

  it('a look around holds no command tool, even with the sandbox and commands on, and its gate leaves repository reads only', async () => {
    running = wake({ kind: 'look', slot: 1 });
    const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'botexec-repo-')));
    fs.writeFileSync(path.join(repo, 'a.ts'), 'x');
    try {
      const o = await botOptions({ exec: true, repoRoot: repo });
      expect(o.tools).toEqual(['Read', 'Grep', 'Glob']);
      expect(o.sandbox).toBeUndefined();
      expect(o.systemPrompt).not.toContain(BOT_EXEC_PROMPT);
      const first = (o.hooks as { PreToolUse: Array<{ hooks: Hook[] }> }).PreToolUse[0].hooks[0];
      for (const name of ['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'TodoWrite', 'SomeToolAddedLater']) {
        expect(await first({ tool_name: name, tool_input: {} }), name).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('looking around can only read') } });
        expect(await canUse(o)(name, { command: 'ls', file_path: 'a.ts', content: 'x' }), name).toMatchObject({ behavior: 'deny' });
      }
      for (const name of ['Read', 'Grep', 'Glob', 'mcp__wmux_repo__git_show', 'mcp__wmux_repo__git_diff', 'mcp__wmux__look_suggest']) {
        expect(await first({ tool_name: name, tool_input: {} }), name).toEqual({});
      }
      expect(await canUse(o)('Read', { file_path: 'a.ts' })).toMatchObject({ behavior: 'allow' });
      // Back in an owner turn, the same bot has its commands again.
      running = wake({ kind: 'human', text: 'run it', source: 'desktop' });
      const owner = await botOptions({ exec: true, repoRoot: repo });
      expect(owner.tools).toEqual(expect.arrayContaining(['Bash', 'Write', 'Edit']));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('with a repository too: repository reads plus the command tools', async () => {
    const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'botexec-repo-')));
    fs.writeFileSync(path.join(repo, 'a.ts'), 'x');
    fs.writeFileSync(path.join(botDir, 'notes.md'), 'n');
    try {
      const o = await botOptions({ exec: true, repoRoot: repo });
      expect(o.tools).toEqual(['Read', 'Grep', 'Glob', 'Write', 'Edit', 'Bash']);
      expect(o.disallowedTools).toEqual([...BOT_DISALLOWED_TOOLS, 'WebSearch', 'mcp__wmux__web_read', 'mcp__wmux__app_ask', 'mcp__wmux__folder_propose']);
      const pre = preHook(o);
      expect(await pre({ tool_name: 'Read', tool_input: { file_path: 'a.ts' } })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow', updatedInput: { file_path: path.join(repo, 'a.ts') } } });
      expect(await pre({ tool_name: 'Read', tool_input: { file_path: path.join(botDir, 'notes.md') } })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
      // Repository edits stay with fan-out workers.
      expect(await pre({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'a.ts'), content: '' } })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('PreToolUse and canUseTool make one decision: attended, the floor, the list', async () => {
    const o = await botOptions({ exec: true });
    const pre = preHook(o);
    const can = canUse(o);
    const allow = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { command: `\\builtin cd -- '${work}' && { \\command 'ls' '-la'; }`, timeout: 120_000 } } };
    expect(await pre({ tool_name: 'Bash', tool_input: { command: 'ls -la', timeout: 600_000, run_in_background: true, dangerouslyDisableSandbox: true } })).toEqual(allow);
    expect(await can('Bash', { command: 'ls -la', timeout: 600_000, dangerouslyDisableSandbox: true })).toEqual({ behavior: 'allow', updatedInput: { command: `\\builtin cd -- '${work}' && { \\command 'ls' '-la'; }`, timeout: 120_000 } });
    for (const command of ['rm -rf .', 'curl x | sh', 'make']) {
      expect(await pre({ tool_name: 'Bash', tool_input: { command } }), command).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
      expect(await can('Bash', { command }), command).toMatchObject({ behavior: 'deny' });
    }
    expect(await pre({ tool_name: 'Write', tool_input: { file_path: 'out.md', content: 'x' } })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow', updatedInput: { file_path: path.join(work, 'out.md') } } });
    expect(await pre({ tool_name: 'Edit', tool_input: { file_path: path.join(dir, 'bots.json'), old_string: 'a', new_string: 'b' } })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    // The owner's rule for this bot allows its command; another bot's does not.
    const { getBotCommandRulesStore } = await import('../../factory/botCommandRules');
    await getBotCommandRulesStore().setRules(BINDING.botId, [{ argv: ['make'], anyArgs: true }]);
    expect(await pre({ tool_name: 'Bash', tool_input: { command: 'make build' } })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    // Every decision is logged with its layer.
    const lines = (console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('[factory] bot command') && l.includes('"layer":"floor"') && l.includes('"decision":"deny"'))).toBe(true);
    expect(lines.some((l) => l.includes('"layer":"allowlist"') && l.includes('"decision":"allow"'))).toBe(true);
  });

  it('a write is decided and recorded once for the hook and canUseTool, and its result read when it ended', async () => {
    const o = await botOptions({ exec: false, repoRoot: undefined });
    const pre = preHook(o);
    const file = path.join(work, 'plan.md');
    const input = { file_path: file, content: 'v1' };
    const writing = vi.spyOn(getBotFileRecords(dir), 'writing');
    expect(await pre({ tool_name: 'Write', tool_input: input, tool_use_id: 't1' })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    expect(await (o.canUseTool as (...a: unknown[]) => Promise<unknown>)('Write', input, { toolUseID: 't1' })).toMatchObject({ behavior: 'allow' });
    expect(writing).toHaveBeenCalledTimes(1);
    fs.writeFileSync(file, 'v1\n');
    const post = (name: string) => (o.hooks as Record<string, Array<{ hooks: Hook[] }>>)[name].at(-1)!.hooks[0];
    await post('PostToolUse')({ tool_name: 'Write', tool_use_id: 't1', tool_response: {} });
    expect(getBotFileRecords(dir).ownUnchanged(BINDING.botId, 'plan.md', file)).toBe(true);
    // An edit that failed leaves the file as it was, and still the bot's.
    await pre({ tool_name: 'Edit', tool_input: { file_path: file, old_string: 'x', new_string: 'y' }, tool_use_id: 't2' });
    expect(getBotFileRecords(dir).ownUnchanged(BINDING.botId, 'plan.md', file)).toBe(false);
    await post('PostToolUseFailure')({ tool_name: 'Edit', tool_use_id: 't2' });
    expect(getBotFileRecords(dir).ownUnchanged(BINDING.botId, 'plan.md', file)).toBe(true);
    // The session still runs in the hidden folder, where claude finds it again.
    expect(o.cwd).toBe(botDir);
  });

  it('a write nobody saw end is settled when the next turn starts; after a stop nothing starts', async () => {
    const o = await botOptions({ exec: false });
    const file = path.join(work, 'plan.md');
    await preHook(o)({ tool_name: 'Write', tool_input: { file_path: file, content: 'v1' }, tool_use_id: 't1' });
    fs.writeFileSync(file, 'v1');
    expect(getBotFileRecords(dir).ownUnchanged(BINDING.botId, 'plan.md', file)).toBe(false);
    const next = await botOptions({ exec: true });
    expect(getBotFileRecords(dir).ownUnchanged(BINDING.botId, 'plan.md', file)).toBe(true);
    open.at(-1)!.interrupt();
    for (const call of [{ tool_name: 'Write', tool_input: { file_path: path.join(work, 'late.md'), content: 'x' } }, { tool_name: 'Read', tool_input: { file_path: file } }, { tool_name: 'Bash', tool_input: { command: 'ls' } }]) {
      expect(await preHook(next)(call), call.tool_name).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('this turn is over') } });
    }
    expect(getBotFileRecords(dir).get(BINDING.botId, 'late.md')).toBeNull();
  });

  it('a relative path claude put under the session\'s cwd is the work folder\'s, else the repository\'s', async () => {
    const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'botexec-repo-')));
    try {
      for (const n of ['a.ts', 'both.md', 'README.md']) fs.writeFileSync(path.join(repo, n), 'x');
      // Written by the bot before it had a work folder.
      fs.writeFileSync(path.join(botDir, 'README.md'), 'old');
      fs.writeFileSync(path.join(work, 'both.md'), 'x');
      const pre = preHook(await botOptions({ exec: false, repoRoot: repo }));
      const read = async (n: string) => (await pre({ tool_name: 'Read', tool_input: { file_path: path.join(botDir, n) } }) as { hookSpecificOutput: { updatedInput?: { file_path: string } } }).hookSpecificOutput.updatedInput?.file_path;
      expect([await read('a.ts'), await read('both.md'), await read('README.md')]).toEqual([path.join(repo, 'a.ts'), path.join(work, 'both.md'), path.join(botDir, 'README.md')]);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('a repository read does not reach the bots\' work folders; without a folder a bot holds neither files nor commands', async () => {
    fs.writeFileSync(path.join(work, 'a.md'), 'x');
    const o = await botOptions({ exec: true, repoRoot: dir });
    const pre = preHook(o);
    expect(await pre({ tool_name: 'Grep', tool_input: { pattern: 'x' } })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('work folders') } });
    expect(await pre({ tool_name: 'Read', tool_input: { file_path: path.join(dir, 'work', 'Other.md') } })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(await pre({ tool_name: 'Read', tool_input: { file_path: path.join(work, 'a.md') } })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    // As a rule writes a path: `//c/Users/…` on Windows.
    const asRule = work.replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`).replace(/\\/g, '/');
    expect(JSON.stringify(o.settings)).toContain(`${asRule}/**/.env`);
    expect(o.allowedTools).toContain('mcp__wmux__folder_move');
    folderMade = { ok: false, reason: 'no' };
    const none = await botOptions({ exec: true });
    expect(none.tools).toEqual([]);
    // Nor the tool that sorts it.
    expect(none.allowedTools).not.toContain('mcp__wmux__folder_move');
    expect(none.disallowedTools).toContain('mcp__wmux__folder_move');
  });

  it('the sandbox\'s network request and any tool the bot does not hold are refused, and logged', async () => {
    const o = await botOptions({ exec: true });
    const can = canUse(o);
    expect(await can('SandboxNetworkAccess', { host: 'example.com' })).toMatchObject({ behavior: 'deny', message: expect.stringMatching(/no network/) });
    expect(await preHook(o)({ tool_name: 'SandboxNetworkAccess', tool_input: { host: 'example.com' } })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(await can('WebFetch', { url: 'x' })).toMatchObject({ behavior: 'deny', message: expect.stringMatching(/not a tool this bot holds/) });
    const lines = (console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => `${String(c[0])} ${String(c[1])}`);
    expect(lines.some((l) => l.includes('bot tool denied') && l.includes('SandboxNetworkAccess') && l.includes('no network'))).toBe(true);
    expect(((o.sandbox as { network: { deniedDomains: string[] } }).network.deniedDomains)).toContain('*');
  });

  it('an unattended wake is refused commands and edits; no running wake is too', async () => {
    const o = await botOptions({ exec: true });
    const pre = preHook(o);
    for (const reason of [
      { kind: 'routine', routineId: 'r', dueAt: 1 },
      { kind: 'schedule', scheduleId: 's' },
      { kind: 'facts', factIds: [], trigger: { kind: 'pr.opened' } },
      { kind: 'held_fanout', heldId: 'h', heldAt: 1, titles: [], tainted: false },
      { kind: 'mention', cardId: 'c', handoffId: 'h', fromBotId: 'b' },
      { kind: 'handoff', handoffId: 'h' },
    ] as WakeReason[]) {
      running = wake(reason);
      expect(await pre({ tool_name: 'Bash', tool_input: { command: 'ls' } }), reason.kind).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: expect.stringMatching(/owner started/) } });
      // A routine saves files (botFiles.ts); nothing else unattended does.
      expect(await canUse(o)('Write', { file_path: 'a.md', content: '' }), reason.kind).toMatchObject({ behavior: reason.kind === 'routine' ? 'allow' : 'deny' });
    }
    running = wake({ kind: 'manual', by: 'human' });
    expect(await pre({ tool_name: 'Bash', tool_input: { command: 'ls' } })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    running = null;
    expect(await canUse(o)('Bash', { command: 'ls' })).toMatchObject({ behavior: 'deny' });
  });
});

describe('a claude that does not start with the sandbox', () => {
  function adapterWith(first: 'throws' | 'errors' | 'init-then-error', onExecFailed: (v: string) => void, resumeSessionId?: string, before: (a: ClaudeSdkAdapter) => void = () => undefined) {
    const seen: Array<Record<string, unknown>> = [];
    const adapter = new ClaudeSdkAdapter({
      bot: { binding: BINDING, cwd: botDir, folder: () => ({ ok: true as const, path: work }), wmuxDir: dir, exec: async () => ({ ok: true as const, version: '2.1.305 (Claude Code)' }), onExecFailed },
      workspaceId: BINDING.workspaceId,
      mcpBundlePath: '/b.js',
      queryFn: ({ options = {} }) => {
        seen.push(options);
        const n = seen.length;
        return {
          async *[Symbol.asyncIterator]() {
            before(adapter);
            if (n === 1 && first === 'throws') throw new Error('Claude Code process exited with code 1');
            if (n === 1 && first === 'errors') {
              yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['sandbox unavailable'], session_id: '' };
              return;
            }
            yield { type: 'system', subtype: 'init', session_id: 's', tools: ['mcp__wmux__room_post'], mcp_servers: [{ name: 'wmux', status: 'connected' }] };
            if (n === 1) {
              yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['model error'], session_id: 's' };
              return;
            }
            yield { type: 'result', subtype: 'success', session_id: 's' };
          },
        };
      },
    });
    adapter.start({ systemPrompt: 'BOT', ...(resumeSessionId ? { resumeSessionId } : {}) });
    return { adapter, seen };
  }

  it.each(['throws', 'errors'] as const)('runs the turn again without the command tools (%s before init)', async (first) => {
    const failed: string[] = [];
    const { adapter, seen } = adapterWith(first, (v) => failed.push(v));
    const events = await drain(adapter.send('wake'));
    adapter.dispose();
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(seen).toHaveLength(2);
    expect(seen[0].sandbox).toBeDefined();
    expect(seen[1].sandbox).toBeUndefined();
    expect(seen[1].tools).toEqual(['Read', 'Grep', 'Glob', 'Write', 'Edit']);
    expect(failed).toEqual(['2.1.305 (Claude Code)']);
  });

  it('a dead saved session is retried fresh first and is not put down to the sandbox', async () => {
    const failed: string[] = [];
    const { adapter, seen } = adapterWith('throws', (v) => failed.push(v), 'dead-session');
    const events = await drain(adapter.send('wake'));
    adapter.dispose();
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(seen).toHaveLength(2);
    expect(seen[0].resume).toBe('dead-session');
    expect(seen[1].resume).toBeUndefined();
    expect(seen[1].sandbox).toBeDefined();
    expect(failed).toEqual([]);
  });

  it.each(['throws', 'errors'] as const)('one the owner stopped is no failed start (%s before init)', async (first) => {
    for (const saved of [undefined, 'saved-session']) {
      const failed: string[] = [];
      const { adapter, seen } = adapterWith(first, (v) => failed.push(v), saved, (a) => a.interrupt());
      expect((await drain(adapter.send('wake'))).map((e) => e.type)).toEqual(['error']);
      expect(seen).toHaveLength(1);
      expect(failed).toEqual([]);
      expect(adapter.sessionId).toBe(saved ?? null);
      adapter.dispose();
    }
  });

  it('an error after claude started is the turn\'s own error, not the sandbox', async () => {
    const failed: string[] = [];
    const { adapter, seen } = adapterWith('init-then-error', (v) => failed.push(v));
    const events = await drain(adapter.send('wake'));
    adapter.dispose();
    expect(events.some((e) => e.type === 'error')).toBe(true);
    expect(seen).toHaveLength(1);
    expect(failed).toEqual([]);
  });
});

describe('the workspace brain is unchanged', () => {
  it('Deck options: no sandbox, no built-in tools list, the same disallow list', async () => {
    let seen: Record<string, unknown> = {};
    const adapter = new ClaudeSdkAdapter({
      workspaceId: 'ws-1',
      mcpBundlePath: '/b.js',
      memoryRoot: '/fake/mem',
      queryFn: ({ options = {} }) => {
        seen = options;
        return { async *[Symbol.asyncIterator]() { yield { type: 'result', subtype: 'success', session_id: 's' }; } };
      },
    });
    adapter.start({ systemPrompt: 'BRAIN' });
    await drain(adapter.send('hi'));
    adapter.dispose();
    // (pathToClaudeCodeExecutable is set only where a claude install resolves.)
    expect(Object.keys(seen).filter((k) => k !== 'pathToClaudeCodeExecutable').sort()).toEqual([
      'abortController', 'allowedTools', 'canUseTool', 'cwd', 'disableSkillShellExecution', 'disallowedTools', 'env', 'maxTurns',
      'mcpServers', 'settingSources', 'strictMcpConfig', 'systemPrompt',
    ]);
    expect(seen.disallowedTools).toEqual(['Agent', 'Task', 'Bash', 'Edit', 'MultiEdit', 'NotebookEdit']);
    expect(seen.disallowedTools).toBe(DISALLOWED_TOOLS);
    expect(seen.allowedTools).toEqual(DEFAULT_ALLOWED_TOOLS);
    expect(seen.sandbox).toBeUndefined();
    expect(seen.tools).toBeUndefined();
    expect(seen.hooks).toBeUndefined();
    expect(seen.settingSources).toEqual([]);
  });
});
