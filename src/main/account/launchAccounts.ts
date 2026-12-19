// ─── Launch accounts: one seam for every agent a typed launch may gate ──────
//
// "May this typed launch run, and on which account": Claude and Codex answer it
// with a per-workspace binding (accounts.json, AccountRotationService), agy with
// its one machine-wide sign-in (AgyAccountService). Each row of the table below
// wraps that agent's own decision; accountQuotaGate applies the result with one
// shared hold and compound-line rule.
//
// Main-only. It sits beside AccountsProvider (storeAccountProviders.ts), which
// the daemon bundles and which stays keyed on config dirs; agy has none, so it
// is not a Vendor and never enters accounts.json. Members are added here as
// each is first used.

import { envSetsKey, isNewSessionLaunch, launchInlineEnvKeys } from '../../shared/accountQuota';
import type { AgentSlugWith } from '../../shared/agentIdentity';
import type { AccountQuotaGateDeps, QuotaLaunchOptions } from './accountQuotaGate';
import { getAccountRotationService, type LaunchPlace, type RotationDecision } from './AccountRotationService';
import { VENDOR_ENV_KEYS, type Vendor } from './accountStore';
import { AGY_LAUNCH_ACCOUNTS } from './agyLaunchAccounts';

/** The agents whose registry row declares an account mechanism (`accounts`): claude, codex, agy. */
export type LaunchAgent = AgentSlugWith<'accounts'>;

export type LaunchDecision =
  | { kind: 'keep' }
  /** agy: the machine-wide slot was already swapped, so no env and no account id. */
  | { kind: 'switch'; env?: Record<string, string>; accountId?: string }
  | { kind: 'hold'; availableAtMs: number | null; scope: 'all' | 'active' | 'group' };

export interface LaunchPrepareContext {
  /** The launch line after any fan-out model-env marker. */
  command: string;
  options: QuotaLaunchOptions;
  deps: AccountQuotaGateDeps;
}

export interface LaunchAccountsProvider {
  readonly agent: LaunchAgent;
  /** 'workspace' = per-workspace binding (claude/codex); 'machine' = one sign-in for the machine (agy). */
  readonly scope: 'workspace' | 'machine';
  /** Prefix of the gate's log lines for this agent. */
  readonly logTag: string;
  /** null = this launch is not gated (not a new session, the launch names its account, WSL for agy). */
  prepareLaunch(ctx: LaunchPrepareContext): Promise<LaunchDecision | null>;
  /** Reset time from a quota sensor for a held pane whose limit row named none. */
  exhaustedResetAt?(): Promise<number | null>;
}

export function rotationToLaunchDecision(decision: RotationDecision): LaunchDecision {
  if (decision.kind === 'switch') return { kind: 'switch', env: decision.env, accountId: decision.accountId };
  if (decision.kind === 'hold') return { kind: 'hold', availableAtMs: decision.availableAtMs, scope: decision.grouped ? 'group' : 'all' };
  return { kind: 'keep' };
}

/**
 * Claude or Codex: a new session runs on the workspace's bound account, or on
 * another registered account with quota when rotation is on. A launch that
 * already names its account (the config-dir key inline or in the pane env, or
 * an account the create names) is the user's choice and is not gated.
 */
function storeAccountLaunch(vendor: Vendor): LaunchAccountsProvider {
  return {
    agent: vendor,
    scope: 'workspace',
    logTag: '[account-rotation]',
    async prepareLaunch({ command, options, deps }) {
      if (!isNewSessionLaunch(vendor, command)) return null;
      const key = VENDOR_ENV_KEYS[vendor];
      if (options.accountId !== undefined || launchInlineEnvKeys(command).includes(key)
        || envSetsKey(options.env, key, deps.platform ?? process.platform)) return null;
      const prepare = deps.prepareLaunch ?? ((v: Vendor, ws: string | undefined, p?: LaunchPlace) => getAccountRotationService().prepareLaunch(v, ws, p));
      // A WSL launch with no place given is one whose place is unknown, never a native one.
      const place = deps.place ?? (deps.wsl ? { wsl: null } : undefined);
      const decision = await (place ? prepare(vendor, options.workspaceId, place) : prepare(vendor, options.workspaceId));
      return rotationToLaunchDecision(decision);
    },
  };
}

export const LAUNCH_ACCOUNTS: { readonly [A in LaunchAgent]: LaunchAccountsProvider } = {
  claude: storeAccountLaunch('claude'),
  codex: storeAccountLaunch('codex'),
  agy: AGY_LAUNCH_ACCOUNTS,
};

/** The row for a launch stem, or undefined when wmux does not gate that program. */
export function launchAccountsFor(stem: string): LaunchAccountsProvider | undefined {
  return Object.prototype.hasOwnProperty.call(LAUNCH_ACCOUNTS, stem) ? LAUNCH_ACCOUNTS[stem as LaunchAgent] : undefined;
}
