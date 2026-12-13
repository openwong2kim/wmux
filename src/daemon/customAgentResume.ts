// A pane that ran one of the operator's custom agents, recovered after a
// restart, comes back as a shell. The daemon remembers which custom agent it
// ran (`lastCustomAgent`, by stem and name only) so the pane can offer to open
// that agent's session picker again. The offer is the renderer's to make and
// main's to allow (customAgentApprovals.ts): the daemon starts nothing.

import type { AgentSlug } from '../shared/events';

export interface LastCustomAgent {
  stem: string;
  name: string;
  /** When it was last seen starting in the pane (epoch ms). */
  at: number;
}

export interface CustomResumeOffer {
  stem: string;
  name: string;
}

/**
 * The custom agent a recovered pane offers to resume, if any: the one it ran
 * last, unless a registry agent was seen in it later (that one's own pill
 * stands then). A registry name with no time on it predates the custom one.
 */
export function customResumeOffer(meta: {
  lastCustomAgent?: LastCustomAgent;
  lastDetectedAgent?: AgentSlug;
  lastDetectedAgentEvidence?: { at: number };
}): CustomResumeOffer | undefined {
  const last = meta.lastCustomAgent;
  if (!last || typeof last.stem !== 'string' || !last.stem || typeof last.name !== 'string') return undefined;
  if (meta.lastDetectedAgent && (meta.lastDetectedAgentEvidence?.at ?? 0) > last.at) return undefined;
  return { stem: last.stem, name: last.name };
}

/**
 * A registry agent started in the pane after its custom one: that agent is
 * now the one a restart offers, so the custom record goes. Its own name may
 * keep an older time stamp (a repeat of the same agent does not renew it), so
 * the order cannot be read off the stamps alone. True when something changed.
 */
export function forgetCustomAgentOnRegistryStart(meta: { lastCustomAgent?: LastCustomAgent }): boolean {
  if (!meta.lastCustomAgent) return false;
  delete meta.lastCustomAgent;
  return true;
}
