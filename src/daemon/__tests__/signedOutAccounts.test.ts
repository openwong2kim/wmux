import { describe, expect, it } from 'vitest';
import { SignedOutAccounts } from '../signedOutAccounts';

describe('SignedOutAccounts', () => {
  it('holds only panes on the lost account, until it works again', () => {
    const accounts = new SignedOutAccounts();
    accounts.note('claude', null);
    expect(accounts.has('claude', {})).toBe(true);
    expect(accounts.has('claude', { CLAUDE_CONFIG_DIR: '/accounts/b' })).toBe(false);
    expect(accounts.has('codex', {})).toBe(false);
    expect(accounts.has('gemini', {})).toBe(false);
    accounts.works('claude', '/accounts/b');
    expect(accounts.has('claude', undefined)).toBe(true);
    accounts.works('claude', null);
    expect(accounts.has('claude', {})).toBe(false);
  });
});
