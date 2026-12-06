// #3275: a chat-v2 chat's state as its pane's agent state, published by the
// daemon's chat host through the channel terminal agents use (an
// `agent.event` stamped `source: 'chat'`), so the sidebar, Fleet, the tab and
// the notification path read a chat as they read a terminal agent, whether or
// not its view is showing.

import type { AgentStatus } from '../types';
import type { ChatV2Agent, ChatV2Binding } from './ipc';
import type { Session } from './session';
import { questionPromptTitle } from './userQuestion';
import { relativeToCwd } from './paths';

/**
 * One pane's chat state. `holds`: a live chat record (not a tombstone) holds
 * the pane; false once it is closed, handed off or gone, and then `status` is
 * `idle` and `agent` is the one that held it.
 */
export interface ChatPaneState {
  paneId: string;
  agent: ChatV2Agent;
  status: AgentStatus;
  holds: boolean;
  /**
   * While it waits on the person (`awaiting_input`): what it waits for, never
   * empty (chatPendingSummary). The notification body and the needs-you line.
   */
  pending?: string;
}

/** The longest pending summary sent. */
export const CHAT_PENDING_MAX = 200;

/**
 * What a chat waits on the person for: its question's title, or the oldest
 * undecided approval's call ("Waiting for approval: Write notes.txt", paths
 * shortened to the chat's directory as the chat shows them). Never empty. Pure.
 */
export function chatPendingSummary(session: Pick<Session, 'blocks' | 'pendingQuestion' | 'cwd'>): string {
  let text: string;
  const question = session.pendingQuestion;
  if (question) {
    text = `Waiting for your answer: ${question.title || questionPromptTitle(question.questions)}`;
  } else {
    const block = session.blocks.find((b) => b.approval && !b.approval.decided);
    const preview = block?.tool?.preview;
    let raw = (preview?.command ?? block?.tool?.title ?? block?.text ?? '').trim();
    // A title that is only the tool's name ("Write"): the file it acts on, as the chat shows it.
    if (!preview?.command && preview?.path && !raw.includes(preview.path)) raw = `${raw} ${preview.path}`.trim();
    text = block ? (raw ? `Waiting for approval: ${relativeToCwd(raw, session.cwd)}` : 'Waiting for approval') : 'Waiting for your answer';
  }
  text = text.replace(/\s+/g, ' ');
  return text.length > CHAT_PENDING_MAX ? `${text.slice(0, CHAT_PENDING_MAX - 1)}…` : text;
}

/** What a published pane state is: a change (`changed`), and whether it is announced. */
export interface ChatPaneEdge {
  changed: boolean;
  announce: boolean;
}

/**
 * Main → daemon, first-party: every pane a chat holds, with its state
 * (`{}` → `{ ok: true, panes: ChatPaneState[] }`). Main replays it into pane
 * metadata on connect and when the renderer loads, never as a notification.
 */
export const CHATV2_PANE_STATES_RPC = 'daemon.chatv2.paneStates';

/**
 * A held chat's agent status, or null when no live record holds the pane.
 * Running while a turn runs (or the driver starts), needs-you while an
 * approval or question waits; a turn that ran (or waited on the person) and
 * is over reads as finished until the next turn, as a terminal agent's Stop
 * does, and one that failed reads as an error. A resting chat (a restored one
 * included: no driver until the next send) is idle. Pure.
 */
export function chatPaneStatus(binding: ChatV2Binding | null | undefined, prev: AgentStatus | undefined): AgentStatus | null {
  if (!binding) return null;
  let status: AgentStatus;
  switch (binding.status) {
    case 'starting':
    case 'running': status = 'running'; break;
    case 'needs-input': status = 'awaiting_input'; break;
    case 'failed': status = 'error'; break;
    case 'stopped': status = binding.error ? 'error' : 'idle'; break;
    case 'idle': status = 'idle'; break;
    case 'handed-off': return null;
  }
  // A turn the person stopped settles, as a terminal agent's interrupt does: nothing to announce.
  if (status === 'idle' && binding.lastOutcome === 'interrupted') return 'idle';
  if (status === 'idle' && (prev === 'running' || prev === 'awaiting_input' || prev === 'complete')) status = 'complete';
  // The host drops the outcome when the next turn starts.
  if (binding.lastOutcome === 'failed' && (status === 'complete' || (status === 'idle' && prev === 'error'))) status = 'error';
  return status;
}

/**
 * Whether a change from `prev` to `status` is announced (toast, sound, OS
 * notification), as a terminal agent's turn is: needs-you, and the end of a
 * turn that ran or waited (finished, or failed). A driver failing to start or
 * exiting between turns is no turn's end. Pure.
 */
export function chatStatusAnnounced(status: AgentStatus, prev: AgentStatus | undefined): boolean {
  if (status === 'awaiting_input') return true;
  return (status === 'complete' || status === 'error') && (prev === 'running' || prev === 'awaiting_input');
}
