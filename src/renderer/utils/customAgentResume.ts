// The resume offer on a pane that ran one of the operator's custom agents,
// recovered after a restart as a shell. A click opens that agent's own session
// picker (`<launch line> <picker>`) in a new tab of the same pane; main allows
// only that exact line, for the allowed definition (customAgentApprovals.ts).
// The recovered shell is closed only once the new tab exists: a cancel, a
// refusal or a failed create leaves it, and its scrollback, as it was.

import { customAgentLaunchLine, findCustomAgent, type CustomAgent, type CustomAgentExtension } from '../../shared/customAgents';
import type { PtyCreateOptions } from './ptyCreateOptions';

export type CustomAgentResumeResult =
  | { ok: true; ptyId: string }
  | { ok: false; reason: 'unavailable' | 'cancelled' | 'failed'; error?: string };

/** What the resume needs from the app; the real one by default (injected in tests). */
export interface CustomAgentResumeDeps {
  /** main's list now: the agents and their extensions. */
  readAgents(): Promise<{ agents?: CustomAgent[]; extensions?: Record<string, CustomAgentExtension> } | undefined>;
  askApproval(stem: string): Promise<'approved' | 'needs-approval' | null | undefined>;
  /** Create the pane's new pty; throws when main refuses it. */
  create(options: PtyCreateOptions): Promise<{ id: string; cwd?: string }>;
  /** Show the created pty as a new tab of the pane. */
  addTab(ptyId: string, name: string, cwd: string): void;
  /** Close the recovered shell's tab and end its pty. */
  closeShell(): void;
}

/** The line a resume of this agent types: its launch line and its picker flag. */
export function customAgentResumeLine(agent: CustomAgent, extension: CustomAgentExtension | undefined): string | undefined {
  const picker = extension?.resume?.picker;
  return picker ? `${customAgentLaunchLine(agent)} ${picker}` : undefined;
}

export async function resumeCustomAgent(
  offer: { stem: string; workspaceId: string; cwd?: string },
  deps: CustomAgentResumeDeps,
): Promise<CustomAgentResumeResult> {
  const fresh = await deps.readAgents().catch(() => undefined);
  const agent = fresh?.agents ? findCustomAgent(offer.stem, fresh.agents) : undefined;
  const extension = agent ? fresh?.extensions?.[offer.stem] : undefined;
  const line = agent ? customAgentResumeLine(agent, extension) : undefined;
  // Removed, hidden from the pickers, or without a picker: nothing to offer.
  if (!agent || !line || extension?.showInPickers !== true) return { ok: false, reason: 'unavailable' };
  // main answers at once for the allowed definition, and asks again for a
  // changed one; anything but a yes starts nothing.
  const answer = await deps.askApproval(offer.stem).catch(() => null);
  if (answer !== 'approved') return { ok: false, reason: 'cancelled' };
  let created: { id: string; cwd?: string };
  try {
    created = await deps.create({
      workspaceId: offer.workspaceId,
      ...(offer.cwd ? { cwd: offer.cwd } : {}),
      spawnKind: 'user-shell',
      initialCommand: line,
      customAgent: agent,
      customAgentResume: true,
    });
  } catch (err) {
    return { ok: false, reason: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
  if (!created || typeof created.id !== 'string' || !created.id) return { ok: false, reason: 'failed' };
  deps.addTab(created.id, agent.name, created.cwd || offer.cwd || '');
  deps.closeShell();
  return { ok: true, ptyId: created.id };
}
