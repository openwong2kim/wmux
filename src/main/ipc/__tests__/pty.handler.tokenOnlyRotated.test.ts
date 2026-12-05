/**
 * #3266 — the no-daemon guard checks the account a quota switch picked.
 *
 * Without the daemon a pane gets no vault value, so a Claude launch on an
 * account that signs in only with a long-lived token is refused. A quota
 * switch names the account it picked on the create (`accountId`), and the
 * local spawn runs on it (PTYManager's override). The guard has to check that
 * account, not the workspace's bound one.
 *
 * pty.handler.ts imports electron and cannot be loaded under vitest: the wiring
 * is pinned structurally (house pattern), and the guard's own functions are run
 * on fakes for both directions.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ safeStorage: { isEncryptionAvailable: () => false } }));

import { vaultAccountsForCreate, vaultOnlyClaudeAccount, type AccountVaultEntry } from '../../account/accountVault';

const TOKEN: AccountVaultEntry = { name: 'CLAUDE_CODE_OAUTH_TOKEN', inject: true, usable: true } as AccountVaultEntry;
const accounts: Record<string, { name: string; configDir: string; vendor: 'claude'; vault: AccountVaultEntry[]; signedIn: boolean }> = {
  bound: { name: 'Bound', configDir: '/acc/bound', vendor: 'claude', vault: [], signedIn: true },
  tokenOnly: { name: 'Token only', configDir: '/acc/token', vendor: 'claude', vault: [TOKEN], signedIn: false },
};

/** The guard as the local create runs it: the bound account, with the spawn's account in place of its vendor's. */
async function guard(boundId: string, spawnId: string | undefined): Promise<string | null> {
  const spawn = spawnId ? { id: spawnId, vendor: accounts[spawnId].vendor } : undefined;
  return vaultOnlyClaudeAccount(
    vaultAccountsForCreate({ workspaceId: 'ws-1' }, undefined, (_ws, vendor) => (vendor === 'claude' ? boundId : undefined), spawn),
    {
      entries: (id) => accounts[id]?.vault ?? [],
      account: (id) => accounts[id],
      folderSignedIn: async (dir) => Object.values(accounts).some((a) => a.configDir === dir && a.signedIn),
    },
  );
}

describe('the no-daemon token-only guard on a rotated launch (#3266)', () => {
  it('a switch to a token-only account is refused though the bound one is signed in', async () => {
    expect(await guard('bound', 'tokenOnly')).toBe('Token only');
  });

  it('a switch away from a token-only bound account to a signed-in one launches', async () => {
    expect(await guard('tokenOnly', 'bound')).toBeNull();
    expect(await guard('tokenOnly', undefined)).toBe('Token only');
  });

  it('the local create passes the account the spawn runs on, read after the quota stage', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'handlers', 'pty.handler.ts'), 'utf-8');
    const staged = source.indexOf('const staged = await stageCreate(pool.options, botWorker, undefined, pool.pinned, localPlace);');
    const spawnAccount = source.indexOf("const spawnAccount = typeof options?.accountId === 'string' ? store.getAccount(options.accountId) : undefined;");
    expect(staged).toBeGreaterThan(-1);
    expect(spawnAccount).toBeGreaterThan(staged);
    expect(source).toContain('vaultAccountsForCreate(options, botWorker, (ws, vendor) => store.getBinding(ws, vendor), spawnAccount),');
  });
});
