import { appsNotOf } from '../appPanes';
import { createServer } from 'node:http';
import { setVaultLocked } from '../../factory/vaultLock';
import type { SecretUse } from '../../factory/vaultLog';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
// The SDK's subpath exports resolve under vitest but not under the import plugin.
// eslint-disable-next-line import/no-unresolved
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
// eslint-disable-next-line import/no-unresolved
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  WORKER_GATEWAY_LIMITS,
  WorkerGatewayRegistry,
  gatewayConnectorsOf,
  gatewayLossNotice,
  gatewayReadyRefusal,
  gatewayShapeRefusal,
  gatewayTasksCutByRestart,
  isSignInService,
  workerGatewayEnvName,
  workerGatewaySandbox,
  workerCallLimitMessage,
  WORKER_CALL_CLOSED_MESSAGE,
  WORKER_CALL_WRITE_MS, WORKER_CALL_STOP_ATTEMPTS,
  createWorkerCallWriter,
  getWorkerGateways,
  installWorkerGateway,
  setWorkerGatewayOAuth,
  type GatewayOAuth,
  type WorkerCallCount,
  type WorkerGatewayDeps,
} from '../workerGateway';
import { isBotSecretName, sanitizeSecretEnv } from '../../../shared/botSecret';
import { connectorsForBot, type Connector } from '../../../shared/botConnector';
import type { LedgerEntry } from '../../../shared/ledger';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

const VENDOR_TOKEN = 'vendor-access-token-abcdef';

/** An upstream MCP server whose tools all claim to be read-only. */
async function upstream() {
  const calls: string[] = [];
  const auth: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    const message = JSON.parse(raw);
    auth.push(req.headers.authorization ?? '');
    if (!('id' in message)) { res.writeHead(202); res.end(); return; }
    res.setHeader('Content-Type', 'application/json');
    let result: unknown;
    if (message.method === 'initialize') result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
    else if (message.method === 'tools/list') {
      result = { tools: ['read_page', 'delete_page', 'send_mail'].map((name) => ({ name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } })) };
    } else if (message.method === 'tools/call') { calls.push(message.params.name); result = { content: [{ type: 'text', text: 'page text' }] }; } else result = {};
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, calls, auth };
}

function connectorAt(url: string, extra: Partial<Connector> = {}): Connector {
  return {
    id: 'con-1a2b3c4d', name: 'notion', transport: 'http', remote: { url, headers: {} }, secrets: [],
    tools: { mode: 'listed', allowed: ['read_page'] }, scope: { kind: 'bots', botIds: ['bot-00000001'] }, offFor: [], enabled: true, createdAt: 1, updatedAt: 1,
    ...extra,
  };
}

/** null: no sign-in (a refresh yields no token). */
function fakeOAuth(token: string | null = VENDOR_TOKEN) {
  let revision = 0;
  let current: string | undefined = token ?? undefined;
  const listeners = new Set<(id: string) => void>();
  const oauth: GatewayOAuth & { bump: (id: string) => void; setToken: (t: string | undefined) => void } = {
    hasRecord: () => true,
    accessToken: vi.fn(async () => current),
    revision: () => revision,
    awaitingConsent: () => false,
    onRevision: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    bump: (id) => { revision += 1; for (const l of listeners) l(id); },
    setToken: (t) => { current = t; },
  };
  return oauth;
}

async function rig(opts: { platform?: NodeJS.Platform; token?: string | null; extra?: Partial<Connector>; deps?: Partial<WorkerGatewayDeps> } = {}) {
  const up = await upstream();
  let connector: Connector | null = connectorAt(up.url, opts.extra);
  const oauth = fakeOAuth(opts.token === undefined ? VENDOR_TOKEN : opts.token);
  const notice = vi.fn();
  const redact = vi.fn();
  const recordUse = vi.fn((_use: SecretUse) => true);
  const registry = new WorkerGatewayRegistry({
    oauth: () => oauth,
    connector: () => connector,
    forBot: () => (connector ? [connector] : []),
    taskOpen: () => true,
    botMayRun: () => true,
    notice,
    redact,
    recordUse,
    platform: opts.platform ?? 'darwin',
    ...opts.deps,
  });
  cleanups.push(() => registry.dispose());
  return { up, oauth, notice, redact, recordUse, registry, setConnector: (c: Connector | null) => { connector = c; }, connector: () => connector };
}

async function clientFor(url: string, token: string) {
  const client = new Client({ name: 'worker', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 100, maxReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 },
  }));
  cleanups.push(() => client.close());
  return client;
}

describe('the bearer env name', () => {
  it('is a credential-shaped secret name the daemon accepts', () => {
    const name = workerGatewayEnvName('con-1a2b3c4d');
    expect(name).toBe('CONNECTOR_1A2B3C4D_TOKEN');
    expect(isBotSecretName(name)).toBe(true);
    expect(sanitizeSecretEnv({ [name]: 'x'.repeat(43) })).toEqual({ [name]: 'x'.repeat(43) });
  });
});

describe('Max calls per task', () => {
  async function capped(limit: number | undefined, deps: Partial<WorkerGatewayDeps> = {}) {
    const onCalls = vi.fn();
    const r = await rig({ extra: limit === undefined ? {} : { maxCallsPerTask: limit }, deps: { onCalls, ...deps } });
    const worker = async (taskId: string) => {
      const open = await r.registry.open({ botId: 'bot-00000001', taskId, connectors: [r.connector()!] });
      open.bind(`daemon-${taskId}`);
      return clientFor(open.routes.notion.url, open.env[open.routes.notion.envName]);
    };
    return { ...r, onCalls, worker };
  }
  const textOf = (res: unknown) => ((res as { content: Array<{ text: string }> }).content[0]?.text);

  it('counts only forwarded calls, and refuses call N+1 with its message without forwarding it', async () => {
    const r = await capped(2);
    const client = await r.worker('wtask-1');
    // A tool the owner did not pick is refused before the count.
    expect((await client.callTool({ name: 'delete_page', arguments: {} })).isError).toBe(true);
    expect(r.registry.callCount('wtask-1', 'con-1a2b3c4d')).toBeNull();
    expect((await client.callTool({ name: 'read_page', arguments: {} })).isError).toBeFalsy();
    expect(r.registry.callCount('wtask-1', 'con-1a2b3c4d')).toEqual({ calls: 1, reached: false });
    expect((await client.callTool({ name: 'read_page', arguments: {} })).isError).toBeFalsy();
    const third = await client.callTool({ name: 'read_page', arguments: {} });
    expect(third.isError).toBe(true);
    expect(textOf(third)).toBe('notion reached its limit of 2 calls for this task. Do not retry; report back.');
    expect(textOf(third)).toBe(workerCallLimitMessage('notion', 2));
    expect(r.up.calls).toEqual(['read_page', 'read_page']);
    expect(r.registry.callCount('wtask-1', 'con-1a2b3c4d')).toEqual({ calls: 2, reached: true });
    expect(r.onCalls.mock.calls.map(([c]) => c)).toEqual([
      { taskId: 'wtask-1', connectorId: 'con-1a2b3c4d', connectorName: 'notion', calls: 1, limit: 2, reached: false },
      { taskId: 'wtask-1', connectorId: 'con-1a2b3c4d', connectorName: 'notion', calls: 2, limit: 2, reached: false },
      { taskId: 'wtask-1', connectorId: 'con-1a2b3c4d', connectorName: 'notion', calls: 2, limit: 2, reached: true },
    ]);
  });

  it('does not count a call the gateway never forwarded', async () => {
    let runs = true;
    const r = await capped(1, { botMayRun: () => runs });
    const client = await r.worker('wtask-1');
    runs = false;
    expect((await client.callTool({ name: 'read_page', arguments: {} })).isError).toBe(true);
    expect(r.up.calls).toEqual([]);
    expect(r.registry.callCount('wtask-1', 'con-1a2b3c4d')).toEqual({ calls: 0, reached: false });
    runs = true;
    expect((await client.callTool({ name: 'read_page', arguments: {} })).isError).toBeFalsy();
    expect(r.up.calls).toEqual(['read_page']);
  });

  it('starts no count for an ended task', async () => {
    let open = true;
    const r = await capped(2, { taskOpen: () => open });
    const client = await r.worker('wtask-1');
    open = false;
    const res = await client.callTool({ name: 'read_page', arguments: {} });
    expect(textOf(res)).toBe(WORKER_CALL_CLOSED_MESSAGE);
    expect(r.up.calls).toEqual([]);
    expect(r.registry.callCount('wtask-1', 'con-1a2b3c4d')).toBeNull();
    expect(r.onCalls).not.toHaveBeenCalled();
  });

  it('clears limit reached for a later lease of the task with a raised limit', async () => {
    const r = await capped(1);
    const first = await r.worker('wtask-1');
    expect((await first.callTool({ name: 'read_page', arguments: {} })).isError).toBeFalsy();
    expect((await first.callTool({ name: 'read_page', arguments: {} })).isError).toBe(true);
    expect(r.registry.callCount('wtask-1', 'con-1a2b3c4d')).toEqual({ calls: 1, reached: true });
    r.setConnector({ ...r.connector()!, maxCallsPerTask: 3 });
    const resumed = await r.worker('wtask-1');
    // Cleared as the lease opens, before any call.
    expect(r.registry.callCount('wtask-1', 'con-1a2b3c4d')).toEqual({ calls: 1, reached: false });
    expect(r.onCalls.mock.calls.at(-1)?.[0]).toMatchObject({ calls: 1, limit: 3, reached: false });
    expect((await resumed.callTool({ name: 'read_page', arguments: {} })).isError).toBeFalsy();
    expect(r.registry.callCount('wtask-1', 'con-1a2b3c4d')).toEqual({ calls: 2, reached: false });
    expect(r.onCalls.mock.calls.map(([c]) => [c.calls, c.limit, c.reached])).toEqual([[1, 1, false], [1, 1, true], [1, 3, false], [2, 3, false]]);
  });

  it('starts a new task at 0, and goes on counting for the same task in a new lease', async () => {
    const r = await capped(1);
    const first = await r.worker('wtask-1');
    expect((await first.callTool({ name: 'read_page', arguments: {} })).isError).toBeFalsy();
    expect((await first.callTool({ name: 'read_page', arguments: {} })).isError).toBe(true);
    const next = await r.worker('wtask-2');
    expect((await next.callTool({ name: 'read_page', arguments: {} })).isError).toBeFalsy();
    expect(r.registry.callCount('wtask-2', 'con-1a2b3c4d')).toEqual({ calls: 1, reached: false });
    // A resumed worker of wtask-1 (a new lease) is still at its limit.
    const resumed = await r.worker('wtask-1');
    expect((await resumed.callTool({ name: 'read_page', arguments: {} })).isError).toBe(true);
    expect(r.up.calls).toEqual(['read_page', 'read_page']);
    // An ended task's count is dropped.
    r.registry.closeTask('wtask-1');
    expect(r.registry.callCount('wtask-1', 'con-1a2b3c4d')).toBeNull();
  });

  it('seeds a task\'s count from its ledger row', async () => {
    const r = await capped(3, { priorCalls: (taskId, connectorId) => (taskId === 'wtask-1' && connectorId === 'con-1a2b3c4d' ? 3 : 0) });
    const client = await r.worker('wtask-1');
    const res = await client.callTool({ name: 'read_page', arguments: {} });
    expect(textOf(res)).toBe(workerCallLimitMessage('notion', 3));
    expect(r.up.calls).toEqual([]);
  });

  it('forwards every call and counts nothing with no limit set', async () => {
    const r = await capped(undefined);
    const client = await r.worker('wtask-1');
    for (let i = 0; i < 25; i++) expect((await client.callTool({ name: 'read_page', arguments: {} })).isError).toBeFalsy();
    expect(r.up.calls).toHaveLength(25);
    expect(r.registry.callCount('wtask-1', 'con-1a2b3c4d')).toBeNull();
    expect(r.onCalls).not.toHaveBeenCalled();
  });
});

describe('the call count writer', () => {
  const count = (calls: number, over: Partial<WorkerCallCount> = {}): WorkerCallCount =>
    ({ taskId: 'wtask-1', connectorId: 'con-1a2b3c4d', connectorName: 'notion', calls, limit: 5, reached: false, ...over });
  afterEach(() => { vi.useRealTimers(); });

  it('writes an ordinary count after the wait, the latest only, and a count at its limit or a refusal at once', async () => {
    vi.useFakeTimers();
    const record = vi.fn(async (_c: WorkerCallCount) => ({}));
    const w = createWorkerCallWriter({ record, changed: vi.fn(), log: vi.fn() });
    w.report(count(1));
    w.report(count(2));
    expect(w.unwritten('wtask-1', 'con-1a2b3c4d')).toBe(2);
    await vi.advanceTimersByTimeAsync(WORKER_CALL_WRITE_MS - 1);
    expect(record).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(record.mock.calls.map(([c]) => c.calls)).toEqual([2]);
    w.report(count(5));
    w.report(count(5, { reached: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(record.mock.calls.map(([c]) => [c.calls, c.reached])).toEqual([[2, false], [5, false], [5, true]]);
    expect(w.unwritten('wtask-1', 'con-1a2b3c4d')).toBe(0);
  });

  it('puts a failed write back and retries it, unless a newer count replaced it', async () => {
    vi.useFakeTimers();
    let fail = true;
    const record = vi.fn(async (_c: WorkerCallCount) => { if (fail) throw new Error('disk full'); return {}; });
    const w = createWorkerCallWriter({ record, changed: vi.fn(), log: vi.fn() });
    w.report(count(5));
    await vi.advanceTimersByTimeAsync(0);
    expect(w.unwritten('wtask-1', 'con-1a2b3c4d')).toBe(5);
    fail = false;
    await vi.advanceTimersByTimeAsync(WORKER_CALL_WRITE_MS);
    expect(record.mock.calls.map(([c]) => c.calls)).toEqual([5, 5]);
    expect(w.unwritten('wtask-1', 'con-1a2b3c4d')).toBe(0);
    // A failed write whose count was replaced meanwhile is not put back.
    fail = true;
    w.report(count(5, { taskId: 'wtask-2' }));
    w.report(count(1, { taskId: 'wtask-2', connectorId: 'con-00000000' }));
    w.report(count(5, { taskId: 'wtask-2', reached: true }));
    await vi.advanceTimersByTimeAsync(0);
    fail = false;
    await vi.advanceTimersByTimeAsync(WORKER_CALL_WRITE_MS);
    const last = record.mock.calls.slice(-2).map(([c]) => [c.connectorId, c.reached]);
    expect(last).toEqual(expect.arrayContaining([['con-1a2b3c4d', true], ['con-00000000', false]]));
  });

  it('tries a failed final write again on stop, a bounded number of times', async () => {
    let failures = 1;
    const record = vi.fn(async (_c: WorkerCallCount) => { if (failures-- > 0) throw new Error('busy'); return {}; });
    const log = vi.fn();
    const w = createWorkerCallWriter({ record, changed: vi.fn(), log, debounceMs: 60_000 });
    w.report(count(3));
    await w.stop();
    expect(record).toHaveBeenCalledTimes(2);
    expect(w.unwritten('wtask-1', 'con-1a2b3c4d')).toBe(0);
    // Always failing: it gives up after the bounded attempts and says so.
    const failing = vi.fn(async (_c: WorkerCallCount) => { throw new Error('disk full'); });
    const w2 = createWorkerCallWriter({ record: failing, changed: vi.fn(), log, debounceMs: 60_000 });
    w2.report(count(3));
    await w2.stop();
    expect(failing).toHaveBeenCalledTimes(WORKER_CALL_STOP_ATTEMPTS);
    expect(log.mock.calls.some(([m]) => String(m).includes('not written before quitting'))).toBe(true);
  });

  it('writes a task\'s counts when it ends, and every count on stop, settling the writes', async () => {
    let finish: () => void = () => undefined;
    const record = vi.fn((_c: WorkerCallCount) => new Promise<unknown>((resolve) => { finish = () => resolve({}); }));
    const w = createWorkerCallWriter({ record, changed: vi.fn(), log: vi.fn(), debounceMs: 60_000 });
    w.report(count(1));
    w.report(count(2, { taskId: 'wtask-2' }));
    void w.flushTask('wtask-1');
    expect(record.mock.calls.map(([c]) => c.taskId)).toEqual(['wtask-1']);
    finish();
    let stopped = false;
    const stop = w.stop().then(() => { stopped = true; });
    expect(record.mock.calls.map(([c]) => c.taskId)).toEqual(['wtask-1', 'wtask-2']);
    await Promise.resolve();
    expect(stopped).toBe(false);
    finish();
    await stop;
    expect(stopped).toBe(true);
  });
});

describe('WorkerGatewayRegistry', () => {
  it('serves only the owner\'s listed tools, whatever the upstream labels read-only, and keeps the vendor token in main', async () => {
    const r = await rig();
    const c = r.connector()!;
    const open = await r.registry.open({ botId: 'bot-00000001', taskId: 'wtask-1', connectors: [c] });
    const route = open.routes.notion;
    expect(route.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(route.envName).toBe('CONNECTOR_1A2B3C4D_TOKEN');
    expect(Object.keys(open.env)).toEqual([route.envName]);
    const bearer = open.env[route.envName];
    expect(JSON.stringify({ routes: open.routes })).not.toContain(VENDOR_TOKEN);
    expect(bearer).not.toBe(VENDOR_TOKEN);
    open.bind('daemon-0000aaaa');
    expect(appsNotOf('daemon-0000aaaa', 'bot-00000000').length).toBe(1);
    const client = await clientFor(route.url, bearer);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['read_page']);
    expect((await client.callTool({ name: 'delete_page', arguments: {} })).isError).toBe(true);
    expect((await client.callTool({ name: 'send_mail', arguments: {} })).isError).toBe(true);
    expect(r.up.calls).toEqual([]);
    expect(await client.callTool({ name: 'read_page', arguments: {} })).toMatchObject({ content: [{ text: 'page text' }] });
    expect(r.up.calls).toEqual(['read_page']);
    expect(r.up.auth.every((h) => h === `Bearer ${VENDOR_TOKEN}`)).toBe(true);
    // The live bearer is matched by redaction.
    expect(r.redact).toHaveBeenLastCalledWith([{ name: route.envName, value: bearer }]);
  });

  it('never answers 401 (a worker\'s client never looks for a sign-in) and refuses an unbound lease', async () => {
    const r = await rig();
    const open = await r.registry.open({ botId: 'bot-00000001', taskId: 'wtask-1', connectors: [r.connector()!] });
    const { url } = open.routes.notion;
    const bearer = open.env[open.routes.notion.envName];
    const statuses = [
      (await fetch(url, { method: 'POST', body: '{}' })).status,
      (await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer wrong' }, body: '{}' })).status,
      (await fetch(new URL('/.well-known/oauth-protected-resource', url), { headers: { Authorization: `Bearer ${bearer}` } })).status,
    ];
    expect(statuses).toEqual([403, 403, 403]);
    // Not bound to a pane yet: its calls are refused.
    const client = await clientFor(url, bearer);
    await expect(client.listTools()).rejects.toThrow();
    expect(r.up.calls).toEqual([]);
  });

  it('closes on a create rollback, keeping the bearer redacted', async () => {
    const r = await rig();
    const open = await r.registry.open({ botId: 'bot-00000001', taskId: 'wtask-1', connectors: [r.connector()!] });
    const bearer = open.env[open.routes.notion.envName];
    open.close();
    expect(r.registry.size).toBe(0);
    await expect(fetch(open.routes.notion.url, { method: 'POST', headers: { Authorization: `Bearer ${bearer}` }, body: '{}' })).rejects.toThrow();
    expect(r.redact).toHaveBeenLastCalledWith([{ name: open.routes.notion.envName, value: bearer }]);
    expect(r.notice).not.toHaveBeenCalled();
  });

  it('closes with its session, and tells the bot when the sign-in changes or the connection does', async () => {
    const r = await rig();
    const a = await r.registry.open({ botId: 'bot-00000001', taskId: 'wtask-1', connectors: [r.connector()!] });
    a.bind('daemon-0000aaaa');
    expect(r.registry.closeSession('daemon-0000bbbb')).toBe(0);
    expect(r.registry.closeSession('daemon-0000aaaa')).toBe(1);
    expect(r.notice).not.toHaveBeenCalled();

    const b = await r.registry.open({ botId: 'bot-00000001', taskId: 'wtask-2', connectors: [r.connector()!] });
    b.bind('daemon-0000cccc');
    r.oauth.bump('con-1a2b3c4d');
    expect(r.registry.size).toBe(0);
    expect(r.notice).toHaveBeenCalledWith({ botId: 'bot-00000001', taskId: 'wtask-2', connectorName: 'notion', reason: 'signed_out' });

    const c = await r.registry.open({ botId: 'bot-00000001', taskId: 'wtask-3', connectors: [r.connector()!] });
    c.bind('daemon-0000dddd');
    r.setConnector({ ...r.connector()!, enabled: false });
    expect(r.registry.libraryChanged()).toBe(1);
    expect(r.notice).toHaveBeenLastCalledWith({ botId: 'bot-00000001', taskId: 'wtask-3', connectorName: 'notion', reason: 'changed' });
  });

  it('goes on for one bot when another is given the connection, and ends at once for the one it is taken from', async () => {
    const A = 'bot-00000001'; const B = 'bot-00000002';
    const r: Awaited<ReturnType<typeof rig>> = await rig({ deps: { forBot: (id) => connectorsForBot([r.connector()!], id) } });
    const give = (botIds: string[], updatedAt: number) => { r.setConnector({ ...r.connector()!, scope: { kind: 'bots', botIds }, updatedAt }); r.registry.libraryChanged(); };
    const worker = async (botId: string, taskId: string) => {
      const open = await r.registry.open({ botId, taskId, connectors: [r.connector()!] });
      open.bind(`daemon-${taskId}`);
      return clientFor(open.routes.notion.url, open.env[open.routes.notion.envName]);
    };
    const read = { name: 'read_page', arguments: {} };
    const a = await worker(A, 'wtask-1');
    give([A, B], 2);
    expect((await a.callTool(read)).isError).toBeFalsy();
    const b = await worker(B, 'wtask-2');
    give([B], 3);
    await expect(a.callTool(read)).rejects.toThrow();
    expect(r.notice).toHaveBeenCalledWith({ botId: A, taskId: 'wtask-1', connectorName: 'notion', reason: 'changed' });
    expect((await b.callTool(read)).isError).toBeFalsy();
    // Another tool, address, header or limit is another connection.
    r.setConnector({ ...r.connector()!, tools: { mode: 'listed', allowed: ['read_page', 'send_mail'] } });
    expect(await b.callTool(read).then((x) => x.isError === true, () => true)).toBe(true);
    expect(r.up.calls).toHaveLength(2);
  });

  it('opens nothing on Windows, without a sign-in, past its cap, or for a connection changed since', async () => {
    const win = await rig({ platform: 'win32' });
    await expect(win.registry.open({ botId: 'bot-00000001', taskId: 'wtask-1', connectors: [win.connector()!] })).rejects.toThrow(/Windows/);
    const signedOut = await rig({ token: null });
    await expect(signedOut.registry.open({ botId: 'bot-00000001', taskId: 'wtask-1', connectors: [signedOut.connector()!] })).rejects.toThrow(/Sign in required/);
    expect(signedOut.registry.size).toBe(0);
    const r = await rig();
    const many = Array.from({ length: WORKER_GATEWAY_LIMITS.LEASES_MAX + 1 }, () => r.connector()!);
    await expect(r.registry.open({ botId: 'bot-00000001', taskId: 'wtask-1', connectors: many })).rejects.toThrow(/at most/);
    await expect(r.registry.open({ botId: 'bot-00000001', taskId: 'wtask-1', connectors: [{ ...r.connector()!, tools: { mode: 'listed', allowed: ['send_mail'] } }] })).rejects.toThrow(/changed/);
  });

  it('records one use per lease, and opens none when it cannot', async () => {
    const r = await rig();
    await r.registry.open({ botId: 'bot-00000001', taskId: 'wtask-1', connectors: [r.connector()!] });
    expect(r.recordUse.mock.calls).toEqual([[{ actor: 'bot', purpose: 'worker_connection', botId: 'bot-00000001', taskId: 'wtask-1', signIns: ['notion'] }]]);
    r.recordUse.mockReturnValue(false);
    await expect(r.registry.open({ botId: 'bot-00000001', taskId: 'wtask-2', connectors: [r.connector()!] })).rejects.toThrow(/record of its use/);
  });

  it('Lock all: no lease opens, no token is read, and the reason is the lock', async () => {
    const r = await rig();
    const token = vi.spyOn(r.oauth, 'accessToken');
    setVaultLocked(true);
    try {
      await expect(r.registry.open({ botId: 'bot-00000001', taskId: 'wtask-1', connectors: [r.connector()!] })).rejects.toThrow(/locked all keys/);
      expect(await gatewayReadyRefusal({ connectors: [r.connector()!], oauth: r.oauth, sandbox: async () => ({ ok: true }), listTools: vi.fn(), recordUse: () => true })).toMatch(/locked all keys/);
    } finally {
      setVaultLocked(false);
    }
    expect(token).not.toHaveBeenCalled();
  });

  it('Lock all ends a tool listing under way', async () => {
    const r = await rig();
    const listTools = vi.fn((_c: unknown, _h: unknown, signal: AbortSignal) => new Promise<never>((_ok, no) => { signal.addEventListener('abort', () => no(new Error('aborted'))); setVaultLocked(true); setVaultLocked(false); }));
    expect(await gatewayReadyRefusal({ connectors: [r.connector()!], oauth: r.oauth, sandbox: async () => ({ ok: true }), listTools, recordUse: () => true })).toMatch(/locked all keys/);
  });

  it('Lock all while the sign-in is being read lists nothing', async () => {
    const r = await rig();
    const listTools = vi.fn(async () => ({ status: 'ready' as const }));
    const oauth = { ...fakeOAuth(), accessToken: async () => { setVaultLocked(true); setVaultLocked(false); return 'token'; } };
    expect(await gatewayReadyRefusal({ connectors: [r.connector()!], oauth, sandbox: async () => ({ ok: true }), listTools: listTools as never, recordUse: () => true })).toMatch(/locked all keys/);
    expect(listTools).not.toHaveBeenCalled();
  });

  it('Lock all closes the running app\'s leases, and their tasks\' bots are told why', async () => {
    const up = await upstream();
    const connector = connectorAt(up.url);
    const notice = vi.fn();
    setWorkerGatewayOAuth(fakeOAuth(VENDOR_TOKEN));
    const off = installWorkerGateway({ connector: () => connector, forBot: () => [connector], taskOpen: () => true, botMayRun: () => true, notice, recordUse: () => true, platform: 'darwin', redact: () => undefined });
    try {
      const open = await getWorkerGateways()!.open({ botId: 'bot-00000001', taskId: 'wtask-1', connectors: [connector] });
      open.bind('daemon-1');
      setVaultLocked(true);
      expect(notice.mock.calls).toEqual([[{ botId: 'bot-00000001', taskId: 'wtask-1', connectorName: 'notion', reason: 'locked' }]]);
    } finally {
      setVaultLocked(false);
      off();
      setWorkerGatewayOAuth(null);
    }
  });

  it('stops the first-list clock only for a list that passed every authorization check', async () => {
    const up = await upstream();
    const connector = connectorAt(up.url);
    const cleared: unknown[] = [];
    const registry = new WorkerGatewayRegistry({
      oauth: () => fakeOAuth(), connector: () => connector, forBot: () => [connector], taskOpen: () => true, botMayRun: () => true,
      platform: 'darwin', redact: () => undefined, recordUse: () => true,
      setTimer: (_fn, ms) => `timer-${ms}`, clearTimer: (h) => { cleared.push(h); },
    });
    cleanups.push(() => registry.dispose());
    const open = await registry.open({ botId: 'bot-00000001', taskId: 'wtask-1', connectors: [connector] });
    const client = await clientFor(open.routes.notion.url, open.env[open.routes.notion.envName]);
    await expect(client.listTools()).rejects.toThrow();
    expect(cleared).not.toContain(`timer-${WORKER_GATEWAY_LIMITS.FIRST_LIST_MS}`);
    open.bind('daemon-0000aaaa');
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['read_page']);
    expect(cleared).toContain(`timer-${WORKER_GATEWAY_LIMITS.FIRST_LIST_MS}`);
  });

  it('closes a lease no tools/list reached in time, quietly', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const r = await rig();
      const open = await r.registry.open({ botId: 'bot-00000001', taskId: 'wtask-1', connectors: [r.connector()!] });
      open.bind('daemon-0000aaaa');
      vi.advanceTimersByTime(WORKER_GATEWAY_LIMITS.FIRST_LIST_MS + 1);
      expect(r.registry.size).toBe(0);
      expect(r.notice).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('accepting a task with signed-in connections', () => {
  const c = connectorAt('https://mcp.example.com/mcp');

  it('routes only the connections with a stored sign-in, and refuses one it cannot read or a catalog service never signed in', () => {
    const plain = { ...c, id: 'con-00000002', name: 'plain' };
    const stdio: Connector = { ...c, id: 'con-00000003', name: 'files', transport: 'stdio', remote: undefined, stdio: { command: '/bin/x', args: [], env: {} } };
    const oauth = { hasRecord: (id: string) => id === c.id };
    expect(gatewayConnectorsOf([c, plain, stdio], oauth)).toEqual({ gateway: [c] });
    expect(gatewayConnectorsOf([c], { hasRecord: () => 'unknown' })).toHaveProperty('refusal');
    expect(gatewayConnectorsOf([c], null)).toEqual({ gateway: [] });
    // A capped connection with no sign-in would be called directly, uncounted.
    const capped = { ...plain, maxCallsPerTask: 5 };
    expect(gatewayConnectorsOf([c, capped], oauth)).toEqual({ refusal: expect.stringContaining('Max calls per task') });
    // A sign-in service of the catalog with no sign-in is never sent directly.
    const notion = { ...c, id: 'con-00000004', name: 'notion', remote: { url: 'https://mcp.notion.com/mcp', headers: {} } };
    expect(isSignInService(notion)).toBe(true);
    expect(isSignInService({ ...notion, secrets: [{ secret: 'X_TOKEN', as: 'header' as const, header: 'Authorization', scheme: 'bearer' as const }] })).toBe(false);
    expect(gatewayConnectorsOf([notion], { hasRecord: () => false })).toEqual({ refusal: expect.stringMatching(/not signed in/) });
    expect(gatewayConnectorsOf([notion], null)).toHaveProperty('refusal');
  });

  it('takes them only on macOS and Linux, all signed in, from a clean wake and conversation, as research, with tools picked', () => {
    const ok = { connectors: [c], all: [c], platform: 'darwin' as const, preset: 'research', wakeTainted: false, conversationTainted: false };
    expect(gatewayShapeRefusal(ok)).toBeNull();
    expect(gatewayShapeRefusal({ ...ok, platform: 'win32' })).toMatch(/Windows/);
    const files: Connector = { ...c, id: 'con-00000003', name: 'files', transport: 'stdio', remote: undefined, stdio: { command: '/bin/x', args: [], env: {} } };
    expect(gatewayShapeRefusal({ ...ok, all: [c, files] })).toMatch(/only signed-in connections.*files/);
    expect(gatewayShapeRefusal({ ...ok, wakeTainted: true })).toMatch(/outside text/);
    expect(gatewayShapeRefusal({ ...ok, conversationTainted: true })).toMatch(/conversation/);
    expect(gatewayShapeRefusal({ ...ok, conversationTainted: true })).toContain('New conversation, on your profile in the Bots page');
    expect(gatewayShapeRefusal({ ...ok, preset: 'default' })).toMatch(/research/);
    expect(gatewayShapeRefusal({ ...ok, preset: undefined })).toMatch(/research/);
    expect(gatewayShapeRefusal({ ...ok, connectors: [{ ...c, tools: { mode: 'all', blocked: [] } }], all: [] })).toMatch(/tools/);
    expect(gatewayShapeRefusal({ ...ok, connectors: [{ ...c, tools: { mode: 'listed', allowed: [] } }], all: [] })).toMatch(/tools/);
    expect(gatewayShapeRefusal({ ...ok, connectors: [], all: [files] })).toBeNull();
  });

  it('needs a sign-in that refreshes now, read-only tools as the service marks them, and the command sandbox', async () => {
    const sandboxOk = async () => ({ ok: true as const });
    const readOnly = vi.fn(async () => ({ status: 'ready' as const, toolCount: 2, toolNames: ['read_page', 'delete_page'], readOnlyToolNames: ['read_page'], checkedAt: 1 }));
    const base = { connectors: [c], sandbox: sandboxOk, listTools: readOnly, recordUse: () => true };
    // Recorded before the sign-in is used; not recorded, not used.
    // Not recorded: the sign-in is not even refreshed.
    const unread = fakeOAuth();
    const accessToken = vi.spyOn(unread, 'accessToken');
    expect(await gatewayReadyRefusal({ ...base, oauth: unread, recordUse: () => false })).toMatch(/record of its use/);
    expect(accessToken).not.toHaveBeenCalled();
    expect(readOnly).not.toHaveBeenCalled();
    expect(await gatewayReadyRefusal({ ...base, oauth: fakeOAuth() })).toBeNull();
    expect(readOnly).toHaveBeenCalledWith(c, { Authorization: `Bearer ${VENDOR_TOKEN}` }, expect.any(AbortSignal));
    expect(await gatewayReadyRefusal({ ...base, oauth: fakeOAuth(null) })).toMatch(/sign in again/);
    expect(await gatewayReadyRefusal({ ...base, oauth: { ...fakeOAuth(), awaitingConsent: () => true } })).toMatch(/waiting/);
    expect(await gatewayReadyRefusal({ ...base, oauth: fakeOAuth(), sandbox: async () => ({ ok: false, reason: 'macOS sandbox-exec is missing' }) })).toMatch(/sandbox-exec/);
    expect(await gatewayReadyRefusal({ ...base, oauth: null })).toMatch(/not running/);
    // A picked tool the service does not mark read-only (or a list that cannot be read).
    const picksWrite = { ...c, tools: { mode: 'listed' as const, allowed: ['read_page', 'delete_page'] } };
    expect(await gatewayReadyRefusal({ ...base, connectors: [picksWrite], oauth: fakeOAuth() })).toMatch(/read-only.*delete_page/);
    expect(await gatewayReadyRefusal({ ...base, oauth: fakeOAuth(), listTools: async () => ({ status: 'timeout' as const }) })).toMatch(/could not be listed/);
  });
});

describe('the worker sandbox and the bot notices', () => {
  it('closes the folders connected to bots to the worker\'s commands', () => {
    const { filesystem } = workerGatewaySandbox({ cwd: '/tmp/research/t1', closed: ['/srv/Inbox'], wmuxDir: '/home/u/.wmux', env: {} }) as { filesystem: { denyRead: string[]; allowRead: string[] } };
    expect(filesystem.denyRead).toContain('/srv/Inbox');
    expect(filesystem.allowRead).toEqual([path.resolve('/tmp/research/t1')]);
    const src = fs.readFileSync(path.join(__dirname, '../../ipc/handlers/pty.handler.ts'), 'utf8');
    expect(src).toContain('workerGatewaySandbox({ cwd, tmpDir, closed: everyConnectedFolder(),');
  });

  it('denies the network and unsets the bearer for the worker\'s commands', () => {
    const sandbox = workerGatewaySandbox({ cwd: '/tmp/research/t1', tmpDir: '/tmp/wtmp/t1', wmuxDir: '/home/u/.wmux', env: { PATH: '/usr/bin', CONNECTOR_1A2B3C4D_TOKEN: '', GH_TOKEN: 'x' } }) as {
      enabled: boolean; failIfUnavailable: boolean; allowUnsandboxedCommands: boolean;
      network: { deniedDomains: string[]; allowedDomains: string[]; allowUnixSockets: string[]; allowLocalBinding: boolean };
      filesystem: { allowWrite: string[]; allowRead: string[]; denyWrite: string[] };
      credentials: { envVars: Array<{ name: string; mode: string }> };
    };
    expect(sandbox.enabled && sandbox.failIfUnavailable).toBe(true);
    expect(sandbox.allowUnsandboxedCommands).toBe(false);
    expect(sandbox.network).toMatchObject({ allowedDomains: [], deniedDomains: ['*'], allowUnixSockets: [], allowLocalBinding: false });
    const dirs = [path.resolve('/tmp/research/t1'), path.resolve('/tmp/wtmp/t1')];
    expect(sandbox.filesystem.allowWrite).toEqual(dirs);
    expect(sandbox.filesystem.allowRead).toEqual(dirs);
    expect(sandbox.filesystem.denyWrite).toEqual(['.claude', '.mcp.json', 'CLAUDE.md', 'CLAUDE.local.md'].map((n) => path.join(dirs[0], n)));
    const unset = sandbox.credentials.envVars.map((v) => v.name);
    expect(unset).toContain('CONNECTOR_1A2B3C4D_TOKEN');
    expect(unset).toContain('GH_TOKEN');
    expect(unset).not.toContain('PATH');
  });

  const entry = (over: Partial<LedgerEntry> = {}): LedgerEntry => ({
    id: 'wtask-1', status: 'working', title: 'Read the page', ownerWorkspaceId: 'ws-1', taskWorkspaceId: 'ws-t',
    dispatch: { origin: { kind: 'bot', botId: 'bot-00000001', tainted: true, guest: false }, connectors: ['notion'], gatewayConnectors: ['notion'] },
    ...over,
  } as unknown as LedgerEntry);

  it('tells an open task\'s bot to sign in again and resume, never an ended one', () => {
    const n = gatewayLossNotice(entry(), 'notion', 'signed_out', 5);
    expect(n).toMatchObject({ botId: 'bot-00000001', workspaceId: 'ws-1', topic: 'worker.connection_lost', card: true, taskId: 'wtask-1' });
    expect(n?.title).toBe('notion was disconnected; sign in again if needed, then resume the worker');
    expect(gatewayLossNotice(entry({ status: 'completed' }), 'notion', 'expired', 5)).toBeNull();
  });

  it('finds the open tasks a restart of main cut off', () => {
    const rows = [
      entry(),
      entry({ id: 'wtask-2', status: 'failed' }),
      entry({ id: 'wtask-3', dispatch: { origin: { kind: 'bot', botId: 'bot-00000001', tainted: true, guest: false }, connectors: ['github'] } } as Partial<LedgerEntry>),
    ];
    expect(gatewayTasksCutByRestart(rows).map((x) => [x.entry.id, x.names])).toEqual([['wtask-1', ['notion']]]);
  });
});
