// The agents with an account store (several signed-in accounts, each in its
// own config folder): the registry rows with `accounts: 'account-store'`.
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { Vendor } from '../../main/account/accountStore';
import type { LoginVendor } from '../../renderer/utils/accountLogin';
import { AGENT_ROWS } from '../agentIdentity';
import type { PaneAccountVendor } from '../phonePaneAccount';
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
});
