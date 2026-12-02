import type { FleetRow } from '../../stores/selectors/fleet';
import type { AgentSlug } from '../../../shared/agentIdentity';
import { PROMPT_CACHE_TTL_MAX_MINUTES, type PromptCacheTtlMinutes } from '../../../shared/types';

/**
 * How long an agent's prompt cache survives idle, in minutes, when the user
 * has not set one (Settings › Appearance). Only documented values belong here.
 *
 * Claude Code: 5. https://code.claude.com/docs/en/prompt-caching says the main
 * conversation gets a one-hour TTL on a Claude subscription within plan usage
 * and five minutes on usage credits, an API key or a cloud provider. wmux
 * cannot tell which billing a pane runs on, so the shorter value is the
 * default and the setting's description names the one-hour case.
 * Other agents publish no lifetime for their CLI sessions: unset, so their
 * rows keep today's order.
 */
export const PROMPT_CACHE_TTL_DEFAULT_MINUTES: PromptCacheTtlMinutes = { claude: 5 };

/** The agents the setting lists, in its order. */
export const PROMPT_CACHE_TTL_AGENTS: readonly AgentSlug[] = ['claude', 'codex', 'gemini'];

export { PROMPT_CACHE_TTL_MAX_MINUTES };

/** Effective lifetime in ms for an agent, or undefined when unknown or 0. */
export function promptCacheTtlMs(slug: AgentSlug | undefined, overrides: PromptCacheTtlMinutes): number | undefined {
  if (!slug) return undefined;
  const minutes = overrides[slug] ?? PROMPT_CACHE_TTL_DEFAULT_MINUTES[slug];
  return typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : undefined;
}

/**
 * When a waiting row's prompt cache is expected to go cold, or undefined when
 * that cannot be told. Only rows waiting on a person (a question or a pending
 * request) qualify; errors, stopped supervisors, unconfirmed and remote rows
 * do not. The start is the newer of the turn-end and last-activity stamps: a
 * question pauses a turn without stamping its end, and a turn-end stamp can
 * outlive the turn it belongs to when no 'running' withdraws it. Either stamp
 * is close to, not exactly, the start of the last request.
 */
export function promptCacheWarmUntil(
  row: FleetRow,
  stamps: { turnEndAt?: number; activityAt?: number },
  ttlMs: number | undefined,
): number | undefined {
  const pane = row.pane;
  if (ttlMs === undefined || row.section !== 'needsYou' || pane.remote) return undefined;
  if (pane.unverifiable || pane.supervision?.status === 'stopped') return undefined;
  if (pane.agentStatus !== 'awaiting_input' && pane.agentStatus !== 'waiting') return undefined;
  const valid = [stamps.turnEndAt, stamps.activityAt]
    .filter((at): at is number => typeof at === 'number' && Number.isFinite(at) && at > 0);
  return valid.length === 0 ? undefined : Math.max(...valid) + ttlMs;
}

/**
 * Needs you order by prompt-cache cool-down: rows still warm come first, the
 * one going cold soonest on top; ties and every other row (cold, or with no
 * known lifetime) keep their incoming order after them.
 */
export function orderByCacheWarmth<R>(rows: readonly R[], warmUntilOf: (row: R) => number | undefined, now: number): R[] {
  const warm: { row: R; until: number; index: number }[] = [];
  const rest: R[] = [];
  rows.forEach((row, index) => {
    const until = warmUntilOf(row);
    if (until !== undefined && until > now) warm.push({ row, until, index });
    else rest.push(row);
  });
  if (warm.length === 0) return rows as R[];
  warm.sort((a, b) => a.until - b.until || a.index - b.index);
  return [...warm.map((w) => w.row), ...rest];
}
