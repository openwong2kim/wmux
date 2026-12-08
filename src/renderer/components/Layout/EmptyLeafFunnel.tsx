// ─── EmptyLeafFunnel — auto-creates PTYs for empty leaves, isolated from the
//     chrome so it does NOT re-render AppLayout on workspace switch (2026-07-13)
// ─────────────────────────────────────────────────────────────────────────────
//
// This renders `null`. Its sole job is the empty-leaf → pty.create funnel effect
// that used to live inside AppLayout. Pulling it out (together with the
// `activeWorkspaceId` / `emptyLeafIdsKey` subscriptions it needs) means a
// workspace switch re-renders THIS null component + <WorkspaceViewport>, but NOT
// AppLayout's ~1300-line chrome. Same pattern as the #437 `workspaces` split;
// the switch was the axis #437 didn't cover (the chrome still subscribed to
// `activeWorkspaceId` as a render value).
//
// Behavior is byte-for-byte the funnel that was in AppLayout — the CAPTURED
// activeWorkspaceId dep, paneGate 'ready' gate, version-skew guard, in-flight
// ref, orphan guard, and project/split/browser seed branches all move verbatim.

import { useEffect } from 'react';
import { useStore } from '../../stores';
import { t } from '../../i18n';
import { useIpc } from '../../hooks/useIpc';
import { maybeDelegateExternalBrowser } from '../../utils/browserPaneActions';
import { selectActiveEmptyLeafIdsKey, selectActiveRefusedEmptyLeafIdsKey } from '../../stores/selectors/appLayout';
import {
  resolveStartupCwd,
  shellDisplayName,
  withWorkspaceProfile,
  withRoleBinding,
} from '../../utils/ptyCreateOptions';
import { withPaneShellThen } from '../../utils/paneShell';
import {
  PROJECT_SUPERVISION_DEFAULT_BURST,
  PROJECT_SUPERVISION_DEFAULT_HEALTHY_UPTIME_SEC,
} from '../../../shared/wmuxProjectConfig';
import type { Pane, PaneLeaf } from '../../../shared/types';
import { isShadowWorkspaceId } from '../../../shared/pcRail';
import { isLeafReserved, useReservedLeavesVersion } from '../../utils/reservedLeaves';
import { ptyLifecycle, useReleaseOrphanedRefusals } from '../../hooks/ptyLifecycle';
import { noticeMissingCwd } from '../../hooks/missingCwdNotice';

type LeafPane = PaneLeaf;

const collectEmptyLeaves = (pane: Pane): LeafPane[] => {
  if (pane.type === 'leaf') {
    return pane.surfaces.length === 0 ? [pane] : [];
  }
  return pane.children.flatMap(collectEmptyLeaves);
};

/**
 * Renders nothing. Owns the empty-leaf PTY-create funnel. Deps include the
 * joined empty-leaf id signature so that splitPane (which adds a new empty leaf
 * without changing the workspace id) re-triggers PTY creation. Without this, a
 * freshly split pane stays as the "빈 창" placeholder forever.
 */
export function EmptyLeafFunnel() {
  const { invoke: ipcInvoke } = useIpc();
  const activeWorkspaceId = useStore((s) => s.activeWorkspaceId);
  const emptyLeafIdsKey = useStore(selectActiveEmptyLeafIdsKey);
  const paneGate = useStore((s) => s.paneGate);
  const addSurface = useStore((s) => s.addSurface);
  // A released reservation re-runs the effect (reservedLeaves.ts).
  const reservedVersion = useReservedLeavesVersion();
  // #2398 — this workspace's empty leaves whose create was refused. A refusal
  // never re-fires by itself; the pane's Retry clears it, and that change
  // re-runs the effect.
  const refusedKey = useStore(selectActiveRefusedEmptyLeafIdsKey);
  // A leaf's refusal is keyed by its id; nothing else forgets it when the
  // leaf closes.
  useReleaseOrphanedRefusals();

  useEffect(() => {
    // Read the FULL active workspace fresh (getState) — this component
    // subscribes to activeWorkspaceId as a render value only to fire the effect.
    // Look up the CAPTURED activeWorkspaceId (the dep this run fired for), not
    // the live global, so a switch that raced the effect targets the workspace
    // this run was scheduled for (eng review).
    const activeWorkspace = useStore.getState().workspaces.find((w) => w.id === activeWorkspaceId);
    if (!activeWorkspace) return;
    // PC rail: a shadow workspace belongs to another computer. An empty leaf
    // there (a local split) gets no local shell; reconcile folds it away.
    if (isShadowWorkspaceId(activeWorkspace.id)) return;
    // Fix 0: wait until startup reconcile finishes before auto-creating
    // PTYs for empty leaves. Without this guard, the default workspace
    // (which has an empty leaf at app construction time) would spawn a
    // PTY before session.load() replaces it with the saved workspace —
    // leaking an orphaned daemon session and racing the user's restored
    // surfaces (codex outside-voice hole #4).
    if (paneGate !== 'ready') return;

    const emptyLeaves = collectEmptyLeaves(activeWorkspace.rootPane);
    if (emptyLeaves.length === 0) return;
    // Version-skew guard: bail if fresh state's empty-leaf set no longer matches
    // the key this run fired for (a structural change raced the effect).
    if (emptyLeaves.map((l) => l.id).join('|') !== emptyLeafIdsKey) return;

    const wsId = activeWorkspace.id;

    const findLiveLeaf = (pane: Pane, id: string): LeafPane | null => {
      if (pane.type === 'leaf') return pane.id === id ? pane : null;
      for (const child of pane.children) {
        const found = findLiveLeaf(child, id);
        if (found) return found;
      }
      return null;
    };

    for (const leaf of emptyLeaves) {
      const paneId = leaf.id;
      // A pty.create in flight for this leaf (ptyLifecycle, keyed by leaf id).
      // Guards double-creation when the effect re-runs while an earlier run's
      // create hasn't resolved yet — which happens EVERY multi-pane
      // project-layout apply: the browser-leaf branch below mutates the store
      // synchronously, re-rendering and re-running the effect mid-loop. (The
      // old `cancelled` cleanup flag disposed the in-flight PTYs on any re-run,
      // and since their one-shot seeds were already consumed, the re-run
      // recreated them WITHOUT their startup commands — X5 dogfood S4c.)
      if (ptyLifecycle.isInFlight(paneId)) continue;
      // A fan-out spawn is filling this leaf with its worker (reservedLeaves.ts).
      if (isLeafReserved(paneId)) continue;
      // Refused before: waits for the pane's Retry (#2398).
      if (ptyLifecycle.isRefused(paneId)) continue;
      // Issues #173/#174/#175: split-inherited cwd > profile.startupCwd >
      // global startupDirectory > homedir (main-side fallback). The seed is
      // consumed immediately so a later effect re-run (e.g. PTY create failed
      // at the session cap) can't replay a stale directory.
      const storeState = useStore.getState();
      // X5: a project-layout seed outranks everything — applyProjectLayout
      // pinned this pane's bootstrap (command/cwd/browser url) to the trusted
      // wmux.json. Consumed immediately, same replay rule as splitCwdSeed.
      const projectSeed = storeState.projectPaneSeed[paneId];
      if (projectSeed) storeState.clearProjectPaneSeed(paneId);
      if (projectSeed?.url) {
        // #517 external backend: a project-seeded browser leaf delegates to the
        // OS browser rather than mounting an embedded webview.
        if (maybeDelegateExternalBrowser(projectSeed.url)) continue;
        // Browser leaf (X3 surface) — no PTY at all. NOTE: this synchronous
        // store write re-renders and re-runs this effect before the loop's
        // other iterations' creates resolve — see the in-flight check above.
        useStore.getState().addBrowserSurface(paneId, projectSeed.url, undefined, wsId);
        continue;
      }
      const startupCwd = projectSeed?.cwd ?? resolveStartupCwd({
        splitSeed: storeState.splitCwdSeed[paneId],
        splitInheritsCwd: storeState.splitInheritsCwd,
        profile: activeWorkspace.profile,
        startupDirectory: storeState.startupDirectory,
      });
      if (storeState.splitCwdSeed[paneId]) storeState.clearSplitCwdSeed(paneId);
      // X8: a supervised seed (restart set, terminal leaf only) becomes an
      // exec-style supervised create — the command runs as the pane's ROOT
      // process under the daemon's PaneSupervisor, NOT typed in as an
      // initialCommand. Omitted restartLimit fields fall back to the SSOT
      // defaults here at the funnel. Unsupervised seeds keep the exact prior
      // behavior (initialCommand pasted into the shell).
      const seedRestart = projectSeed?.restart;
      const seedCommand = projectSeed?.command;
      const bootstrapOptions =
        seedRestart !== undefined && seedCommand !== undefined
          ? {
              exec: seedCommand,
              supervision: {
                restart: seedRestart,
                limit: {
                  burst: projectSeed?.restartLimit?.burst ?? PROJECT_SUPERVISION_DEFAULT_BURST,
                  healthyUptimeSec:
                    projectSeed?.restartLimit?.healthyUptimeSec ?? PROJECT_SUPERVISION_DEFAULT_HEALTHY_UPTIME_SEC,
                },
                // U-PERM: consent-gated at layout-apply (buildTree). Included only
                // when true so unsupervised/unconsented panes persist no bit.
                ...(projectSeed?.restorePermissionMode === true ? { restorePermissionMode: true } : {}),
              },
            }
          : (seedCommand !== undefined ? { initialCommand: seedCommand } : {});
      // Wrap through ipcInvoke so a rejected pty.create (e.g.
      // RESOURCE_EXHAUSTED when the daemon session cap is hit during a
      // Ctrl+D split) surfaces an actionable toast instead of leaving the
      // split as a permanent empty-leaf placeholder.
      // D2 — enforce this pane's bound role on the command wmux is about to run
      // for it (initialCommand, or the supervised exec unit).
      //
      // The layout's declared role comes FIRST: applyProjectLayout rebuilt the
      // tree with fresh pane ids, so the paneRole mirror — which is keyed by pane
      // id and fed by the daemon's metadata relay — is necessarily empty for a
      // pane created a moment ago. Falling back to the mirror covers a pane that
      // already carried a role (a restored one).
      const seedRoleName = projectSeed?.role ?? storeState.paneRole[paneId];
      const seedRoleBinding = seedRoleName ? storeState.orchestratorRoleBindings[seedRoleName] : undefined;
      if (projectSeed?.role) {
        // Assign it for real, through the SAME authority as the Fleet dropdown
        // (MetadataStore), so the role persists in metadata.json, relays back
        // into the paneRole mirror, and reaches the orchestrator's snapshot —
        // rather than existing only for the length of this one launch.
        // Optional-chained like the Fleet dropdown's own call — the funnel runs
        // in renderer tests that stub only the APIs they exercise.
        void window.electronAPI?.metadata?.setRole?.(paneId, wsId, projectSeed.role);
      }
      if (projectSeed?.label) {
        // A company seat's agents are told this name: a refused one is said out loud.
        const label = projectSeed.label;
        const refused = () => useStore.getState().pushToast({ message: t('companyPreset.labelRefused', { label }), level: 'warn' });
        void window.electronAPI?.metadata?.setLabel?.(paneId, wsId, label)
          .then((res) => { if (res && res.ok === false) refused(); }, refused);
      }
      // A refused create (toast surfaced by useIpc) leaves the leaf refused.
      void ptyLifecycle.ensure<{ id: string; shell?: string; cwd?: string; missingCwd?: string }>(paneId, {
        create: () => ipcInvoke<{ id: string; shell?: string; cwd?: string; missingCwd?: string }>(() =>
          withPaneShellThen(
            // Only a plain empty leaf (a shell the user opened with a split) is
            // stamped 'user-shell' and inherits the env. A project seed
            // (seedCommand set: the initialCommand or exec branch) is automation,
            // stamped 'exec' so main keeps it gated even with "Withhold
            // credentials from agent panes" off (#3050), company seats included.
            {
              workspaceId: wsId,
              cwd: startupCwd,
              ...(projectSeed?.launchEnv ? { launchEnv: projectSeed.launchEnv } : {}),
              // A WSL session's folder: a WSL shell in its distro.
              ...(projectSeed?.wslDistro ? { shell: 'wsl.exe', wslDistro: projectSeed.wslDistro } : {}),
              // A conversation continued from a WSL pane: a WSL shell as that pane runs.
              ...(projectSeed?.wslFrom ? { shell: 'wsl.exe', wslFrom: projectSeed.wslFrom } : {}),
              // A conversation continued on another account: that account's folder and vault.
              ...(projectSeed?.accountId ? { accountId: projectSeed.accountId } : {}),
              ...bootstrapOptions,
              spawnKind: seedCommand === undefined ? 'user-shell' as const : 'exec' as const,
            },
            activeWorkspace.profile,
            useStore.getState().defaultShell,
            (shellOptions) => window.electronAPI.pty.create(
              withRoleBinding(
                withWorkspaceProfile(
                  shellOptions,
                  // The profile's pane command was written for the workspace's own
                  // shell; a WSL shell opened for a WSL session does not run it.
                  (projectSeed?.wslDistro || projectSeed?.wslFrom) && activeWorkspace.profile
                    ? { ...activeWorkspace.profile, defaultPaneCommand: undefined }
                    : activeWorkspace.profile,
                ),
                seedRoleBinding,
                seedRoleName,
                undefined,
                useStore.getState().customAgents,
              ),
            ),
          )
        ),
        bind: (created) => {
          // Orphan guard, replacing the old effect-cleanup `cancelled` flag:
          // adopt the PTY only if the target pane still exists in this
          // workspace AND is still empty. A live-tree check survives benign
          // effect re-runs (which the cancelled flag did not) while keeping
          // the protection against leaking a PTY into a closed/replaced pane.
          // Returning false has ptyLifecycle dispose it.
          const liveWs = useStore.getState().workspaces.find((w) => w.id === wsId);
          const livePane = liveWs ? findLiveLeaf(liveWs.rootPane, paneId) : null;
          if (!livePane || livePane.surfaces.length > 0) return false;
          const shellName = created.shell ? shellDisplayName(created.shell) : 'Terminal';
          // v2 RCA fix (axis A): the immediate persist now lives INSIDE addSurface
          // (surfaceSlice centralization) so every binding call site gets it.
          addSurface(paneId, created.id, shellName, created.cwd || '', wsId);
          // #3443 — the folder the split asked for is gone: it opened in home.
          noticeMissingCwd(created.id, created.missingCwd);
          // Set initial CWD in workspace metadata from first pane
          if (created.cwd) {
            const currentMeta = useStore.getState().workspaces.find((w) => w.id === wsId)?.metadata;
            if (!currentMeta?.cwd) {
              useStore.getState().updateWorkspaceMetadata(wsId, { cwd: created.cwd });
            }
          }
          return true;
        },
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- addSurface & ipcInvoke are stable; activeWorkspaceId + emptyLeafIdsKey + paneGate are the meaningful triggers
  }, [activeWorkspaceId, emptyLeafIdsKey, paneGate, reservedVersion, refusedKey]);

  return null;
}
