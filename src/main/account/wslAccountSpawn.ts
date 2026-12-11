// Which account variables of a WSL pane's resolved env an account decided,
// besides the workspace binding (shared/wslAccountMark accountSourcedKeys):
// a pane that names or rotates to an account (accountOverride), and a
// re-sign-in tab for an account a WSL pane reported signed out. Those panes
// run the account on its own home in the distro (shared/wslAccountHome.ts).

import { ACCOUNT_ENV_VENDOR, ACCOUNT_VENDOR_ENV, type AccountEnvKey } from '../../shared/wslAccountMark';
import { canonicalAccountFolder } from '../../shared/wslAccountHome';
import { isValidWslDistroName } from '../../shared/wslDistro';
import { validWslTarget, type WslTarget } from '../../shared/wslTarget';
import type { Account } from './accountStore';

const sameFolder = (a: string, b: string): boolean => canonicalAccountFolder(a) === canonicalAccountFolder(b);

export function paneAccountKeys(
  env: Readonly<Record<string, string>>,
  opts: {
    /** The account the pane runs on instead of the binding (named or rotated). */
    override?: Pick<Account, 'vendor' | 'configDir'>;
    /** The variable a re-sign-in tab asks to run as an account; unchecked input from the renderer. */
    requested?: unknown;
    /** The env the create supplied (the renderer's), which must name that account's folder. */
    supplied?: Readonly<Record<string, string>>;
    accounts: () => readonly Pick<Account, 'vendor' | 'configDir'>[];
  },
): AccountEnvKey[] {
  const keys: AccountEnvKey[] = [];
  const override = opts.override;
  if (override && env[ACCOUNT_VENDOR_ENV[override.vendor]] === override.configDir) keys.push(ACCOUNT_VENDOR_ENV[override.vendor]);
  const requested = opts.requested;
  if ((requested === 'CLAUDE_CONFIG_DIR' || requested === 'CODEX_HOME') && !keys.includes(requested)) {
    const dir = opts.supplied?.[requested];
    // Only a registered account's folder, and only while the pane still runs on it.
    if (dir && env[requested] === dir
      && opts.accounts().some((account) => account.vendor === ACCOUNT_ENV_VENDOR[requested] && sameFolder(account.configDir, dir))) {
      keys.push(requested);
    }
  }
  return keys;
}

/**
 * The refusal of a re-sign-in tab whose account cannot run on its own WSL home
 * (removed, or its folder no longer the pane's), or null. Opening it anyway
 * would land the sign-in in the distro's default home, for every unbound pane.
 */
export function requestedAccountRefusal(requested: unknown, keys: readonly AccountEnvKey[]): string | null {
  if (requested !== 'CLAUDE_CONFIG_DIR' && requested !== 'CODEX_HOME') return null;
  if (keys.includes(requested)) return null;
  return 'PTY_CREATE: this sign-in tab was not opened: its account is no longer registered here, so a sign-in in WSL would land in the distro\'s default account. Add the account again, then sign in.';
}

/**
 * Where a WSL re-sign-in tab runs when it names the Linux user whose home
 * reported signed out (#3549): that distro, as that user, so the sign-in lands
 * on the home the status line or the pane reported, not on the distro default
 * user's. Null when the tab names no user (it runs as the distro starts, as
 * before).
 *
 * The renderer does not choose a Linux user on its own: the user must be one
 * this run has seen in that distro, by a home's status (a sample, a hook or a
 * live pane after a restart; wslAccountState.ts) or by a live WSL pane. The
 * distro's spelling is taken from that evidence. Anything else is refused.
 */
export function wslSignInTarget(
  request: { user?: unknown; distro?: unknown; homeKey?: unknown },
  seen: ReadonlyArray<WslTarget>,
): { target: WslTarget } | { refusal: string } | null {
  if (request.user === undefined) return null;
  const { distro, homeKey } = request;
  const user = typeof request.user === 'string' ? request.user : '';
  if ((homeKey !== 'CLAUDE_CONFIG_DIR' && homeKey !== 'CODEX_HOME') || !isValidWslDistroName(distro) || !validWslTarget({ distribution: distro, user })) {
    return { refusal: 'PTY_CREATE: this sign-in tab was not opened: a WSL sign-in as a named Linux user needs an account and a WSL distribution.' };
  }
  const want = distro.toLowerCase();
  const match = seen.find((p) => validWslTarget(p) && p.distribution.toLowerCase() === want && p.user === user);
  if (!match) {
    return { refusal: `PTY_CREATE: this sign-in tab was not opened: no WSL pane in this run reported the Linux user ${user} in ${distro}. Sign in again from a WSL pane that runs as that user.` };
  }
  return { target: { distribution: match.distribution, user: match.user } };
}
