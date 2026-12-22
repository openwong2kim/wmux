import { authLostKey, type AuthLostAgent } from '../shared/agentAuthLost';

/**
 * The panes whose own agent was seen signed out (its turn failed on the
 * sign-in, or it started signed out): a line typed into one only buys another
 * failed turn. Per pane, not per account: panes that share a config folder can
 * run on different sign-ins (a key or token given at spawn), so one pane's
 * failure says nothing about its neighbour. Memory only. A mark goes on the
 * first proof that the pane's account works, or with the pane's agent.
 */
export class SignedOutPanes {
  private readonly keys = new Map<string, string>();

  /** `sessionId` is empty for a loss no pane reported (a scheduled run). */
  note(sessionId: string, agent: AuthLostAgent, configDir: string | null): void {
    if (sessionId) this.keys.set(sessionId, authLostKey(agent, configDir));
  }

  works(agent: AuthLostAgent, configDir: string | null): void {
    const key = authLostKey(agent, configDir);
    for (const [id, k] of this.keys) if (k === key) this.keys.delete(id);
  }

  /** The pane's agent ended or was replaced, or the pane closed. */
  drop(sessionId: string): void {
    this.keys.delete(sessionId);
  }

  has(sessionId: string): boolean {
    return this.keys.has(sessionId);
  }
}
