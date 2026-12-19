// ─── Quota gate for a typed Claude or Codex launch (PTY_CREATE) ─────────────
//
// Kept out of pty.handler.ts (which imports electron) so it can be tested.

import { splitModelEnvMarker } from '../../shared/workerLaunch';
import { stripPromptFileArgument } from '../../shared/promptFileArgument';
import { heldLaunchNotice, isCompoundLine, launchStem } from '../../shared/accountQuota';
import type { AgyLaunchDecision, AgyModelFamily } from '../../shared/agyAccounts';
import type { LaunchPlace, RotationDecision } from './AccountRotationService';
import type { Vendor } from './accountStore';
import { LAUNCH_ACCOUNTS, launchAccountsFor, type LaunchAccountsProvider } from './launchAccounts';

export interface QuotaLaunchOptions {
  workspaceId?: string;
  env?: Record<string, string>;
  initialCommand?: string;
  /** Agent-setup panes: they sign in to the default account the first-run
   *  card detects, so no rotation (see pty.handler PtyCreateOptions). */
  ignoreAccountBinding?: boolean;
  /** The account this pane runs on (pty.handler PtyCreateOptions): a choice
   *  already made, so no rotation; set by a switch, so the vault follows. */
  accountId?: string;
}

export interface AccountQuotaGateDeps {
  /** The pane runs in WSL: agy's account swap is the Windows Credential Manager slot, which an agy in WSL does not read. */
  wsl?: boolean;
  /** Where the launch runs (pty.handler launchPlace); absent for a native one. */
  place?: LaunchPlace;
  prepareLaunch?: (vendor: Vendor, workspaceId: string | undefined, place?: LaunchPlace) => Promise<RotationDecision>;
  /** agy branch: its machine-wide sign-in is handled by the agy account service. */
  prepareAgyLaunch?: (family: AgyModelFamily) => Promise<AgyLaunchDecision>;
  platform?: string;
}

/**
 * With "Switch accounts by quota" on, a new session (not a resume or a
 * management subcommand) runs on a registered account that still has quota
 * when the workspace's bound one is out, by setting the account's config dir
 * in this pane's env (applied after the binding). When no account has quota
 * the launch is replaced with a notice. A launch that already names its
 * account (the vendor's config-dir key in the pane/profile env, an inline
 * `KEY=… claude` prefix, or an account the create names) is the user's choice
 * and is left alone. A switch names its account on the create, so the pane
 * gets that account's vault (a token sign-in) instead of the bound one's. A fan-out
 * worker line's model-env marker is wmux's own prefix, not a user command:
 * the checks run on the launch after it, and a hold keeps it. Its prompt-file
 * argument is wmux's own read of the task prompt, not a command chain, so it
 * does not stop a hold. Never throws.
 */
export async function withAccountQuota<T extends QuotaLaunchOptions>(
  options: T | undefined,
  deps: AccountQuotaGateDeps = {},
): Promise<T | undefined> {
  if (!options?.initialCommand || options.ignoreAccountBinding === true) return options;
  const { marker, command } = splitModelEnvMarker(options.initialCommand);
  const provider = launchAccountsFor(launchStem(command));
  if (!provider) return options;
  return gateLaunch(provider, options, marker, command, deps);
}

/**
 * Ask the agent's row of the launch-accounts table about this launch and apply
 * its answer: a switch adds the account's env and names the account (an agy
 * switch has neither, so the launch is returned as it came); a hold replaces
 * the launch with a notice, unless the line runs other commands too.
 */
async function gateLaunch<T extends QuotaLaunchOptions>(
  provider: LaunchAccountsProvider,
  options: T,
  marker: string,
  command: string,
  deps: AccountQuotaGateDeps,
): Promise<T> {
  const { agent, logTag } = provider;
  try {
    const decision = await provider.prepareLaunch({ command, options, deps });
    if (!decision || decision.kind === 'keep') return options;
    if (decision.kind === 'switch') {
      if (decision.env === undefined && decision.accountId === undefined) return options;
      return { ...options, env: { ...options.env, ...decision.env }, accountId: decision.accountId };
    }
    // Holding replaces the launch; never drop commands chained after it.
    if (isCompoundLine(stripPromptFileArgument(command))) {
      console.warn(`${logTag} ${agent} accounts are all out of quota, but the launch line runs other commands too: launching unchanged`);
      return options;
    }
    console.warn(decision.scope === 'active'
      ? `${logTag} ${agent} launch held: the active ${agent} account is out of quota and may not be switched away from`
      : `${logTag} ${agent} launch held: every registered ${agent} account is out of quota`);
    return { ...options, initialCommand: marker + heldLaunchNotice(agent, decision.availableAtMs, decision.scope) };
  } catch (err) {
    console.warn(`${logTag} launch gate failed, launching unchanged: ${String(err)}`);
  }
  return options;
}

export interface AgyQuotaGateDeps {
  prepareLaunch?: (family: AgyModelFamily) => Promise<AgyLaunchDecision>;
}

/**
 * The agy branch of the launch gate. agy keeps one machine-wide sign-in, so the
 * agy account service may switch that sign-in to a registered account with
 * quota before the line runs (only with its switch on, never away from an
 * account picked by hand), judged on the quota of the model family the line
 * launches. The same rules as Claude and Codex apply: only a
 * new session is gated (not `--continue`, `--conversation` or a management
 * subcommand), a fan-out worker's model-env marker is kept, and a hold never
 * drops commands chained after the launch. Never throws.
 */
export async function withAgyAccountQuota<T extends QuotaLaunchOptions>(
  options: T | undefined,
  deps: AgyQuotaGateDeps = {},
): Promise<T | undefined> {
  if (!options?.initialCommand) return options;
  const { marker, command } = splitModelEnvMarker(options.initialCommand);
  if (launchStem(command) !== 'agy') return options;
  return gateLaunch(LAUNCH_ACCOUNTS.agy, options, marker, command, { prepareAgyLaunch: deps.prepareLaunch });
}
