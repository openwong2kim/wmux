import type { FleetRow } from '../../stores/selectors/fleet';
import type { AgentStatus } from '../../../shared/types';
import type { TurnStopper } from '../../../shared/hooks/signal-types';

// fleetTitle lives beside the board selector so the fleet.triage RPC titles
// rows exactly as this overlay does; re-exported for the existing imports.
export { fleetTitle } from '../../stores/selectors/fleet';

/**
 * The status word of a row whose turn was interrupted: who stopped it, from
 * Claude Code's Interrupt hook. Only while the pane is still at rest (idle, or
 * a waiting pane with no question): anything else it reports is newer news.
 * Another session is not named — the hook does not say which one.
 */
export function stoppedByLabel(
  stoppedBy: TurnStopper | undefined,
  agentStatus: AgentStatus,
  t: (key: string) => string,
): string | undefined {
  if (!stoppedBy || (agentStatus !== 'idle' && agentStatus !== 'waiting')) return undefined;
  return t(`fleet.status.stoppedBy.${stoppedBy}`);
}

export type FleetFilter = 'all' | 'attention' | 'running' | 'finished' | 'idle' | 'handOut' | 'tickets';

/** Status filters narrow the attention-board sections; they never re-derive
 * a status of their own, so a chip count always matches its section. */
export function matchesFleetFilter(row: FleetRow, filter: FleetFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'attention') return row.section === 'needsYou';
  // Tickets and To hand out items are not agent rows: those filters list them instead.
  if (filter === 'tickets' || filter === 'handOut') return false;
  return row.section === filter;
}
