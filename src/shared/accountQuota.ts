// ─── Quota-aware account choice, shared by every provider ───────────────────
//
// One model for "which account should this launch run on": each account
// reports quota windows (fraction left, reset time); an account whose window
// is spent is skipped until it resets; the launch keeps its current account
// while that one has quota and otherwise moves to the account with the most
// left. When none has quota the launch is held, never retried in a loop.
//
// Providers feed it from their own source — Claude from the per-account
// usage API, Codex from the limits it records in each account's session
// files. Pure: no I/O, the caller passes the clock.

import type { QuotaProviderId } from './tokenUsage/quotaTypes';

export type QuotaProvider = QuotaProviderId;

export interface QuotaWindowReading {
  /** Fraction of the window still available, 0..1. */
  remaining: number;
  /** Epoch ms when the window resets; null when unknown. */
  resetAtMs: number | null;
}

export interface AccountQuotaReading {
  windows: QuotaWindowReading[];
  /** When the reading was taken (epoch ms). */
  capturedAtMs: number;
}

export interface QuotaVerdict {
  usable: boolean;
  /** Lowest remaining fraction across the windows; null when unknown. */
  remaining: number | null;
  /** Epoch ms the account is usable again; null when usable or unknown. */
  availableAtMs: number | null;
}

/** At or below this the window counts as spent (a hair above zero so a
 *  launch does not land on the last request of a window). */
export const QUOTA_FLOOR = 0.02;
/** How long a spent window with no reset time blocks, from the reading. */
export const UNKNOWN_RESET_BLOCK_MS = 5 * 60 * 60 * 1000;

export function evaluateQuota(reading: AccountQuotaReading | null, now: number, floor = QUOTA_FLOOR): QuotaVerdict {
  if (!reading || reading.windows.length === 0) return { usable: true, remaining: null, availableAtMs: null };
  let remaining: number | null = null;
  let blockedUntil: number | null = null;
  for (const w of reading.windows) {
    if (!Number.isFinite(w.remaining)) continue;
    const refilled = w.resetAtMs !== null && w.resetAtMs <= now;
    const left = refilled ? 1 : Math.max(0, Math.min(1, w.remaining));
    remaining = remaining === null ? left : Math.min(remaining, left);
    if (!refilled && left <= floor) {
      const until = w.resetAtMs ?? reading.capturedAtMs + UNKNOWN_RESET_BLOCK_MS;
      blockedUntil = blockedUntil === null ? until : Math.max(blockedUntil, until);
    }
  }
  if (blockedUntil !== null && blockedUntil > now) return { usable: false, remaining, availableAtMs: blockedUntil };
  return { usable: true, remaining, availableAtMs: null };
}

export interface QuotaCandidate {
  id: string;
  verdict: QuotaVerdict;
  /** The account this launch would use without rotation. */
  current: boolean;
}

export type QuotaChoice =
  | { kind: 'keep'; id: string | null }
  | { kind: 'switch'; id: string }
  | { kind: 'hold'; availableAtMs: number | null };

/**
 * Keep the current account while it has quota; else the usable account with
 * the most left (unknown ranks below any measured value); else hold with the
 * earliest time one frees up. No candidates → keep (nothing to rotate).
 */
export function chooseByQuota(candidates: readonly QuotaCandidate[]): QuotaChoice {
  if (candidates.length === 0) return { kind: 'keep', id: null };
  const current = candidates.find((c) => c.current);
  if (current?.verdict.usable) return { kind: 'keep', id: current.id };
  const usable = candidates.filter((c) => c.verdict.usable);
  if (usable.length === 0) {
    const times = candidates.map((c) => c.verdict.availableAtMs).filter((t): t is number => t !== null);
    return { kind: 'hold', availableAtMs: times.length > 0 ? Math.min(...times) : null };
  }
  const best = [...usable].sort((a, b) => (b.verdict.remaining ?? -1) - (a.verdict.remaining ?? -1))[0];
  return { kind: 'switch', id: best.id };
}

/** A leading `NAME=value` token: an env assignment for the command after it. */
const ENV_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=/;

/** Whitespace-separated tokens of a launch line; a quoted span stays inside its token. */
function launchTokens(command: string | undefined): string[] {
  return command?.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? [];
}

/** Names of the `NAME=value` assignments in front of the launched command. */
export function launchInlineEnvKeys(command: string | undefined): string[] {
  const keys: string[] = [];
  for (const token of launchTokens(command)) {
    const m = token.match(ENV_ASSIGNMENT);
    if (!m) break;
    keys.push(m[1]);
  }
  return keys;
}

/** First token of a typed launch line after any `NAME=value` prefix, as a
 *  lower-case stem (`claude`, `codex`, `agy`). */
export function launchStem(command: string | undefined): string {
  const token = launchTokens(command).find((t) => !ENV_ASSIGNMENT.test(t)) ?? '';
  const unquoted = token.replace(/^(["'])(.*)\1$/, '$2');
  return unquoted.split(/[\\/]/).pop()?.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '') ?? '';
}

// What makes a launch something other than a new agent session: resuming one
// (its conversation already lives on an account), or a management
// subcommand. From `claude --help` / `codex --help` / `agy --help` (1.2.15). `codex exec` (alias `e`)
// is a new session that spends quota, so it is not listed.
const NON_SESSION_FLAGS: Record<QuotaProvider, ReadonlySet<string>> = {
  claude: new Set(['--resume', '-r', '--continue', '-c', '--version', '-v', '--help', '-h']),
  codex: new Set(['--version', '-V', '--help', '-h']),
  agy: new Set(['--continue', '-c', '--conversation', '--version', '--help', '-h']),
};
const NON_SESSION_SUBCOMMANDS: Record<QuotaProvider, ReadonlySet<string>> = {
  claude: new Set([
    'agents', 'attach', 'auth', 'auto-mode', 'config', 'doctor', 'gateway', 'import', 'install', 'kill', 'login',
    'logout', 'logs', 'mcp', 'plugin', 'plugins', 'purge', 'respawn', 'rm', 'setup-token', 'stop', 'ultrareview',
    'update', 'upgrade',
  ]),
  codex: new Set([
    'agents', 'app', 'app-server', 'apply', 'archive', 'cloud', 'completion', 'debug', 'delete', 'doctor',
    'exec-server', 'features', 'fork', 'help', 'login', 'logout', 'mcp', 'migrate-rollouts', 'plugin',
    'queue', 'remote-control', 'resume', 'review', 'sandbox', 'unarchive', 'update',
  ]),
  agy: new Set([
    'agent', 'agents', 'changelog', 'help', 'install', 'mcp', 'mic-serve', 'models', 'plugin', 'plugins',
    'remote-control', 'update',
  ]),
};

/** Whether a `claude` / `codex` launch line starts a new agent session (the
 *  only kind quota rotation may move or hold). Options are matched by the
 *  part before `=`; only the FIRST positional argument can be a subcommand,
 *  so prompt words (`claude fix the install script`) never are. */
export function isNewSessionLaunch(vendor: QuotaProvider, command: string | undefined): boolean {
  const tokens = launchTokens(command);
  const args = tokens.slice(tokens.findIndex((t) => !ENV_ASSIGNMENT.test(t)) + 1).map((t) => t.replace(/["']/g, ''));
  if (args.some((a) => a.startsWith('-') && NON_SESSION_FLAGS[vendor].has(a.split('=')[0]))) return false;
  const first = args.find((a) => !a.startsWith('-'));
  return first === undefined || !NON_SESSION_SUBCOMMANDS[vendor].has(first);
}

/** Value of a launch option (`--model x` or `--model=x`), unquoted; null when absent. */
export function launchOptionValue(command: string | undefined, name: string): string | null {
  const tokens = launchTokens(command);
  const args = tokens.slice(tokens.findIndex((t) => !ENV_ASSIGNMENT.test(t)) + 1);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i].replace(/["']/g, '');
    if (arg === name) return args[i + 1]?.replace(/["']/g, '') ?? null;
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
  }
  return null;
}

/** Whether the line does more than launch the agent — chaining (`;`, `&&`,
 *  `||`, `|`, `&`, a newline) or redirection (`>`, `>>`, `<`) outside quotes,
 *  or command substitution (`$(`, backticks) outside single quotes — so
 *  replacing it would drop the rest. */
export function isCompoundLine(command: string | undefined): boolean {
  const line = command ?? '';
  // Substitution also runs inside double quotes; only single quotes stop it.
  return /[;&|<>\r\n`]|\$\(/.test(line.replace(/"[^"]*"|'[^']*'/g, ''))
    || /`|\$\(/.test(line.replace(/'[^']*'/g, ''));
}

/** Whether `env` sets `key` (non-empty). Windows env names are case-insensitive. */
export function envSetsKey(env: Record<string, string> | undefined, key: string, platform: string): boolean {
  if (!env) return false;
  const want = platform === 'win32' ? key.toUpperCase() : key;
  return Object.entries(env).some(([k, v]) => (platform === 'win32' ? k.toUpperCase() : k) === want && typeof v === 'string' && v !== '');
}

/** Text a held launch prints instead of starting the agent. Shell-neutral. */
export function heldLaunchNotice(provider: QuotaProvider, availableAtMs: number | null, scope: 'all' | 'active' | 'group' = 'all'): string {
  const at = availableAtMs ? new Date(availableAtMs).toLocaleString() : '';
  if (scope === 'group') {
    // No group name here: this line runs in a shell.
    const when = at ? ` The first one frees up at ${at}.` : '';
    return `echo "wmux: ${provider} was not started - every ${provider} account in this account group is out of quota.${when}"`;
  }
  if (scope === 'active') {
    const when = at ? ` It frees up at ${at}.` : '';
    return `echo "wmux: ${provider} was not started - the active ${provider} account is out of quota and wmux may not switch away from it.${when}"`;
  }
  const when = at ? ` The first one frees up at ${at}.` : '';
  return `echo "wmux: ${provider} was not started - every registered ${provider} account is out of quota.${when}"`;
}
