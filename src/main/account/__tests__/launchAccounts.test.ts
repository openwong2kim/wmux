import { describe, expect, it, vi } from 'vitest';
import { LAUNCH_ACCOUNTS, launchAccountsFor, rotationToLaunchDecision, type LaunchAgent } from '../launchAccounts';
import type { AccountQuotaGateDeps } from '../accountQuotaGate';

describe('LAUNCH_ACCOUNTS', () => {
  it('has one row per gated agent, filed under its own name', () => {
    expect(Object.keys(LAUNCH_ACCOUNTS).sort()).toEqual(['agy', 'claude', 'codex']);
    for (const [agent, row] of Object.entries(LAUNCH_ACCOUNTS)) expect(row.agent).toBe(agent as LaunchAgent);
  });

  it('binds Claude and Codex per workspace and agy per machine', () => {
    expect(LAUNCH_ACCOUNTS.claude.scope).toBe('workspace');
    expect(LAUNCH_ACCOUNTS.codex.scope).toBe('workspace');
    expect(LAUNCH_ACCOUNTS.agy.scope).toBe('machine');
  });

  it('only agy names a reset time from a quota sensor', () => {
    expect(Object.values(LAUNCH_ACCOUNTS).filter((r) => r.exhaustedResetAt).map((r) => r.agent)).toEqual(['agy']);
  });

  it.each(['', 'gemini', 'constructor', 'toString', '__proto__', 'hasOwnProperty'])('gates no program called %j', (stem) => {
    expect(launchAccountsFor(stem)).toBeUndefined();
  });

  it.each(['claude', 'codex', 'agy'] as const)('finds the %s row', (stem) => {
    expect(launchAccountsFor(stem)).toBe(LAUNCH_ACCOUNTS[stem]);
  });
});

describe('rotationToLaunchDecision', () => {
  it('maps a switch, a hold and a grouped hold', () => {
    expect(rotationToLaunchDecision({ kind: 'keep' })).toEqual({ kind: 'keep' });
    expect(rotationToLaunchDecision({ kind: 'switch', accountId: 'b', env: { CODEX_HOME: '/b' } }))
      .toEqual({ kind: 'switch', accountId: 'b', env: { CODEX_HOME: '/b' } });
    expect(rotationToLaunchDecision({ kind: 'hold', availableAtMs: 5 })).toEqual({ kind: 'hold', availableAtMs: 5, scope: 'all' });
    expect(rotationToLaunchDecision({ kind: 'hold', availableAtMs: null, grouped: true })).toEqual({ kind: 'hold', availableAtMs: null, scope: 'group' });
  });
});

describe('the Claude and Codex rows', () => {
  const ask = (agent: 'claude' | 'codex', command: string, options = {}, deps: AccountQuotaGateDeps = {}) => {
    const prepareLaunch = vi.fn(async () => ({ kind: 'hold' as const, availableAtMs: null, grouped: true as const }));
    const run = LAUNCH_ACCOUNTS[agent].prepareLaunch({ command, options: { workspaceId: 'ws', ...options }, deps: { platform: 'darwin', prepareLaunch, ...deps } });
    return { prepareLaunch, run };
  };

  it('ask the rotation about a new session and translate its answer', async () => {
    const { prepareLaunch, run } = ask('codex', 'codex');
    expect(await run).toEqual({ kind: 'hold', availableAtMs: null, scope: 'group' });
    expect(prepareLaunch).toHaveBeenCalledWith('codex', 'ws');
  });

  it.each([
    ['a resume', 'claude --resume abc', {}],
    ['an inline config dir', 'CLAUDE_CONFIG_DIR=/x claude', {}],
    ['a config dir in the pane env', 'claude', { env: { CLAUDE_CONFIG_DIR: '/x' } }],
    ['an account the create names', 'claude', { accountId: 'a' }],
  ])('do not gate %s', async (_name, command, options) => {
    const { prepareLaunch, run } = ask('claude', command, options);
    expect(await run).toBeNull();
    expect(prepareLaunch).not.toHaveBeenCalled();
  });
});
