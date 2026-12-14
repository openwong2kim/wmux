/**
 * Pins what an account's login status reads and returns, per vendor and
 * platform, through the two channels that ask for it: ACCOUNT_CREDENTIAL_STATUS
 * (the onboarding poll, a resolved configDir) and ACCOUNT_LIST (each stored
 * account's configDir as stored). Recorded before the status moves behind a
 * per-vendor provider, and unchanged after.
 *
 * Only fake, test-written credential-shaped files in a temp folder are read.
 * The macOS keychain is never reached: child_process is mocked fail-closed
 * (any call not scripted here throws and is recorded as a violation), and every
 * keychain case checks exactly one `security` call per read and its `-s`
 * service name. The platform is stubbed per case, so both the keychain branch
 * and the file branch run on every host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promisify } from 'node:util';

const cp = vi.hoisted(() => ({
  /** Scripted answers for `security`, in order: stdout, or an error to throw. */
  script: [] as Array<{ stdout: string } | Error>,
  /** The argument lists `security` was called with. */
  calls: [] as string[][],
  /** Any other child_process use, or a `security` call with nothing scripted. */
  violations: [] as string[],
}));

vi.mock('node:child_process', () => {
  const refuse = (name: string) => (...args: unknown[]) => {
    cp.violations.push(`${name} ${JSON.stringify(args[0])}`);
    throw new Error(`child_process.${name} is not scripted in this test`);
  };
  const execFile = vi.fn(refuse('execFile'));
  // claudeCredential reads the keychain through promisify(execFile), which uses promisify.custom.
  (execFile as unknown as Record<symbol, unknown>)[promisify.custom] = async (cmd: string, args: string[]) => {
    if (cmd !== 'security') { cp.violations.push(`execFile ${cmd}`); throw new Error(`execFile ${cmd} is not scripted`); }
    cp.calls.push(args);
    const next = cp.script.shift();
    if (next === undefined) { cp.violations.push(`unscripted security ${args.join(' ')}`); throw new Error('unscripted security call'); }
    if (next instanceof Error) throw next;
    return { stdout: next.stdout, stderr: '' };
  };
  const mod = {
    execFile, execFileSync: refuse('execFileSync'), spawn: refuse('spawn'), spawnSync: refuse('spawnSync'),
    exec: refuse('exec'), execSync: refuse('execSync'), fork: refuse('fork'),
  };
  return { ...mod, default: mod };
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ipcMain } from 'electron';
import { IPC } from '../../../../shared/constants';
import type { Account } from '../../../account/accountStore';
import { credentialFingerprint, macKeychainServiceName } from '../../../claude/claudeCredential';
import { registerAccountHandlers } from '../account.handler';

const h = vi.hoisted(() => ({ wmuxDir: '', accounts: [] as unknown[] }));

vi.mock('electron', () => ({
  clipboard: { readText: vi.fn(async () => ''), clear: vi.fn(async () => undefined) },
  ipcMain: { removeHandler: vi.fn(), handle: vi.fn() },
}));
/** Whether the sender is the main window's top frame; every case but the sender ones says yes. */
const sender = vi.hoisted(() => ({ isMain: vi.fn<(e: unknown, win: unknown) => boolean>(() => true) }));
vi.mock('../../mainWindowSender', () => ({ isMainWindowSender: sender.isMain }));
vi.mock('../../../../daemon/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../daemon/config')>()),
  getWmuxDir: () => h.wmuxDir,
}));
vi.mock('../../../account/accountStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../account/accountStore')>()),
  getAccountStore: () => ({ listAccounts: () => h.accounts, getBindings: () => ({}) }),
}));
vi.mock('../../../account/accountVault', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../account/accountVault')>()),
  appAccountVault: () => ({ list: () => [] }),
}));

const FAKE_TOKEN = `sk-ant-oat01-${'f'.repeat(40)}`;
/** A test-written, credential-shaped blob. Never a real credential. */
const CLAUDE_BLOB = JSON.stringify({ claudeAiOauth: { accessToken: FAKE_TOKEN, subscriptionType: 'max', expiresAt: 4_102_444_800_000 } });
const CODEX_BLOB = JSON.stringify({ tokens: { access_token: 'fake-codex-token' } });
const NOT_FOUND = Object.assign(new Error('security: The specified item could not be found in the keychain.'), {
  code: 44, stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.',
});

let tmp: string;
const realPlatform = process.platform;
const setPlatform = (p: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value: p, configurable: true });
const accountsRoot = () => path.join(h.wmuxDir, 'accounts');
/** Keychain checks for this case: the service each `security` call asked for, in order. */
let expectedServices: string[] | null = null;

function handler(channel: string): (e: unknown, a?: unknown) => Promise<unknown> {
  registerAccountHandlers();
  const call = vi.mocked(ipcMain.handle).mock.calls.find((c) => c[0] === channel);
  if (!call) throw new Error(`no ${channel} handler`);
  return call[1] as (e: unknown, a?: unknown) => Promise<unknown>;
}
const status = (vendor: unknown, configDir: unknown) => handler(IPC.ACCOUNT_CREDENTIAL_STATUS)({}, { vendor, configDir });
async function listStatus(vendor: 'claude' | 'codex', configDir: string): Promise<unknown> {
  h.accounts = [{ id: 'acct-1', vendor, name: 'A', configDir, createdAt: 1 } as unknown as Account];
  const list = await handler(IPC.ACCOUNT_LIST)({}) as { accounts: Array<{ status: unknown }> };
  return list.accounts[0]?.status;
}
function accountDir(name: string, files: Record<string, string> = {}): string {
  const dir = path.join(accountsRoot(), name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), body);
  return dir;
}
const canDenyReads = realPlatform !== 'win32' && process.getuid?.() !== 0;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-acct-status-'));
  h.wmuxDir = path.join(tmp, 'wmux');
  fs.mkdirSync(accountsRoot(), { recursive: true });
  h.accounts = [];
  cp.script = []; cp.calls = []; cp.violations = [];
  expectedServices = null;
  vi.mocked(ipcMain.handle).mockClear();
  sender.isMain.mockReset().mockReturnValue(true);
});

afterEach(() => {
  setPlatform(realPlatform);
  expect(cp.violations).toEqual([]);
  if (expectedServices) {
    // Exactly the scripted keychain reads, each for the service its configDir names.
    expect(cp.calls.map((args) => args[args.indexOf('-s') + 1])).toEqual(expectedServices);
    expect(cp.script).toEqual([]);
  } else {
    expect(cp.calls).toEqual([]);
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('codex: auth.json in the account dir (every platform)', () => {
  it('missing dir', async () => {
    expect(await status('codex', path.join(accountsRoot(), 'absent'))).toEqual({ loggedIn: false, stamp: null });
  });
  it('empty dir', async () => {
    expect(await status('codex', accountDir('empty'))).toEqual({ loggedIn: false, stamp: null });
  });
  it.runIf(canDenyReads)('unreadable file reads as not logged in, with no detail', async () => {
    const dir = accountDir('locked', { 'auth.json': CODEX_BLOB });
    fs.chmodSync(path.join(dir, 'auth.json'), 0o000);
    expect(await status('codex', dir)).toEqual({ loggedIn: false, stamp: null });
  });
  it('malformed file still reads as logged in: only its presence counts', async () => {
    const dir = accountDir('bad', { 'auth.json': '{not json' });
    expect(await status('codex', dir)).toEqual({ loggedIn: true, stamp: credentialFingerprint('{not json') });
  });
  it('valid shape', async () => {
    const dir = accountDir('ok', { 'auth.json': CODEX_BLOB });
    const result = await status('codex', dir) as { stamp: string };
    expect(result).toEqual({ loggedIn: true, stamp: credentialFingerprint(CODEX_BLOB) });
    expect(result.stamp).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('claude on linux and win32: .credentials.json in the account dir', () => {
  for (const platform of ['linux', 'win32'] as const) {
    it(`${platform}: missing dir, empty dir, malformed and valid`, async () => {
      setPlatform(platform);
      expect(await status('claude', path.join(accountsRoot(), 'absent'))).toEqual({ loggedIn: false, detail: 'not-found' });
      expect(await status('claude', accountDir('empty'))).toEqual({ loggedIn: false, detail: 'not-found' });
      expect(await status('claude', accountDir('bad', { '.credentials.json': '{not json' }))).toEqual({ loggedIn: false, detail: 'not-found' });
      expect(await status('claude', accountDir('ok', { '.credentials.json': CLAUDE_BLOB })))
        .toEqual({ loggedIn: true, subscriptionType: 'max', stamp: credentialFingerprint(CLAUDE_BLOB) });
    });
    it.runIf(canDenyReads)(`${platform}: an unreadable file is a read-error, named by its reason only`, async () => {
      setPlatform(platform);
      const dir = accountDir('locked', { '.credentials.json': CLAUDE_BLOB });
      fs.chmodSync(path.join(dir, '.credentials.json'), 0o000);
      expect(await status('claude', dir)).toEqual({ loggedIn: false, detail: 'read-error' });
    });
  }
});

describe('claude on darwin: the account dir\'s keychain item, never a file', () => {
  it('not found, garbage, empty and a valid blob', async () => {
    setPlatform('darwin');
    const dir = accountDir('mac');
    cp.script = [NOT_FOUND, { stdout: 'garbage' }, { stdout: '' }, { stdout: `${CLAUDE_BLOB}\n` }];
    expectedServices = Array(4).fill(macKeychainServiceName(dir));
    expect(await status('claude', dir)).toEqual({ loggedIn: false, detail: 'not-found' });
    expect(await status('claude', dir)).toEqual({ loggedIn: false, detail: 'not-found' });
    expect(await status('claude', dir)).toEqual({ loggedIn: false, detail: 'not-found' });
    expect(await status('claude', dir)).toEqual({ loggedIn: true, subscriptionType: 'max', stamp: credentialFingerprint(CLAUDE_BLOB) });
  });

  it('another keychain failure is a read-error, named by its reason only', async () => {
    setPlatform('darwin');
    const dir = accountDir('mac');
    cp.script = [Object.assign(new Error('security failed'), { code: 51, stderr: 'boom' })];
    expectedServices = [macKeychainServiceName(dir)];
    expect(await status('claude', dir)).toEqual({ loggedIn: false, detail: 'read-error' });
  });

  it('the service name follows each channel\'s own string: the poll resolves it, the account list does not', async () => {
    setPlatform('darwin');
    const dir = accountDir('mac');
    const trailing = `${dir}${path.sep}`;
    const dottedRaw = `${accountsRoot()}${path.sep}x${path.sep}..${path.sep}mac`;
    cp.script = [NOT_FOUND, NOT_FOUND, NOT_FOUND, NOT_FOUND];
    // The poll: path.resolve'd, so both spellings ask for the same item.
    await status('claude', trailing);
    await status('claude', dottedRaw);
    // The list: each stored configDir as stored, so each spelling hashes on its own.
    await listStatus('claude', trailing);
    await listStatus('claude', dottedRaw);
    expectedServices = [
      macKeychainServiceName(dir), macKeychainServiceName(dir),
      macKeychainServiceName(trailing), macKeychainServiceName(dottedRaw),
    ];
    expect(new Set(expectedServices).size).toBe(3);
  });
});

describe('the read guard, and edges it lets through as they are today', () => {
  it('refuses a dir outside accounts/, a .. escape and a non-vendor, reading nothing', async () => {
    setPlatform('darwin');
    const outside = fs.mkdtempSync(path.join(tmp, 'outside-'));
    fs.writeFileSync(path.join(outside, 'auth.json'), CODEX_BLOB);
    await expect(status('codex', outside)).rejects.toThrow('config directory is not an account directory');
    await expect(status('claude', path.join(accountsRoot(), '..', 'escape'))).rejects.toThrow('config directory is not an account directory');
    await expect(status('gemini', accountDir('g'))).rejects.toThrow('invalid vendor');
  });

  it('a refused read never reaches either vendor\'s status', async () => {
    const { STORE_ACCOUNT_LOGIN_STATUS } = await import('../../../account/storeAccountLoginStatus');
    const claude = vi.spyOn(STORE_ACCOUNT_LOGIN_STATUS.claude, 'credentialStatus');
    const codex = vi.spyOn(STORE_ACCOUNT_LOGIN_STATUS.codex, 'credentialStatus');
    try {
      await expect(status('codex', fs.mkdtempSync(path.join(tmp, 'outside-')))).rejects.toThrow();
      await expect(status('claude', path.join(accountsRoot(), '..', 'escape'))).rejects.toThrow();
      await expect(status('gemini', accountDir('g'))).rejects.toThrow();
      expect(claude).not.toHaveBeenCalled();
      expect(codex).not.toHaveBeenCalled();
    } finally {
      claude.mockRestore();
      codex.mockRestore();
    }
  });

  it('a configDir that is a file reads as not logged in', async () => {
    setPlatform('linux');
    const file = path.join(accountsRoot(), 'plain-file');
    fs.writeFileSync(file, 'x');
    expect(await status('codex', file)).toEqual({ loggedIn: false, stamp: null });
    // The stub only picks the loader's branch; the read itself hits the real host fs, where a
    // file used as a dir is ENOTDIR on POSIX (read-error) and ENOENT on Windows (not-found).
    expect(await status('claude', file)).toEqual({ loggedIn: false, detail: realPlatform === 'win32' ? 'not-found' : 'read-error' });
  });

  it.runIf(realPlatform !== 'win32')('a symlink inside accounts/ passes the lexical guard and is read where it points', async () => {
    const target = fs.mkdtempSync(path.join(tmp, 'elsewhere-'));
    fs.writeFileSync(path.join(target, 'auth.json'), CODEX_BLOB);
    const link = path.join(accountsRoot(), 'link');
    fs.symlinkSync(target, link);
    expect(await status('codex', link)).toEqual({ loggedIn: true, stamp: credentialFingerprint(CODEX_BLOB) });
  });
});

describe('the sender: only the main window gets an answer, like the account vault', () => {
  it('a main-window call returns the same result, with the event passed to the sender check', async () => {
    const dir = accountDir('ok', { 'auth.json': CODEX_BLOB });
    const event = { sender: 'main-window' };
    expect(await handler(IPC.ACCOUNT_CREDENTIAL_STATUS)(event, { vendor: 'codex', configDir: dir }))
      .toEqual({ loggedIn: true, stamp: credentialFingerprint(CODEX_BLOB) });
    expect(sender.isMain).toHaveBeenCalledWith(event, null);
  });

  it('another sender is refused as the vault refuses it, before the vendor and dir checks, reading nothing', async () => {
    setPlatform('darwin');
    sender.isMain.mockReturnValue(false);
    const { STORE_ACCOUNT_LOGIN_STATUS } = await import('../../../account/storeAccountLoginStatus');
    const claude = vi.spyOn(STORE_ACCOUNT_LOGIN_STATUS.claude, 'credentialStatus');
    const codex = vi.spyOn(STORE_ACCOUNT_LOGIN_STATUS.codex, 'credentialStatus');
    try {
      const event = { sender: 'other-window' };
      const vaultRefusal = await handler(IPC.ACCOUNT_VAULT_LIST)(event, { accountId: 'acct-1' }).catch((err: unknown) => err);
      expect(vaultRefusal).toBeInstanceOf(Error);
      const refused = { message: (vaultRefusal as Error).message, code: (vaultRefusal as { code?: unknown }).code };
      expect(refused.message).toMatch(/not allowed from this window$/);
      const refusalOf = async (args: unknown) => {
        const err = await handler(IPC.ACCOUNT_CREDENTIAL_STATUS)(event, args).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        return { message: (err as Error).message, code: (err as { code?: unknown }).code };
      };
      expect(await refusalOf({ vendor: 'claude', configDir: accountDir('mac') })).toEqual(refused);
      expect(await refusalOf({ vendor: 'codex', configDir: accountDir('ok', { 'auth.json': CODEX_BLOB }) })).toEqual(refused);
      // The sender check comes first: a bad vendor or an outside dir gets the same refusal.
      expect(await refusalOf({ vendor: 'gemini', configDir: accountDir('g') })).toEqual(refused);
      expect(await refusalOf({ vendor: 'codex', configDir: fs.mkdtempSync(path.join(tmp, 'outside-')) })).toEqual(refused);
      expect(sender.isMain).toHaveBeenCalledWith(event, null);
      expect(claude).not.toHaveBeenCalled();
      expect(codex).not.toHaveBeenCalled();
    } finally {
      claude.mockRestore();
      codex.mockRestore();
    }
  });
});
