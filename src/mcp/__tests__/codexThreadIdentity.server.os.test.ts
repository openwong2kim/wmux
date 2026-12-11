import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

/**
 * #1778 — per-thread identity under a shared Codex app-server, through the
 * REAL registered handlers of createWmuxServer over an in-memory transport.
 * Mocked boundaries only: the RPC pipe (sendRpc), the parent-process lookup
 * (readParentChain) and the platform predicate (codexOwnerIndexAvailable).
 * Owner records are real v1 files read by the real readCodexThreadOwner.
 */

const { mockSendRpc, parentChain, ownerIndex } = vi.hoisted(() => ({
  mockSendRpc: vi.fn(),
  parentChain: vi.fn(),
  ownerIndex: { value: true as boolean | undefined },
}));

vi.mock('../wmux-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../wmux-client')>();
  return { ...actual, sendRpc: mockSendRpc };
});
vi.mock('../codexThreadIdentity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../codexThreadIdentity')>();
  // ownerIndex.value undefined = the real platform predicate (win32 suite below).
  return {
    ...actual,
    readParentChain: parentChain,
    codexOwnerIndexAvailable: (platform?: NodeJS.Platform) => ownerIndex.value ?? actual.codexOwnerIndexAvailable(platform),
  };
});

vi.mock('../../shared/computer/config', () => ({ readComputerUseEnabled: () => true }));

import { createWmuxServer } from '../index';
import { codexOwnerIndexAvailable } from '../codexThreadIdentity';
import { getCallerPtyId, getWorkspaceToken, setClientIdentity, setWorkspaceToken } from '../wmux-client';

const digest = (v: string) => createHash('sha256').update(v).digest('hex');
const T1 = '019a0000-0000-7000-8000-000000000001';
const T2 = '019a0000-0000-7000-8000-000000000002';
const T3 = '019a0000-0000-7000-8000-000000000003';

const SHARED_SERVER = ['/Users/u/.codex/packages/app-server-daemon/releases/0.160.0/bin/codex', 'app-server', '--listen', 'unix://', '--managed-daemon'];
const MCP_ENTRY = ['node', '/Users/u/.wmux/mcp/index.js'];

// Live panes: pty-a (ws-1) and pty-b (ws-2). main's server-side walk ends at
// the daemon starter pty-s (ws-s) — the pre-fix identity of every call.
const ENTRIES = [
  { pid: '101', ptyId: 'pty-a', workspaceId: 'ws-1' },
  { pid: '102', ptyId: 'pty-b', workspaceId: 'ws-2' },
  { pid: '103', ptyId: 'pty-s', workspaceId: 'ws-s' },
];

let home: string;

function recordOwner(id: string, ptyId: string, workspaceId: string): void {
  const dir = path.join(home, 'wmux-thread-owners');
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    WMUX_PTY_ID: ptyId, WMUX_WORKSPACE_ID: workspaceId, WMUX_SURFACE_ID: '', WMUX_DATA_SUFFIX: '',
    WMUX_PIPE_NAME: '', WMUX_HOOKS_TO_MAIN: '',
  };
  const nonce = randomUUID();
  fs.writeFileSync(path.join(dir, `thread-${digest(id)}.json`), JSON.stringify({ version: 1, id, env, nonce }));
  fs.writeFileSync(path.join(dir, `pane-${digest(JSON.stringify(['', ptyId]))}.json`), JSON.stringify({ id, nonce }));
}

type Handler = (method: string, params: Record<string, unknown>) => unknown;
let extraRpc: Handler = () => ({});
// The envelope `callerPtyId` each RPC would carry, read in its own call context.
let stamps: Array<{ method: string; callerPtyId: string | undefined }> = [];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-codex-server-'));
  vi.stubEnv('CODEX_HOME', home);
  // Owner records name the wmux instance; this suite plays the default one.
  vi.stubEnv('WMUX_DATA_SUFFIX', '');
  // The default-home probe must not read the real ~/.codex.
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  ownerIndex.value = true;
  parentChain.mockReset();
  parentChain.mockResolvedValue([MCP_ENTRY, SHARED_SERVER]);
  extraRpc = () => ({});
  stamps = [];
  setWorkspaceToken(undefined);
  // A client that sends no name must not inherit the previous test's.
  setClientIdentity(undefined);
  mockSendRpc.mockReset();
  mockSendRpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    stamps.push({ method, callerPtyId: getCallerPtyId() });
    if (method === 'a2a.resolve.identity') {
      return {
        mappings: Object.fromEntries(ENTRIES.map((e) => [e.pid, e.workspaceId])),
        entries: ENTRIES,
        resolved: { workspaceId: 'ws-s', ptyId: 'pty-s' },
      };
    }
    if (method === 'a2a.whoami') return { echo: params };
    if (method === 'mcp.claimWorkspace') return { workspaceId: 'ws-mcp', ptyId: 'pty-mcp', token: 'tok' };
    return extraRpc(method, params);
  });
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function connect(opts: { envPtyHint?: string; envWorkspaceHint?: string; clientName?: string; callerPid?: number; callerPpid?: number } = {}): Promise<Client> {
  const server = createWmuxServer({
    envWorkspaceHint: opts.envWorkspaceHint ?? 'ws-s',
    envPtyHint: opts.envPtyHint ?? 'pty-s',
    commanderToken: undefined,
    commanderMode: false,
    coreMode: false,
    callerPid: opts.callerPid ?? process.pid,
    callerPpid: opts.callerPpid ?? 4242,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: opts.clientName ?? 'codex-mcp-client', version: '1.0.0' }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

interface ToolResult { isError?: boolean; content: Array<{ type: string; text?: string }> }

async function call(client: Client, name: string, args: Record<string, unknown>, threadId?: string): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args, ...(threadId ? { _meta: { threadId } } : {}) })) as ToolResult;
}

const whoamiParams = () =>
  mockSendRpc.mock.calls.filter((c) => c[0] === 'a2a.whoami').map((c) => c[1] as Record<string, unknown>);

// Where this server's classification starts: the parent its caller reported
// (callerPpid). In the broker lane the caller is the launcher, so that parent
// is the host itself; when the launcher runs the bundle as its own child (its
// fallback) the chain starts at the launcher, which is skipped. Both pids are
// reported by the caller: this pins which chain is read, nothing more.
describe('where the parent classification starts', () => {
  it('reads the chain from the caller-reported parent: the broker lane starts at the host', async () => {
    recordOwner(T1, 'pty-a', 'ws-1');
    parentChain.mockResolvedValue([SHARED_SERVER]);
    const client = await connect({ callerPid: 777, callerPpid: 4243 });
    expect((await call(client, 'a2a_whoami', {}, T1)).isError).toBeFalsy();
    const res = await call(client, 'a2a_whoami', {});
    await client.close();
    // Read from the reported parent and from nothing else (not the caller itself).
    expect(parentChain.mock.calls.length).toBeGreaterThan(0);
    expect(parentChain.mock.calls.every((c) => c[0] === 4243)).toBe(true);
    expect(res.isError).toBe(true);
    expect(whoamiParams().map((p) => `${p.workspaceId}/${p.senderPtyId}`)).toEqual(['ws-1/pty-a']);
  });

  it('skips the native launcher when it sits between this server and the host', async () => {
    recordOwner(T1, 'pty-a', 'ws-1');
    parentChain.mockResolvedValue([['/Users/u/.wmux/mcp/wmux-native', 'mcp-shim'], SHARED_SERVER]);
    const client = await connect();
    expect((await call(client, 'a2a_whoami', {}, T1)).isError).toBeFalsy();
    expect((await call(client, 'a2a_whoami', {})).isError).toBe(true);
    await client.close();
  });
});

describe('shared Codex app-server, owner index available (pane relay, non-Windows)', () => {
  it('gives two concurrent threads their own pane and workspace', async () => {
    recordOwner(T1, 'pty-a', 'ws-1');
    recordOwner(T2, 'pty-b', 'ws-2');
    const client = await connect();
    await Promise.all([
      call(client, 'a2a_whoami', {}, T1),
      call(client, 'a2a_whoami', {}, T2),
      call(client, 'a2a_whoami', {}, T1),
    ]);
    await client.close();
    const seen = whoamiParams().map((p) => `${p.workspaceId}/${p.senderPtyId}`).sort();
    expect(seen).toEqual(['ws-1/pty-a', 'ws-1/pty-a', 'ws-2/pty-b']);
    // A thread-only call never asks main for the server-side walk.
    const identityCalls = mockSendRpc.mock.calls.filter((c) => c[0] === 'a2a.resolve.identity');
    expect(identityCalls.every((c) => !('callerPid' in (c[1] as object)))).toBe(true);
  });

  it('refuses a call without a threadId once the parent is a shared server', async () => {
    recordOwner(T1, 'pty-a', 'ws-1');
    const client = await connect();
    expect((await call(client, 'a2a_whoami', {}, T1)).isError).toBeFalsy();
    const res = await call(client, 'a2a_whoami', {});
    await client.close();
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/no valid Codex thread id/);
    // Never the daemon starter's identity.
    expect(whoamiParams()).toHaveLength(1);
  });

  it('treats an unreadable parent chain as a retryable error and asks again next call', async () => {
    recordOwner(T1, 'pty-a', 'ws-1');
    parentChain.mockResolvedValueOnce([]);
    const client = await connect();
    const first = await call(client, 'a2a_whoami', {}, T1);
    expect(first.isError).toBe(true);
    expect(first.content[0].text).toMatch(/could not be inspected.*Retry/s);
    expect(first.content[0].text).not.toMatch(/setup-hooks/);
    // 'unknown' was not remembered: the next call inspects again and resolves.
    const second = await call(client, 'a2a_whoami', {}, T1);
    await client.close();
    expect(second.isError).toBeFalsy();
    expect(parentChain).toHaveBeenCalledTimes(2);
    expect(whoamiParams()).toEqual([{ workspaceId: 'ws-1', senderPtyId: 'pty-a' }]);
  });

  it('lets a threadless call through when the parent is unknown (a client without threadIds)', async () => {
    parentChain.mockResolvedValue([]);
    const client = await connect();
    const res = await call(client, 'a2a_whoami', {});
    await client.close();
    expect(res.isError).toBeFalsy();
    expect(whoamiParams()).toEqual([{ workspaceId: 'ws-s', senderPtyId: 'pty-s' }]);
  });

  it('refuses remote_approve and remote_answer, never a2a_whoami, when a threadless call\'s parent cannot be inspected', async () => {
    parentChain.mockResolvedValue([]);
    const sent: string[] = [];
    extraRpc = (method) => {
      if (method.startsWith('a2a.remote.')) sent.push(method);
      return { ok: true, taskId: 'rt-1', messageId: 'ap-1', pending: true };
    };
    const client = await connect();
    const approve = await call(client, 'remote_approve', { task_id: 'rt-1', prompt_id: '0123456789abcdef', decision: 'deny' });
    const answer = await call(client, 'remote_answer', { task_id: 'rt-1', picker_id: '0123456789abcdef', option: 1 });
    const who = await call(client, 'a2a_whoami', {});
    await client.close();
    for (const res of [approve, answer]) {
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toMatch(/could not inspect the process that started this MCP server/);
    }
    expect(sent).toEqual([]);
    expect(who.isError).toBeFalsy();
  });

  it('keeps remote_approve for a threadless call whose parent is inspected and is not a shared server', async () => {
    parentChain.mockResolvedValue([MCP_ENTRY, ['zsh', '-l']]);
    const sent: string[] = [];
    extraRpc = (method, params) => {
      if (method.startsWith('a2a.remote.')) sent.push(`${method}/${String(params.senderPtyId)}`);
      return { ok: true, taskId: 'rt-1', messageId: 'ap-1', pending: true };
    };
    const client = await connect();
    const res = await call(client, 'remote_approve', { task_id: 'rt-1', prompt_id: '0123456789abcdef', decision: 'deny' });
    await client.close();
    expect(res.isError).toBeFalsy();
    expect(sent).toEqual(['a2a.remote.approve/pty-s']);
  });

  it('keeps the pre-#1778 identity for a non-Codex parent', async () => {
    parentChain.mockResolvedValue([MCP_ENTRY, ['zsh', '-l']]);
    const client = await connect();
    await call(client, 'a2a_whoami', {}, T1);
    await call(client, 'a2a_whoami', {}, T2);
    await client.close();
    expect(whoamiParams()).toEqual([
      { workspaceId: 'ws-s', senderPtyId: 'pty-s' },
      { workspaceId: 'ws-s', senderPtyId: 'pty-s' },
    ]);
    // 'other' is remembered: one inspection for the connection.
    expect(parentChain).toHaveBeenCalledTimes(1);
  });

  it('gives an unresolved thread no identity and no shared fallback', async () => {
    recordOwner(T1, 'pty-a', 'ws-1');
    const client = await connect();
    // Warm the process caches through a resolved thread first.
    expect((await call(client, 'a2a_whoami', {}, T1)).isError).toBeFalsy();

    const whoami = await call(client, 'a2a_whoami', {}, T3);
    expect(whoami.isError).toBe(true);
    expect(whoami.content[0].text).toMatch(/no wmux pane owns Codex thread .*setup-hooks/s);
    // A Codex attached to the shared server from a pane: the way out, not "start it from a pane".
    expect(whoami.content[0].text).toMatch(/start `codex` again from the pane's shell/);
    expect(whoami.content[0].text).not.toMatch(/start or resume it from a wmux pane/);

    const read = await call(client, 'terminal_read', {}, T3);
    expect(read.isError).toBe(true);
    expect(read.content[0].text).toMatch(/Workspace identity unknown/);
    await client.close();
    // No external claim (the shared "MCP" workspace), no terminal RPC.
    expect(mockSendRpc).not.toHaveBeenCalledWith('mcp.claimWorkspace', expect.anything(), expect.anything());
    expect(mockSendRpc).not.toHaveBeenCalledWith('mcp.claimWorkspace', expect.anything());
    expect(mockSendRpc.mock.calls.some((c) => String(c[0]).startsWith('input.') || c[0] === 'terminal.read')).toBe(false);
  });

  it('gives computer use the thread\'s pane, and an unresolved thread no shared instance id', async () => {
    recordOwner(T1, 'pty-a', 'ws-1');
    extraRpc = (method) => (method.startsWith('computer.') ? { method: 'synthetic', verification: 'unverified' } : {});
    const client = await connect();
    const unresolved = await call(client, 'computer', { action: 'click', snapshotId: 's1', index: 1 }, T3);
    expect(unresolved.isError).toBe(true);
    await call(client, 'computer', { action: 'click', snapshotId: 's1', index: 1 }, T1);
    await client.close();
    const acts = mockSendRpc.mock.calls.filter((c) => String(c[0]).startsWith('computer.')).map((c) => c[1]);
    expect(acts).toEqual([{ action: 'click', snapshotId: 's1', index: 1, senderPtyId: 'pty-a' }]);
  });

  it('routes a resolved thread\'s terminal call to its own workspace', async () => {
    recordOwner(T2, 'pty-b', 'ws-2');
    const seen: Array<Record<string, unknown>> = [];
    extraRpc = (method, params) => {
      if (method !== 'workspace.list') seen.push({ method, ...params });
      return { text: '' };
    };
    const client = await connect();
    await call(client, 'terminal_read', {}, T2);
    await client.close();
    const terminal = seen.find((s) => s.method === 'input.readScreen');
    expect(terminal?.workspaceId).toBe('ws-2');
  });

  it.each([
    ['pane_list', 'pane.list'],
    ['surface_list', 'surface.list'],
    ['pane_split', 'pane.split'],
    ['surface_new', 'surface.new'],
  ])('fails %s closed for an unresolved thread instead of using the focused workspace', async (tool, method) => {
    const client = await connect();
    const noOwner = await call(client, tool, {}, T3);
    expect(noOwner.isError).toBe(true);
    expect(noOwner.content[0].text).toMatch(/no wmux pane owns Codex thread/);
    // An uninspectable parent is a retryable error for these tools too.
    parentChain.mockResolvedValueOnce([]);
    const fresh = await connect();
    const unknown = await call(fresh, tool, {}, T3);
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toMatch(/could not be inspected.*Retry/s);
    await client.close();
    await fresh.close();
    expect(mockSendRpc.mock.calls.some((c) => c[0] === method)).toBe(false);
  });

  it('scopes pane_list to a resolved thread\'s own workspace', async () => {
    recordOwner(T2, 'pty-b', 'ws-2');
    const client = await connect();
    await call(client, 'pane_list', {}, T2);
    await client.close();
    expect(mockSendRpc.mock.calls.find((c) => c[0] === 'pane.list')?.[1]).toEqual({ workspaceId: 'ws-2' });
  });

  it('reports an unreachable wmux as retryable, without the setup-hooks hint', async () => {
    recordOwner(T1, 'pty-a', 'ws-1');
    const client = await connect();
    mockSendRpc.mockImplementation(async () => { throw new Error('connect ENOENT'); });
    const res = await call(client, 'a2a_whoami', {}, T1);
    await client.close();
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not reachable.*Retry/s);
    expect(res.content[0].text).not.toMatch(/setup-hooks/);
  });
});

describe('shared Codex app-server, no owner index (Windows today)', () => {
  beforeEach(() => { ownerIndex.value = false; });

  it('keeps the single-pane identity when the thread has no owner record', async () => {
    const client = await connect();
    const res = await call(client, 'a2a_whoami', {}, T1);
    await client.close();
    expect(res.isError).toBeFalsy();
    expect(whoamiParams()).toEqual([{ workspaceId: 'ws-s', senderPtyId: 'pty-s' }]);
  });

  it('inspects the parent once, and never for a threadless call', async () => {
    const client = await connect();
    await call(client, 'a2a_whoami', {});
    expect(parentChain).not.toHaveBeenCalled();
    await call(client, 'a2a_whoami', {}, T1);
    await call(client, 'a2a_whoami', {}, T2);
    await client.close();
    expect(parentChain).toHaveBeenCalledTimes(1);
  });

  it('remembers an uninspectable parent for a minute instead of paying the lookup on every call', async () => {
    // A lookup that keeps timing out costs 5 s each time, and here 'unknown'
    // decides the same thing as 'other': the starter pane.
    parentChain.mockResolvedValue([]);
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const client = await connect();
      for (const thread of [T1, T2, T1]) {
        const res = await call(client, 'a2a_whoami', {}, thread);
        expect(res.isError).toBeFalsy();
      }
      expect(parentChain).toHaveBeenCalledTimes(1);
      now += 60_001;
      await call(client, 'a2a_whoami', {}, T1);
      await client.close();
      expect(parentChain).toHaveBeenCalledTimes(2);
      expect(whoamiParams().every((p) => p.workspaceId === 'ws-s' && p.senderPtyId === 'pty-s')).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it('finds an owner under the CODEX_HOME derived from the shared server\'s path', async () => {
    // Codex passes no CODEX_HOME to the MCP server: only the daemon path names it.
    const customHome = path.join(home, 'custom codex home');
    vi.stubEnv('CODEX_HOME', '');
    parentChain.mockResolvedValue([MCP_ENTRY, [
      path.join(customHome, 'packages', 'app-server-daemon', 'releases', '0.160.0', 'bin', 'codex'),
      'app-server', '--listen', 'unix://', '--managed-daemon',
    ]]);
    const saved = home;
    home = customHome;
    recordOwner(T1, 'pty-a', 'ws-1');
    home = saved;
    const client = await connect();
    await call(client, 'a2a_whoami', {}, T1);
    await client.close();
    expect(whoamiParams()).toEqual([{ workspaceId: 'ws-1', senderPtyId: 'pty-a' }]);
  });

  it('keeps today\'s terminal routing for an ownerless thread', async () => {
    const seen: Array<Record<string, unknown>> = [];
    extraRpc = (method, params) => {
      if (method !== 'workspace.list') seen.push({ method, ...params });
      return { text: '' };
    };
    const client = await connect();
    const res = await call(client, 'terminal_read', {}, T1);
    await client.close();
    expect(res.isError).toBeFalsy();
    expect(seen.find((s) => s.method === 'input.readScreen')?.workspaceId).toBe('ws-s');
  });

  // The walk under a shared server names the pane that STARTED it, so its
  // claim would scope every thread's browser to that pane's workspace.
  it('refuses browser tools for an ownerless thread instead of using the starter pane\'s claim', async () => {
    const opened: Array<Record<string, unknown>> = [];
    mockSendRpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'a2a.resolve.identity') {
        return {
          mappings: Object.fromEntries(ENTRIES.map((e) => [e.pid, e.workspaceId])),
          entries: ENTRIES,
          resolved: { workspaceId: 'ws-s', ptyId: 'pty-s' },
          workspaceToken: 'claim-starter',
        };
      }
      if (method === 'browser.open') opened.push(params);
      if (method === 'mcp.claimWorkspace') return { workspaceId: 'ws-mcp', ptyId: 'pty-mcp', token: 'tok' };
      return {};
    });
    const client = await connect();
    // A terminal call first: it walks (and gets the token offered) before any browser call.
    await call(client, 'a2a_whoami', {}, T1);
    const res = await call(client, 'browser_open', { url: 'https://example.com' }, T1);
    await client.close();
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toMatch(/shared Codex background server/);
    expect(opened).toEqual([]);
    expect(getWorkspaceToken()).not.toBe('claim-starter');
    expect(mockSendRpc.mock.calls.some((c) => c[0] === 'mcp.claimWorkspace')).toBe(false);
  });

  it('opens the browser in the thread owner\'s workspace when the thread has an owner record', async () => {
    recordOwner(T1, 'pty-a', 'ws-1');
    const opened: Array<Record<string, unknown>> = [];
    mockSendRpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'a2a.resolve.identity') {
        return {
          mappings: Object.fromEntries(ENTRIES.map((e) => [e.pid, e.workspaceId])),
          entries: ENTRIES,
          resolved: { workspaceId: 'ws-s', ptyId: 'pty-s' },
          workspaceToken: 'claim-starter',
          threadClaim: { workspaceId: 'ws-1', ptyId: 'pty-a', workspaceToken: 'claim-a' },
        };
      }
      if (method === 'browser.open') {
        opened.push(params);
        return { ok: true, surfaceId: 's-1' };
      }
      return {};
    });
    const client = await connect();
    const res = await call(client, 'browser_open', { url: 'https://example.com' }, T1);
    await client.close();
    expect(res.isError).toBeFalsy();
    expect(opened.map((p) => p.workspaceId)).toEqual(['ws-1']);
    expect(getWorkspaceToken()).not.toBe('claim-starter');
  });

  it('still uses a thread owner when one exists, and falls back when its pane is gone', async () => {
    recordOwner(T1, 'pty-a', 'ws-1');
    recordOwner(T2, 'pty-gone', 'ws-9');
    const client = await connect();
    await call(client, 'a2a_whoami', {}, T1);
    const res = await call(client, 'a2a_whoami', {}, T2);
    await client.close();
    expect(res.isError).toBeFalsy();
    expect(whoamiParams()).toEqual([
      { workspaceId: 'ws-1', senderPtyId: 'pty-a' },
      { workspaceId: 'ws-s', senderPtyId: 'pty-s' },
    ]);
  });
});

describe('envelope callerPtyId (per-pane browser profiles)', () => {
  const stampsFor = (method: string) => stamps.filter((s) => s.method === method).map((s) => s.callerPtyId);

  it('stamps each concurrent thread with its OWN pane, never the daemon starter\'s', async () => {
    recordOwner(T1, 'pty-a', 'ws-1');
    recordOwner(T2, 'pty-b', 'ws-2');
    const client = await connect();
    await Promise.all([call(client, 'a2a_whoami', {}, T1), call(client, 'a2a_whoami', {}, T2)]);
    await client.close();
    expect(stampsFor('a2a.whoami').sort()).toEqual(['pty-a', 'pty-b']);
  });

  it('stamps nothing for an unresolved thread', async () => {
    const client = await connect();
    await call(client, 'a2a_whoami', {}, T3);
    await client.close();
    // Every RPC of the call; mcp.identify is the connection handshake, not a call.
    const inCall = stamps.filter((s) => s.method !== 'mcp.identify');
    expect(inCall.length).toBeGreaterThan(0);
    expect(inCall.every((s) => s.callerPtyId === undefined)).toBe(true);
  });

  it('outside a shared server, stamps the env hint until the walk names the pane', async () => {
    parentChain.mockResolvedValue([MCP_ENTRY, ['zsh', '-l']]);
    const client = await connect({ envPtyHint: 'pty-env' });
    await call(client, 'a2a_whoami', {});
    await client.close();
    // The identity lookup goes out before the walk resolves; the call after it
    // carries the walked pane (main's server-side walk answers pty-s here).
    expect(stampsFor('a2a.resolve.identity')[0]).toBe('pty-env');
    expect(stampsFor('a2a.whoami')).toEqual(['pty-s']);
  });
});

// The #2007 Windows tree, platform-gated for real: MCP ← managed app-server
// (started by pane B, the walk's answer) while pane A's TUI shares it.
describe('shared Codex app-server on win32', () => {
  const realPlatform = process.platform;
  let codexAccountHome: string;
  beforeEach(() => {
    ownerIndex.value = undefined;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    // Codex passes no CODEX_HOME to MCP servers; the daemon path names the account.
    vi.stubEnv('CODEX_HOME', '');
    codexAccountHome = path.join(home, '.codex-work');
    parentChain.mockResolvedValue([MCP_ENTRY, [
      path.join(codexAccountHome, 'packages', 'app-server-daemon', 'releases', '0.162.1', 'bin', 'codex.exe'),
      'app-server', '--listen', 'unix://', '--managed-daemon',
    ]]);
    // The server under test sees the real win32 predicate, not a stub.
    expect(codexOwnerIndexAvailable()).toBe(false);
  });
  afterEach(() => { Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true }); });

  const writeOwner = (id: string, ptyId: string, workspaceId: string) => {
    const saved = home;
    home = codexAccountHome;
    try { recordOwner(id, ptyId, workspaceId); } finally { home = saved; }
  };

  function browserRpc(opened: Array<Record<string, unknown>>, threadClaim?: Record<string, string>) {
    mockSendRpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'a2a.resolve.identity') {
        return {
          mappings: Object.fromEntries(ENTRIES.map((e) => [e.pid, e.workspaceId])),
          entries: ENTRIES,
          resolved: { workspaceId: 'ws-s', ptyId: 'pty-s' },
          workspaceToken: 'claim-starter',
          ...(threadClaim ? { threadClaim } : {}),
        };
      }
      if (method === 'a2a.whoami') return { echo: params };
      if (method === 'browser.open') {
        opened.push(params);
        return { ok: true, surfaceId: 's-1' };
      }
      if (method === 'mcp.claimWorkspace') return { workspaceId: 'ws-mcp', ptyId: 'pty-mcp', token: 'tok' };
      return {};
    });
  }

  it('identifies a recorded thread as its own pane, not the pane that started the server', async () => {
    writeOwner(T1, 'pty-a', 'ws-1');
    const opened: Array<Record<string, unknown>> = [];
    browserRpc(opened, { workspaceId: 'ws-1', ptyId: 'pty-a', workspaceToken: 'claim-a' });
    const client = await connect();
    await call(client, 'a2a_whoami', {}, T1);
    const res = await call(client, 'browser_open', { url: 'https://example.com' }, T1);
    await client.close();
    expect(whoamiParams()).toEqual([{ workspaceId: 'ws-1', senderPtyId: 'pty-a' }]);
    expect(res.isError).toBeFalsy();
    expect(opened.map((p) => p.workspaceId)).toEqual(['ws-1']);
    expect(getWorkspaceToken()).not.toBe('claim-starter');
  });

  it('refuses the browser for a thread with no owner record and never adopts the starter\'s walk claim', async () => {
    writeOwner(T1, 'pty-a', 'ws-1');
    const opened: Array<Record<string, unknown>> = [];
    browserRpc(opened);
    const client = await connect();
    await call(client, 'a2a_whoami', {}, T2);
    const res = await call(client, 'browser_open', { url: 'https://example.com' }, T2);
    await client.close();
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toMatch(/shared Codex background server/);
    expect(opened).toEqual([]);
    expect(getWorkspaceToken()).not.toBe('claim-starter');
    expect(mockSendRpc.mock.calls.some((c) => c[0] === 'mcp.claimWorkspace')).toBe(false);
  });

  it('refuses the browser when a Codex call\'s parent cannot be inspected, and keeps other tools working', async () => {
    // A CIM/PowerShell lookup that fails or times out: the server may be shared,
    // so the walk's claim (the starter pane's) must not be adopted.
    parentChain.mockResolvedValue([]);
    writeOwner(T1, 'pty-a', 'ws-1');
    const opened: Array<Record<string, unknown>> = [];
    browserRpc(opened);
    const client = await connect();
    const who = await call(client, 'a2a_whoami', {}, T1);
    const res = await call(client, 'browser_open', { url: 'https://example.com' }, T1);
    await client.close();
    expect(who.isError).toBeFalsy();
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toMatch(/could not inspect the process that started this MCP server/);
    expect(opened).toEqual([]);
    expect(getWorkspaceToken()).not.toBe('claim-starter');
    expect(mockSendRpc.mock.calls.some((c) => c[0] === 'mcp.claimWorkspace')).toBe(false);
  });

  it('keeps the browser for a pane-side Codex (its parent is the pane\'s own codex process)', async () => {
    parentChain.mockResolvedValue([MCP_ENTRY, ['C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\vendor\\codex.exe', 'exec', 'hi']]);
    const opened: Array<Record<string, unknown>> = [];
    browserRpc(opened);
    const client = await connect();
    const res = await call(client, 'browser_open', { url: 'https://example.com' }, T1);
    await client.close();
    expect(res.isError).toBeFalsy();
    expect(opened.map((p) => p.workspaceId)).toEqual(['ws-s']);
    expect(getWorkspaceToken()).toBe('claim-starter');
  });

  const PANE_CODEX = ['C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\vendor\\codex.exe'];

  it('refuses the first threadless browser call under a shared parent', async () => {
    const opened: Array<Record<string, unknown>> = [];
    browserRpc(opened);
    const client = await connect();
    const res = await call(client, 'browser_open', { url: 'https://example.com' });
    await client.close();
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toMatch(/shared Codex background server/);
    expect(opened).toEqual([]);
    expect(getWorkspaceToken()).not.toBe('claim-starter');
  });

  it('keeps refusing threadless browser calls after the parent could not be inspected', async () => {
    parentChain.mockResolvedValue([]);
    const opened: Array<Record<string, unknown>> = [];
    browserRpc(opened);
    const client = await connect();
    // An earlier threaded call saw the unknown parent; a later one sees it itself.
    await call(client, 'a2a_whoami', {}, T1);
    const first = await call(client, 'browser_open', { url: 'https://example.com' });
    const again = await call(client, 'browser_open', { url: 'https://example.com' });
    await client.close();
    for (const res of [first, again]) {
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toMatch(/could not inspect the process that started this MCP server/);
    }
    expect(opened).toEqual([]);
    expect(getWorkspaceToken()).not.toBe('claim-starter');
  });

  it('allows a threadless browser call under a pane-side codex', async () => {
    parentChain.mockResolvedValue([MCP_ENTRY, PANE_CODEX]);
    const opened: Array<Record<string, unknown>> = [];
    browserRpc(opened);
    const client = await connect();
    const res = await call(client, 'browser_open', { url: 'https://example.com' });
    await client.close();
    expect(res.isError).toBeFalsy();
    expect(opened.map((p) => p.workspaceId)).toEqual(['ws-s']);
    expect(getWorkspaceToken()).toBe('claim-starter');
  });

  it('does no parent lookup for a threadless non-browser call (Claude Code)', async () => {
    const client = await connect();
    const res = await call(client, 'a2a_whoami', {});
    await client.close();
    expect(res.isError).toBeFalsy();
    expect(parentChain).not.toHaveBeenCalled();
  });

  it('skips the parent check for Claude Code, even when the lookup would fail', async () => {
    parentChain.mockResolvedValue([]);
    const opened: Array<Record<string, unknown>> = [];
    browserRpc(opened);
    const client = await connect({ clientName: 'claude-code' });
    const res = await call(client, 'browser_open', { url: 'https://example.com' });
    await client.close();
    expect(res.isError).toBeFalsy();
    expect(parentChain).not.toHaveBeenCalled();
    expect(opened.map((p) => p.workspaceId)).toEqual(['ws-s']);
    expect(getWorkspaceToken()).toBe('claim-starter');
  });

  it('refuses remote_approve and remote_answer it cannot tie to a pane, before anything is sent', async () => {
    writeOwner(T1, 'pty-a', 'ws-1');
    const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
    extraRpc = (method, params) => {
      if (method.startsWith('a2a.remote.')) sent.push({ method, params });
      return { ok: true, taskId: 'rt-1', messageId: 'ap-1', pending: true };
    };
    const client = await connect();
    const approve = { task_id: 'rt-1', prompt_id: '0123456789abcdef', decision: 'allow' };
    // Threadless, and a thread with no owner record: the walk would name the starter pane.
    const results = [
      await call(client, 'remote_approve', approve),
      await call(client, 'remote_approve', approve, T2),
      await call(client, 'remote_answer', { task_id: 'rt-1', picker_id: '0123456789abcdef', option: 1 }),
    ];
    // A recorded thread is its own pane.
    const owned = await call(client, 'remote_approve', approve, T1);
    await client.close();
    for (const res of results) {
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toMatch(/shared Codex background server/);
    }
    expect(owned.isError).toBeFalsy();
    expect(sent.map((c) => `${c.method}/${String(c.params.senderPtyId)}`)).toEqual(['a2a.remote.approve/pty-a']);
  });

  it('refuses as_supervisor from a shared app-server session, a recorded thread included, before any RPC', async () => {
    writeOwner(T1, 'pty-a', 'ws-1');
    const sent: Array<Record<string, unknown>> = [];
    extraRpc = (method, params) => {
      if (method === 'a2a.task.query' || method === 'a2a.task.cancel') sent.push({ method, ...params });
      return { ok: true, tasks: [] };
    };
    const client = await connect();
    const results = [
      await call(client, 'a2a_task_query', { as_supervisor: true }),
      await call(client, 'a2a_task_query', { as_supervisor: true }, T1),
      await call(client, 'a2a_task_cancel', { as_supervisor: true, task_id: 't-1', reason: 'r' }),
      await call(client, 'a2a_task_cancel', { as_supervisor: true, task_ids: ['t-1'], all_workspaces: true, reason: 'r' }, T1),
    ];
    // Without as_supervisor the recorded thread keeps its own pane's query.
    const own = await call(client, 'a2a_task_query', {}, T1);
    await client.close();
    for (const res of results) {
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toMatch(/task supervisor is not available in this Codex session/);
    }
    expect(own.isError).toBeFalsy();
    expect(sent.filter((p) => p.asSupervisor === true)).toEqual([]);
    expect(sent.map((p) => p.workspaceId)).toEqual(['ws-1']);
  });

  it('lets as_supervisor through to main from a pane-side Codex', async () => {
    parentChain.mockResolvedValue([MCP_ENTRY, PANE_CODEX]);
    const sent: Array<Record<string, unknown>> = [];
    extraRpc = (method, params) => {
      if (method === 'a2a.task.query') sent.push(params);
      return { ok: true, tasks: [] };
    };
    const client = await connect();
    const res = await call(client, 'a2a_task_query', { as_supervisor: true });
    await client.close();
    expect(res.isError).toBeFalsy();
    expect(sent.map((p) => p.asSupervisor)).toEqual([true]);
  });

  it('keeps remote_approve for a pane-side Codex', async () => {
    parentChain.mockResolvedValue([MCP_ENTRY, PANE_CODEX]);
    const sent: string[] = [];
    extraRpc = (method, params) => {
      if (method.startsWith('a2a.remote.')) sent.push(`${method}/${String(params.senderPtyId)}`);
      return { ok: true, taskId: 'rt-1', messageId: 'ap-1', pending: true };
    };
    const client = await connect();
    const res = await call(client, 'remote_approve', { task_id: 'rt-1', prompt_id: '0123456789abcdef', decision: 'deny' });
    await client.close();
    expect(res.isError).toBeFalsy();
    expect(sent).toEqual(['a2a.remote.approve/pty-s']);
  });

  it('checks the parent for a client that sends no name', async () => {
    const opened: Array<Record<string, unknown>> = [];
    browserRpc(opened);
    const client = await connect({ clientName: '' });
    const res = await call(client, 'browser_open', { url: 'https://example.com' });
    await client.close();
    expect(parentChain).toHaveBeenCalledTimes(1);
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toMatch(/shared Codex background server/);
    expect(opened).toEqual([]);
  });
});
