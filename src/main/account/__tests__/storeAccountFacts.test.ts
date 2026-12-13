// The per-vendor facts of the account-store agents (claude, codex): the
// variable that selects an account's config dir, the default folder an
// account is set up from, and the sign-in command Settings shows. Pinned as
// exact strings, the login command for every quoting hazard on both shells.
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ clipboard: {}, ipcMain: { removeHandler: vi.fn(), handle: vi.fn() } }));

import { buildLoginCommand } from '../../ipc/handlers/account.handler';
import { defaultSourceDir } from '../accountProvision';
import { VENDOR_ENV_KEYS } from '../accountStore';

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
});
