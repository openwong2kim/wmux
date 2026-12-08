// A chat-v2 pane's agent state as the daemon reports it (readChatAgentState:
// the phone chat bridge and main's reads). A chat driver reports its run state
// from its stream, not from hooks or the screen, and the agent is the one the
// chat record runs: Codex or Claude, named by its registry row (#3275).

import { agentRow } from '../../../shared/agentIdentity';
import type { ChatV2Agent, ChatV2Status } from '../../../shared/chatv2/ipc';
import type { Session } from '../../../shared/chatv2/session';
import type { AgentStatus } from '../../../shared/types';

export interface ChatDriverAgentState {
  agentName: string;
  agentStatus: AgentStatus;
  turn: { id: string; state: 'idle' | 'running'; startedAt?: number };
}

/** The state a live chat driver reports for its pane, or null when no driver
 *  runs or waits there (a stopped, failed or handed-off record). Pure. */
export function chatDriverAgentState(
  driverStatus: ChatV2Status | null | undefined,
  agent: ChatV2Agent,
  session: Readonly<Session> | null | undefined,
): ChatDriverAgentState | null {
  if (driverStatus !== 'starting' && driverStatus !== 'idle' && driverStatus !== 'running' && driverStatus !== 'needs-input') return null;
  const user = session ? [...session.blocks].reverse().find((block) => block.role === 'user') : undefined;
  const agentStatus: AgentStatus = driverStatus === 'running' ? 'running' : driverStatus === 'needs-input' ? 'awaiting_input' : 'idle';
  return {
    agentName: agentRow(agent)?.display ?? agent,
    agentStatus,
    turn: {
      id: `c2:${session?.id ?? ''}:${user?.id ?? '0'}`,
      state: agentStatus === 'idle' ? 'idle' : 'running',
      ...(user?.startedAt !== undefined ? { startedAt: user.startedAt } : {}),
    },
  };
}
