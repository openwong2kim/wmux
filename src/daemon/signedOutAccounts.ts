import { authConfigDir, authLostKey, isAuthLostAgent, type AuthLostAgent } from '../shared/agentAuthLost';

/**
 * The agent accounts last seen signed out, for the automatic writers: a line
 * typed into a pane on such an account only buys another failed turn. Memory
 * only; an account leaves on the first proof that it works (a confirmed turn
 * end, or its status said signed in).
 */
export class SignedOutAccounts {
  private readonly lost = new Set<string>();

  note(agent: AuthLostAgent, configDir: string | null): void {
    this.lost.add(authLostKey(agent, configDir));
  }

  works(agent: AuthLostAgent, configDir: string | null): void {
    this.lost.delete(authLostKey(agent, configDir));
  }

  /** Whether an agent running with this env is on a signed-out account. */
  has(agent: string, env: Readonly<Record<string, string | undefined>> | undefined): boolean {
    return isAuthLostAgent(agent) && this.lost.has(authLostKey(agent, authConfigDir(agent, env)));
  }
}
