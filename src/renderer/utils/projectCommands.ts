// Project command execution (X5 wmux.json) — runs a trusted custom command
// in a NEW surface tab on the workspace's active pane, with cwd pinned to the
// project root. A new tab (not the active terminal) so we never inject text
// into whatever the user is mid-typing — same posture tmuxinator takes.
//
// Trust is re-checked against the store HERE, immediately before spawn, so a
// palette/sidebar item rendered before a trust revocation can't still execute.

import { useStore } from '../stores';
import { withWorkspaceProfile, withRoleBinding } from './ptyCreateOptions';
import { readWorkspaceShellCatalog, withPaneShellFrom } from './paneShell';
import { probeProjectConfig } from './projectConfigProbe';
import type { WmuxProjectCommand } from '../../shared/wmuxProjectConfig';
import { isShadowWorkspaceId } from '../../shared/pcRail';

export interface RunProjectCommandResult {
  ok: boolean;
  reason?: 'untrusted' | 'unknown-command' | 'no-workspace' | 'spawn-failed';
}

export async function runProjectCommand(
  workspaceId: string,
  commandId: string,
): Promise<RunProjectCommandResult> {
  // TOCTOU re-probe: re-read the live file before running anything. The
  // cached store entry only ever holds approved bytes, but if the file was
  // edited since approval the probe demotes to 'stale' and we refuse here —
  // matching the dialog/badge the user will see.
  // The workspace shell's catalog is read alongside, so nothing awaits
  // between the trust checks below and the spawn. It was read for the shell
  // the profile named then; a profile whose shell changed during the probe
  // gets no catalog, so the run takes the default shell (withPaneShellFrom).
  const profileAtRead = useStore.getState().workspaces.find((w) => w.id === workspaceId)?.profile;
  const [catalogAtRead, probed] = await Promise.all([
    readWorkspaceShellCatalog(profileAtRead),
    probeProjectConfig(workspaceId),
  ]);
  if (probed?.trust !== 'trusted') {
    useStore.getState().pushToast({
      level: 'warn',
      message: probed ? 'wmux.json changed or is no longer trusted — review it from the sidebar badge' : 'wmux.json could not be read — try again',
    });
    return { ok: false, reason: 'untrusted' };
  }
  const state = useStore.getState();
  const project = state.projectConfigs[workspaceId];
  // The trust gate. 'stale'/'denied'/'untrusted' all stop here.
  if (!project || project.trust !== 'trusted' || !project.root) {
    return { ok: false, reason: 'untrusted' };
  }
  const command = project.config?.commands?.find((c) => c.id === commandId);
  if (!command) return { ok: false, reason: 'unknown-command' };

  const ws = state.workspaces.find((w) => w.id === workspaceId);
  // Another computer's (shadow) workspace never gets a local shell.
  if (!ws || isShadowWorkspaceId(ws.id)) return { ok: false, reason: 'no-workspace' };
  const paneId = ws.activePaneId;
  // D2 — the target pane's role is known here (it is the workspace's active
  // pane), so a role-bound command re-launches with its enforced agent/model.
  const paneRoleName = state.paneRole[paneId];
  const roleBinding = paneRoleName ? state.orchestratorRoleBindings[paneRoleName] : undefined;

  try {
    const created = await window.electronAPI.pty.create(
      withRoleBinding(
        withWorkspaceProfile(
          withPaneShellFrom(
            {
              workspaceId,
              cwd: project.root,
              initialCommand: command.command,
              // A command, not an agent: gated even with "Withhold credentials
              // from agent panes" off (#3050).
              spawnKind: 'exec',
            },
            ws.profile,
            state.defaultShell,
            ws.profile?.shell === profileAtRead?.shell && ws.profile?.wslDistro === profileAtRead?.wslDistro ? catalogAtRead : null,
          ),
          ws.profile,
        ),
        roleBinding,
        paneRoleName,
        undefined,
        state.customAgents,
      ),
    ) as { id: string; shell?: string; cwd?: string };
    const fresh = useStore.getState();
    // Workspace might have been closed during the await.
    if (!fresh.workspaces.some((w) => w.id === workspaceId)) {
      void window.electronAPI.pty.dispose(created.id).catch(() => undefined);
      return { ok: false, reason: 'no-workspace' };
    }
    fresh.addSurface(paneId, created.id, command.title, created.cwd || project.root);
    return { ok: true };
  } catch (err) {
    useStore.getState().pushToast({
      level: 'error',
      message: `Project command failed: ${err instanceof Error ? err.message : String(err)}`,
    });
    return { ok: false, reason: 'spawn-failed' };
  }
}

/** Trusted commands for a workspace, or [] — the palette/sidebar item source. */
export function listProjectCommands(workspaceId: string): WmuxProjectCommand[] {
  const project = useStore.getState().projectConfigs[workspaceId];
  if (!project || project.trust !== 'trusted') return [];
  return project.config?.commands ?? [];
}
