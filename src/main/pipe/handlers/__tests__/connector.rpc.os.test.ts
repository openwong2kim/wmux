// The connection library: its store, the owner's main-window IPC, and how
// a connection's keys stay the connection's (never a bot's plain secret).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { ipcHandlers } = vi.hoisted(() => ({ ipcHandlers: new Map<string, (e: unknown, req: unknown) => Promise<unknown>>() }));
vi.mock('electron', () => ({
  safeStorage: {},
  ipcMain: {
    handle: (ch: string, fn: (e: unknown, req: unknown) => Promise<unknown>) => { ipcHandlers.set(ch, fn); },
    removeHandler: (ch: string) => { ipcHandlers.delete(ch); },
  },
}));

import { ConnectorStore, isConnectionKey, parseStoredConnector } from '../../../factory/connectorStore';
import { resolveConnectorCommand } from '../../../factory/connectorCommand';
import { SecretStore, type SecretCrypto } from '../../../factory/secretStore';
import { __resetRedactedSecretsForTesting } from '../../../factory/secretRedaction';
import { listConnectors, registerConnectorIpc, removeConnector, saveConnector, setConnectorOffForBot, type ConnectorIpcDeps } from '../connector.rpc';
import { handleSecretList, ownerSetSecret } from '../botSecret.rpc';
import { CONNECTOR_IPC, parseConnectorShape, type ConnectorDraft } from '../../../../shared/botConnector';
import type { RpcContext } from '../../../../shared/rpc';
import { BotStore } from '../../../factory/botStore';

const crypto: SecretCrypto = {
  state: () => 'ok',
  encrypt: (p) => Buffer.from(`enc:${Buffer.from(p).toString('hex')}`),
  decrypt: (c) => Buffer.from(c.toString().slice(4), 'hex').toString(),
};
const A = 'bot-0000000a';
const B = 'bot-0000000b';
const TOKEN = 'ghp_ConnectionValue0123456789abcdef';

let dir = '';
let secrets: SecretStore;
let store: ConnectorStore;
let bots: Set<string>;
let deps: ConnectorIpcDeps;
let ids = 0;

function draft(over: Partial<ConnectorDraft> = {}): ConnectorDraft {
  return {
    name: 'gh',
    transport: 'http',
    remote: { url: 'https://api.example.com/mcp/', headers: {} },
    secrets: [{ secret: 'GH_MCP_TOKEN', as: 'header', header: 'Authorization', scheme: 'bearer' }],
    tools: { mode: 'all', blocked: ['merge_pull_request'] },
    scope: { kind: 'all' },
    enabled: true,
    ...over,
  };
}

function newStore(): ConnectorStore {
  const s = new ConnectorStore(path.join(dir, 'factory', 'connectors.json'), { botIds: () => bots, newId: () => `con-0000000${++ids}` });
  s.load();
  return s;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-conn-'));
  ids = 0;
  bots = new Set([A, B]);
  __resetRedactedSecretsForTesting();
  secrets = new SecretStore({ file: path.join(dir, 'factory', 'secrets.json'), crypto });
  secrets.load();
  store = newStore();
  deps = { store: () => store, secrets: () => secrets, platform: 'darwin', resolveCommand: async (c) => (c.startsWith('/') ? c : `/usr/bin/${c}`) };
});
afterEach(async () => {
  __resetRedactedSecretsForTesting();
  await store.flush().catch(() => undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('connector store', () => {
  it('round-trips through the file (0600) and drops a malformed record on read', async () => {
    const r = await saveConnector({ connector: draft() }, deps);
    expect(r.ok).toBe(true);
    await store.flush();
    const file = path.join(dir, 'factory', 'connectors.json');
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.connectors.push({ ...raw.connectors[0], id: 'con-ffffffff', name: 'bad name' });
    // A stdio record with a bare command was not written by main.
    raw.connectors.push({ ...raw.connectors[0], id: 'con-eeeeeeee', name: 'bare', transport: 'stdio', remote: undefined, secrets: [], stdio: { command: 'npx', args: [], env: {} } });
    fs.writeFileSync(file, JSON.stringify(raw));
    const again = newStore();
    expect(again.list().map((c) => c.name)).toEqual(['gh']);
  });

  it('a file of another version loads as no connections and is never written over', async () => {
    const file = path.join(dir, 'factory', 'connectors.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 2, connectors: [] }));
    store = newStore();
    expect(store.list()).toEqual([]);
    expect(await saveConnector({ connector: draft() }, deps)).toMatchObject({ ok: false, code: 'store_unreadable' });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).version).toBe(2);
  });

  it('a removed bot drops out of scopes and off-switches; moving to picked bots clears off-switches', async () => {
    const saved = await saveConnector({ connector: draft() }, deps);
    const id = saved.ok ? saved.connector.id : '';
    expect(setConnectorOffForBot({ id, botId: B, off: true }, deps)).toMatchObject({ ok: true, connector: { offFor: [B] } });
    expect(store.forBot(B)).toEqual([]);
    bots.delete(B);
    expect(store.get(id)?.offFor).toEqual([]);
    bots.add(B);
    await saveConnector({ connector: draft() }, deps).then(() => undefined);
    setConnectorOffForBot({ id, botId: A, off: true }, deps);
    const moved = await saveConnector({ connector: { ...draft({ scope: { kind: 'bots', botIds: [A, B] } }), id } }, deps);
    expect(moved.ok && moved.connector.offFor).toEqual([]);
    bots.delete(B);
    expect(store.get(id)?.scope).toEqual({ kind: 'bots', botIds: [A] });
  });

  it('off-switch is for an every-bot connection only, and for a bot that exists', async () => {
    const picked = await saveConnector({ connector: draft({ scope: { kind: 'bots', botIds: [A] } }) }, deps);
    const id = picked.ok ? picked.connector.id : '';
    expect(setConnectorOffForBot({ id, botId: A, off: true }, deps).ok).toBe(false);
    expect((await saveConnector({ connector: draft({ name: 'x', scope: { kind: 'bots', botIds: ['bot-0000000c'] } }) }, deps)).ok).toBe(false);
  });

  it('parseStoredConnector needs an id and timestamps', () => {
    expect(parseStoredConnector({ ...draft(), offFor: [] })).toBeNull();
  });

  it('preserves bot grants when legacy or malformed terminal policy is read', () => {
    const raw = { ...draft(), id: 'con-12345678', createdAt: 1, updatedAt: 1, offFor: [B] };
    const legacy = parseStoredConnector(raw);
    expect(legacy?.scope).toEqual(raw.scope);
    expect(legacy?.offFor).toEqual([B]);
    expect(legacy?.terminalAccess).toBeUndefined();
    const malformed = parseStoredConnector({ ...raw, terminalAccess: { mode: 'all' } });
    expect(malformed?.terminalAccess?.mode).toBe('none');
    expect(malformed?.scope).toEqual(raw.scope);
    expect(malformed?.offFor).toEqual([B]);
  });
});

describe('Max calls per task', () => {
  // A signed-in connection (no key): its calls go through wmux's gateway.
  const signedIn = (over: Partial<ConnectorDraft> = {}) => draft({ secrets: [], ...over });

  it('round-trips through the stored connection, and clears to no limit', async () => {
    const saved = await saveConnector({ connector: signedIn({ maxCallsPerTask: 20 }) }, deps);
    expect(saved).toMatchObject({ ok: true, connector: { maxCallsPerTask: 20 } });
    await store.flush();
    const file = path.join(dir, 'factory', 'connectors.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).connectors[0].maxCallsPerTask).toBe(20);
    expect(newStore().list()[0].maxCallsPerTask).toBe(20);
    const id = saved.ok ? saved.connector.id : '';
    const cleared = await saveConnector({ connector: signedIn({ id }) }, deps);
    expect(cleared.ok && 'maxCallsPerTask' in cleared.connector).toBe(false);
    // A connection with none set is stored without the field.
    await store.flush();
    expect('maxCallsPerTask' in JSON.parse(fs.readFileSync(file, 'utf8')).connectors[0]).toBe(false);
  });

  it('refuses 0, a negative, a fraction or one past the most on save, and reads a stored one as no limit', async () => {
    for (const bad of [0, -3, 2.5, 10001, Number.NaN, '20' as unknown as number]) {
      expect(await saveConnector({ connector: signedIn({ maxCallsPerTask: bad }) }, deps)).toMatchObject({ ok: false, field: 'maxCallsPerTask' });
    }
    expect(await saveConnector({ connector: signedIn({ maxCallsPerTask: 10000 }) }, deps)).toMatchObject({ ok: true });
    const raw = { ...signedIn(), id: 'con-12345678', createdAt: 1, updatedAt: 1, offFor: [] };
    for (const bad of [0, -1, 1.5, 'x']) {
      const c = parseStoredConnector({ ...raw, maxCallsPerTask: bad });
      expect(c?.name).toBe('gh');
      expect(c && 'maxCallsPerTask' in c).toBe(false);
    }
    expect(parseStoredConnector({ ...raw, maxCallsPerTask: 7 })?.maxCallsPerTask).toBe(7);
  });

  it('leaves out the limit of a direct connection (a key or a local command), keeping the connection', async () => {
    const keyed = await saveConnector({ connector: draft({ maxCallsPerTask: 20 }), keyValues: { GH_MCP_TOKEN: TOKEN } }, deps);
    expect(keyed.ok && 'maxCallsPerTask' in keyed.connector).toBe(false);
    const raw = { ...draft(), id: 'con-12345678', createdAt: 1, updatedAt: 1, offFor: [] };
    const stored = parseStoredConnector({ ...raw, maxCallsPerTask: 7 });
    expect(stored?.name).toBe('gh');
    expect(stored && 'maxCallsPerTask' in stored).toBe(false);
    const local = parseConnectorShape({ ...draft(), transport: 'stdio', remote: undefined, secrets: [], stdio: { command: '/usr/bin/true', args: [], env: {} }, maxCallsPerTask: 7 }, 'darwin');
    expect(local.ok && 'maxCallsPerTask' in local.connector).toBe(false);
  });
});

describe('saving a connection', () => {
  it('stores the connection, then its typed key marked as the connection\'s; the answer never carries the value', async () => {
    const r = await saveConnector({ connector: draft(), keyValues: { GH_MCP_TOKEN: TOKEN } }, deps);
    expect(r).toMatchObject({ ok: true, connector: { name: 'gh', missingKeys: [] } });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(secrets.isConnectorKey('GH_MCP_TOKEN')).toBe(true);
    expect(isConnectionKey('GH_MCP_TOKEN', { connectors: () => store, secretMarked: (n) => secrets.isConnectorKey(n) })).toBe(true);
  });

  const KEY_FILE = ['-----BEGIN MADE UP-----', 'd2FsbnV0LWdhcmRlbi01OA', '-----END MADE UP-----', ''];
  const env = (over: Partial<ConnectorDraft> = {}) => draft({ transport: 'stdio', remote: undefined, stdio: { command: '/usr/bin/true', args: [], env: {} }, secrets: [{ secret: 'GH_MCP_TOKEN', as: 'env' }], ...over });

  it('keeps a key file with its line breaks, and refuses one for a header', async () => {
    const value = KEY_FILE.join('\n');
    expect(await saveConnector({ connector: draft(), keyValues: { GH_MCP_TOKEN: value } }, deps)).toMatchObject({ ok: false, field: 'secrets', message: 'GH_MCP_TOKEN is sent in a header, which holds one line: this key has several.' });
    expect(secrets.has('GH_MCP_TOKEN')).toBe(false);
    // Nor may another field hold it, without its breaks or as a one-line field has it.
    for (const as of ['', ' ']) expect(await saveConnector({ connector: env({ purpose: KEY_FILE.join(as).trim() }), keyValues: { GH_MCP_TOKEN: value } }, deps)).toMatchObject({ ok: false, message: expect.stringContaining('A field holds a key') });
    const r = await saveConnector({ connector: env(), keyValues: { GH_MCP_TOKEN: value } }, deps);
    expect(r.ok && [r.connector.missingKeys, r.connector.cutKeys]).toEqual([[], undefined]);
    // Nor once it is stored: this connection made remote, or a remote one that shares the key.
    const id = r.ok ? r.connector.id : '';
    for (const as of ['', ' ']) expect(await saveConnector({ connector: { ...env({ purpose: KEY_FILE.join(as).trim() }), id } }, deps), as).toMatchObject({ ok: false, message: expect.stringContaining('A field holds a key') });
    const why = { ok: false, field: 'secrets', message: 'GH_MCP_TOKEN is sent in a header, which holds one line: this key has several.' };
    expect(await saveConnector({ connector: { ...draft(), id } }, deps)).toMatchObject(why);
    expect(await saveConnector({ connector: draft({ name: 'gh2' }) }, deps)).toMatchObject(why);
    expect((await saveConnector({ connector: { ...draft(), id }, keyValues: { GH_MCP_TOKEN: TOKEN } }, deps)).ok).toBe(true);
    expect(await saveConnector({ connector: env({ name: 'gh3' }), keyValues: { GH_MCP_TOKEN: value } }, deps)).toMatchObject({ ok: false, message: 'GH_MCP_TOKEN is sent in a header by the connection gh, which holds one line: this key has several.' });
    expect((await saveConnector({ connector: { ...env(), id }, keyValues: { GH_MCP_TOKEN: value } }, deps)).ok).toBe(true);
    expect(secrets.release({ names: ['GH_MCP_TOKEN'] }, { actor: 'owner', purpose: 'terminal' })).toMatchObject({ ok: true, env: { GH_MCP_TOKEN: value } });
  });

  it('marks a key file stored without its line breaks as cut, and no other key', async () => {
    for (const as of [' ', '']) {
      const r = await saveConnector({ connector: env({ name: as ? 'gh' : 'gh2' }), keyValues: { GH_MCP_TOKEN: KEY_FILE.join(as).trim() } }, deps);
      expect(r.ok && r.connector.cutKeys).toEqual(['GH_MCP_TOKEN']);
    }
    for (const ok of [TOKEN, KEY_FILE.join('\n'), KEY_FILE.join('\r\n'), KEY_FILE.join('\\n'), KEY_FILE.join('\\n ').trim(), '-----BEGIN MADE UP-----']) {
      expect(secrets.set('OTHER_TOKEN', ok).ok).toBe(true);
      expect(secrets.looksCut('OTHER_TOKEN')).toBe(false);
    }
  });

  it('a connection without its key saved yet reads Key missing', async () => {
    const r = await saveConnector({ connector: draft() }, deps);
    expect(r.ok && r.connector.missingKeys).toEqual(['GH_MCP_TOKEN']);
  });

  it('refuses a key name bots already use as a plain secret, and accepts one another connection owns', async () => {
    expect(secrets.set('NPM_TOKEN', 'npm_plain_value_123456').ok).toBe(true);
    const r = await saveConnector({ connector: draft({ secrets: [{ secret: 'NPM_TOKEN', as: 'header', header: 'Authorization', scheme: 'bearer' }] }) }, deps);
    expect(r).toMatchObject({ ok: false, code: 'key_in_use' });
    await saveConnector({ connector: draft(), keyValues: { GH_MCP_TOKEN: TOKEN } }, deps);
    expect((await saveConnector({ connector: draft({ name: 'gh2' }) }, deps)).ok).toBe(true);
  });

  it('refuses a literal holding a stored value or the value typed in the same save', async () => {
    expect(secrets.set('OTHER_TOKEN', 'other_secret_value_0987').ok).toBe(true);
    const stored = await saveConnector({ connector: draft({ remote: { url: 'https://api.example.com/mcp/', headers: { 'X-Note': 'other_secret_value_0987' } } }) }, deps);
    expect(stored).toMatchObject({ ok: false, field: 'connection' });
    const typed = await saveConnector({ connector: draft({ purpose: `uses ${TOKEN}` }), keyValues: { GH_MCP_TOKEN: TOKEN } }, deps);
    expect(typed).toMatchObject({ ok: false, field: 'connection' });
    expect(secrets.has('GH_MCP_TOKEN')).toBe(false);
  });

  it('refuses a stored value anywhere the owner wrote: the name, a field name, a tool name', async () => {
    expect(secrets.set('OTHER_TOKEN', 'zzqqvalue12345').ok).toBe(true);
    for (const d of [
      draft({ name: 'zzqqvalue12345' }),
      draft({ remote: { url: 'https://api.example.com/mcp/', headers: { 'zzqqvalue12345': 'x' } } }),
      draft({ tools: { mode: 'listed', allowed: ['zzqqvalue12345'] } }),
    ]) {
      expect(await saveConnector({ connector: d }, deps)).toMatchObject({ ok: false, field: 'connection' });
    }
  });

  it('a record on disk holding a stored value is dropped on read', async () => {
    await saveConnector({ connector: draft({ remote: { url: 'https://api.example.com/mcp/', headers: { 'X-Note': 'later_stored_value_1' } } }) }, deps);
    await store.flush();
    expect(newStore().list()).toHaveLength(1);
    expect(secrets.set('LATER_TOKEN', 'later_stored_value_1').ok).toBe(true);
    expect(newStore().list()).toEqual([]);
  });

  it('checks key ownership after the command lookup: a key bots got meanwhile is not adopted', async () => {
    const local: ConnectorDraft = { name: 'files', transport: 'stdio', stdio: { command: 'srv', args: [], env: {} }, secrets: [{ secret: 'RACE_TOKEN', as: 'env' }], tools: { mode: 'listed', allowed: ['x'] }, scope: { kind: 'all' }, enabled: true };
    const r = await saveConnector({ connector: local }, { ...deps, resolveCommand: async () => { secrets.set('RACE_TOKEN', 'race_plain_value_1'); return '/usr/bin/srv'; } });
    expect(r).toMatchObject({ ok: false, code: 'key_in_use' });
  });

  it('a resolved command that read validation would refuse is refused at save', async () => {
    const local: ConnectorDraft = { name: 'files', transport: 'stdio', stdio: { command: 'srv', args: [], env: {} }, secrets: [], tools: { mode: 'listed', allowed: ['x'] }, scope: { kind: 'all' }, enabled: true };
    const r = await saveConnector({ connector: local }, { ...deps, resolveCommand: async () => '/opt/odd (x86)/srv' });
    expect(r).toMatchObject({ ok: false, field: 'command' });
  });

  it('a value for a name the connection does not hold is refused', async () => {
    expect(await saveConnector({ connector: draft(), keyValues: { NPM_TOKEN: TOKEN } }, deps)).toMatchObject({ ok: false, field: 'secrets' });
  });

  it('resolves a bare command to an absolute path and refuses one that is not found', async () => {
    const local: ConnectorDraft = { name: 'files', transport: 'stdio', stdio: { command: 'npx', args: ['-y', 'x@1.0.0'], env: {} }, secrets: [], tools: { mode: 'listed', allowed: ['read_file'] }, scope: { kind: 'all' }, enabled: true };
    const r = await saveConnector({ connector: local }, deps);
    expect(r.ok && r.connector.stdio?.command).toBe('/usr/bin/npx');
    const missing = await saveConnector({ connector: { ...local, name: 'other' } }, { ...deps, resolveCommand: async () => null });
    expect(missing).toMatchObject({ ok: false, field: 'command' });
  });

  it('resolveConnectorCommand: absolute PATH entries only, an absolute path as given', async () => {
    const isExecutable = (p: string) => p === '/home/u/.local/bin/srv' || p === '/opt/srv';
    expect(await resolveConnectorCommand('srv', { platform: 'linux', pathVar: async () => 'bin:./x:/home/u/.local/bin', isExecutable })).toBe('/home/u/.local/bin/srv');
    expect(await resolveConnectorCommand('srv', { platform: 'linux', pathVar: async () => 'bin:.', isExecutable: () => true })).toBeNull();
    expect(await resolveConnectorCommand('/opt/srv', { platform: 'linux', isExecutable })).toBe('/opt/srv');
    expect(await resolveConnectorCommand('/opt/none', { platform: 'linux', isExecutable })).toBeNull();
  });
});

describe('removing a connection', () => {
  it('keeps its keys unless asked; a key another connection uses is kept either way', async () => {
    const one = await saveConnector({ connector: draft(), keyValues: { GH_MCP_TOKEN: TOKEN } }, deps);
    const two = await saveConnector({ connector: draft({ name: 'gh2' }) }, deps);
    const oneId = one.ok ? one.connector.id : '';
    const twoId = two.ok ? two.connector.id : '';
    expect(removeConnector({ id: oneId, deleteKeys: true }, deps)).toEqual({ ok: true, deletedKeys: [], keptKeys: ['GH_MCP_TOKEN'] });
    expect(secrets.has('GH_MCP_TOKEN')).toBe(true);
    expect(removeConnector({ id: twoId, deleteKeys: true }, deps)).toEqual({ ok: true, deletedKeys: ['GH_MCP_TOKEN'], keptKeys: [] });
    expect(secrets.has('GH_MCP_TOKEN')).toBe(false);
  });

  it('a kept key stays the connection\'s: still not a bot\'s plain secret', async () => {
    const one = await saveConnector({ connector: draft(), keyValues: { GH_MCP_TOKEN: TOKEN } }, deps);
    removeConnector({ id: one.ok ? one.connector.id : '', deleteKeys: false }, deps);
    expect(store.list()).toEqual([]);
    expect(isConnectionKey('GH_MCP_TOKEN', { connectors: () => store, secretMarked: (n) => secrets.isConnectorKey(n) })).toBe(true);
  });
});

describe('a connection\'s keys are not a bot\'s', () => {
  const secretDeps = () => ({ store: () => secrets, writer: () => null, ports: () => ({}), isConnectionKey: (n: string) => isConnectionKey(n, { connectors: () => store, secretMarked: (x) => secrets.isConnectorKey(x) }) });

  it('a bot\'s secret_list leaves them out; the operator sees them', async () => {
    await saveConnector({ connector: draft(), keyValues: { GH_MCP_TOKEN: TOKEN } }, deps);
    secrets.set('NPM_TOKEN', 'npm_plain_value_123456');
    const bot = { origin: 'local', bot: { workspaceId: 'ws-1', botId: A, role: 'lead' } } as unknown as RpcContext;
    const op = { origin: 'local', operator: true } as unknown as RpcContext;
    const names = (r: unknown) => (r as { secrets: Array<{ name: string }> }).secrets.map((s) => s.name);
    expect(names(handleSecretList({}, bot, secretDeps()))).toEqual(['NPM_TOKEN']);
    expect(names(handleSecretList({}, op, secretDeps())).sort()).toEqual(['GH_MCP_TOKEN', 'NPM_TOKEN']);
  });

  it('the owner\'s key modal cannot overwrite a connection\'s key', async () => {
    await saveConnector({ connector: draft() }, deps);
    expect(ownerSetSecret({ name: 'GH_MCP_TOKEN', value: 'another_value_123456' }, secretDeps())).toMatchObject({ ok: false, code: 'connection_key' });
    expect(secrets.has('GH_MCP_TOKEN')).toBe(false);
  });
});

describe('IPC', () => {
  it('answers only the main window\'s top frame and never throws', async () => {
    const mainFrame = {};
    const webContents = { mainFrame };
    const win = { isDestroyed: () => false, webContents } as unknown as Electron.BrowserWindow;
    const off = registerConnectorIpc(() => win, { ...deps, store: () => { throw new Error('boom'); } });
    const list = ipcHandlers.get(CONNECTOR_IPC.list)!;
    expect(await list({ sender: {}, senderFrame: mainFrame }, {})).toMatchObject({ ok: false, code: 'not_authorized' });
    expect(await list({ sender: webContents, senderFrame: {} }, {})).toMatchObject({ ok: false, code: 'not_authorized' });
    expect(await list({ sender: webContents, senderFrame: mainFrame }, {})).toMatchObject({ ok: false, code: 'error' });
    off();
    expect(ipcHandlers.size).toBe(0);
  });

  it('list: views with missing keys and why storing is refused', async () => {
    await saveConnector({ connector: draft() }, deps);
    expect(listConnectors(deps)).toMatchObject({ ok: true, connectors: [{ name: 'gh', missingKeys: ['GH_MCP_TOKEN'] }] });
  });
});

describe('bot.update', () => {
  it('refuses connection fields: bots never write the library', async () => {
    const s = new BotStore(path.join(dir, 'factory', 'bots.json'));
    s.load();
    const made = s.create({ workspaceId: 'ws-1', role: 'lead', name: 'Dev' } as never);
    expect(made.ok).toBe(true);
    const r = s.update(made.ok ? made.bot.id : '', { connectors: ['gh'] });
    expect(r).toMatchObject({ ok: false, code: 'invalid_argument' });
    await s.flush();
  });
});

describe('plain secret grants', () => {
  it('a grant naming a key that became a connection\'s is not minted, and does not resolve', async () => {
    const { mintSecretGrant, resolveSecretGrant, setSecretGrantSource, __resetSecretGrantsForTesting } = await import('../../../factory/secretGrants');
    const { setConnectorStore } = await import('../../../factory/connectorStore');
    const { setSecretStore } = await import('../../../factory/secretStore');
    const { beginBotWorkerSpawn } = await import('../../../agents/botWorkerMergeGuard');
    __resetSecretGrantsForTesting();
    setSecretStore(secrets);
    setConnectorStore(store);
    setSecretGrantSource(() => secrets);
    try {
      secrets.set('PLAIN_TOKEN', 'plain_value_1234567');
      const cwd = path.join(dir, 'wt');
      const grant = mintSecretGrant({ botId: A, taskId: 't-1', ownerWorkspaceId: 'ws-1', cwd, names: ['PLAIN_TOKEN'] });
      if (!grant.ok) throw new Error(grant.reason);
      // The key is deleted and its name is taken by a connection meanwhile.
      secrets.delete('PLAIN_TOKEN');
      await saveConnector({ connector: draft({ secrets: [{ secret: 'PLAIN_TOKEN', as: 'header', header: 'Authorization', scheme: 'bearer' }] }), keyValues: { PLAIN_TOKEN: 'connection_value_1' } }, deps);
      const release = beginBotWorkerSpawn('ws-1', cwd, { botId: A, taskId: 't-1' });
      const r = resolveSecretGrant(grant.id, { strictBotWorker: true, fanoutTaskOf: 'ws-1', cwd, spawns: [{ botId: A, taskId: 't-1' }] });
      release();
      expect(r.ok).toBe(false);
      expect(mintSecretGrant({ botId: A, taskId: 't-2', ownerWorkspaceId: 'ws-1', cwd, names: ['PLAIN_TOKEN'] })).toMatchObject({ ok: false });
    } finally {
      setSecretGrantSource(null);
      setConnectorStore(null);
      setSecretStore(null);
    }
  });
});

describe('a known key shape typed into an argument, the URL or an env value', () => {
  const GHP = `ghp_${'x'.repeat(36)}`;
  const SK = `sk-${'y'.repeat(40)}`;
  const GLPAT = `glpat-${'z'.repeat(24)}`;
  const AKIA = 'AKIAQWERTYUIOPASDFGH';
  const local = (over: Partial<NonNullable<ConnectorDraft['stdio']>> = {}): ConnectorDraft => ({
    name: 'files', transport: 'stdio', stdio: { command: 'npx', args: ['-y', 'srv'], env: {}, ...over }, secrets: [], tools: { mode: 'listed', allowed: [] }, scope: { kind: 'all' }, enabled: true,
  });
  const remote = (url: string) => draft({ secrets: [], remote: { url, headers: {} } });

  it('refuses each field kind, naming the field', async () => {
    expect(await saveConnector({ connector: local({ args: ['-y', `--token=${GHP}`] }) }, deps))
      .toMatchObject({ ok: false, code: 'invalid', field: 'args', message: 'Argument 2 looks like a key. Add it under Keys instead, so it is stored encrypted.' });
    expect(await saveConnector({ connector: remote(`https://api.example.com/mcp?token=${GHP}`) }, deps))
      .toMatchObject({ ok: false, field: 'url', message: 'The URL holds what looks like a key. Add it under Keys instead, so it is stored encrypted.' });
    for (const v of [SK, GLPAT]) {
      expect(await saveConnector({ connector: local({ env: { FOO: v } }) }, deps))
        .toMatchObject({ ok: false, field: 'env', message: 'FOO\'s value looks like a key. Add it under Keys instead, so it is stored encrypted.' });
    }
    expect(store.list()).toEqual([]);
  });

  it('does not use the random rule: an api_key query and long ids pass', async () => {
    expect((await saveConnector({ connector: remote('https://api.example.com/mcp?api_key=Q7vT2mXk9LpR4sWz8NbY3cHd') }, deps)).ok).toBe(true);
    expect((await saveConnector({ connector: local({ args: ['--id', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6'] }) }, deps)).ok).toBe(true);
  });

  it('keeps an existing record listing and saving unchanged after an Edit; only new text is refused', async () => {
    const old = store.save({ ...local({ args: ['-y', GHP], env: { FOO: SK } }), stdio: { command: '/usr/bin/npx', args: ['-y', GHP], env: { FOO: SK } } });
    const oldUrl = store.save({ ...remote(`https://api.example.com/mcp?k=${GHP}`), name: 'web' });
    if (!old.ok || !oldUrl.ok || !old.connector.stdio) throw new Error('setup');
    const oldStdio = old.connector.stdio;
    expect(listConnectors(deps)).toMatchObject({ ok: true, connectors: [{ name: 'files' }, { name: 'web' }] });
    const edited = await saveConnector({ connector: { ...old.connector, purpose: 'reads files' } }, deps);
    expect(edited).toMatchObject({ ok: true, connector: { stdio: { args: ['-y', GHP], env: { FOO: SK } } } });
    expect((await saveConnector({ connector: { ...oldUrl.connector, purpose: 'web' } }, deps)).ok).toBe(true);
    const added = await saveConnector({ connector: { ...old.connector, stdio: { ...oldStdio, args: ['-y', GHP, GLPAT] } } }, deps);
    expect(added).toMatchObject({ ok: false, field: 'args', message: expect.stringContaining('Argument 3') });
    const changedEnv = await saveConnector({ connector: { ...old.connector, stdio: { ...oldStdio, env: { FOO: GLPAT } } } }, deps);
    expect(changedEnv).toMatchObject({ ok: false, field: 'env' });
  });

  it('passes a legacy argument stored with surrounding spaces on an unchanged Edit', async () => {
    const legacy = store.save({ ...local(), stdio: { command: '/usr/bin/npx', args: ['-y', ` ${GHP}`], env: {} } });
    if (!legacy.ok) throw new Error('setup');
    expect((await saveConnector({ connector: { ...legacy.connector, purpose: 'legacy' } }, deps)).ok).toBe(true);
  });

  it('does not echo an env name that is itself key-shaped', async () => {
    const res = await saveConnector({ connector: local({ env: { [AKIA]: SK } }) }, deps);
    expect(res).toMatchObject({ ok: false, field: 'env', message: 'An environment variable\'s value looks like a key. Add it under Keys instead, so it is stored encrypted.' });
  });

  it('never puts the value, or a slice of it, in a reply, a thrown error or a log line', async () => {
    const mainFrame = {};
    const webContents = { mainFrame };
    const win = { isDestroyed: () => false, webContents } as unknown as Electron.BrowserWindow;
    const logged: unknown[] = [];
    const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a) => { logged.push(...a); }));
    const logStore = new ConnectorStore(path.join(dir, 'factory', 'logged.json'), { botIds: () => bots, log: (m) => logged.push(m) });
    logStore.load();
    const ipcDeps = { ...deps, store: () => logStore };
    const off = registerConnectorIpc(() => win, ipcDeps);
    const save = ipcHandlers.get(CONNECTOR_IPC.save);
    if (!save) throw new Error('setup');
    const cases: Array<[ConnectorDraft, string, string]> = [
      [local({ args: [GHP] }), GHP, 'args'],
      [remote(`https://api.example.com/mcp?token=${GHP}`), GHP, 'url'],
      [local({ env: { FOO: SK } }), SK, 'env'],
      [local({ env: { FOO: GLPAT } }), GLPAT, 'env'],
      [local({ env: { [AKIA]: SK } }), SK, 'env'],
      [local({ env: { [AKIA]: SK } }), AKIA, 'env'],
    ];
    const replies: unknown[] = [];
    try {
      for (const [d, v, field] of cases) {
        let direct: unknown;
        try {
          direct = await saveConnector({ connector: d }, ipcDeps);
        } catch (err) {
          direct = { thrown: err instanceof Error ? err.message : String(err) };
        }
        const reply = await save({ sender: webContents, senderFrame: mainFrame }, { connector: d });
        expect(reply).toMatchObject({ ok: false, code: 'invalid', field });
        expect(direct).toMatchObject({ ok: false, field });
        replies.push(direct, reply);
        const text = JSON.stringify([direct, reply, logged.map(String)]);
        // No slice of 6 or more characters of the value appears anywhere.
        for (let i = 0; i + 6 <= v.length; i++) expect(text).not.toContain(v.slice(i, i + 6));
      }
    } finally {
      off();
      for (const s of spies) s.mockRestore();
      await logStore.flush().catch(() => undefined);
    }
    expect(replies).toHaveLength(cases.length * 2);
  });
});
