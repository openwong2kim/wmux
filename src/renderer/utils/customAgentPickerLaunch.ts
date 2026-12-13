// A pick of one of the operator's custom agents from an agent picker (the
// titlebar "+" menu). The picker never types a line: it opens a workspace
// whose pane create carries the definition, which main checks against the
// allowed one (customAgentApprovals.ts). An agent not allowed yet is asked
// about in main's dialog first; a cancel starts nothing.

import { useStore } from '../stores';
import { customAgentLaunchLine, customAgentPickerAvailable, findCustomAgent, type CustomAgent } from '../../shared/customAgents';
import { refreshCustomAgentPickers } from '../hooks/useCustomAgentPickers';

export type CustomAgentPickResult =
  | { ok: true; workspaceId: string }
  | { ok: false; reason: 'unavailable' | 'cancelled' | 'no-folder' | 'failed'; error?: string };

/** What the pick needs from the app; the real one by default (injected in tests). */
export interface CustomAgentPickDeps {
  readAgents(): Promise<CustomAgent[] | undefined>;
  askApproval(stem: string): Promise<'approved' | 'needs-approval' | null | undefined>;
  spawn(params: Record<string, unknown>): Promise<{ workspaceId?: string; error?: string }>;
}

export async function launchCustomAgentFromPicker(stem: string, deps: CustomAgentPickDeps): Promise<CustomAgentPickResult> {
  const store = useStore.getState();
  const entry = store.customAgentPickers.find((e) => e.stem === stem);
  if (!entry || !customAgentPickerAvailable(entry)) return { ok: false, reason: 'unavailable' };
  // main's list now, not the copy read at startup.
  const fresh = await deps.readAgents().catch(() => undefined);
  if (fresh) store.setCustomAgents(fresh);
  const agent = findCustomAgent(stem, fresh ?? store.customAgents);
  if (!agent) {
    await refreshCustomAgentPickers().catch(() => undefined);
    return { ok: false, reason: 'unavailable' };
  }
  // Asked every pick: main answers at once for the allowed definition, and
  // opens its dialog when the definition changed since the list was read.
  const answer = await deps.askApproval(stem).catch(() => null);
  if (entry.state === 'ask' || answer !== 'approved') await refreshCustomAgentPickers().catch(() => undefined);
  if (answer !== 'approved') return { ok: false, reason: 'cancelled' };
  const active = store.workspaces.find((w) => w.id === store.activeWorkspaceId);
  const cwd = active?.metadata?.cwd;
  if (!cwd) return { ok: false, reason: 'no-folder' };
  const spawned = await deps.spawn({
    name: agent.name,
    cwd,
    initialCommand: customAgentLaunchLine(agent),
    agentChoice: { agent: stem },
    customAgents: [agent],
    fanoutOrigin: { kind: 'gui' },
  }).catch((err: unknown): { workspaceId?: string; error?: string } => ({ error: err instanceof Error ? err.message : String(err) }));
  if (!spawned || typeof spawned.workspaceId !== 'string') return { ok: false, reason: 'failed', ...(spawned?.error ? { error: spawned.error } : {}) };
  // A person picked it: they land in it.
  useStore.getState().setActiveWorkspace(spawned.workspaceId);
  return { ok: true, workspaceId: spawned.workspaceId };
}
