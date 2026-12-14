/**
 * Pins every map from an account-store vendor to its config-dir variable, its
 * key order, and the exact output of each path that passes those variables on:
 * the automation launch, the phone pane's chosen-account prefix and its login
 * re-export, the workspace binding the daemon resolves, the WSL account mark,
 * and the desktop's replies to the daemon (`accounts.env`,
 * `accounts.envForAccount`), byte for byte. Recorded before the maps read one
 * shared source, and unchanged after.
 *
 * Account folders are test-written temp dirs whose name holds a space, a `'`
 * and a `$`, so the quoting of every typed line is pinned too.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PANE_ACCOUNT_ENV_KEY } from '../phonePaneAccount';
import {
  ACCOUNT_ENV_KEYS, ACCOUNT_ENV_VENDOR, ACCOUNT_VENDOR_ENV, WSL_ACCOUNT_KEYS_ENV, accountSourcedKeys, parseWslAccountKeys, setWslAccountKeys,
} from '../wslAccountMark';
import { agentRow } from '../agentIdentity';
import { STORE_ACCOUNT_ENV_KEYS, STORE_ACCOUNT_PROVIDERS } from '../../main/account/storeAccountProviders';
import { AccountStore, VENDOR_ENV_KEYS } from '../../main/account/accountStore';
import { handlePhoneAccounts } from '../../main/phone/PhoneAccounts';
import { resolveAccountEnv } from '../../daemon/automation/launch';
import { dropMissingAccountDirs, pinAccountEnv, withChosenAccountEnv } from '../../daemon/phone/paneAccountSpawn';
import { resolveWorkspaceAccountKeys, workspaceAccountEnv } from '../../daemon/phone/workspaceAccountEnv';
import { applyPaneAccount, resolvePaneAccount } from '../../daemon/phone/paneAccount';

const PHONE_PANE = 'web-0123abcd-0123-4abc-8def-0123456789ab';
let tmp: string;
/** Account folders whose names need quoting: a space, a `'` and a `$`. */
let claudeDir: string;
let codexDir: string;

function writeAccounts(dir: string, bindings: Record<string, Record<string, string>> = { 'ws-1': { claude: 'acct-c', codex: 'acct-x' } }): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({
    version: 1,
    accounts: [
      { id: 'acct-c', name: 'C', vendor: 'claude', configDir: claudeDir, createdAt: 1 },
      { id: 'acct-x', name: 'X', vendor: 'codex', configDir: codexDir, createdAt: 1 },
    ],
    bindings,
  }));
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-acct-env-'));
  claudeDir = path.join(tmp, "claude it's $HOME");
  codexDir = path.join(tmp, "codex it's $HOME");
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('the maps: values and key order', () => {
  it('every vendor → variable map is claude → CLAUDE_CONFIG_DIR, codex → CODEX_HOME, in that order', () => {
    const expected = '{"claude":"CLAUDE_CONFIG_DIR","codex":"CODEX_HOME"}';
    expect(JSON.stringify(PANE_ACCOUNT_ENV_KEY)).toBe(expected);
    expect(JSON.stringify(ACCOUNT_VENDOR_ENV)).toBe(expected);
    expect(JSON.stringify(STORE_ACCOUNT_ENV_KEYS)).toBe(expected);
    expect(JSON.stringify(VENDOR_ENV_KEYS)).toBe(expected);
    expect(STORE_ACCOUNT_PROVIDERS.claude.configDirEnv.key).toBe('CLAUDE_CONFIG_DIR');
    expect(STORE_ACCOUNT_PROVIDERS.codex.configDirEnv.key).toBe('CODEX_HOME');
  });

  it('the ordered key list and the reverse map', () => {
    expect(ACCOUNT_ENV_KEYS).toEqual(['CLAUDE_CONFIG_DIR', 'CODEX_HOME']);
    expect(JSON.stringify(ACCOUNT_ENV_VENDOR)).toBe('{"CLAUDE_CONFIG_DIR":"claude","CODEX_HOME":"codex"}');
  });

  it('the agent registry names the same variable for each account-store agent', () => {
    const accountEnv = (slug: string) => {
      const status = agentRow(slug)?.setup?.loginStatus;
      return status && status.read !== 'none' ? status.accountEnv : undefined;
    };
    expect(accountEnv('claude')).toBe('CLAUDE_CONFIG_DIR');
    expect(accountEnv('codex')).toBe('CODEX_HOME');
  });
});

describe('the automation launch: resolveAccountEnv', () => {
  it('each vendor gets exactly its own variable, the folder as written', () => {
    writeAccounts(tmp);
    expect(JSON.stringify(resolveAccountEnv(tmp, 'claude', 'acct-c'))).toBe(JSON.stringify({ ok: true, env: { CLAUDE_CONFIG_DIR: claudeDir } }));
    expect(JSON.stringify(resolveAccountEnv(tmp, 'codex', 'acct-x'))).toBe(JSON.stringify({ ok: true, env: { CODEX_HOME: codexDir } }));
    expect(resolveAccountEnv(tmp, 'codex', 'acct-c')).toEqual({ ok: false });
    expect(resolveAccountEnv(tmp, 'claude', undefined)).toEqual({ ok: true, env: {} });
  });
});

describe('the phone pane: the chosen-account prefix and the login re-export', () => {
  const env = () => ({ CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir });

  it('withChosenAccountEnv: POSIX prefix and PowerShell assignment, per vendor', () => {
    const q = (dir: string) => `'${dir.replace(/'/g, `'\\''`)}'`;
    const pq = (dir: string) => `'${dir.replace(/'/g, "''")}'`;
    expect(withChosenAccountEnv('claude', { env: env(), paneAccount: { vendor: 'claude' } }, 'claude'))
      .toBe(`CLAUDE_CONFIG_DIR=${q(claudeDir)} claude`);
    expect(withChosenAccountEnv('codex', { env: env(), paneAccount: { vendor: 'codex' } }, 'codex'))
      .toBe(`CODEX_HOME=${q(codexDir)} codex`);
    expect(withChosenAccountEnv('claude', { env: env(), paneAccount: { vendor: 'claude' } }, 'claude', 'pwsh'))
      .toBe(`$env:CLAUDE_CONFIG_DIR = ${pq(claudeDir)}; claude`);
    expect(withChosenAccountEnv('codex', { env: env(), paneAccount: { vendor: 'codex' } }, 'codex', 'pwsh'))
      .toBe(`$env:CODEX_HOME = ${pq(codexDir)}; codex`);
    expect(withChosenAccountEnv('codex', { env: env(), paneAccount: { vendor: 'claude' } }, 'codex')).toBe('codex');
    // The literal bytes for one folder, so the quoting itself is pinned.
    expect(withChosenAccountEnv('claude', { env: { CLAUDE_CONFIG_DIR: "/a b/it's $HOME" }, paneAccount: { vendor: 'claude' } }, 'claude'))
      .toBe("CLAUDE_CONFIG_DIR='/a b/it'\\''s $HOME' claude");
    expect(withChosenAccountEnv('claude', { env: { CLAUDE_CONFIG_DIR: "/a b/it's $HOME" }, paneAccount: { vendor: 'claude' } }, 'claude', 'pwsh'))
      .toBe("$env:CLAUDE_CONFIG_DIR = '/a b/it''s $HOME'; claude");
  });

  it('pinAccountEnv: CLAUDE_CONFIG_DIR before CODEX_HOME whatever the env order, quoted', () => {
    const reversed = { WMUX_WORKSPACE_ID: 'ws-1', CODEX_HOME: "/x y/it's $HOME", CLAUDE_CONFIG_DIR: "/a b/it's $HOME" };
    expect(pinAccountEnv(PHONE_PANE, '/bin/zsh', 'claude', reversed))
      .toBe("export CLAUDE_CONFIG_DIR='/a b/it'\\''s $HOME' CODEX_HOME='/x y/it'\\''s $HOME'; claude");
    expect(pinAccountEnv(PHONE_PANE, '/bin/bash', 'codex', { WMUX_WORKSPACE_ID: 'ws-1', CODEX_HOME: "/x y/it's $HOME" }))
      .toBe("export CODEX_HOME='/x y/it'\\''s $HOME'; codex");
    expect(pinAccountEnv(PHONE_PANE, '/bin/fish', 'codex', reversed)).toBe('codex');
  });

  it('dropMissingAccountDirs: checks CLAUDE_CONFIG_DIR, then CODEX_HOME', () => {
    const env = { WMUX_WORKSPACE_ID: 'ws-1', CODEX_HOME: path.join(tmp, 'gone x'), CLAUDE_CONFIG_DIR: path.join(tmp, 'gone c') };
    const warned: string[] = [];
    dropMissingAccountDirs(PHONE_PANE, env, (m) => warned.push(m));
    expect(warned).toEqual([
      `[phone] ${PHONE_PANE}: CLAUDE_CONFIG_DIR directory is gone; the pane falls back to the default credential`,
      `[phone] ${PHONE_PANE}: CODEX_HOME directory is gone; the pane falls back to the default credential`,
    ]);
    expect(env).toEqual({ WMUX_WORKSPACE_ID: 'ws-1' });
  });
});

describe('the workspace binding the daemon resolves', () => {
  it('headless: both keys from accounts.json, CLAUDE_CONFIG_DIR first; omitVendor leaves one out', async () => {
    writeAccounts(tmp);
    expect(JSON.stringify(await resolveWorkspaceAccountKeys('ws-1', null, undefined, tmp)))
      .toBe(JSON.stringify({ CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir }));
    expect(JSON.stringify(await resolveWorkspaceAccountKeys('ws-1', null, 'claude', tmp))).toBe(JSON.stringify({ CODEX_HOME: codexDir }));
  });

  it('a desktop answer: the known keys in list order, other keys ignored', async () => {
    const answer = { CODEX_HOME: codexDir, OTHER: '/x', CLAUDE_CONFIG_DIR: claudeDir };
    const desktop = { available: true, supports: () => false, request: async () => answer };
    expect(JSON.stringify(await resolveWorkspaceAccountKeys('ws-1', desktop, undefined, tmp)))
      .toBe(JSON.stringify({ CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir }));
    const typed = { available: true, supports: () => true, request: async () => ({ ok: true, env: answer }) };
    expect(JSON.stringify(await resolveWorkspaceAccountKeys('ws-1', typed, 'codex', tmp))).toBe(JSON.stringify({ CLAUDE_CONFIG_DIR: claudeDir }));
  });

  it('workspaceAccountEnv: the old account keys are dropped, then the resolved ones appended', async () => {
    writeAccounts(tmp, { 'ws-1': { codex: 'acct-x' } });
    const env = { CODEX_HOME: '/old x', PATH: '/bin', CLAUDE_CONFIG_DIR: '/old c', HOME: '/h' };
    expect(JSON.stringify(await workspaceAccountEnv(env, 'ws-1', null, undefined, tmp)))
      .toBe(JSON.stringify({ PATH: '/bin', HOME: '/h', CODEX_HOME: codexDir }));
  });
});

describe('the WSL account mark', () => {
  it('accountSourcedKeys, setWslAccountKeys and parseWslAccountKeys keep CLAUDE_CONFIG_DIR before CODEX_HOME', () => {
    const accountEnv = { CODEX_HOME: codexDir, CLAUDE_CONFIG_DIR: claudeDir };
    const env: Record<string, string> = { CODEX_HOME: codexDir, CLAUDE_CONFIG_DIR: claudeDir };
    expect(accountSourcedKeys(env, accountEnv)).toEqual(['CLAUDE_CONFIG_DIR', 'CODEX_HOME']);
    expect(accountSourcedKeys({ ...env, CLAUDE_CONFIG_DIR: '/profile' }, accountEnv)).toEqual(['CODEX_HOME']);
    setWslAccountKeys(env, ['CODEX_HOME', 'CLAUDE_CONFIG_DIR']);
    expect(env[WSL_ACCOUNT_KEYS_ENV]).toBe('CLAUDE_CONFIG_DIR,CODEX_HOME');
    expect(parseWslAccountKeys('CODEX_HOME, CLAUDE_CONFIG_DIR,OTHER')).toEqual(['CLAUDE_CONFIG_DIR', 'CODEX_HOME']);
  });
});

describe('desktop → daemon replies, byte for byte', () => {
  const deps = (dir: string) => {
    const store = new AccountStore(dir);
    store.load();
    return { store, usage: { getAll: () => [], refreshNow: async () => undefined } };
  };

  it('accounts.envForAccount: {"ok":true,"vendor":…,"env":{<its variable>:<folder>}}, and the daemon takes it as is', async () => {
    writeAccounts(tmp);
    const d = deps(tmp);
    const claude = await handlePhoneAccounts('accounts.envForAccount', { workspaceId: 'ws-1', accountId: 'acct-c' }, d);
    const codex = await handlePhoneAccounts('accounts.envForAccount', { workspaceId: 'ws-1', accountId: 'acct-x' }, d);
    expect(JSON.stringify(claude)).toBe(`{"ok":true,"vendor":"claude","env":{"CLAUDE_CONFIG_DIR":${JSON.stringify(claudeDir)}}}`);
    expect(JSON.stringify(codex)).toBe(`{"ok":true,"vendor":"codex","env":{"CODEX_HOME":${JSON.stringify(codexDir)}}}`);

    const bridge = (answer: unknown) => ({ available: true, supports: () => true, request: async () => answer });
    expect(await resolvePaneAccount(bridge(claude), 'ws-1', 'acct-c')).toEqual({ ok: true, account: { vendor: 'claude', dir: claudeDir } });
    expect(await resolvePaneAccount(bridge(codex), 'ws-1', 'acct-x')).toEqual({ ok: true, account: { vendor: 'codex', dir: codexDir } });
    // The other vendor's variable is not this vendor's answer.
    expect(await resolvePaneAccount(bridge({ ok: true, vendor: 'codex', env: { CLAUDE_CONFIG_DIR: codexDir } }), 'ws-1', 'acct-x'))
      .toMatchObject({ ok: false, refusal: { status: 503 } });
    expect(JSON.stringify(applyPaneAccount({ PATH: '/bin', CLAUDE_CONFIG_DIR: '/bound c', CODEX_HOME: '/bound x' }, { vendor: 'codex', dir: codexDir })))
      .toBe(JSON.stringify({ PATH: '/bin', CLAUDE_CONFIG_DIR: '/bound c', CODEX_HOME: codexDir }));
  });

  it('accounts.env, typed and untyped: CLAUDE_CONFIG_DIR then CODEX_HOME', async () => {
    writeAccounts(tmp);
    const d = deps(tmp);
    const both = `{"CLAUDE_CONFIG_DIR":${JSON.stringify(claudeDir)},"CODEX_HOME":${JSON.stringify(codexDir)}}`;
    expect(JSON.stringify(await handlePhoneAccounts('accounts.env', { workspaceId: 'ws-1', typed: true }, d))).toBe(`{"ok":true,"env":${both}}`);
    expect(JSON.stringify(await handlePhoneAccounts('accounts.env', { workspaceId: 'ws-1', typed: true, omitVendor: 'claude' }, d)))
      .toBe(`{"ok":true,"env":{"CODEX_HOME":${JSON.stringify(codexDir)}}}`);
    expect(JSON.stringify(await handlePhoneAccounts('accounts.env', { workspaceId: 'ws-1' }, d))).toBe(both);
  });
});
