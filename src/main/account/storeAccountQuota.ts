// Each account-store vendor's quota reading for one account. Main only: the
// Claude reading may refresh through AccountUsageService (a read of the usage
// endpoint), and the Codex one reads the account's session files, so it stays
// apart from storeAccountProviders.ts, which the daemon bundles through
// accountStore. Only AccountRotationService imports it, and nothing in
// src/daemon reaches it (an import-graph test holds both).

import path from 'node:path';
import type { AccountQuotaReading } from '../../shared/accountQuota';
import type { ClaudeUsageSource } from './AccountRotationService';
import type { Account, Vendor } from './accountStore';
import type { AccountUsageEntry } from './AccountUsageService';
import { readCodexRolloutLimits, type RolloutLimits } from '../quota/codexRollout';

const READING_MAX_AGE_MS = 10 * 60 * 1000;

/** What one reading may spend and use, built by the caller at the moment it reads. */
export interface QuotaReadContext {
  /** Time this reading may take; at or below 0 there is none left. */
  budgetMs: number;
  /** A launch: a stale Claude reading is refreshed first (Settings rows never refresh). */
  refresh: boolean;
  now: () => number;
  claudeUsage: ClaudeUsageSource | null | undefined;
  readCodexLimits: ((sessionsDir: string) => Promise<RolloutLimits | null>) | undefined;
}

/** A vendor's quota reading for one stored account. */
export interface StoreAccountQuota {
  reading(account: Account, ctx: QuotaReadContext): Promise<AccountQuotaReading | null>;
}

/** Null unless the account's last probe succeeded: a logged-out or erroring
 *  account's old snapshot says nothing about whether it can run a launch. */
export function claudeReading(entry: AccountUsageEntry | undefined): AccountQuotaReading | null {
  const s = entry?.snapshot;
  if (!s || entry.status !== 'ok') return null;
  const win = (pct: number | undefined, resetSec = 0) => (pct === undefined ? [] : [{
    remaining: 1 - Math.max(0, Math.min(100, pct)) / 100,
    resetAtMs: resetSec > 0 ? resetSec * 1000 : null,
  }]);
  // A window the account does not report (an Ultra plan has no 5h one) is left out.
  return { windows: [...win(s.sessionPct, s.sessionResetEpochSec), ...win(s.weeklyPct, s.weeklyResetEpochSec)], capturedAtMs: s.fetchedAtMs };
}

export function codexReading(limits: RolloutLimits | null): AccountQuotaReading | null {
  if (!limits) return null;
  const windows = [limits.primary, limits.secondary]
    .filter((w): w is NonNullable<typeof w> => w !== null)
    .map((w) => ({ remaining: 1 - Math.max(0, Math.min(100, w.usedPercent)) / 100, resetAtMs: w.resetsAtMs }));
  return { windows, capturedAtMs: limits.capturedAtMs };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(undefined), ms);
    t.unref?.();
    p.then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(undefined); });
  });
}

const claude: StoreAccountQuota = {
  async reading(account, ctx) {
    const usage = ctx.claudeUsage;
    if (!usage) return null;
    const find = () => usage.getAll().find((e) => e.accountId === account.id);
    const entry = find();
    // Age of the last SUCCESSFUL reading: a failed probe also bumps
    // entry.fetchedAtMs but leaves the old snapshot in place.
    const readAt = entry?.snapshot?.fetchedAtMs;
    const stale = !readAt || ctx.now() - readAt > READING_MAX_AGE_MS;
    if (ctx.refresh && stale && ctx.budgetMs > 0) await withTimeout(usage.refreshForLaunch(account.id), ctx.budgetMs);
    return claudeReading(find());
  },
};

const codex: StoreAccountQuota = {
  async reading(account, ctx) {
    if (ctx.budgetMs <= 0) return null;
    const read = ctx.readCodexLimits ?? ((dir: string) => readCodexRolloutLimits(dir));
    return codexReading(await withTimeout(read(path.join(account.configDir, 'sessions')), ctx.budgetMs) ?? null);
  },
};

/** One entry per vendor: a vendor joins the account store only with its quota reading. */
export const STORE_ACCOUNT_QUOTA: { readonly [V in Vendor]: StoreAccountQuota } = { claude, codex };
