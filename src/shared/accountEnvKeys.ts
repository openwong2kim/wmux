// The variable that selects each account-store vendor's config dir, in one
// place: the agent registry, the account-store provider (main), the daemon's
// spawn paths, the phone pane account and the WSL account mark all read it.
// No value imports, so the renderer can read it too.

import type { AccountStoreVendor } from './agentIdentity';

export type AccountEnvKey = 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME';

/** Each account-store vendor's config-dir variable. A vendor added to the
 *  account store without one here fails to compile. */
export const ACCOUNT_STORE_ENV_KEY = Object.freeze({
  claude: 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
} as const) satisfies Readonly<Record<AccountStoreVendor, AccountEnvKey>>;

/** The variables in a fixed order, CLAUDE_CONFIG_DIR first: the order every list of them keeps. */
export const ACCOUNT_STORE_ENV_KEY_LIST: readonly AccountEnvKey[] = Object.freeze([ACCOUNT_STORE_ENV_KEY.claude, ACCOUNT_STORE_ENV_KEY.codex]);
