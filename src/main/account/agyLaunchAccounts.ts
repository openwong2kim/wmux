// ─── agy's row of the launch-accounts table (launchAccounts.ts) ─────────────
//
// agy keeps one machine-wide sign-in, so AgyAccountService may swap that
// sign-in to a registered account with quota before the line runs (only with
// its switch on, never away from an account picked by hand), judged on the
// quota of the model family the line launches. agy keeps its own evaluation
// and chooser; this row only translates its decision. Main-only.

import { isNewSessionLaunch, launchOptionValue } from '../../shared/accountQuota';
import { agyModelFamily, type AgyLaunchDecision, type AgyModelFamily } from '../../shared/agyAccounts';
import { readAgyExhaustedResetAt } from '../quota/agyAdapter';
import { getAgyAccountService } from './AgyAccountService';
import type { LaunchAccountsProvider, LaunchDecision } from './launchAccounts';

/**
 * A switch carries no env and no account id: the slot is already swapped, and
 * an account id would route the Claude/Codex vault and pane-account plumbing
 * at an agy account.
 */
export function agyToLaunchDecision(decision: AgyLaunchDecision): LaunchDecision {
  if (decision.ok) return decision.switched ? { kind: 'switch' } : { kind: 'keep' };
  return { kind: 'hold', availableAtMs: decision.availableAtMs, scope: decision.reason === 'active-exhausted' ? 'active' : 'all' };
}

export const AGY_LAUNCH_ACCOUNTS: LaunchAccountsProvider = {
  agent: 'agy',
  scope: 'machine',
  logTag: '[agy-accounts]',
  async prepareLaunch({ command, deps }) {
    // An agy in WSL does not read the Windows Credential Manager slot the swap writes.
    if (deps.wsl || !isNewSessionLaunch('agy', command)) return null;
    // Only the quota of the model family this launch runs on decides (`--model`, else agy's Gemini default).
    const family = agyModelFamily(launchOptionValue(command, '--model'));
    const prepare = deps.prepareAgyLaunch ?? ((f: AgyModelFamily) => getAgyAccountService().prepareLaunch(f));
    return agyToLaunchDecision(await prepare(family));
  },
  exhaustedResetAt: () => readAgyExhaustedResetAt(),
};
