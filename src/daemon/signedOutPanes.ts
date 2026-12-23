import { authLostKey, type AuthLostAgent, type SignedOutAccount } from '../shared/agentAuthLost';

/**
 * The panes whose own agent was seen signed out (its turn failed on the
 * sign-in, or it started signed out): a line typed into one only buys another
 * failed turn. Per pane, not per account: panes that share a config folder can
 * run on different sign-ins (a key or token given at spawn), so one pane's
 * failure says nothing about its neighbour. Memory only. A mark goes on the
 * first proof that the pane's account works, or with the pane's agent.
 */
export class SignedOutPanes {
  private readonly panes = new Map<string, { agent: AuthLostAgent; configDir: string | null }>();

  /** `sessionId` is empty for a loss no pane reported (a scheduled run). */
  note(sessionId: string, agent: AuthLostAgent, configDir: string | null): void {
    if (sessionId) this.panes.set(sessionId, { agent, configDir });
  }

  works(agent: AuthLostAgent, configDir: string | null): void {
    const key = authLostKey(agent, configDir);
    for (const [id, p] of this.panes) if (authLostKey(p.agent, p.configDir) === key) this.panes.delete(id);
  }

  /** The pane's agent ended or was replaced, or the pane closed. */
  drop(sessionId: string): void {
    this.panes.delete(sessionId);
  }

  has(sessionId: string): boolean {
    return this.panes.has(sessionId);
  }

  /** The signed-out accounts with their panes, for an app that was not running when they were reported. */
  list(): SignedOutAccount[] {
    const accounts = new Map<string, SignedOutAccount>();
    for (const [id, { agent, configDir }] of this.panes) {
      const key = authLostKey(agent, configDir);
      const account = accounts.get(key);
      if (account) account.sessionIds.push(id);
      else accounts.set(key, { agent, configDir, sessionIds: [id] });
    }
    return [...accounts.values()];
  }
}
