// The per-vendor facts of the account-store agents (claude, codex) behind one
// interface, so the code that needs them looks a vendor up instead of
// branching on it. Pure: no file is read here and no credential is touched;
// the sign-in command is built from a path the caller already holds.

import path from 'node:path';
import os from 'node:os';
import type { Vendor } from './accountStore';
import { ACCOUNT_STORE_ENV_KEY } from '../../shared/accountEnvKeys';

/** What an account-store vendor provides. Members are added as each one is
 *  implemented for every vendor. */
export interface AccountsProvider<V extends Vendor = Vendor> {
  readonly vendor: V;
  /** The variable that selects an account's config dir, and the folder an
   *  account is set up from by default. */
  readonly configDirEnv: { readonly key: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME'; defaultDir(): string };
  /** The process-scoped sign-in command for one account's config dir. */
  loginCommand(configDir: string): string;
}

/** Default source config dir per vendor (where the user's existing setup lives). */
function defaultSourceDir(vendor: Vendor): string {
  return vendor === 'codex'
    ? path.join(os.homedir(), '.codex')
    : path.join(os.homedir(), '.claude');
}

/** Build the platform-correct, properly-escaped, process-scoped login command
 *  for a vendor + config dir (Codex/GLM review: was PowerShell-only + wrong
 *  codex subcommand + broke on quoted paths). Generated in MAIN because the
 *  renderer can't reliably see process.platform. */
function buildLoginCommand(vendor: Vendor, configDir: string): string {
  const win = process.platform === 'win32';
  if (win) {
    // PowerShell single-quote: escape ' by doubling it. Env set is scoped to
    // the current shell process, not persisted.
    const p = configDir.replace(/'/g, "''");
    return vendor === 'codex'
      ? `$env:CODEX_HOME='${p}'; codex login`
      : `$env:CLAUDE_CONFIG_DIR='${p}'; claude auth login`;
  }
  // POSIX: inline VAR=... prefix scopes the var to just this command. Escape '
  // by closing/reopening the quote.
  const p = configDir.replace(/'/g, `'\\''`);
  return vendor === 'codex'
    ? `CODEX_HOME='${p}' codex login`
    : `CLAUDE_CONFIG_DIR='${p}' claude auth login`;
}

const storeProvider = <V extends Vendor>(vendor: V, key: AccountsProvider['configDirEnv']['key']): AccountsProvider<V> => ({
  vendor,
  configDirEnv: { key, defaultDir: () => defaultSourceDir(vendor) },
  loginCommand: (configDir) => buildLoginCommand(vendor, configDir),
});

export const STORE_ACCOUNT_PROVIDERS: { readonly [V in Vendor]: AccountsProvider<V> } = {
  claude: storeProvider('claude', ACCOUNT_STORE_ENV_KEY.claude),
  codex: storeProvider('codex', ACCOUNT_STORE_ENV_KEY.codex),
};

/** Each vendor's config-dir variable, as a plain object with one own key per vendor. */
export const STORE_ACCOUNT_ENV_KEYS: Readonly<Record<Vendor, AccountsProvider['configDirEnv']['key']>> = {
  claude: STORE_ACCOUNT_PROVIDERS.claude.configDirEnv.key,
  codex: STORE_ACCOUNT_PROVIDERS.codex.configDirEnv.key,
};
