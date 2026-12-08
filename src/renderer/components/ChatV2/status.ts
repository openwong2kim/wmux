/**
 * A chat-v2 chat outside its pane. Its state reaches the store as a terminal
 * agent's does: the daemon's chat host publishes it through METADATA_UPDATE
 * (#3275, shared/chatv2/paneState.ts), so the sidebar roster, Fleet and
 * fleet.triage read it from the per-pty maps (`surfaceAgent`,
 * `surfaceAgentStatus`, the turn latch) whether or not its view is showing.
 * `surfaceChatHolds` says which agent's chat holds the pane.
 */
import { useStore } from '../../stores';
import type { ChatV2Agent } from '../../../shared/chatv2/ipc';
import { agentRow } from '../../../shared/agentIdentity';

/** The agent whose chat holds the pane, or undefined. */
function heldBy(ptyId: string): ChatV2Agent | undefined {
  return useStore.getState().surfaceChatHolds[ptyId];
}

/** True while a chat-v2 chat holds the pane: its anchor shell idling at a prompt is not "the agent left". */
export function chatHoldsPane(ptyId: string): boolean {
  return heldBy(ptyId) !== undefined;
}

/** The agent's display name, from its registry row. */
export function chatAgentName(agent: ChatV2Agent): string {
  return agentRow(agent)?.display ?? agent;
}

/** The label a terminal tab shows while a chat holds it in chat view; undefined = its own title. */
export function chatTabLabel(surface: { ptyId?: string; viewMode?: 'terminal' | 'chat'; userName?: string }, chatViewEnabled: boolean): string | undefined {
  if (!chatViewEnabled || surface.viewMode !== 'chat' || !surface.ptyId || surface.userName) return undefined;
  const agent = heldBy(surface.ptyId);
  return agent ? chatAgentName(agent) : undefined;
}

type TabSurface = Parameters<typeof chatTabLabel>[0];

/**
 * Re-renders the caller when the chat label of any of `surfaces` changes, and
 * only then. Read each label with chatTabLabel.
 */
export function useChatTabLabels(surfaces: readonly TabSurface[], chatViewEnabled: boolean): string {
  return useStore((s) => surfaces.map((surface) => (surface.ptyId && s.surfaceChatHolds[surface.ptyId] ? chatTabLabel(surface, chatViewEnabled) ?? '' : '')).join('\n'));
}
