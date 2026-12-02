// "Connect GitHub" on the Git page: run `gh auth login --web` in a new
// terminal tab of the active workspace, so the user finishes the sign-in in
// the browser. gh keeps the credential; wmux never sees or stores a token.
// The tab is an ordinary shell tab (the accountLogin / project-command
// pattern), so the user can read gh's prompts and close it when done.
//
// It resolves false whenever no visible tab ends up running the command — no
// workspace, startup not finished, a pane closed during the spawn, or a
// Windows shell (the workspace's own, else the default) that enters WSL
// (whose gh is not the one wmux reads) —
// and the page then shows the command to copy instead.

import { useStore } from '../../stores';
import { withWorkspaceProfile, resolveStartupCwd, type PtyCreateOptions } from '../../utils/ptyCreateOptions';
import { withPaneShellThen } from '../../utils/paneShell';
import { showWorkspaces } from '../../utils/showWorkspaces';
import { getWorkspaceLeafPanes } from '../../../shared/paneUtils';
import { isWslShell } from '../../../shared/imagePaste';
import type { Workspace } from '../../../shared/types';
import { isShadowWorkspaceId } from '../../../shared/pcRail';
import { wslShareToLinux } from '../../../shared/wslPaths';

export const GH_LOGIN_COMMAND = 'gh auth login --web';

let inFlight: Promise<boolean> | null = null;

/**
 * Whether the tab a create with these options opens would run in WSL, whose
 * gh is not the one wmux reads. A workspace's own shell is judged as it is;
 * otherwise the Settings default decides, as it always did here: a WSL
 * default, the legacy bare value, or a WSL distribution picked for it. A WSL
 * share folder with no shell left for main to pick opens in WSL too.
 */
function tabEntersWsl(
  options: PtyCreateOptions,
  workspaceShell: string | undefined,
  state: { defaultShell?: string; defaultWslDistro?: string | null },
): boolean {
  if (!options.shell && typeof options.cwd === 'string' && wslShareToLinux(options.cwd)) return true;
  if (workspaceShell && options.shell === workspaceShell) return isWslShell(options.shell);
  return isWslShell(options.shell) || isWslShell(state.defaultShell) || state.defaultShell === 'wsl' || !!state.defaultWslDistro;
}

/** The pane to put the tab in: the active one, else the first. */
function targetPaneId(ws: Workspace): string | null {
  const panes = getWorkspaceLeafPanes(ws);
  return (panes.find((p) => p.id === ws.activePaneId) ?? panes[0])?.id ?? null;
}

/** Opens the sign-in tab and shows it. One at a time: a second call while one
 *  is opening gets the same answer instead of a second tab. */
export function openGithubLoginTab(title: string): Promise<boolean> {
  if (!inFlight) inFlight = open(title).finally(() => { inFlight = null; });
  return inFlight;
}

async function open(title: string): Promise<boolean> {
  const state = useStore.getState();
  if (state.paneGate !== 'ready') return false;
  const platform = (window as unknown as { electronAPI?: { platform?: string } }).electronAPI?.platform;
  const ws = state.workspaces.find((w) => w.id === state.activeWorkspaceId);
  // Another computer's (shadow) workspace never gets a local shell.
  if (!ws || isShadowWorkspaceId(ws.id) || !window.electronAPI?.pty?.create) return false;
  // Known before any spawn when the workspace names no shell of its own.
  if (platform === 'win32' && !ws.profile?.shell && tabEntersWsl({}, undefined, state)) return false;
  const paneId = targetPaneId(ws);
  if (!paneId) return false;
  const cwd = resolveStartupCwd({ splitInheritsCwd: false, profile: ws.profile, startupDirectory: state.startupDirectory });
  // No role binding: it would rewrite the command as an agent launch.
  const sent: { options?: PtyCreateOptions } = {};
  let created: { id: string; shell?: string; cwd?: string } | null;
  try {
    created = await withPaneShellThen(
      { workspaceId: ws.id, cwd, spawnKind: 'user-shell' as const, initialCommand: GH_LOGIN_COMMAND },
      ws.profile,
      state.defaultShell,
      (shellOptions) => {
        const options = withWorkspaceProfile(shellOptions, ws.profile);
        if (platform === 'win32' && tabEntersWsl(options, ws.profile?.shell, state)) return Promise.resolve(null);
        sent.options = options;
        return window.electronAPI.pty.create(options) as Promise<{ id: string; shell?: string; cwd?: string }>;
      },
    );
  } catch {
    return false;
  }
  if (!created) return false;
  const dispose = () => { void window.electronAPI.pty.dispose(created.id).catch(() => undefined); };
  // The workspace or its pane may have been closed or split away during the
  // await; then no tab would show the PTY, so it must not live on unseen.
  const freshWs = useStore.getState().workspaces.find((w) => w.id === ws.id);
  if (!freshWs || !getWorkspaceLeafPanes(freshWs).some((p) => p.id === paneId)) {
    dispose();
    return false;
  }
  // addSurface's third argument is the shell (the restore path re-spawns it).
  useStore.getState().addSurface(paneId, created.id, created.shell || sent.options?.shell || '', created.cwd || cwd || '', ws.id);
  const after = useStore.getState();
  const afterWs = after.workspaces.find((w) => w.id === ws.id);
  const surface = afterWs
    ? getWorkspaceLeafPanes(afterWs).flatMap((p) => p.surfaces).find((x) => x.ptyId === created.id)
    : undefined;
  if (!surface) {
    dispose();
    return false;
  }
  after.updateSurfaceTitle(surface.id, title);
  after.setActivePane(paneId);
  showWorkspaces(after);
  return true;
}
