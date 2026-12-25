// @wmux-lane integration — the SDK starts real processes here.
// Stop, and the end of a conversation, with the real Agent SDK and a stand-in
// claude that hangs: it reads nothing it is sent.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '/repo', getPath: () => '/home' } }));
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

import { ClaudeSdkAdapter, STOP_GRACE_MS, type SdkQueryFn } from '../ClaudeSdkAdapter';

/** Hangs from the start; with SAYS, after its first words. Notes each start. With
 *  UNSAVED it cannot resume. */
const HANGS = `
import fs from 'node:fs';
process.stdin.on('data', () => {}).on('error', () => {});
const at = process.argv.indexOf('--resume');
fs.appendFileSync(process.env.PID_FILE + '.starts', JSON.stringify({ resume: at < 0 ? null : process.argv[at + 1] }) + '\\n');
if (process.env.UNSAVED === '1' && at >= 0) { process.stderr.write('No conversation found'); process.exit(1); }
if (process.env.SAYS === '1') {
  const write = (m) => process.stdout.write(JSON.stringify({ session_id: 'sess-new', ...m }) + '\\n');
  write({ type: 'system', subtype: 'init', tools: ['mcp__wmux__room_post'], mcp_servers: [{ name: 'wmux', status: 'connected' }], model: 'm', permissionMode: 'default', apiKeySource: 'none', uuid: 'u-0' });
  write({ type: 'assistant', uuid: 'u-1', parent_tool_use_id: null, message: { id: 'm', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'Working.' }], stop_reason: null, usage: {} } });
}
fs.writeFileSync(process.env.PID_FILE + '.tmp', String(process.pid));
fs.renameSync(process.env.PID_FILE + '.tmp', process.env.PID_FILE);
setInterval(() => {}, 1000);
`;
const lives = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
let dir = '';
let pid = 0;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-stop-')); pid = 0; });
afterEach(() => {
  if (pid && lives(pid)) process.kill(pid, 'SIGKILL');
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

type Handle = ReturnType<SdkQueryFn>;
const same = (h: Handle, _end?: AbortController): Handle => h;
/** The stream of a claude that was ended, as the SDK gives it on Windows: there it
 *  kills first and signals after, so the stream ends without an error. */
const quietly = (h: Handle, end?: AbortController): Handle => ({
  interrupt: () => h.interrupt?.(),
  async *[Symbol.asyncIterator]() { try { yield* h; } catch (err) { if (!end?.signal.aborted) throw err; } },
}) as Handle;

type Start = { resume: string | null };
const starts = (): Start[] => fs.readFileSync(path.join(dir, 'pid.starts'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Start);
async function bot(over: { says?: boolean; quiet?: boolean; unsaved?: boolean; resume?: string } = {}): Promise<ClaudeSdkAdapter> {
  const cli = path.join(dir, 'claude.mjs');
  fs.writeFileSync(cli, HANGS);
  const { query } = (await import('@anthropic-ai/claude-agent-sdk')) as unknown as { query: SdkQueryFn };
  const a = new ClaudeSdkAdapter({
    bot: { binding: { workspaceId: 'ws-1', botId: 'bot-0a1b2c3d', role: 'lead' }, cwd: dir, wmuxDir: dir }, workspaceId: 'ws-1', mcpBundlePath: null,
    queryFn: (p) => (over.quiet ? quietly : same)(query({ ...p, options: { ...p.options, pathToClaudeCodeExecutable: cli, executable: 'node', env: { ...process.env, PID_FILE: path.join(dir, 'pid'), SAYS: over.says ? '1' : '0', UNSAVED: over.unsaved ? '1' : '0' } } }), p.options?.abortController as AbortController | undefined),
  });
  a.start({ systemPrompt: 'BOT', ...(over.resume ? { resumeSessionId: over.resume } : {}) });
  return a;
}
/** One message, stopped by `stop` once claude is there (and has spoken). */
async function stopped(a: ClaudeSdkAdapter, stop: (a: ClaudeSdkAdapter) => void, opts?: { addable: true }, spoken = false): Promise<string[]> {
  const events: string[] = [];
  const pidFile = path.join(dir, 'pid');
  fs.rmSync(pidFile, { force: true });
  const turn = (async () => { for await (const e of a.send('hi', opts)) events.push(e.type); })();
  await vi.waitFor(() => { expect(fs.existsSync(pidFile)).toBe(true); if (spoken) expect(events).toContain('text-delta'); }, { timeout: 20_000 });
  pid = Number(fs.readFileSync(pidFile, 'utf8'));
  stop(a);
  await turn;
  return events;
}

it.each([
  ['Stop', false, (a: ClaudeSdkAdapter) => a.interrupt()],
  ['Stop, in a turn that takes messages', true, (a: ClaudeSdkAdapter) => a.interrupt()],
  ['the end of the conversation', false, (a: ClaudeSdkAdapter) => a.dispose()],
])('%s ends a claude that hangs, and the turn with it', async (_how, addable, stop) => {
  const a = await bot();
  let at = 0;
  const events = await stopped(a, () => { at = Date.now(); stop(a); }, addable ? { addable: true } : undefined);
  expect(events).not.toContain('turn-end');
  await vi.waitFor(() => expect(lives(pid)).toBe(false), { timeout: 20_000 });
  // It had its time to end by itself.
  expect(Date.now() - at).toBeGreaterThanOrEqual(STOP_GRACE_MS - 100);
}, 60_000);

/** A forced end tells an error, a quiet one tells nothing: both are the end of a
 *  stopped turn, and nothing else may differ. */
const besidesTheEnd = (events: string[]): string[] => (events.at(-1) === 'error' ? events.slice(0, -1) : events);

describe.each([['with an error', false], ['without one', true]])('a stream that ends %s', (_how, quiet) => {
  it('one stopped before its first word is not started again, and its saved conversation stays', async () => {
    const a = await bot({ resume: 'sess-old', quiet });
    const events = await stopped(a, () => a.interrupt());
    expect(besidesTheEnd(events)).toEqual([]);
    // On Windows both are the quiet one.
    if (process.platform !== 'win32') expect(events).toEqual(quiet ? [] : ['error']);
    expect(starts()).toEqual([{ resume: 'sess-old' }]);
    expect(a.sessionId).toBe('sess-old');
    a.dispose();
  }, 60_000);

  it('the next message goes on with the conversation of a first turn', async () => {
    const a = await bot({ says: true, quiet });
    expect(besidesTheEnd(await stopped(a, () => a.interrupt(), undefined, true))).toEqual(['text-delta']);
    expect(a.sessionId).toBe('sess-new');
    await stopped(a, () => a.dispose(), undefined, true);
    expect(starts()).toEqual([{ resume: null }, { resume: 'sess-new' }]);
  }, 60_000);

  it('the next message begins a new one when claude had not saved it', async () => {
    const a = await bot({ says: true, quiet, unsaved: true });
    await stopped(a, () => a.interrupt(), undefined, true);
    expect(besidesTheEnd(await stopped(a, () => a.dispose(), undefined, true))).toEqual(['text-delta']);
    expect(starts()).toEqual([{ resume: null }, { resume: 'sess-new' }, { resume: null }]);
  }, 60_000);
});
