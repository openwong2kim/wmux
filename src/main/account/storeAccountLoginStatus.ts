// Each account-store vendor's login status for one account's config dir. Main
// only: this reads the vendor's credential file or (Claude on macOS) its
// keychain item, so it stays apart from storeAccountProviders.ts, which the
// daemon bundles through accountStore. Nothing in src/daemon imports it (an
// import-graph test holds that). The status is computed here and only its
// non-secret summary leaves: the token never does.

import fs from 'node:fs';
import path from 'node:path';
import type { Vendor } from './accountStore';
import { loadClaudeCredential, credentialFingerprint } from '../claude/claudeCredential';

export interface CredentialStatus {
  loggedIn: boolean;
  /** claude only: subscription tier when known (pro/max/team). */
  subscriptionType?: string | null;
  /** why not logged in / unsupported, for the UI. */
  detail?: string;
  /** Non-secret fingerprint of the stored credential (first 16 hex of sha256
   *  over the raw blob, computed here in main). Changes whenever the credential
   *  is rewritten, so a re-login can detect a FRESH login instead of passing on
   *  the stale credential it replaces. null when not logged in. */
  stamp?: string | null;
}

/** A vendor's login status for one account's config dir. */
export interface StoreAccountLoginStatus {
  credentialStatus(configDir: string): Promise<CredentialStatus>;
}

const claude: StoreAccountLoginStatus = {
  async credentialStatus(configDir) {
    const res = await loadClaudeCredential(configDir);
    if (res.ok) {
      return { loggedIn: true, subscriptionType: res.credential.subscriptionType, stamp: res.credential.fingerprint ?? null };
    }
    return { loggedIn: false, detail: res.reason };
  },
};

const codex: StoreAccountLoginStatus = {
  async credentialStatus(configDir) {
    // Codex has no public usage API in v1; login = auth.json presence in CODEX_HOME.
    let raw: string | null = null;
    try { raw = fs.readFileSync(path.join(configDir, 'auth.json'), 'utf8'); } catch { /* absent */ }
    return { loggedIn: raw !== null, stamp: raw !== null ? credentialFingerprint(raw) : null };
  },
};

/** One entry per vendor: a vendor joins the account store only with its login status. */
export const STORE_ACCOUNT_LOGIN_STATUS: { readonly [V in Vendor]: StoreAccountLoginStatus } = { claude, codex };
