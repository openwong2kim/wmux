import { agentSlugsWith, type AgentSlugWith } from '../agentIdentity';

/** A chat surface is a projection of an existing terminal conversation.
 * Optional ACP/managed conversations must not impersonate this binding.
 * Adding a provider requires an identity source and a reader; safe input is a
 * separate capability, never inferred from the provider name or available text.
 */
export interface TerminalChatBinding {
  kind: 'terminal';
  agent: string;
  nativeSessionId: string;
  historyTruncated?: boolean;
  capabilities: {
    history: boolean;
    send: boolean;
    /** Approval remains on the terminal unless a native interaction adapter owns it. */
    permissions: boolean;
    cancel: boolean;
    fileUndo: boolean;
    /** Image paths pasted before the prompt become attachments (Claude Code). */
    images?: boolean;
    /** A prompt sent mid-turn is queued by the agent's own composer (Claude Code). */
    queue?: boolean;
  };
}

/** The agents a terminal chat can launch: the registry rows with
 *  `terminalChat`, in table order. Launch modes beyond `default` are per-agent
 *  (validTerminalLaunchMode), so a new row launches in its default mode only. */
export type TerminalLaunchAgent = AgentSlugWith<'terminalChat'>;
export const TERMINAL_LAUNCH_AGENTS: readonly TerminalLaunchAgent[] = agentSlugsWith('terminalChat');
export function isTerminalLaunchAgent(value: unknown): value is TerminalLaunchAgent {
  return typeof value === 'string' && (TERMINAL_LAUNCH_AGENTS as readonly string[]).includes(value);
}
export type TerminalLaunchMode = 'default' | 'bypass' | 'yolo';
export function validTerminalLaunchMode(agent: unknown, mode: unknown): boolean {
  return mode === undefined || mode === 'default' || agent === 'claude' && mode === 'bypass' || agent === 'codex' && mode === 'yolo';
}
