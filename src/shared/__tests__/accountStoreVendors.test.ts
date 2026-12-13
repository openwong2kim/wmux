// The agents with an account store (several signed-in accounts, each in its
// own config folder): the registry rows with `accounts: 'account-store'`.
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { Vendor } from '../../main/account/accountStore';
import type { LoginVendor } from '../../renderer/utils/accountLogin';
import fs from 'node:fs';
import path from 'node:path';
import { ACCOUNT_STORE_VENDORS, AGENT_ROWS, agentSlugsWithValue, isAccountStoreVendor, type AccountStoreVendor } from '../agentIdentity';
import { PANE_ACCOUNT_ENV_KEY, type PaneAccountVendor } from '../phonePaneAccount';
import type { AccountVendor } from '../wslAccountMark';

describe('the account-store agents', () => {
  it('are claude and codex, in that order', () => {
    expect(AGENT_ROWS.filter((a) => a.accounts === 'account-store').map((a) => a.slug)).toEqual(['claude', 'codex']);
  });

  it('are the vendors of the account store, sign-in, phone pane account and WSL account mark', () => {
    expectTypeOf<Vendor>().toEqualTypeOf<'claude' | 'codex'>();
    expectTypeOf<LoginVendor>().toEqualTypeOf<'claude' | 'codex'>();
    expectTypeOf<PaneAccountVendor>().toEqualTypeOf<'claude' | 'codex'>();
    expectTypeOf<AccountVendor>().toEqualTypeOf<'claude' | 'codex'>();
  });

  it('come from the registry: the list, the type and the check', () => {
    expect(ACCOUNT_STORE_VENDORS).toEqual(['claude', 'codex']);
    expectTypeOf<AccountStoreVendor>().toEqualTypeOf<'claude' | 'codex'>();
    expect(agentSlugsWithValue('accounts', 'agy-service')).toEqual(['agy']);
    for (const v of ['claude', 'codex']) expect(isAccountStoreVendor(v)).toBe(true);
    for (const v of ['agy', 'gemini', 'constructor', 'Claude', '', undefined, 1]) expect(isAccountStoreVendor(v)).toBe(false);
  });

  it('keep the phone wire values', () => {
    expect(PANE_ACCOUNT_ENV_KEY).toEqual({ claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' });
  });
});

// The six vendor types and loops now read the registry; none may go back to a
// hand-written claude/codex list. Scoped to these files: the same two names
// mean other things elsewhere (turn failures, schedules, sign-in loss).
const DERIVED_FILES = [
  'main/account/accountStore.ts',
  'renderer/components/Settings/AccountsSection.tsx',
  'renderer/components/Sidebar/WorkspaceAccountMenu.tsx',
  'renderer/utils/accountLogin.ts',
  'shared/phonePaneAccount.ts',
  'shared/wslAccountMark.ts',
];
const q = `['"]`;
const COPY = new RegExp(
  [
    `(?<!\\|\\s*)${q}claude${q}\\s*\\|\\s*${q}codex${q}(?!\\s*\\|)`,
    `\\[\\s*${q}claude${q}\\s*,\\s*${q}codex${q}\\s*,?\\s*\\]`,
    `===\\s*${q}claude${q}\\s*\\|\\|[^;\\n]*===\\s*${q}codex${q}`,
  ].join('|'),
);

describe('the account-store vendor list', () => {
  it('is not written out by hand in the files that read it from the registry', () => {
    const src = path.resolve(__dirname, '../..');
    expect(DERIVED_FILES.filter((f) => COPY.test(fs.readFileSync(path.join(src, f), 'utf8')))).toEqual([]);
  });

  it('catches the shapes it looks for', () => {
    for (const s of [`type V = 'claude' | 'codex';`, `for (const v of ['claude', 'codex'] as const)`, `return v === 'claude' || v === 'codex';`]) {
      expect(COPY.test(s), s).toBe(true);
    }
    for (const s of [`'claude' | 'codex' | 'agy'`, `['claude', 'codex', 'agy']`, `'gemini' | 'claude' | 'codex'`]) {
      expect(COPY.test(s), s).toBe(false);
    }
  });
});

