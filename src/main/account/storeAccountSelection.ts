// Each account-store vendor's accounts, a workspace's bound account, and the
// switch to another, as one line each over the AccountStore. The store stays
// the single writer of accounts.json: its validation, errors and write queue
// are its own. Main only, beside storeAccountLoginStatus.ts and
// storeAccountQuota.ts; the daemon bundles the pure storeAccountProviders.ts,
// never this (an import-graph test holds that).

import type { Account, AccountStore, Vendor } from './accountStore';

/** A vendor's account list, binding and switch, over the store it is given. */
export interface StoreAccountSelection {
  /** The vendor's accounts, in the store's order. */
  list(store: Pick<AccountStore, 'listAccounts'>): Account[];
  /** The account the workspace is bound to for this vendor. */
  active(store: Pick<AccountStore, 'getBinding'>, workspaceId: string): string | undefined;
  /** Bind the workspace to the account for this vendor, or unbind it with undefined. */
  switchTo(store: Pick<AccountStore, 'setBinding'>, workspaceId: string, accountId: string | undefined): Promise<void>;
}

const selection = (vendor: Vendor): StoreAccountSelection => ({
  list: (store) => store.listAccounts().filter((a) => a.vendor === vendor),
  active: (store, workspaceId) => store.getBinding(workspaceId, vendor),
  switchTo: (store, workspaceId, accountId) => store.setBinding(workspaceId, vendor, accountId),
});

/** One entry per vendor: a vendor joins the account store only with its selection. */
export const STORE_ACCOUNT_SELECTION: { readonly [V in Vendor]: StoreAccountSelection } = {
  claude: selection('claude'),
  codex: selection('codex'),
};
