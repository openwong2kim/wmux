// #1904 ACP tier, first step: a managed ACP session's state as its pane's
// agent status, alongside the screen path and never instead of it.
//
// The status is derived from the session's phase alone. No agent-authored
// text, tool name, path or permission option ever reaches the event, so
// nothing downstream can read or answer the agent's request from it: a
// permission request stays on ChatSessionService's own path, answered by a
// person.
//
// Ranking: a pane whose identity a hook holds keeps the hook's status; an
// ACP event is never sent for it. Every other pane gets the ACP status on top
// of whatever the screen reads, as a detector read would. A session that never
// connects sends nothing; one that disconnects after announcing itself sends
// one fixed `error` and then nothing, so no `running` outlives it. Either way
// the pane's status is then what the screen and hooks make of it.

import type { AgentSlug } from '../../shared/agentIdentity';
import { agentSlugToDisplay } from '../../shared/agentIdentity';
import type { ManagedChatStatus } from '../../shared/transcript/chatSession';
import type { AgentEventStatus } from '../../main/pty/AgentDetector';

export type AcpPhase = ManagedChatStatus['phase'];

/** The `agent.event` payload an ACP session's pane gets: nothing else. */
export interface AcpStatusEvent {
  agent: string;
  status: AgentEventStatus;
  message: string;
  source: 'acp';
}

export interface AcpPaneStatusDeps {
  /** Whether a hook holds this pane's agent identity (HookIngest.authorityAgentFor). */
  hookOwns(paneId: string): boolean;
  broadcast(paneId: string, event: AcpStatusEvent): void;
}

const TURN_PHASES: ReadonlySet<AcpPhase> = new Set(['running', 'blocked']);

function statusFor(phase: AcpPhase, after: AcpPhase | undefined): { status: AgentEventStatus; message: string } | null {
  switch (phase) {
    case 'running': return { status: 'running', message: 'Working' };
    case 'blocked': return { status: 'awaiting_input', message: 'Approval requested' };
    case 'ready':
      return after !== undefined && TURN_PHASES.has(after)
        ? { status: 'complete', message: 'Turn complete' }
        : { status: 'waiting', message: 'Ready for input' };
    // Connecting, disconnected or unconfirmed: no status of its own.
    default: return null;
  }
}

export class AcpPaneStatus {
  /** Each pane's current phase, and the distinct phase before it. */
  private readonly phases = new Map<string, { phase: AcpPhase; after?: AcpPhase }>();
  /** The status last sent for each pane. */
  private readonly sent = new Map<string, AgentEventStatus>();

  constructor(private readonly deps: AcpPaneStatusDeps) {}

  /**
   * A managed session's phase, as ChatSessionService reports each change (it
   * reports one per streamed chunk too). `agent` is the registry agent its
   * provider runs; a provider that runs none (or a non-ACP transport) reports
   * nothing.
   */
  note(paneId: string, agent: AgentSlug | undefined, transport: string, phase: AcpPhase): void {
    const known = this.phases.get(paneId);
    const changed = known?.phase !== phase;
    const after = changed ? known?.phase : known?.after;
    if (changed) this.phases.set(paneId, { phase, after });
    if (!agent || transport !== 'acp') return;
    const next = statusFor(phase, after);
    if (!next) {
      if (changed && (phase === 'disconnected' || phase === 'unconfirmed')) {
        if (this.sent.has(paneId) && !this.deps.hookOwns(paneId)) {
          this.deps.broadcast(paneId, { agent: agentSlugToDisplay(agent), status: 'error', message: 'Agent disconnected', source: 'acp' });
        }
        // A later reconnect announces itself again.
        this.sent.delete(paneId);
      }
      return;
    }
    // A hook holds the pane: nothing is sent, and nothing is recorded as sent,
    // so the session's current status is announced once the hook lets go.
    if (this.deps.hookOwns(paneId)) return;
    // Identical consecutive statuses coalesce: a phase reported again sends nothing.
    if (this.sent.get(paneId) === next.status) return;
    this.sent.set(paneId, next.status);
    this.deps.broadcast(paneId, { agent: agentSlugToDisplay(agent), status: next.status, message: next.message, source: 'acp' });
  }

  /** The pane's managed session is gone. */
  forget(paneId: string): void {
    this.phases.delete(paneId);
    this.sent.delete(paneId);
  }
}
