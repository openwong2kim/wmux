// Add now through the REAL Agent SDK `query()` and a stand-in claude CLI
// (fixtures/fakeClaudeCliAdd.mjs) that does what the real one was measured to.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '/repo', getPath: () => '/home' } }));
vi.mock('../commanderMemory', () => ({
  loadCommanderMemory: vi.fn(() => ''),
  loadGlobalMemory: vi.fn(() => ''),
  getMemoryRootDir: vi.fn(() => '/fake/mem'),
}));
vi.mock('../../account/accountStore', () => ({
  VENDOR_ENV_KEYS: { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' },
  isAccessibleDir: () => true,
  getAccountStore: () => ({ resolveAccountEnv: () => ({}), getBinding: () => undefined, getAccount: () => undefined }),
}));
vi.mock('../../account/AccountRotationService', () => ({
  getAccountRotationService: () => ({
    getSettings: () => ({ claude: false, codex: false }),
    prepareLaunch: async () => ({ kind: 'keep' }),
    cachedVerdict: async () => null,
  }),
}));

import { ClaudeSdkAdapter, type SdkQueryFn } from '../ClaudeSdkAdapter';
import type { BrainEvent } from '../BrainAdapter';
import { OpenInput } from '../openInput';
import type { BotBinding } from '../../../shared/bot';

const FAKE_CLI = path.join(__dirname, 'fixtures', 'fakeClaudeCliAdd.mjs');
const BINDING: BotBinding = { workspaceId: 'ws-1', botId: 'bot-0a1b2c3d', role: 'lead' };

let dir = '';
let log = '';
let mode = 'take';
let one = false;
let lost = false;
let words = false;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-sdk-add-'));
  log = path.join(dir, 'cli.jsonl');
  mode = 'take';
  one = false;
  lost = false;
  words = false;
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

async function realQuery(): Promise<SdkQueryFn> {
  const mod = (await import('@anthropic-ai/claude-agent-sdk')) as unknown as { query: SdkQueryFn };
  return (params) => mod.query({
    ...params,
    options: {
      ...params.options,
      pathToClaudeCodeExecutable: FAKE_CLI,
      executable: 'node',
      env: { ...process.env, ...(params.options?.env as Record<string, string> | undefined), FAKE_CLI_LOG: log, FAKE_CLI_MODE: mode, FAKE_CLI_ONE: one ? '1' : '0', FAKE_CLI_NO_MESSAGE: lost ? '1' : '0', FAKE_CLI_WORDS: words ? '1' : '0' },
    },
  });
}

type Row = { start?: { resumeAt: string | null; resume: string | null }; user?: string; uuid?: string | null; priority?: string | null; ran?: string; refused?: string };
const rows = (): Row[] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const ID = '11111111-2222-4333-8444-555555555555';
const later = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function start(): Promise<ClaudeSdkAdapter> {
  const cwd = path.join(dir, 'bot');
  fs.mkdirSync(cwd, { recursive: true });
  const a = new ClaudeSdkAdapter({ bot: { binding: BINDING, cwd, wmuxDir: dir }, workspaceId: BINDING.workspaceId, mcpBundlePath: null, queryFn: await realQuery() });
  a.start({ systemPrompt: 'BOT' });
  return a;
}

/** Run a turn that takes messages; `opened` runs once it does. */
async function turn(a: ClaudeSdkAdapter, opened: () => void = () => undefined): Promise<BrainEvent[]> {
  const out: BrainEvent[] = [];
  for await (const ev of a.send('first', { addable: true })) {
    out.push(ev);
    if (ev.type === 'input-open') opened();
  }
  return out;
}

describe('ClaudeSdkAdapter: a message added to a running turn', () => {
  it('goes into the turn, which says so and ends once', async () => {
    const a = await start();
    expect(a.add(ID, 'too early')).toBe(false);
    let added = false;
    const events = await turn(a, () => { added = a.add(ID, 'and this'); });
    expect(added).toBe(true);
    expect(events.filter((e) => e.type === 'input-taken')).toEqual([{ type: 'input-taken', id: ID }]);
    expect(events.filter((e) => e.type === 'turn-end')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'text-delta').map((e) => (e as { text: string }).text).join(' ')).toContain('With yours.');
    expect(rows().filter((r) => r.user)).toMatchObject([{ user: 'first', uuid: null }, { user: 'and this', uuid: ID, priority: 'next' }]);
    expect(a.resumeAt).toBeNull();
    expect(a.add(ID, 'after')).toBe(false);
    a.dispose();
  }, 30_000);

  it.each(['the result', 'Stop'])('one that waits at %s runs nothing by itself, and the next turn resumes before it, once', async (when) => {
    const a = await start();
    mode = when === 'Stop' ? 'wait' : 'late';
    const events = await turn(a, () => {
      a.add(ID, 'too late');
      if (when === 'Stop') setTimeout(() => a.interrupt(), 200);
    });
    expect(events.some((e) => e.type === 'input-taken')).toBe(false);
    expect(events.filter((e) => e.type === 'turn-end' || e.type === 'error')).toHaveLength(1);
    // The turn ended only when its process was gone: past the time the
    // leftover turn would have called its second tool, it has not.
    await later(1_700);
    expect(rows().filter((r) => r.ran || r.refused)).toEqual([{ refused: 'mcp__wmux__early' }]);
    const at = when === 'Stop' ? 'msg-1' : 'msg-2';
    expect(a.resumeAt).toBe(at);
    mode = 'take';
    one = true;
    await turn(a);
    await turn(a);
    expect(rows().filter((r) => r.start).map((r) => r.start?.resumeAt)).toEqual([null, at, null]);
    expect(a.resumeAt).toBeNull();
    a.dispose();
  }, 30_000);

  it('ending the session with a message waiting ends its process at once: nothing of it runs', async () => {
    const a = await start();
    mode = 'wait';
    const running = turn(a, () => {
      a.add(ID, 'waits');
      setTimeout(() => a.dispose(), 200);
    });
    await later(2_500);
    expect(rows().filter((r) => r.user)).toHaveLength(2);
    expect(rows().filter((r) => r.ran)).toEqual([]);
    await running;
  }, 30_000);

  it('a resume point that was never saved is dropped: the same conversation resumes at its end', async () => {
    const a = await start();
    mode = 'late';
    await turn(a, () => { a.add(ID, 'too late'); });
    mode = 'take';
    one = true;
    lost = true;
    const events = await turn(a);
    expect(events.at(-1)).toMatchObject({ type: 'turn-end', sessionId: 'sess-add' });
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(rows().filter((r) => r.start).map((r) => r.start)).toEqual([{ resumeAt: null, resume: null }, { resumeAt: 'msg-2', resume: 'sess-add' }, { resumeAt: null, resume: 'sess-add' }]);
    a.dispose();
  }, 30_000);

  it('takes nothing before the turn has a message of its own to resume at', () => {
    const input = new OpenInput({ type: 'user', message: { role: 'user', content: [] }, parent_tool_use_id: null, session_id: '' });
    input.observe({ type: 'system', subtype: 'init', capabilities: ['msg_lifecycle_v1'] });
    expect([input.ready, input.begun]).toEqual([true, false]);
    // A subagent's, or the prompt played back, is none.
    input.observe({ type: 'assistant', uuid: 'x', parent_tool_use_id: 'toolu_1' });
    input.observe({ type: 'user', uuid: 'y', isReplay: true });
    expect(input.begun).toBe(false);
    input.observe({ type: 'assistant', uuid: 'z', parent_tool_use_id: null });
    expect(input.begun).toBe(true);
  });

  it.each(['a claude that does not tell what it does with a message', 'a turn that calls no tool'])('%s takes none', async (what) => {
    const a = await start();
    if (what.startsWith('a claude')) mode = 'old';
    else words = true;
    one = true;
    const events = await turn(a);
    expect(events.some((e) => e.type === 'input-open')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'turn-end' });
    a.dispose();
  }, 30_000);
});
