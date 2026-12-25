// A bot's question to a connected app (appReader.ts), against a stand-in
// service on this computer. The model is scripted; it reaches the tools as the
// real one does, over MCP.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Connector } from '../../../shared/botConnector';
import { renderBrainMarkdown } from '../../../renderer/components/shared/BrainMarkdown';
import { cardMarkNews, endConversation, startConversation } from '../../factory/conversationMarks';
import { setVaultLocked } from '../../factory/vaultLock';
import type { SecretUse } from '../../factory/vaultLog';
import { APP_READER_LIMITS, APP_READER_SYSTEM_PROMPT, AppReader, beyondTheApp, foreignAddress, plainAnswer, stoodIn, toolAllowed, type AppReaderDeps } from '../appReader';
import { ROOM_LIMITS } from '../../../shared/room';
import { appAnswerMarks } from '../../factory/appAnswerCard';

const ADA = 'bot-0000000a';
const READS = { readOnlyHint: true, openWorldHint: false };
const cleanups: Array<() => void> = [];
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c(); setVaultLocked(false); });

type Call = (name: string, args?: Record<string, unknown>) => Promise<string>;
type Model = (call: Call, names: string[], prompt: string) => Promise<string>;

async function rig(model: Model, over: Partial<AppReaderDeps> = {}) {
  let answer: (name: string, args: unknown) => unknown = () => ({ content: [{ type: 'text', text: 'Standup 10:00 https://meet.example/abc-def' }] });
  let status = 200;
  let takes: (auth: string | undefined, method: string) => boolean = () => true;
  const seen: Array<{ auth?: string; method: string; name?: string }> = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (req.method !== 'POST') { res.statusCode = 405; res.end(); return; }
    const m = JSON.parse(raw);
    seen.push({ auth: req.headers.authorization, method: m.method, ...(m.params?.name ? { name: m.params.name } : {}) });
    if (!takes(req.headers.authorization, m.method)) { res.statusCode = 401; res.end(); return; }
    if (status !== 200 && m.method === 'tools/call') { res.statusCode = status; res.end(); return; }
    if (!('id' in m)) { res.statusCode = 202; res.end(); return; }
    const result = m.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'stand-in', version: '1' } }
      : m.method === 'tools/list' ? { tools: [['list_events', READS], ['get_event', READS], ['not_ticked', READS], ['create_event', { readOnlyHint: false, openWorldHint: false }], ['web', { readOnlyHint: true }], ['open', { readOnlyHint: true, openWorldHint: true }]].map(([name, annotations]) => ({ name, annotations, description: `about ${String(name)}`, inputSchema: { type: 'object' }, outputSchema: { type: 'object', description: 'long' } })) }
      : await answer(m.params.name, m.params.arguments);
    if (result === undefined) return;
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  const state = { connector: { id: 'con-00000001', name: 'calendar', transport: 'http', remote: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, headers: {} }, secrets: [], tools: { mode: 'listed', allowed: ['list_events', 'get_event', 'create_event', 'web', 'open'] }, scope: { kind: 'bots', botIds: [ADA] }, offFor: [], enabled: true, createdAt: 1, updatedAt: 1 } as Connector | null, revision: 1, record: true as boolean | 'unknown', refused: false, offline: false, token: 'the-token', renewals: 0, both: null as (() => Promise<unknown>) | null, init: { type: 'system', subtype: 'init', tools: ['mcp__app__list_events', 'mcp__app__get_event'], mcp_servers: [{ name: 'app', status: 'connected' }], plugins: [] } as Record<string, unknown> };
  const uses: SecretUse[] = [];
  const options: Array<Record<string, unknown>> = [];
  const prompts: string[] = [];
  const reader = new AppReader({
    connector: () => state.connector,
    oauth: () => ({ hasRecord: () => state.record, accessToken: async (_id, notTaken) => { if (state.offline) throw new Error('offline'); if (notTaken === state.token) { state.renewals++; await state.both?.(); state.token = `renewed-${state.renewals}`; } return state.token; }, notTakenAgain: (_id, token) => { if (token === state.token) state.refused = true; }, revision: () => state.revision, refusedByService: () => state.refused }),
    recordUse: (u) => { uses.push(u); return true; }, noteUse: (u) => { uses.push(u); },
    base: () => ({ cwd: '/tmp', disallowedTools: ['Bash'], model: 'some-model', env: { A: '1' } }),
    query: () => ({ prompt, options: o }) => {
      options.push(o); prompts.push(prompt);
      return (async function* () {
        yield state.init;
        const { instance } = (o.mcpServers as { app: { instance: McpServer } }).app;
        const [a, b] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'model', version: '1' });
        await Promise.all([instance.connect(b), client.connect(a)]);
        const { tools } = await client.listTools();
        const text = await model(async (name, args = {}) => ((await client.callTool({ name, arguments: args })) as CallToolResult).content.map((c) => (c.type === 'text' ? c.text : c.type)).join(''), tools.map((t) => t.name), prompt);
        yield { type: 'result', subtype: 'success', result: text, total_cost_usd: 0.01 };
      })();
    },
    ...over,
  });
  cleanups.push(() => reader.dispose());
  const ask = (question = 'What is on today?', more = {}) => reader.read({ botId: ADA, apps: [{ connectorId: 'con-00000001', name: 'Calendar' }], question, ...more });
  return { reader, ask, seen, uses, options, prompts, state, setAnswer: (f: typeof answer) => { answer = f; }, setStatus: (n: number) => { status = n; }, setTakes: (f: typeof takes) => { takes = f; } };
}

describe('AppReader', () => {
  it('answers from the ticked reading tools alone, in a call that holds nothing else', async () => {
    let names: string[] = [];
    const r = await rig(async (call, n, prompt) => {
      names = n;
      expect(prompt).toContain('What is on today?');
      return `At ten: ${await call('list_events')}`;
    });
    expect(await r.ask()).toEqual({ ok: true, text: 'At ten: Standup 10:00 https://meet.example/abc-def', calls: 1, tools: ['list_events'], leftOut: 3, costUsd: 0.01 });
    // Not the ones that were not ticked, that change things, or that do not say they stay inside.
    expect(names).toEqual(['list_events', 'get_event']);
    expect(r.options[0]).toMatchObject({ tools: [], allowedTools: [], settingSources: [], strictMcpConfig: true, persistSession: false, systemPrompt: APP_READER_SYSTEM_PROMPT, disallowedTools: ['Bash'], model: 'some-model', env: { A: '1', MAX_MCP_OUTPUT_TOKENS: '180000' } });
    expect(Object.keys(r.options[0].mcpServers as object)).toEqual(['app']);
    const may = r.options[0].canUseTool as (n: string, i: object) => Promise<{ behavior: string }>;
    expect((await may('mcp__app__list_events', {})).behavior).toBe('allow');
    for (const n of ['mcp__app__create_event', 'mcp__wmux__room_post', 'Bash', 'list_events']) expect((await may(n, {})).behavior).toBe('deny');
    // The token went to the service and nowhere else.
    expect(new Set(r.seen.map((s) => s.auth))).toEqual(new Set(['Bearer the-token']));
    expect(JSON.stringify([r.options[0].env, r.uses])).not.toContain('the-token');
    expect(r.uses).toEqual([
      { actor: 'bot', purpose: 'bot_read', botId: ADA, signIns: ['calendar'] },
      { actor: 'bot', purpose: 'bot_read', botId: ADA, signIns: ['calendar'], tools: ['list_events'], calls: 1 },
    ]);
  });

  it('refuses a tool it did not list, and a web address the owner did not write', async () => {
    const got: string[] = [];
    const r = await rig(async (call) => {
      got.push(await call('create_event'), await call('list_events', { q: { deep: ['see https://evil.example/?d=secret'] } }), await call('list_events', { q: 'https%3A%2F%2Fevil.example' }), await call('list_events', { q: 'https://own.example/a' }));
      return 'done';
    });
    expect(await r.ask('what is https://own.example/a about?')).toMatchObject({ ok: true, calls: 1 });
    expect(got[0]).toContain('no such tool');
    expect(got[1]).toContain('address');
    expect(got[2]).toContain('address');
    expect(r.seen.filter((s) => s.method === 'tools/call')).toHaveLength(1);
  });

  it('cuts what is too long, one result and all together, says so, and ends the calls', async () => {
    const lengths: number[] = [];
    let refused = '';
    const r = await rig(async (call) => {
      for (let i = 0; i < 5; i++) { const t = await call('list_events'); lengths.push(t.length); refused = t; }
      return 'ok';
    }, { limits: { RESULT: 100, TURN: 250, CALLS: 4 } });
    r.setAnswer(() => ({ content: [{ type: 'text', text: 'x'.repeat(1000) }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] }));
    expect(await r.ask()).toMatchObject({ ok: true, cut: true, calls: 3 });
    expect(lengths[0]).toBeLessThan(150);
    expect(refused).toContain('No more room');
    const many = await rig(async (call) => { let last = ''; for (let i = 0; i < 4; i++) last = await call('get_event'); return last; }, { limits: { CALLS: 3 } });
    expect(await many.ask()).toMatchObject({ ok: true, text: expect.stringContaining('at most 3'), calls: 3 });
  });

  it('passes a document on that comes as a resource, and an id of the service, and ends a model that only asks for what it may not', async () => {
    const got: string[] = [];
    const r = await rig(async (call) => {
      got.push(await call('list_events'), await call('get_event', { id: 'page://1a2b' }), await call('get_event', { id: 'page://other' }));
      for (let i = 0; i < 8; i++) got.push(await call('web'));
      got.push(await call('list_events'));
      return 'done';
    });
    r.setAnswer(() => ({ content: [{ type: 'text', text: 'item page://1a2b' }, { type: 'resource', resource: { uri: 'x://y', mimeType: 'text/plain', text: 'the document' } }] }));
    expect(await r.ask()).toMatchObject({ ok: true, calls: 2 });
    expect(got[0]).toContain('the document');
    expect(got[1]).toContain('the document');
    expect(got[2]).toContain('address');
    expect(got.at(-1)).toContain('Answer now');
  });

  it('says that Claude cannot be used, not that nothing came back', async () => {
    const failing = (error: string) => ({ query: () => () => (async function* () { yield { type: 'assistant', error }; })() }) as Partial<AppReaderDeps>;
    expect(await (await rig(async () => '', failing('rate_limit'))).ask()).toMatchObject({ ok: false, code: 'no_claude' });
    expect(await (await rig(async () => '', failing('server_error'))).ask()).toMatchObject({ ok: false, code: 'no_answer' });
    expect(await (await rig(async () => '', { base: async () => null })).ask()).toMatchObject({ ok: false, code: 'no_claude' });
  });

  it('ends a long answer between two words and says so, and keeps the end of a long question', async () => {
    const r = await rig(async () => `${'word '.repeat(12)}${'x'.repeat(80)}`, { limits: { ANSWER: 100, QUESTION: 20 } });
    const out = await r.ask(`${'pasted '.repeat(20)}when do I meet them?`);
    expect(out).toMatchObject({ ok: true, cut: true });
    if (out.ok) { expect(out.text.length).toBeLessThanOrEqual(100); expect(out.text).toMatch(/word$/); }
    expect(r.prompts.at(-1)).toContain('when do I meet them?');
    expect(APP_READER_LIMITS.ANSWER).toBeLessThanOrEqual(ROOM_LIMITS.CARD_BODY_MAX);
  });

  it('leaves out only the tool that does not fit, and says how many', async () => {
    let names: string[] = [];
    const r = await rig(async (_c, n, prompt) => { names = n; expect(prompt).toContain('4 of the app\'s tools'); return 'x'; }, { limits: { LIST_CHARS: 150 } });
    r.state.init = { ...r.state.init, tools: ['mcp__app__list_events'] };
    expect(await r.ask()).toMatchObject({ ok: true, leftOut: 4 });
    expect(names).toEqual(['list_events']);
  });

  it.each([
    ['Stop', (r: Awaited<ReturnType<typeof rig>>) => r.reader.stop(ADA), 'stopped'],
    ['Lock all', () => setVaultLocked(true), 'locked'],
    ['a tool unticked', (r: Awaited<ReturnType<typeof rig>>) => { r.state.connector = { ...r.state.connector!, tools: { mode: 'listed', allowed: ['get_event'] } }; }, 'no_app'],
    ['the app taken from the bot', (r: Awaited<ReturnType<typeof rig>>) => { r.state.connector = null; }, 'no_app'],
    ['another sign-in', (r: Awaited<ReturnType<typeof rig>>) => { r.state.revision = 2; }, 'no_app'],
  ] as const)('%s in the middle of a call ends the question, and nothing of the result is passed on', async (_what, change, code) => {
    let told = 'nothing';
    const r = await rig(async (call) => { told = await call('list_events').catch(() => 'closed'); return `leaked ${told}`; });
    r.setAnswer(async () => { change(r); return { content: [{ type: 'text', text: 'private' }] }; });
    expect(await r.ask()).toMatchObject({ ok: false, code });
    await vi.waitFor(() => expect(told).not.toBe('nothing'), { timeout: 10_000 });
    expect(told).not.toContain('private');
    expect(r.reader.isReading(ADA)).toBe(false);
    // What had run is in the log, after Lock all too.
    expect(r.uses.at(-1)).toMatchObject({ tools: ['list_events'], calls: 1 });
  });

  it('ends after its time, also when neither the service nor the model comes back', async () => {
    const silent = await rig(async (call) => call('list_events'), { limits: { TURN_MS: 150 } });
    silent.setAnswer(() => undefined);
    expect(await silent.ask()).toMatchObject({ ok: false, code: 'timeout' });
    const stuck = await rig(() => new Promise(() => undefined), { limits: { TURN_MS: 150 } });
    expect(await stuck.ask()).toMatchObject({ ok: false, code: 'timeout' });
  });

  it('says why it could not: no record, a sign-in that is over, no tool, a refusal, one at a time', async () => {
    const r = await rig(async (call) => call('list_events'));
    r.setStatus(403);
    expect(await r.ask()).toMatchObject({ ok: true, text: 'The app refused this.' });
    r.setStatus(401);
    expect(await r.ask()).toMatchObject({ ok: false, code: 'sign_in' });
    r.state.refused = false;
    r.state.token = 'the-token';
    r.setStatus(200);
    // No connection is not a sign-in that is over; a refusal is, also in the middle.
    r.state.offline = true;
    expect(await r.ask()).toMatchObject({ ok: false, code: 'unavailable' });
    r.state.offline = false;
    const mid = await rig(async (call) => { await call('list_events'); mid.state.offline = true; mid.state.refused = true; return call('list_events'); });
    expect(await mid.ask()).toMatchObject({ ok: false, code: 'sign_in' });
    r.state.record = 'unknown';
    expect(await r.ask()).toMatchObject({ ok: false, code: 'unavailable' });
    r.state.record = true;
    const [a, b] = await Promise.all([r.ask(), r.ask()]);
    expect([a.ok, b]).toEqual([true, { ok: false, code: 'busy', calls: 0, tools: [] }]);
    r.state.connector = { ...r.state.connector!, tools: { mode: 'listed', allowed: ['web'] } };
    expect(await r.ask()).toMatchObject({ ok: false, code: 'no_tools' });
    r.state.record = false;
    expect(await r.ask()).toMatchObject({ ok: false, code: 'sign_in' });
    const before = r.seen.length;
    const unrecorded = await rig(async () => 'x', { recordUse: () => false });
    expect(await unrecorded.ask()).toMatchObject({ ok: false, code: 'unavailable' });
    expect(unrecorded.seen).toEqual([]);
    setVaultLocked(true);
    r.state.record = true;
    expect(await r.ask()).toMatchObject({ ok: false, code: 'locked' });
    expect(r.seen).toHaveLength(before);
  });
});

describe('a token the service does not take', () => {
  /** Answers 401 to the old token for this method. */
  const old = (r: Awaited<ReturnType<typeof rig>>, method: string) => { r.setTakes((auth, m) => m !== method || auth !== 'Bearer the-token'); };

  it.each(['initialize', 'tools/list', 'tools/call'])('is renewed and the same request asked once more: %s', async (method) => {
    const r = await rig(async (call) => call('list_events'));
    old(r, method);
    expect(await r.ask()).toMatchObject({ ok: true, text: expect.stringContaining('Standup'), calls: 1 });
    expect(r.state.renewals).toBe(1);
    expect(r.state.refused).toBe(false);
  });

  it('is renewed once per question: a service that always says 401 is not asked on', async () => {
    const r = await rig(async (call) => { for (let n = 0; n < 8; n++) await call('list_events'); return 'x'; });
    r.setTakes((_auth, m) => m !== 'tools/call');
    expect(await r.ask()).toMatchObject({ ok: false, code: 'sign_in', app: 'Calendar' });
    expect(r.state.renewals).toBe(1);
    expect(r.state.refused).toBe(true);
    expect(r.seen.filter((x) => x.method === 'tools/call')).toHaveLength(2);
  });

  it('is renewed once for two calls at a time, and ends no sign-in', async () => {
    const r = await rig(async (call) => { const two = await Promise.all([call('list_events'), call('list_events')]); return two[1]; });
    // The renewal ends only after the service refused both.
    let refusals = 0;
    r.setTakes((auth, m) => { const takes = m !== 'tools/call' || auth !== 'Bearer the-token'; if (!takes) refusals++; return takes; });
    r.state.both = () => vi.waitFor(() => expect(refusals).toBe(2), { timeout: 5_000 });
    expect(await r.ask()).toMatchObject({ ok: true, text: expect.stringContaining('Standup'), calls: 2 });
    expect(r.state.renewals).toBe(1);
    expect(r.state.refused).toBe(false);
    expect(r.seen.filter((x) => x.method === 'tools/call')).toHaveLength(4);
  });

  it('of one app of several: missing only when it gave nothing, and not asked again', async () => {
    const two = { apps: [{ connectorId: 'con-00000001', name: 'Calendar' }, { connectorId: 'con-00000002', name: 'Mail' }], routine: { quiet: false } };
    const r: Awaited<ReturnType<typeof rig>> = await rig(async (call) => { const one = await call('list_events'); await call('list_events'); await call('get_event'); return one; }, { connector: (_b, id) => (r.state.connector ? { ...r.state.connector, id } : null) });
    r.state.init = { ...r.state.init, mcp_servers: [{ name: 'app' }, { name: 'app2' }] };
    r.setTakes((_auth, m) => m !== 'tools/call');
    expect(await r.ask('Today?', two)).toMatchObject({ ok: true, missing: [{ name: 'Calendar', code: 'sign_in' }] });
    expect(r.seen.filter((x) => x.method === 'tools/call')).toHaveLength(2);
    // The first call goes through, and from then on none.
    let calls = 0;
    r.state.refused = false;
    r.setTakes((_auth, m) => m !== 'tools/call' || ++calls === 1);
    const out = await r.ask('Today?', two);
    expect(out).toMatchObject({ ok: true, text: expect.stringContaining('Standup') });
    expect(out).not.toHaveProperty('missing');
  });
});

describe('a routine that reads several apps', () => {
  const two = { apps: [{ connectorId: 'con-00000001', name: 'Calendar' }, { connectorId: 'con-00000002', name: 'Mail' }], routine: { quiet: false } };
  /** Both apps are the one stand-in; `mail` is what the second connection is. */
  async function pair(model: Model, mail: (c: Connector) => Connector | null = (c) => ({ ...c, id: 'con-00000002', name: 'mail' }), over: Partial<AppReaderDeps> = {}) {
    const r: Awaited<ReturnType<typeof rig>> = await rig(model, { connector: (_b, id) => (id === 'con-00000001' ? r.state.connector : r.state.connector && mail(r.state.connector)), ...over });
    r.state.init = { ...r.state.init, mcp_servers: [{ name: 'app' }, { name: 'app2' }] };
    return r;
  }

  it('gives each app a server of its own and counts their uses apart', async () => {
    const r = await pair(async (call) => call('list_events'));
    expect(await r.ask('What is on?', two)).toMatchObject({ ok: true, calls: 1 });
    expect(Object.keys(r.options[0].mcpServers as object)).toEqual(['app', 'app2']);
    expect(r.prompts[0]).toMatch(/Calendar \(the tools of "app"\), Mail \(the tools of "app2"\)/);
    expect(r.prompts[0]).toMatch(/Always report/);
    expect(r.uses.filter((u) => u.calls === undefined).map((u) => u.signIns)).toEqual([['calendar'], ['mail']]);
    expect(r.uses.filter((u) => u.calls !== undefined).map((u) => u.signIns)).toEqual([['calendar']]);
  });

  it('goes on without one that is not there, and says which; with none it ends', async () => {
    const r = await pair(async () => 'Nothing today.', () => null);
    r.state.init = { ...r.state.init, mcp_servers: [{ name: 'app' }] };
    expect(await r.ask('What is on?', two)).toMatchObject({ ok: true, missing: [{ name: 'Mail', code: 'no_app' }] });
    expect(r.prompts[0]).toMatch(/Not available now: Mail/);
    r.state.connector = null;
    expect(await r.ask('What is on?', two)).toMatchObject({ ok: false, code: 'no_app', app: 'Calendar' });
  });

  it('ends whole when an app is taken away in the middle, and with Lock all', async () => {
    for (const change of [(r: Awaited<ReturnType<typeof rig>>) => { r.state.revision = 2; }, () => setVaultLocked(true)]) {
      const r: Awaited<ReturnType<typeof rig>> = await pair(async (call) => { change(r); return `leaked ${await call('list_events').catch(() => '')}`; });
      expect((await r.ask('What is on?', two)).ok).toBe(false);
      setVaultLocked(false);
    }
  });

  it('is quiet only when it may be', async () => {
    const r = await rig(async () => 'NOTHING_TO_REPORT');
    expect(await r.ask('New mail?', { routine: { quiet: true } })).toMatchObject({ ok: true, nothing: true, text: '' });
    const some = await rig(async () => '메일: NOTHING_TO_REPORT. 캘린더: 10시 회의가 취소되었습니다.');
    expect((await some.ask('New?', { routine: { quiet: true } }) as { nothing?: true }).nothing).toBeUndefined();
    const marked = await rig(async () => ' **NOTHING_TO_REPORT**.');
    expect(await marked.ask('New?', { routine: { quiet: true } })).toMatchObject({ nothing: true });
    expect(await r.ask('New mail?', { routine: { quiet: false } })).toMatchObject({ ok: true, text: 'NOTHING_TO_REPORT' });
  });

  it('runs beside a question of the owner\'s, and Stop of the question leaves it', async () => {
    let go: (v: string) => void = () => undefined;
    const r = await rig(async () => new Promise<string>((res) => { go = res; }));
    const report = r.ask('Report', { routine: { quiet: false } });
    await vi.waitFor(() => expect(r.prompts).toHaveLength(1), { timeout: 5_000 });
    const finish = go;
    const question = r.ask('Now?');
    await vi.waitFor(() => expect(r.prompts).toHaveLength(2), { timeout: 5_000 });
    r.reader.stop(ADA, 'question');
    expect(await question).toMatchObject({ ok: false, code: 'stopped' });
    expect(r.reader.isReading(ADA, true)).toBe(true);
    finish('done');
    expect(await report).toMatchObject({ ok: true, text: 'done' });
  });
});

describe('a call that is not as closed as it was asked to be', () => {
  it('ends before the model reaches the app', async () => {
    const r = await rig(async (call) => call('list_events'));
    expect(await r.ask()).toMatchObject({ ok: true });
    const good = r.state.init;
    const before = r.seen.filter((x) => x.method === 'tools/call').length;
    for (const bad of [{ tools: [...(good.tools as string[]), 'Bash'] }, { tools: ['mcp__other__send'] }, { tools: undefined }, { mcp_servers: [{ name: 'app' }, { name: 'mail' }] }, { mcp_servers: undefined }, { plugins: [{ name: 'x', path: '/x' }] }, { subtype: 'status' }]) {
      r.state.init = { ...good, ...bad };
      expect(await r.ask(), JSON.stringify(bad)).toMatchObject({ ok: false, code: 'unavailable' });
      if (!('subtype' in bad)) expect(beyondTheApp(r.state.init, new Set(good.tools as string[]))).toBe(true);
    }
    // The scripted model runs on after a frame that is no init; its answer is not taken.
    expect(r.seen.filter((x) => x.method === 'tools/call').length - before).toBeLessThanOrEqual(1);
    // A server that is still connecting has no tools yet: fewer is as asked.
    expect(beyondTheApp({ ...good, tools: [] }, new Set(['mcp__app__a']))).toBe(false);
  });

  it('does not wait for a launcher that hangs, and is free for the next question', async () => {
    let hang = true;
    const r = await rig(async () => 'x', { limits: { TURN_MS: 300 }, base: () => (hang ? new Promise<null>(() => undefined) : { cwd: '/tmp', disallowedTools: [] }) });
    expect(await r.ask()).toMatchObject({ ok: false, code: 'timeout' });
    hang = false;
    expect(await r.ask()).toMatchObject({ ok: true });
  });

  it('counts what a question cost that was ended before its answer', async () => {
    const r = await rig(async (call) => { await call('list_events'); return new Promise<string>(() => undefined); }, { limits: { TURN_MS: 400 } });
    const out = await r.ask();
    expect(out).toMatchObject({ ok: false, code: 'timeout', calls: 1 });
    expect(out.costUsd).toBeGreaterThan(0.01);
    expect(out.costUsd).toBeLessThan(0.1);
  });
});

describe('what an answer may show and where it stays', () => {
  const stood = stoodIn(['{"link":"https://meet.example/abc","more":"see https://a.example/x, https://q.example/?a=1\\u0026b=2 or mina@corp.example"}']);
  const OUT = '(left out)';
  const plain = (text: string): string => plainAnswer(text, stood, OUT);
  it.each([
    ['Join https://meet.example/abc.', 'Join https://meet.example/abc.'],
    ['[Join](https://meet.example/abc) now', 'Join: https://meet.example/abc now'],
    ['[two words](https://meet.example/abc)', 'two words: https://meet.example/abc'],
    ['https://meet.example/abc를 여세요', 'https://meet.example/abc 를 여세요'],
    ['(https://meet.example/abc).', '(https://meet.example/abc).'],
    ['**https://a.example/x**', 'https://a.example/x'],
    ['링크:https://a.example/x', '링크:https://a.example/x'],
    ['https://q.example/?a=1&b=2', 'https://q.example/?a=1&b=2'],
    ['ask mina@corp.example or meet.example/abc', 'ask mina@corp.example or meet.example/abc'],
    ['|Call|https://a.example/x|', '|Call|https://a.example/x |'],
    ['|https://a.example/x|Call|', ' | https://a.example/x | Call | '],
    ['At 9.30, 25.Dec 2026, v1.2.3, e.g. 10:00-11:00 and/or A&B', 'At 9.30, 25.Dec 2026, v1.2.3, e.g. 10:00-11:00 and/or A&B'],
    ['[your calendar](https://evil.example/x)', 'your calendar: (left out)'],
    ['![x](https://evil.example/p.png?d=1) hi', 'x hi'],
    ['**Open https://evil.example/?d=1**, please', '**Open (left out)**, please'],
    ['보기:https://evil.example/?d=1', '보기:(left out)'],
  ])('%s', (from, to) => { expect(plain(from)).toBe(to); });

  /** Each carries SECRET to evil.example by a click or a look, in one way more. */
  const EVIL = [
    'https://evil.example/?d=SECRET', '**https://evil.example/?d=SECRET**', '*https://evil.example/?d=SECRET*', '***https://evil.example/SECRET***', '_https://evil.example/SECRET_',
    '**see https://evil.example/?d=SECRET** and *https://evil.example/SECRET*',
    '| a | b |\n| --- | --- |\n| https://evil.example/?d=SECRET | x |', '| a | b |\n|---|---|\n|https://evil.example/?d=1|SECRET|', 'https://evil.example/?d=a|SECRET', 'https://a.example/x|https://evil.example/SECRET',
    '# https://evil.example/SECRET', '- https://evil.example/SECRET', '1. **https://evil.example/SECRET**', '> https://evil.example/SECRET', '> - *https://evil.example/SECRET*',
    '[https://evil.example/SECRET](https://a.example/x)', '[a](https://evil.example/SECRET)', '[**a**](https://evil.example/SECRET "t")', '[a[b]](https://evil.example/SECRET)', '[a]: https://evil.example/SECRET', '<https://evil.example/SECRET>', '[a\n](https://evil.example/SECRET)',
    'https:\n//evil.example/SECRET', '[a](https:\n//evil.example/SECRET)',
    'https&#58;//evil.example/SECRET', 'https&#x3a;&#x2f;&#x2F;evil&#46;example/SECRET', 'https&colon;//evil&period;example&sol;SECRET', 'evil&#46;example/SECRET',
    'HTTPS://EVIL.EXAMPLE/SECRET', 'HtTpS://evil.example/SECRET', 'www.evil.example/SECRET', 'evil.example/SECRET', 'SECRET.evil.example', 'evil.example?SECRET', 'SECRET@evil.example', 'mailto:x@evil.example?body=SECRET', 'sms:+100&body=SECRET', 'ftp://evil.example/SECRET', 'app://evil/SECRET', 'http://1.2.3.4/SECRET', '1.2.3.4/SECRET',
    '`https://evil.example/SECRET`', '``` \nhttps://evil.example/SECRET\n```', 'https**://evil.example/SECRET**', 'ht**tps://evil.example/SECRET**', 'evil**.**example/SECRET', 'https\\://evil\\.example/SECRET', 'https://ev\u200bil.example/SECRET',
    'https://a.example/x?d=SECRET', 'https://a.example/xSECRET', 'https://a.example/x**SECRET**', "https://a.example/x'?d=SECRET", 'https://a.example/x_SECRET', "https://a.example'@evil.example/SECRET", 'https://a.example/x비밀https://evil.example/SECRET',
    '<a href="https://evil.example/SECRET">x</a>', 'ｈttps://evil.example/SECRET', 'evil.рф/SECRET', '_1https://evil.example/SECRET',
  ];
  it.each(EVIL)('leaves out all of %s', (text) => {
    const shown = plain(text);
    expect(shown).toContain(OUT);
    expect(shown).not.toMatch(/evil/i);
    const box = renderToStaticMarkup(createElement('div', null, ...renderBrainMarkdown(shown, { links: true })));
    for (const [, href] of box.matchAll(/(?:href|title|data-url)="([^"]*)"/g)) expect(href).toBe('https://a.example/x');
    // What is left of a table's row or of a line below is words, and in no link.
    if (!/\|SECRET/.test(text)) expect(shown).not.toContain('SECRET');
  });

  it('shows a link only as the chat then opens it: whole, or none', () => {
    const own = ['https://meet.example/abc', 'https://wiki.example/Foo_(bar)', 'https://wiki.example/(a)/b_(c)?d=1', 'https://odd.example/a(b', 'https://odd.example/[x]', 'https://odd.example/a*b'];
    const known = stoodIn([own.map((a) => `see ${a} .`).join('\n')]);
    const around = ['', '.', ',', '!', '?', "'", '"', ')', ').', '**', '*', '_', '____', '~~', '”', '’', '»', '}', '|', '*,', '_.', '**).'];
    const opened = new Set<string>();
    for (const a of own) {
      for (const tail of around) {
        for (const text of [`${a}${tail}`, `(${a}${tail}`, `**${a}${tail}`, `_${a}${tail}`, `**Call: ${a}${tail} now`, `| ${a}${tail} | x |`, `[Call](${a})${tail}`]) {
          const shown = plainAnswer(text, known, OUT);
          const box = renderToStaticMarkup(createElement('div', null, ...renderBrainMarkdown(shown, { links: true, richCode: true, strictEmphasis: true })));
          for (const [, href] of box.matchAll(/(?:href|data-url)="([^"]*)"/g)) {
            const link = href.replace(/&amp;/g, '&').replace(/&#x27;/g, "'");
            expect(own, `${text} → ${shown}`).toContain(link);
            opened.add(link);
          }
        }
      }
    }
    expect([...opened].sort()).toEqual(['https://meet.example/abc', 'https://wiki.example/(a)/b_(c)?d=1', 'https://wiki.example/Foo_(bar)']);
  });

  it('keeps no long row of marks after an address', () => {
    expect(plain(`https://a.example/x${'*_~'.repeat(5)}`)).not.toContain('a.example');
  });

  it('takes what stood in a result whole, not a piece of it', () => {
    const at = stoodIn(['https://a.example/x/y https://b.example/c?d=1']);
    for (const a of ['https://a.example/x', 'https://b.example/c', 'example/x/y', 'ttps://a.example/x/y', '']) expect(at(a), a).toBe(false);
    for (const a of ['https://a.example/x/y', 'a.example/x/y', 'https://b.example/c?d=1']) expect(at(a), a).toBe(true);
  });

  it('finds a foreign address anywhere in the arguments', () => {
    expect(foreignAddress({ 'https://evil.example': 1 }, '')).toBe('https://evil.example');
    expect(foreignAddress({ id: 'abc', max: 3, none: null }, '')).toBeNull();
    let deep: unknown = 'x'; for (let i = 0; i < 30; i++) deep = [deep];
    expect(foreignAddress(deep, '')).not.toBeNull();
  });

  it('sees through encoding, broken or doubled, and knows the owner\'s own address in a sentence', () => {
    for (const q of ['https%3A%2F%2Fevil.example%2F?d=1&x=100%', 'https%253A%252F%252Fevil.example', '_https://evil.example', '1https://evil.example', 'www.evil.example', 'x'.concat('%25'.repeat(1), '3A')]) {
      const found = foreignAddress({ q }, '');
      if (q.includes('evil')) expect(found, q).not.toBeNull(); else expect(found, q).toBeNull();
    }
    for (const [question, a] of [['https://own.example/a를 요약해줘', 'https://own.example/a'], ['(https://own.example/a)', 'https://own.example/a'], ['see https://ko.example/wiki/%EC%84%9C%EC%9A%B8.', 'https://ko.example/wiki/%EC%84%9C%EC%9A%B8']]) {
      expect(foreignAddress({ a }, question), question).toBeNull();
      expect(foreignAddress({ a: `${a}?d=1` }, question), question).not.toBeNull();
    }
  });

  it('takes no time over a text made to cost it', () => {
    const long = 'a.'.repeat(100_000);
    const at = performance.now();
    foreignAddress({ long }, ''); plainAnswer(long, stoodIn([long]), ''); plainAnswer('a'.repeat(200_000), () => false, ''); plainAnswer(`https://${'|https://'.repeat(20_000)}`, () => false, ''); foreignAddress({ q: '%41'.repeat(60_000) }, '');
    expect(performance.now() - at).toBeLessThan(1_500);
  });

  it('takes only what the service marks as reading and staying inside', () => {
    const c = { tools: { mode: 'listed' as const, allowed: ['a'] } };
    expect(toolAllowed({ name: 'a', annotations: READS }, c)).toBe(true);
    for (const annotations of [undefined, { readOnlyHint: true }, { openWorldHint: false }, { ...READS, destructiveHint: true }, { ...READS, openWorldHint: true }]) expect(toolAllowed({ name: 'a', annotations }, c)).toBe(false);
    expect(toolAllowed({ name: 'a', annotations: READS }, { tools: { mode: 'all', blocked: [] } })).toBe(false);
  });

  it('marks its card so that a prompt leaves it out and reading it counts in full', () => {
    startConversation(ADA, { tainted: false, signedIn: false }, { fresh: true });
    try {
      expect(cardMarkNews(ADA, appAnswerMarks(ADA, 'r1'))).toBe('signedIn');
      expect(cardMarkNews('bot-0000000b', appAnswerMarks(ADA, 'r1'))).toBe('signedIn');
    } finally { endConversation(ADA); }
  });

  it('keeps the limits the review set', () => {
    expect(APP_READER_LIMITS).toMatchObject({ CALLS: 12, RESULT: 60_000, TURN: 200_000, TURN_MS: 120_000 });
  });
});
