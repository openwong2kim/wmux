/**
 * Pins what binding a workspace to an account-store account writes, through
 * the two callers that write it (IPC ACCOUNT_SET_BINDING and the phone's
 * accounts.bind), and what the account list and a workspace's binding read
 * back. Recorded before those calls go through a per-vendor table, and
 * unchanged after.
 *
 * Only a temp wmux dir is read and written. child_process is mocked
 * fail-closed and the global fetch throws; both must stay unused. Every
 * atomicWriteJSON call is recorded with its path and options.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  wmuxDir: '',
  writes: [] as Array<{ file: string; options: unknown }>,
  /** Each accounts.json write's bindings, in the order the writes ran. */
  bindingsWritten: [] as string[],
  childProcess: [] as string[],
}));

vi.mock('node:child_process', () => {
  const refuse = (name: string) => (...args: unknown[]) => {
    h.childProcess.push(`${name} ${JSON.stringify(args[0])}`);
    throw new Error(`child_process.${name} is not used in this test`);
  };
  const mod = {
    execFile: refuse('execFile'), execFileSync: refuse('execFileSync'), spawn: refuse('spawn'), spawnSync: refuse('spawnSync'),
    exec: refuse('exec'), execSync: refuse('execSync'), fork: refuse('fork'),
  };
  return { ...mod, default: mod };
});
vi.mock('electron', () => ({
  clipboard: { readText: vi.fn(async () => ''), clear: vi.fn(async () => undefined) },
  ipcMain: { removeHandler: vi.fn(), handle: vi.fn() },
}));
vi.mock('../../../daemon/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../daemon/config')>()),
  getWmuxDir: () => h.wmuxDir,
}));
vi.mock('../../../daemon/util/atomicWrite', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../daemon/util/atomicWrite')>();
  return {
    ...real,
    atomicWriteJSON: (async (file: string, data: unknown, options?: unknown) => {
      h.writes.push({ file, options });
      if (file.endsWith('accounts.json')) h.bindingsWritten.push(JSON.stringify((data as { bindings?: unknown }).bindings));
      return real.atomicWriteJSON(file, data, options as Parameters<typeof real.atomicWriteJSON>[2]);
    }) as typeof real.atomicWriteJSON,
  };
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ipcMain } from 'electron';
import { IPC } from '../../../shared/constants';
import { registerAccountHandlers } from '../../ipc/handlers/account.handler';
import { handlePhoneAccounts } from '../../phone/PhoneAccounts';
import { AccountRotationService } from '../AccountRotationService';
import { resolveBackgroundLaunch } from '../backgroundLaunchAccount';
import { __resetAccountStoreForTests, getAccountStore } from '../accountStore';

let tmp: string;
let globalFetchCalls: number;
const accountsFile = () => path.join(h.wmuxDir, 'accounts.json');
const groupsFile = () => path.join(h.wmuxDir, 'account-groups.json');

/** Claude and Codex accounts interleaved, so a per-vendor list has an order to keep. Each folder exists. */
let ACCOUNTS: Array<{ id: string; name: string; vendor: 'claude' | 'codex'; configDir: string; createdAt: number }>;
function makeAccounts(): typeof ACCOUNTS {
  const rows = [['acct-c1', 'C one', 'claude'], ['acct-x1', 'X one', 'codex'], ['acct-c2', 'C two', 'claude'], ['acct-x2', 'X two', 'codex'], ['acct-c3', 'C three', 'claude']] as const;
  return rows.map(([id, name, vendor], i) => {
    const configDir = path.join(tmp, 'acc', id);
    fs.mkdirSync(configDir, { recursive: true });
    return { id, name, vendor, configDir, createdAt: i + 1 };
  });
}
const GROUPS = `${JSON.stringify({ version: 1, groups: { 'acct-c2': 'Work' } }, null, 2)}\n`;

function seed(bindings: Record<string, Record<string, string>>): void {
  fs.writeFileSync(accountsFile(), JSON.stringify({ version: 1, accounts: ACCOUNTS, bindings }, null, 2));
  fs.writeFileSync(groupsFile(), GROUPS);
  __resetAccountStoreForTests();
}

/** The bytes accounts.json holds after a write with these bindings. */
const written = (bindings: Record<string, Record<string, string>>) =>
  JSON.stringify({ version: 1, accounts: ACCOUNTS, bindings }, null, 2);

function setBinding(args: unknown): Promise<unknown> {
  registerAccountHandlers();
  const call = vi.mocked(ipcMain.handle).mock.calls.find((c) => c[0] === IPC.ACCOUNT_SET_BINDING);
  if (!call) throw new Error('no ACCOUNT_SET_BINDING handler');
  return (call[1] as (e: unknown, a: unknown) => Promise<unknown>)({}, args);
}
const phoneBind = (payload: Record<string, unknown>) => handlePhoneAccounts('accounts.bind', payload, {
  store: getAccountStore(),
  usage: { getAll: () => [], refreshNow: async () => undefined },
});
const refusal = async (p: Promise<unknown>) => {
  const err = await p.then(() => null, (e: unknown) => e) as { message?: string; code?: unknown; name?: string } | null;
  return err && { name: err.name, message: err.message, code: err.code };
};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-acct-sel-'));
  h.wmuxDir = path.join(tmp, 'wmux');
  fs.mkdirSync(h.wmuxDir, { recursive: true });
  h.writes = [];
  h.bindingsWritten = [];
  h.childProcess = [];
  globalFetchCalls = 0;
  vi.stubGlobal('fetch', vi.fn(() => { globalFetchCalls += 1; throw new Error('the global fetch is not used in this test'); }));
  vi.mocked(ipcMain.handle).mockClear();
  ACCOUNTS = makeAccounts();
  seed({ 'ws-keep': { codex: 'acct-x1' } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  __resetAccountStoreForTests();
  expect(globalFetchCalls).toBe(0);
  expect(h.childProcess).toEqual([]);
  // The groups file is never rewritten by a binding.
  expect(fs.readFileSync(groupsFile(), 'utf8')).toBe(GROUPS);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const durableWrite = () => ({ file: accountsFile(), options: { durable: true } });
/** The writes to accounts.json (rotation's own settings file is written by the read tests' setup). */
const accountWrites = () => h.writes.filter((w) => w.file === accountsFile());

describe('the IPC caller: ACCOUNT_SET_BINDING', () => {
  it('bind, rebind and unbind each write accounts.json once, durably, with exactly these bytes', async () => {
    expect(await setBinding({ workspaceId: 'ws-1', vendor: 'claude', accountId: 'acct-c1' })).toEqual({ ok: true });
    expect(fs.readFileSync(accountsFile(), 'utf8')).toBe(written({ 'ws-keep': { codex: 'acct-x1' }, 'ws-1': { claude: 'acct-c1' } }));
    expect(await setBinding({ workspaceId: 'ws-1', vendor: 'codex', accountId: 'acct-x2' })).toEqual({ ok: true });
    expect(fs.readFileSync(accountsFile(), 'utf8')).toBe(written({ 'ws-keep': { codex: 'acct-x1' }, 'ws-1': { claude: 'acct-c1', codex: 'acct-x2' } }));
    expect(await setBinding({ workspaceId: 'ws-1', vendor: 'claude', accountId: 'acct-c3' })).toEqual({ ok: true });
    expect(fs.readFileSync(accountsFile(), 'utf8')).toBe(written({ 'ws-keep': { codex: 'acct-x1' }, 'ws-1': { claude: 'acct-c3', codex: 'acct-x2' } }));
    expect(await setBinding({ workspaceId: 'ws-1', vendor: 'claude' })).toEqual({ ok: true });
    expect(fs.readFileSync(accountsFile(), 'utf8')).toBe(written({ 'ws-keep': { codex: 'acct-x1' }, 'ws-1': { codex: 'acct-x2' } }));
    // The last vendor unbound removes the workspace's entry.
    expect(await setBinding({ workspaceId: 'ws-1', vendor: 'codex', accountId: undefined })).toEqual({ ok: true });
    expect(fs.readFileSync(accountsFile(), 'utf8')).toBe(written({ 'ws-keep': { codex: 'acct-x1' } }));
    expect(accountWrites()).toEqual(Array(5).fill(durableWrite()));
  });

  it('refusals: their exact message and code, and no write', async () => {
    const before = fs.readFileSync(accountsFile(), 'utf8');
    expect(await refusal(setBinding({ workspaceId: 'ws-1', vendor: 'claude', accountId: 'acct-none' })))
      .toEqual({ name: 'AccountError', message: '[UNKNOWN] account not found: acct-none', code: 'not-found' });
    expect(await refusal(setBinding({ workspaceId: 'ws-1', vendor: 'claude', accountId: 'acct-x1' })))
      .toEqual({ name: 'AccountError', message: '[UNKNOWN] account acct-x1 is codex, not claude', code: 'invalid' });
    expect(await refusal(setBinding({ workspaceId: 'ws-1', vendor: 'gemini', accountId: 'acct-c1' })))
      .toEqual({ name: 'AccountError', message: '[UNKNOWN] invalid vendor', code: 'invalid' });
    expect(await refusal(setBinding({ workspaceId: '__proto__', vendor: 'claude', accountId: 'acct-c1' })))
      .toEqual({ name: 'AccountError', message: '[UNKNOWN] invalid workspaceId', code: 'invalid' });
    expect(await refusal(setBinding({ workspaceId: 'ws-1', vendor: 'claude', accountId: null })))
      .toBeNull();
    // A null accountId is an unbind of nothing: one write, the same bytes.
    expect(accountWrites()).toEqual([durableWrite()]);
    expect(fs.readFileSync(accountsFile(), 'utf8')).toBe(written({ 'ws-keep': { codex: 'acct-x1' } }));
    expect(before).not.toBe('');
  });
});

describe('the phone caller: accounts.bind', () => {
  it('bind and unbind write the same bytes, once each', async () => {
    await phoneBind({ workspaceId: 'ws-2', vendor: 'codex', accountId: 'acct-x2' });
    expect(fs.readFileSync(accountsFile(), 'utf8')).toBe(written({ 'ws-keep': { codex: 'acct-x1' }, 'ws-2': { codex: 'acct-x2' } }));
    await phoneBind({ workspaceId: 'ws-2', vendor: 'codex', accountId: null });
    expect(fs.readFileSync(accountsFile(), 'utf8')).toBe(written({ 'ws-keep': { codex: 'acct-x1' } }));
    expect(accountWrites()).toEqual([durableWrite(), durableWrite()]);
  });

  it('refusals: their exact message and code, and no write', async () => {
    expect(await refusal(phoneBind({ workspaceId: 'ws-2', vendor: 'codex', accountId: 'acct-none' })))
      .toEqual({ name: 'AccountError', message: 'account not found: acct-none', code: 'not-found' });
    expect(await refusal(phoneBind({ workspaceId: 'ws-2', vendor: 'codex', accountId: 'acct-c1' })))
      .toEqual({ name: 'AccountError', message: 'account acct-c1 is claude, not codex', code: 'invalid' });
    expect(await refusal(phoneBind({ workspaceId: 'ws-2', vendor: 'gemini', accountId: 'acct-c1' })))
      .toEqual({ name: 'Error', message: 'invalid vendor', code: undefined });
    expect(await refusal(phoneBind({ workspaceId: '__proto__', vendor: 'codex', accountId: 'acct-x1' })))
      .toEqual({ name: 'Error', message: 'invalid workspace', code: undefined });
    expect(accountWrites()).toEqual([]);
    expect(fs.readFileSync(accountsFile(), 'utf8')).toBe(JSON.stringify({ version: 1, accounts: ACCOUNTS, bindings: { 'ws-keep': { codex: 'acct-x1' } } }, null, 2));
  });
});

describe('both callers share one write queue', () => {
  it('an IPC bind and a phone bind started together both land, in the order they were made', async () => {
    const ipc = setBinding({ workspaceId: 'ws-3', vendor: 'claude', accountId: 'acct-c2' });
    const phone = phoneBind({ workspaceId: 'ws-3', vendor: 'codex', accountId: 'acct-x1' });
    const ipc2 = setBinding({ workspaceId: 'ws-3', vendor: 'claude', accountId: 'acct-c1' });
    await Promise.all([ipc, phone, ipc2]);
    expect(fs.readFileSync(accountsFile(), 'utf8'))
      .toBe(written({ 'ws-keep': { codex: 'acct-x1' }, 'ws-3': { claude: 'acct-c1', codex: 'acct-x1' } }));
    expect(accountWrites()).toEqual([durableWrite(), durableWrite(), durableWrite()]);
    // One queue: each write starts from the one before it, in call order.
    expect(h.bindingsWritten).toEqual([
      JSON.stringify({ 'ws-keep': { codex: 'acct-x1' }, 'ws-3': { claude: 'acct-c2' } }),
      JSON.stringify({ 'ws-keep': { codex: 'acct-x1' }, 'ws-3': { claude: 'acct-c2', codex: 'acct-x1' } }),
      JSON.stringify({ 'ws-keep': { codex: 'acct-x1' }, 'ws-3': { claude: 'acct-c1', codex: 'acct-x1' } }),
    ]);
    expect(getAccountStore().getBinding('ws-3', 'claude')).toBe('acct-c1');
  });
});

describe('the reads: the account list and a workspace\'s binding', () => {
  it('each vendor\'s accounts keep the store\'s order', async () => {
    const rotation = new AccountRotationService({ dataDir: tmp, dirExists: () => true });
    await rotation.setEnabled('claude', true);
    await rotation.setEnabled('codex', true);
    expect((await rotation.rows('claude')).map((r) => r.accountId)).toEqual(['acct-c1', 'acct-c2', 'acct-c3']);
    expect((await rotation.rows('codex')).map((r) => r.accountId)).toEqual(['acct-x1', 'acct-x2']);
  });

  it('a workspace\'s binding as rotation and a background launch read it', async () => {
    const rotation = new AccountRotationService({ dataDir: tmp, dirExists: () => true });
    await rotation.setEnabled('codex', true);
    // Bound to acct-x1, alone in its group, with no reading: the launch keeps.
    expect(await rotation.prepareLaunch('codex', 'ws-keep')).toEqual({ kind: 'keep' });
    // Unbound workspace: keep, without reading.
    expect(await rotation.prepareLaunch('codex', 'ws-none')).toEqual({ kind: 'keep' });
    const off = { getSettings: () => ({ claude: false, codex: false }), prepareLaunch: async () => ({ kind: 'keep' as const }), cachedVerdict: async () => null };
    expect(await resolveBackgroundLaunch('ws-keep', 'codex', { resuming: false }, { rotation: off }))
      .toEqual({ kind: 'run', env: { CODEX_HOME: ACCOUNTS[1].configDir }, accountId: 'acct-x1' });
    expect(await resolveBackgroundLaunch('ws-keep', 'claude', { resuming: false }, { rotation: off }))
      .toEqual({ kind: 'run', env: {}, accountId: null });
    expect(accountWrites()).toEqual([]);
  });
});
