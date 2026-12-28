// One window, one agent: the first agent whose input goes to a window uses it
// until its pane ends, computer use is stopped, or it neither acts in the
// window nor looks at it for OWNER_IDLE_MS. Others may look, not act.

import type { AppInfo, WindowInfo } from '../../shared/computer/protocol';
import type { ComputerAgent } from './ComputerService';

/** Long enough for an agent that runs a build or tests between two steps. */
export const OWNER_IDLE_MS = 10 * 60_000;

/** One agent's use of one window; settled once per claim. */
export interface WindowUse {
  readonly agentKey: string;
  readonly ptyId?: string;
  readonly label: string;
  lastUsed: number;
  /** Actions on their way: the window is not given up while one is. */
  pending: number;
  /** Whether any input went out: a claim that sent nothing leaves no trace. */
  sent: boolean;
}

/** One pane is one agent; its key changes when the pane moves to another workspace. */
function sameAgent(use: WindowUse, agent: ComputerAgent): boolean {
  return use.agentKey === agent.key || (use.ptyId !== undefined && use.ptyId === agent.ptyId);
}

/** A dialog belongs with the window that owns it (Windows only; macOS names no owner). */
function windowKey(window: WindowInfo): string {
  return `${window.pid}:${window.ownerId ?? window.id}`;
}

/**
 * The window the person had in front when it was read. `focused` alone is not
 * that on macOS: there every app has a focused window, in front or not.
 */
export function inFront(app: AppInfo, window: WindowInfo): boolean {
  return app.frontmost === true && window.focused === true;
}

export class WindowOwners {
  private readonly uses = new Map<string, WindowUse>();
  /** How often each pane has ended; a call that began before cannot claim after. */
  private readonly ends = new Map<string, number>();

  private current(window: WindowInfo, now: number): WindowUse | undefined {
    const key = windowKey(window);
    const use = this.uses.get(key);
    if (use && use.pending === 0 && now - use.lastUsed > OWNER_IDLE_MS) {
      this.uses.delete(key);
      return undefined;
    }
    return use;
  }

  /** The other agent that uses this window, or undefined. */
  other(agent: ComputerAgent, window: WindowInfo, now: number): string | undefined {
    const use = this.current(window, now);
    return use && !sameAgent(use, agent) ? use.label : undefined;
  }

  owns(agent: ComputerAgent, window: WindowInfo, now: number): boolean {
    const use = this.current(window, now);
    return use !== undefined && sameAgent(use, agent);
  }

  /** The agent's look at its own window keeps it. */
  looked(agent: ComputerAgent, window: WindowInfo, now: number): void {
    const use = this.current(window, now);
    if (use && sameAgent(use, agent)) use.lastUsed = now;
  }

  /** Right before an action is sent; the caller has checked `other`. */
  claim(agent: ComputerAgent, label: string, window: WindowInfo, now: number): WindowUse {
    let use = this.current(window, now);
    if (!use || !sameAgent(use, agent)) {
      use = { agentKey: agent.key, ptyId: agent.ptyId, label, lastUsed: now, pending: 0, sent: false };
      this.uses.set(windowKey(window), use);
    }
    use.pending += 1;
    return use;
  }

  /** The claimed action ended. After a stop or the pane's end this changes nothing. */
  settle(use: WindowUse, sent: boolean, now: number): void {
    use.pending -= 1;
    if (sent) {
      use.sent = true;
      use.lastUsed = now;
    }
    if (use.sent || use.pending > 0) return;
    for (const [key, value] of this.uses) if (value === use) this.uses.delete(key);
  }

  /** How often the agent's pane has ended so far; read when a call begins. */
  paneEnds(agent: ComputerAgent): number {
    return (agent.ptyId !== undefined && this.ends.get(agent.ptyId)) || 0;
  }

  endPane(ptyId: string): void {
    this.ends.set(ptyId, (this.ends.get(ptyId) ?? 0) + 1);
    for (const [key, use] of this.uses) if (use.ptyId === ptyId) this.uses.delete(key);
  }

  clear(): void {
    this.uses.clear();
  }
}
