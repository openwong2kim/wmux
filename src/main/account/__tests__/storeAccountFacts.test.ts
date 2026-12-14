// The per-vendor facts of the account-store agents (claude, codex): the
// variable that selects an account's config dir, the default folder an
// account is set up from, and the sign-in command Settings shows. Pinned as
// exact strings, the login command for every quoting hazard on both shells.
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import fs from 'node:fs';
import { agentRow } from '../../../shared/agentIdentity';
import { VENDOR_ENV_KEYS } from '../accountStore';
import { STORE_ACCOUNT_PROVIDERS } from '../storeAccountProviders';

const buildLoginCommand = (vendor: 'claude' | 'codex', dir: string) => STORE_ACCOUNT_PROVIDERS[vendor].loginCommand(dir);
const defaultSourceDir = (vendor: 'claude' | 'codex') => STORE_ACCOUNT_PROVIDERS[vendor].configDirEnv.defaultDir();

const HAZARDS = [
  `/plain/dir`,
  `/it's/dir`,
  `/a "quoted" dir`,
  `/with space/dir`,
  `/dollar$HOME/dir`,
  `/sub$(x)/dir`,
  '/back`tick`/dir',
  `/semi;colon/dir`,
  `C:\\Users\\%VAR%\\dir`,
  `/계정/アカウント/dir`,
];

const realPlatform = process.platform;
function onPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try { return fn(); } finally { Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true }); }
}

afterEach(() => { vi.restoreAllMocks(); });

describe('the account-store vendor facts', () => {
  it('select the config dir with CLAUDE_CONFIG_DIR and CODEX_HOME, and nothing else', () => {
    expect(VENDOR_ENV_KEYS).toEqual({ claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' });
    expect(Object.keys(VENDOR_ENV_KEYS)).toEqual(['claude', 'codex']);
  });

  it('set an account up from ~/.claude and ~/.codex', () => {
    vi.spyOn(os, 'homedir').mockReturnValue('/home/u');
    expect(defaultSourceDir('claude')).toBe(path.join('/home/u', '.claude'));
    expect(defaultSourceDir('codex')).toBe(path.join('/home/u', '.codex'));
  });

  it('build the sign-in command on posix', () => {
    const out = onPlatform('darwin', () => HAZARDS.map((d) => [buildLoginCommand('claude', d), buildLoginCommand('codex', d)]));
    expect(out).toMatchInlineSnapshot(`
      [
        [
          "CLAUDE_CONFIG_DIR='/plain/dir' claude auth login",
          "CODEX_HOME='/plain/dir' codex login",
        ],
        [
          "CLAUDE_CONFIG_DIR='/it'\\''s/dir' claude auth login",
          "CODEX_HOME='/it'\\''s/dir' codex login",
        ],
        [
          "CLAUDE_CONFIG_DIR='/a "quoted" dir' claude auth login",
          "CODEX_HOME='/a "quoted" dir' codex login",
        ],
        [
          "CLAUDE_CONFIG_DIR='/with space/dir' claude auth login",
          "CODEX_HOME='/with space/dir' codex login",
        ],
        [
          "CLAUDE_CONFIG_DIR='/dollar$HOME/dir' claude auth login",
          "CODEX_HOME='/dollar$HOME/dir' codex login",
        ],
        [
          "CLAUDE_CONFIG_DIR='/sub$(x)/dir' claude auth login",
          "CODEX_HOME='/sub$(x)/dir' codex login",
        ],
        [
          "CLAUDE_CONFIG_DIR='/back\`tick\`/dir' claude auth login",
          "CODEX_HOME='/back\`tick\`/dir' codex login",
        ],
        [
          "CLAUDE_CONFIG_DIR='/semi;colon/dir' claude auth login",
          "CODEX_HOME='/semi;colon/dir' codex login",
        ],
        [
          "CLAUDE_CONFIG_DIR='C:\\Users\\%VAR%\\dir' claude auth login",
          "CODEX_HOME='C:\\Users\\%VAR%\\dir' codex login",
        ],
        [
          "CLAUDE_CONFIG_DIR='/계정/アカウント/dir' claude auth login",
          "CODEX_HOME='/계정/アカウント/dir' codex login",
        ],
      ]
    `);
  });

  it('build the sign-in command on Windows', () => {
    const out = onPlatform('win32', () => HAZARDS.map((d) => [buildLoginCommand('claude', d), buildLoginCommand('codex', d)]));
    expect(out).toMatchInlineSnapshot(`
      [
        [
          "$env:CLAUDE_CONFIG_DIR='/plain/dir'; claude auth login",
          "$env:CODEX_HOME='/plain/dir'; codex login",
        ],
        [
          "$env:CLAUDE_CONFIG_DIR='/it''s/dir'; claude auth login",
          "$env:CODEX_HOME='/it''s/dir'; codex login",
        ],
        [
          "$env:CLAUDE_CONFIG_DIR='/a "quoted" dir'; claude auth login",
          "$env:CODEX_HOME='/a "quoted" dir'; codex login",
        ],
        [
          "$env:CLAUDE_CONFIG_DIR='/with space/dir'; claude auth login",
          "$env:CODEX_HOME='/with space/dir'; codex login",
        ],
        [
          "$env:CLAUDE_CONFIG_DIR='/dollar$HOME/dir'; claude auth login",
          "$env:CODEX_HOME='/dollar$HOME/dir'; codex login",
        ],
        [
          "$env:CLAUDE_CONFIG_DIR='/sub$(x)/dir'; claude auth login",
          "$env:CODEX_HOME='/sub$(x)/dir'; codex login",
        ],
        [
          "$env:CLAUDE_CONFIG_DIR='/back\`tick\`/dir'; claude auth login",
          "$env:CODEX_HOME='/back\`tick\`/dir'; codex login",
        ],
        [
          "$env:CLAUDE_CONFIG_DIR='/semi;colon/dir'; claude auth login",
          "$env:CODEX_HOME='/semi;colon/dir'; codex login",
        ],
        [
          "$env:CLAUDE_CONFIG_DIR='C:\\Users\\%VAR%\\dir'; claude auth login",
          "$env:CODEX_HOME='C:\\Users\\%VAR%\\dir'; codex login",
        ],
        [
          "$env:CLAUDE_CONFIG_DIR='/계정/アカウント/dir'; claude auth login",
          "$env:CODEX_HOME='/계정/アカウント/dir'; codex login",
        ],
      ]
    `);
  });

  it('each provider is for its own vendor, and its variable is the one the registry checks sign-in with', () => {
    for (const vendor of ['claude', 'codex'] as const) {
      const provider = STORE_ACCOUNT_PROVIDERS[vendor];
      expect(provider.vendor).toBe(vendor);
      expect(provider.configDirEnv.key).toBe(VENDOR_ENV_KEYS[vendor]);
      const status = agentRow(vendor)?.setup?.loginStatus;
      expect(status && status.read !== 'none' ? status.accountEnv : undefined).toBe(provider.configDirEnv.key);
    }
  });
});

// The facts live in the provider module only: the old spots must not grow
// their own copies again.
describe('the account-store vendor facts', () => {
  it('are not written out again where they used to be', () => {
    const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf8');
    expect(read('../ipc/handlers/account.handler.ts')).not.toMatch(/function buildLoginCommand\b|codex login|claude auth login/);
    expect(read('accountProvision.ts')).not.toMatch(/function defaultSourceDir\b|'\.codex'|'\.claude'/);
    expect(read('accountStore.ts')).not.toMatch(/claude:\s*'CLAUDE_CONFIG_DIR'|codex:\s*'CODEX_HOME'/);
  });
});

