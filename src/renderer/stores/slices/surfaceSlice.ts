import type { StateCreator } from 'zustand';
import type { StoreState } from '../index';
import type { Pane, PaneLeaf, Surface, SurfaceHandoff, Workspace } from '../../../shared/types';
import { createRemoteSurface, createSurface, generateId } from '../../../shared/types';
import { isPlausibleCwd } from '../../../shared/cwdShape';
import { getLeafPanes, getWorkspaceLeafPanes } from '../../../shared/paneUtils';
import { browserTabKind } from '../../../shared/privateBrowser';
import { dropStalePaneFoldKeys } from '../../utils/sidebarLayout';
import { isSafeBrowserUrl } from '../../utils/browserPane';
import { clearNudgesFor } from '../../hooks/channelMentionRateLimit';
import { saveSessionNow } from '../../utils/sessionSaveBridge';
import { publishPaneClosed } from '../../events/publisher';
import { panePrincipalId } from '../../../shared/principals';
import { flattenName } from '../../../shared/a2aNameSanitize';
import { computePaneAutoName, isAutoNameShape } from '../../utils/paneNaming';
import { recomputeWorkspacePorts } from './workspacePorts';
import { isShadowWorkspaceId } from '../../../shared/pcRail';
import { normalizeHostPath } from '../../../shared/terminalFileLink';
import { findRemoteSurface } from '../shadowWorkspace';
import { activateSurface } from '../../components/Pane/surfaceKinds';
import { teardownPaneScopedState } from './paneSlice';

export interface SurfaceSlice {
  setSurfaceViewMode: (surfaceId: string, mode: 'terminal' | 'chat') => void;
  /** Add a terminal surface to a pane. `workspaceId` lets RPC / eager-spawn
   * callers (e.g. the pane.split background-workspace path, #236) target a
   * non-active workspace — defaults to the active one, so existing positional
   * callers are unchanged. */
  /** `opts.workerFence`: the tab's worker fence switch; absent = the
   *  workspace profile's `fenceAgents`, which the create carried too. */
  addSurface: (paneId: string, ptyId: string, shell: string, cwd: string, workspaceId?: string, opts?: { workerFence?: boolean }) => void;
  /** The tab's worker fence switch (applies to its next agent launch). */
  setSurfaceWorkerFence: (surfaceId: string, on: boolean) => void;
  /** Per pty, not persisted: the switch moved under a running agent
   *  (`pending`), or main refused a fenced launch (`refused`). */
  paneFenceNotice: Record<string, { kind: 'pending' } | { kind: 'refused'; reason: string }>;
  setPaneFenceNotice: (ptyId: string, notice: { kind: 'pending' } | { kind: 'refused'; reason: string } | null) => void;
  /** `opts.sourceSurfaceId` (#3123): the terminal tab whose agent opened it (activateSurface). */
  addBrowserSurface: (paneId: string, url?: string, partition?: string, workspaceId?: string, opts?: { sourceSurfaceId?: string }) => void;
  /** #1086/#1091 — mirror a session on a paired remote host as a surface in
   * an ordinary LOCAL workspace's own pane tree (stage 1: store only, no
   * SSE attach yet — that's the renderer wiring in Pane.tsx, a follow-up).
   * Same shape as addBrowserSurface: caller splits an empty leaf first via
   * splitPane, then calls this to populate it. ptyId stays '' (see
   * createRemoteSurface), so every ptyId-gated check already treats this
   * surface as non-local without further changes. */
  /** `workspaceId` is the LOCAL workspace the pane lives in; the trailing
   *  `remoteWorkspaceId` (#1329) is the workspace on the REMOTE host that
   *  `sessionId` belongs to, which is what the liveness poll asks about. */
  addRemoteSurface: (paneId: string, hostId: string, sessionId: string, shell?: string, cwd?: string, workspaceId?: string, owned?: boolean, remoteWorkspaceId?: string) => void;
  /** `opts.workspaceId` names the workspace owning `paneId` (a terminal click in a
   *  non-active multiview tile); default is the active one. `opts.line` (1-based)
   *  scrolls the viewer to that line. The path is normalised first, so the same
   *  file spelled two ways (`\\wsl.localhost` vs `\\wsl$`, `/` vs `\`, drive
   *  case) reuses one tab. */
  addEditorSurface: (paneId: string, filePath: string, opts?: { workspaceId?: string; line?: number; sourceSurfaceId?: string }) => void;
  /** #2150 — read-only image/PDF tab in the pane's work area. Same rules as
   *  addEditorSurface: one tab per file per pane, never in a shadow workspace. */
  addPreviewSurface: (paneId: string, filePath: string, opts?: { workspaceId?: string; sourceSurfaceId?: string }) => void;
  /** Company mode: show the workspace's board and focus it. One board per
   *  workspace; a new one opens beside the CEO when the CEO's pane is in the
   *  layout, else in the active pane. A workspace that is not a company has none. */
  openCompanyBoard: (workspaceId: string) => void;
  /** J2 — diff 리뷰 서피스 추가. taskId만 영속(diff 내용은 파생 데이터).
   * 같은 taskId가 이미 열려 있으면 그 탭으로 전환. editor/browser처럼 ptyId 없음. */
  addDiffSurface: (paneId: string, taskId: string, title?: string, workspaceId?: string, ownerWorkspaceId?: string) => void;
  /** 워크스페이스 diff 서피스 — repoPath(worktree toplevel)만 영속(diff 내용은 파생).
   * 같은 repoPath가 이미 열려 있으면 그 탭으로 전환. diff/editor처럼 ptyId 없음. */
  addWorkspaceDiffSurface: (paneId: string, repoPath: string, title?: string, workspaceId?: string) => void;
  /** Close a surface tab. `workspaceId` lets RPC/CLI callers target a
   * non-active workspace (defaults to the active one — existing callers are
   * unchanged). */
  closeSurface: (paneId: string, surfaceId: string, workspaceId?: string) => void;
  /** Activate a surface tab. `workspaceId` lets RPC/helper callers target a
   * non-active workspace (defaults to the active one — existing callers are
   * unchanged). */
  /** `opts.sourceSurfaceId` (#3123): the terminal tab whose agent asked for this one (activateSurface). */
  setActiveSurface: (paneId: string, surfaceId: string, workspaceId?: string, opts?: { sourceSurfaceId?: string }) => void;
  nextSurface: (paneId: string) => void;
  prevSurface: (paneId: string) => void;
  updateSurfacePtyId: (paneId: string, surfaceId: string, ptyId: string) => void;
  updateSurfaceTitle: (surfaceId: string, title: string) => void;
  /** The user's own tab rename: like updateSurfaceTitle, but also records the
   *  name as the surface's `userName` (the A2A party name's highest source).
   *  A name shaped like an auto coordinate (`w1-2`, `w1-2(claude)`) is
   *  refused outright — it would shadow a real pane's tag in the resolver. */
  renameSurface: (surfaceId: string, name: string) => void;
  /** Undo a manual rename: unlock the title and put back `autoTitle` (the
   *  title the rename replaced), falling back to the shell name. Also clears
   *  the `userName` the rename recorded. */
  resetSurfaceTitle: (surfaceId: string) => void;
  updateSurfaceTitleByPty: (ptyId: string, title: string) => void;
  /** Tie a usage-limit-held tab to the tab its work went on in, each naming the other. */
  linkContinuedSurfaces: (fromPtyId: string, toPtyId: string, handoff?: SurfaceHandoff) => void;
  /** Drop a tab's handoff record: its work came back, or the owner chose to leave it there. */
  clearSurfaceHandoff: (surfaceId: string) => void;
  /** #1086/#1091 — the remote-terminal twin of updateSurfaceTitleByPty. A
   *  remote-terminal surface's ptyId is always '' (see createRemoteSurface),
   *  so it can never be found by that lookup — this one is keyed by surfaceId
   *  directly instead, the same identity RemotePaneSurface already has to
   *  hand. Same manual-rename guard: never overrides a titleLocked surface. */
  updateRemoteSurfaceTitle: (surfaceId: string, title: string) => void;
  /**
   * Update the live working directory of the surface bound to `ptyId`. Driven
   * by the OSC 7 shell-integration channel (onCwdChanged), so each terminal
   * tracks its own cwd — not just the workspace's single active cwd. Because
   * surfaces are persisted in session.json, this also makes the last cwd
   * survive a close/reopen, which the workspace "Working directories" menu and
   * the tab tooltip rely on. No-op for an empty ptyId or an unknown pty.
   */
  updateSurfaceCwd: (ptyId: string, cwd: string) => void;
  /** The git branch each terminal last reported, keyed by ptyId. The
   *  workspace's `metadata.gitBranch` is overwritten by whichever surface
   *  reported last, so the Moa view pointer reads this one instead. Not
   *  persisted; rebuilt as panes report. */
  surfaceGitBranch: Record<string, string>;
  setSurfaceGitBranch: (ptyId: string, branch: string) => void;
  /**
   * Persist the browser surface's current URL. Driven by BrowserPanel's
   * did-navigate events (user clicks, toolbar, MCP/CDP navigations alike), so
   * a session restore reopens the page the user last saw instead of the URL
   * the surface was created with. Only http(s) URLs are recorded —
   * about:blank / devtools schemes must not survive into session.json — and a
   * same-value write returns without mutating (immer keeps the object
   * identity, so zustand does not notify; SPAs spam did-navigate-in-page).
   */
  updateBrowserUrl: (surfaceId: string, url: string) => void;
  updateBrowserPartition: (partition: string, surfaceId?: string) => void;
}

/**
 * Locate a leaf by id anywhere a workspace OWNS it — visible tree or stash.
 *
 * This is the write seam (#977). Widening only the READ paths would have made
 * the feature look correct and behave broken: reconcile decides a stashed pty
 * is dead, calls updateSurfacePtyId to clear it, the visible-tree lookup misses,
 * the CAS logs a SKIP, and the derived `exited` state — the whole reason the
 * user is told a stashed session died — never arrives for any pane.
 */
function findOwnedLeafPane(ws: Workspace, id: string): PaneLeaf | null {
  const visible = findLeafPane(ws.rootPane, id);
  if (visible) return visible;
  for (const entry of ws.stashedPanes ?? []) {
    const pane = entry?.pane;
    if (pane && pane.type === 'leaf' && pane.id === id) return pane;
  }
  return null;
}

function findLeafPane(root: Pane, id: string): PaneLeaf | null {
  if (root.id === id && root.type === 'leaf') return root;
  if (root.type === 'branch') {
    for (const child of root.children) {
      const found = findLeafPane(child, id);
      if (found) return found;
    }
  }
  return null;
}

/**
 * v2 RCA fix (reboot-reattach, axis A): centralized immediate persistence for
 * surface↔ptyId bindings. EVERY caller of addSurface / updateSurfacePtyId
 * (Terminal self-create, '+' tab, palette, keyboard split, project commands,
 * MCP surface_new / pane_split, reconcile rebind/clear, …) gets the flush for
 * free — call-site-by-call-site saveSessionNow() sprinkling covered only 2 of
 * 9 binding sites (codex P2 + maintainability review).
 *
 * Gated on paneGate==='ready': startup-reconcile mutations (clears/rebinds
 * while the gate is still 'pending') are deliberately NOT persisted here — the
 * startup path saves once on SUCCESSFUL reconcile completion, and persisting a
 * mid-reconcile snapshot is exactly the half-reconciled-garbage class the 5s
 * periodic tick's own gate guards against. The registered saver additionally
 * no-ops until session.load() succeeded (sessionLoadedRef guard in AppLayout).
 */
function persistBindingNow(get: () => StoreState): void {
  if (get().paneGate !== 'ready') return;
  saveSessionNow();
}

export const createSurfaceSlice: StateCreator<StoreState, [['zustand/immer', never]], [], SurfaceSlice> = (set, get) => ({
  surfaceGitBranch: {},
  setSurfaceGitBranch: (ptyId, branch) => set((state: StoreState) => {
    if (!ptyId || state.surfaceGitBranch[ptyId] === branch) return;
    if (branch) state.surfaceGitBranch[ptyId] = branch;
    else delete state.surfaceGitBranch[ptyId];
  }),
  addSurface: (paneId, ptyId, shell, cwd, workspaceId, opts) => {
    // PC rail: a shadow shows another computer's sessions only. A local shell
    // created for one is refused and ended, never parked in that computer's scope.
    if (isShadowWorkspaceId(workspaceId || get().activeWorkspaceId)) {
      if (ptyId) window.electronAPI?.pty?.dispose?.(ptyId);
      return;
    }
    set((state: StoreState) => {
      const targetWsId = workspaceId || state.activeWorkspaceId;
      const ws = state.workspaces.find((w: Workspace) => w.id === targetWsId);
      if (!ws) return;
      const pane = findLeafPane(ws.rootPane, paneId);
      if (!pane) return;
      const surface = createSurface(ptyId, shell, cwd);
      if (opts?.workerFence ?? ws.profile?.fenceAgents === true) surface.workerFence = true;
      pane.surfaces.push(surface);
      activateSurface(pane, surface.id);
    });
    persistBindingNow(get);
  },

  setSurfaceWorkerFence: (surfaceId, on) => set((state: StoreState) => {
    for (const ws of state.workspaces) {
      for (const pane of getWorkspaceLeafPanes(ws)) {
        const surface = pane.surfaces.find((s) => s.id === surfaceId);
        if (surface && (!surface.surfaceType || surface.surfaceType === 'terminal')) {
          if (on) surface.workerFence = true;
          else delete surface.workerFence;
          return;
        }
      }
    }
  }),

  paneFenceNotice: {},
  setPaneFenceNotice: (ptyId, notice) => set((state: StoreState) => {
    if (notice) state.paneFenceNotice[ptyId] = notice;
    else delete state.paneFenceNotice[ptyId];
  }),

  addBrowserSurface: (paneId, url, partition, workspaceId, opts) => set((state: StoreState) => {
    const targetWsId = workspaceId || state.activeWorkspaceId;
    const ws = state.workspaces.find((w: Workspace) => w.id === targetWsId);
    if (!ws) return;
    const pane = findLeafPane(ws.rootPane, paneId);
    if (!pane) return;
    const surface: Surface = {
      id: generateId('surface'),
      ptyId: '',
      title: 'Browser',
      shell: '',
      cwd: '',
      surfaceType: 'browser',
      browserUrl: url || 'https://google.com',
      browserPartition: partition || 'persist:wmux-default',
    };
    pane.surfaces.push(surface);
    activateSurface(pane, surface.id, opts?.sourceSurfaceId);
  }),

  addRemoteSurface: (paneId, hostId, sessionId, shell, cwd, workspaceId, owned, remoteWorkspaceId) => set((state: StoreState) => {
    // One viewer per remote session on this desktop: a session already open
    // as a tab (here or in a shadow) is not attached a second time, like
    // addEditorSurface refuses a second tab for an open file.
    if (findRemoteSurface(state, hostId, sessionId)) return;
    const targetWsId = workspaceId || state.activeWorkspaceId;
    const ws = state.workspaces.find((w: Workspace) => w.id === targetWsId);
    if (!ws) return;
    const pane = findLeafPane(ws.rootPane, paneId);
    if (!pane) return;
    const surface = createRemoteSurface(hostId, sessionId, shell || '', cwd || '', owned === true, remoteWorkspaceId);
    pane.surfaces.push(surface);
    activateSurface(pane, surface.id);
  }),

  addEditorSurface: (paneId, rawFilePath, opts) => set((state: StoreState) => {
    const targetWsId = opts?.workspaceId || state.activeWorkspaceId;
    // A local file never opens inside another computer's workspace.
    if (isShadowWorkspaceId(targetWsId)) return;
    const ws = state.workspaces.find((w: Workspace) => w.id === targetWsId);
    if (!ws) return;
    const pane = findLeafPane(ws.rootPane, paneId);
    if (!pane) return;
    const filePath = normalizeHostPath(rawFilePath);
    const line = opts?.line !== undefined && opts.line > 0 ? Math.floor(opts.line) : undefined;
    // If the same file is already open, switch to that tab
    const existing = pane.surfaces.find((s) => s.surfaceType === 'editor'
      && s.editorFilePath !== undefined && normalizeHostPath(s.editorFilePath) === filePath);
    if (existing) {
      activateSurface(pane, existing.id, opts?.sourceSurfaceId);
      if (line !== undefined) {
        existing.editorLine = line;
        // Bumped on every request so a repeat click on the same line still
        // re-scrolls and re-marks it after the user scrolled away or cleared it.
        existing.editorLineSeq = (existing.editorLineSeq ?? 0) + 1;
      }
      return;
    }
    const fileName = filePath.split(/[/\\]/).pop() || filePath;
    const surface: Surface = {
      id: generateId('surface'),
      ptyId: '',
      title: fileName,
      shell: '',
      cwd: '',
      surfaceType: 'editor',
      editorFilePath: filePath,
      ...(line !== undefined && { editorLine: line }),
    };
    pane.surfaces.push(surface);
    activateSurface(pane, surface.id, opts?.sourceSurfaceId);
  }),

  addPreviewSurface: (paneId, rawFilePath, opts) => set((state: StoreState) => {
    const targetWsId = opts?.workspaceId || state.activeWorkspaceId;
    if (isShadowWorkspaceId(targetWsId)) return;
    const ws = state.workspaces.find((w: Workspace) => w.id === targetWsId);
    if (!ws) return;
    const pane = findLeafPane(ws.rootPane, paneId);
    if (!pane) return;
    const filePath = normalizeHostPath(rawFilePath);
    const existing = pane.surfaces.find((s) => s.surfaceType === 'preview'
      && s.previewFilePath !== undefined && normalizeHostPath(s.previewFilePath) === filePath);
    if (existing) {
      activateSurface(pane, existing.id, opts?.sourceSurfaceId);
      return;
    }
    const surface: Surface = {
      id: generateId('surface'),
      ptyId: '',
      title: filePath.split(/[/\\]/).pop() || filePath,
      shell: '',
      cwd: '',
      surfaceType: 'preview',
      previewFilePath: filePath,
    };
    pane.surfaces.push(surface);
    activateSurface(pane, surface.id, opts?.sourceSurfaceId);
  }),

  openCompanyBoard: (workspaceId) => {
    if (isShadowWorkspaceId(workspaceId)) return;
    const ws = get().workspaces.find((w: Workspace) => w.id === workspaceId);
    if (!ws?.company) return;
    const open = getWorkspaceLeafPanes(ws).find((leaf) => leaf.surfaces.some((s) => s.surfaceType === 'board'));
    if (open && !findLeafPane(ws.rootPane, open.id)) get().unstashPane(open.id, workspaceId);
    const leaves = getLeafPanes(ws.rootPane);
    const host = open
      ?? leaves.find((leaf) => leaf.id === ws.company?.coordinatorPaneId)
      ?? leaves.find((leaf) => leaf.id === ws.activePaneId)
      ?? leaves[0];
    if (!host) return;
    let boardId = host.surfaces.find((s) => s.surfaceType === 'board')?.id;
    if (!boardId) {
      const surface: Surface = { id: generateId('surface'), ptyId: '', title: '', shell: '', cwd: '', surfaceType: 'board' };
      boardId = surface.id;
      set((state: StoreState) => {
        const draft = state.workspaces.find((w: Workspace) => w.id === workspaceId);
        const pane = draft && findLeafPane(draft.rootPane, host.id);
        if (pane) pane.surfaces.push(surface);
      });
    }
    get().focusPaneSurface(workspaceId, host.id, boardId);
  },

  addDiffSurface: (paneId, taskId, title, workspaceId, ownerWorkspaceId) => set((state: StoreState) => {
    const targetWsId = workspaceId || state.activeWorkspaceId;
    if (isShadowWorkspaceId(targetWsId)) return;
    const ws = state.workspaces.find((w: Workspace) => w.id === targetWsId);
    if (!ws) return;
    const pane = findLeafPane(ws.rootPane, paneId);
    if (!pane) return;
    // 같은 태스크 diff가 이미 열려 있으면 그 탭으로 전환. F1 backfill: J3 이전에
    // 만들어진 서피스는 diffOwnerWorkspaceId가 없다 — 재사용 시 이번에 전달된
    // owner를 채워 owner 스코프 RPC(close/PR/meta)가 자식 ws로 폴백하지 않게 한다.
    const existing = pane.surfaces.find((s) => s.surfaceType === 'diff' && s.diffTaskId === taskId);
    if (existing) {
      if (ownerWorkspaceId && !existing.diffOwnerWorkspaceId) {
        existing.diffOwnerWorkspaceId = ownerWorkspaceId;
      }
      activateSurface(pane, existing.id);
      return;
    }
    const surface: Surface = {
      id: generateId('surface'),
      ptyId: '',
      title: title || 'Diff',
      shell: '',
      cwd: '',
      surfaceType: 'diff',
      diffTaskId: taskId,
      // F1: task.mission.* RPC가 owner 스코프라 owner(부모) ws id를 실어둔다.
      ...(ownerWorkspaceId ? { diffOwnerWorkspaceId: ownerWorkspaceId } : {}),
    };
    pane.surfaces.push(surface);
    activateSurface(pane, surface.id);
  }),

  addWorkspaceDiffSurface: (paneId, repoPath, title, workspaceId) => set((state: StoreState) => {
    const targetWsId = workspaceId || state.activeWorkspaceId;
    if (isShadowWorkspaceId(targetWsId)) return;
    const ws = state.workspaces.find((w: Workspace) => w.id === targetWsId);
    if (!ws) return;
    const pane = findLeafPane(ws.rootPane, paneId);
    if (!pane) return;
    // 같은 repo diff가 이미 열려 있으면 그 탭으로 전환(addDiffSurface와 동형).
    const existing = pane.surfaces.find(
      (s) => s.surfaceType === 'diff' && s.diffRepoPath === repoPath,
    );
    if (existing) {
      activateSurface(pane, existing.id);
      return;
    }
    const surface: Surface = {
      id: generateId('surface'),
      ptyId: '',
      title: title || 'Diff',
      shell: '',
      cwd: '',
      surfaceType: 'diff',
      diffRepoPath: repoPath,
    };
    pane.surfaces.push(surface);
    activateSurface(pane, surface.id);
  }),

  // A stashed pane's tabs are still closable — the surface is an ADDRESS, not
  // a position, and pane.close/surface.close on a stashed pane must work or the
  // agent that created it cannot clean it up (E-7).
  closeSurface: (paneId, surfaceId, workspaceId) => {
    // Captured for the post-producer teardown of a stashed pane that just lost
    // its LAST tab. closePane publishes pane.closed and purges the channel
    // principal for exactly this destruction; doing less here left pollers and
    // channel membership holding a pane that no longer exists (review).
    let stashDropped: {
      wsId: string;
      paneId: string;
      principal: { principalId: string; autoName: string } | null;
    } | null = null;
    set((state: StoreState) => {
    const ws = state.workspaces.find((w: Workspace) => w.id === (workspaceId || state.activeWorkspaceId));
    if (!ws) return;
    const pane = findOwnedLeafPane(ws, paneId);
    if (!pane) return;

    const idx = pane.surfaces.findIndex((s) => s.id === surfaceId);
    if (idx === -1) return;

    // Part A: drop per-surface agent identity so the surfaceAgent map doesn't
    // retain a label for a PTY that no longer has a surface. (surfaceAgent is
    // owned by paneSlice; guard the cross-slice access so an isolated test store
    // composed without paneSlice doesn't trip on an undefined map.) The Fleet
    // activity line (surfaceActivity, also paneSlice-owned, keyed by ptyId) is
    // the OTHER real teardown site — clear it here too so a closed surface's
    // last activity string doesn't survive on a re-used ptyId.
    const closedPtyId = pane.surfaces[idx].ptyId;
    const closedSurfaceType = pane.surfaces[idx].surfaceType ?? 'terminal';
    // Read BEFORE the evictions below: the principal-purge gate needs to know
    // whether the tab that is closing was an agent — the same test closePane
    // applies per leaf, asked here about the one surface being destroyed.
    const closedAgent = closedPtyId ? state.surfaceAgent?.[closedPtyId] : undefined;
    if (closedPtyId && state.deadPaneRecoveryOfferByPtyId?.[closedPtyId]) {
      delete state.deadPaneRecoveryOfferByPtyId[closedPtyId];
      delete state.resumeHintByPtyId[closedPtyId];
      delete state.resumeBindingByPtyId[closedPtyId];
    }
    if (closedPtyId && state.surfaceAgent) delete state.surfaceAgent[closedPtyId];
    if (closedPtyId && state.surfaceActivity) delete state.surfaceActivity[closedPtyId];
    if (closedPtyId && state.surfaceLastActivity) delete state.surfaceLastActivity[closedPtyId];
    // Drop the pending question too: a leaked entry would let a REUSED ptyId
    // inherit a dead pane's question and read as blocked from birth.
    if (closedPtyId && state.surfacePendingQuestion) delete state.surfacePendingQuestion[closedPtyId];
    if (closedPtyId && state.surfaceLastMessage) delete state.surfaceLastMessage[closedPtyId];
    if (closedPtyId && state.surfaceTeammatesAt) delete state.surfaceTeammatesAt[closedPtyId];
    if (closedPtyId && state.surfaceSubagents) delete state.surfaceSubagents[closedPtyId];
    if (closedPtyId && state.surfaceSubagentsAt) delete state.surfaceSubagentsAt[closedPtyId];
    if (closedPtyId && state.surfaceShellPrompt) delete state.surfaceShellPrompt[closedPtyId];
    if (closedPtyId && state.surfaceChatHolds) delete state.surfaceChatHolds[closedPtyId];
    if (closedPtyId && state.surfaceQuestionSeen) delete state.surfaceQuestionSeen[closedPtyId];
    if (closedPtyId && state.surfaceDismissedQuestion) delete state.surfaceDismissedQuestion[closedPtyId];
    // Drop per-surface ports and agent status too (fleet-activity adversarial
    // review): without this, every closed surface leaves a dead ptyId entry
    // behind, and a REUSED ptyId inherits the previous surface's status.
    if (closedPtyId && state.surfacePorts) {
      delete state.surfacePorts[closedPtyId];
      // #1135: the workspace badge is a union over surfacePorts — recompute it
      // here or the closed surface's ports stay on the sidebar forever.
      recomputeWorkspacePorts(state.workspaces, state.surfacePorts);
    }
    if (closedPtyId && state.surfaceAgentStatus) delete state.surfaceAgentStatus[closedPtyId];
    // Same rule for the turn latch: it outranks the byte heuristic, so a leaked
    // entry would pin a REUSED ptyId at 'running' with no live agent to end it.
    if (closedPtyId && state.surfaceTurnOpenAt) delete state.surfaceTurnOpenAt[closedPtyId];
    if (closedPtyId && state.surfaceTurnOpenByDaemon) delete state.surfaceTurnOpenByDaemon[closedPtyId];
    if (closedPtyId && state.surfaceTurnEndAt) delete state.surfaceTurnEndAt[closedPtyId];
    if (closedPtyId) clearNudgesFor(closedPtyId); // A5: free the rate-cap entry for a reusable ptyId
    // J3 F4: onExhausted 매핑도 이 ptyId 소멸과 함께 evict(무한 성장·재사용 ptyId 오염 방지).
    if (closedPtyId && state.taskPtyRegistry) delete state.taskPtyRegistry[closedPtyId];

    pane.surfaces.splice(idx, 1);
    if (pane.splitTerminalId === surfaceId) delete pane.splitTerminalId;
    if (pane.activeSurfaceId === surfaceId) {
      activateSurface(pane, pane.surfaces[Math.min(idx, pane.surfaces.length - 1)]?.id || '');
    }

    // #977 — a STASHED pane that just lost its last surface has to go with it.
    // An empty leaf is a legitimate thing on screen (the funnel backfills it),
    // but an empty STASHED pane is unreachable: the roster builds its row from a
    // surface and skips it, so the pane would sit there holding an ordinal and a
    // slot against the pane cap with no way to click it back. The teardown above
    // already ran for the surface that was removed; what is left is dropping the
    // entry and the pane-level mirrors.
    if (pane.surfaces.length === 0) {
      const stashIdx = (ws.stashedPanes ?? []).findIndex((e) => e?.pane?.id === paneId);
      if (stashIdx !== -1) {
        ws.stashedPanes!.splice(stashIdx, 1);
        if (ws.stashedPanes!.length === 0) delete ws.stashedPanes;
        teardownPaneScopedState(state, ws.id, paneId);
        console.log(`[wmux:stash] dropped empty stashed pane=${paneId} (last surface closed)`);
        stashDropped = {
          wsId: ws.id,
          paneId,
          principal:
            closedSurfaceType !== 'browser' && closedPtyId && closedAgent?.name
              ? {
                  principalId: panePrincipalId(ws.id, paneId),
                  autoName: computePaneAutoName(ws.wsOrdinal ?? 0, pane.ordinal ?? 0, closedAgent.slug),
                }
              : null,
        };
      }
    }
    });
    // Closing a pane's last tab removes the pane: its task-group fold state goes too.
    if (Object.keys(get().sidebarTaskGroupExpanded ?? {}).some((k) => k.startsWith('pane:'))) {
      set((state: StoreState) => {
        const ws = state.workspaces.find((w: Workspace) => w.id === (workspaceId || state.activeWorkspaceId));
        if (ws) dropStalePaneFoldKeys(state.sidebarTaskGroupExpanded, ws.id, getWorkspaceLeafPanes(ws).map((leaf) => leaf.id));
      });
    }
    if (stashDropped) {
      const d = stashDropped as {
        wsId: string;
        paneId: string;
        principal: { principalId: string; autoName: string } | null;
      };
      // The pane is genuinely gone now — not stashed, GONE — so this is the one
      // stash-adjacent path that DOES report pane.closed (stash/unstash have
      // their own event pair precisely because they are not this).
      publishPaneClosed(d.wsId, d.paneId);
      // Same R2 cleanup closePane runs, gated the same way (the closed tab was
      // an agent): channel member rows by canonical principalId, legacy rows by
      // autoName, then the principal itself. Optional-chained for test stores
      // composed without the channels slice.
      if (d.principal) {
        void get().purgeMembershipDaemon?.({ workspaceId: d.wsId, principalId: d.principal.principalId });
        void get().purgeMembershipDaemon?.({ workspaceId: d.wsId, memberId: d.principal.autoName });
        void get().principalRemoveDaemon?.(d.principal.principalId);
      }
    }
  },

  setActiveSurface: (paneId, surfaceId, workspaceId, opts) => set((state: StoreState) => {
    const ws = state.workspaces.find((w: Workspace) => w.id === (workspaceId || state.activeWorkspaceId));
    if (!ws) return;
    const pane = findLeafPane(ws.rootPane, paneId);
    if (!pane) return;
    if (pane.surfaces.some((s) => s.id === surfaceId)) {
      activateSurface(pane, surfaceId, opts?.sourceSurfaceId);
    }
  }),

  nextSurface: (paneId) => set((state: StoreState) => {
    const ws = state.workspaces.find((w: Workspace) => w.id === state.activeWorkspaceId);
    if (!ws) return;
    const pane = findLeafPane(ws.rootPane, paneId);
    if (!pane || pane.surfaces.length <= 1) return;
    const idx = pane.surfaces.findIndex((s) => s.id === pane.activeSurfaceId);
    activateSurface(pane, pane.surfaces[(idx + 1) % pane.surfaces.length].id);
  }),

  prevSurface: (paneId) => set((state: StoreState) => {
    const ws = state.workspaces.find((w: Workspace) => w.id === state.activeWorkspaceId);
    if (!ws) return;
    const pane = findLeafPane(ws.rootPane, paneId);
    if (!pane || pane.surfaces.length <= 1) return;
    const idx = pane.surfaces.findIndex((s) => s.id === pane.activeSurfaceId);
    activateSurface(pane, pane.surfaces[(idx - 1 + pane.surfaces.length) % pane.surfaces.length].id);
  }),

  updateSurfacePtyId: (paneId, surfaceId, ptyId) => {
    set((state: StoreState) => {
      for (const ws of state.workspaces) {
        const pane = findOwnedLeafPane(ws, paneId);
        if (!pane) continue;
        const surface = pane.surfaces.find((s) => s.id === surfaceId);
        if (surface) {
          surface.ptyId = ptyId;
          return;
        }
      }
    });
    persistBindingNow(get);
  },

  setSurfaceViewMode: (surfaceId, mode) => set((state: StoreState) => {
    for (const ws of state.workspaces) {
      for (const pane of getWorkspaceLeafPanes(ws)) {
        const surface = pane.surfaces.find((s) => s.id === surfaceId);
        if (surface && (!surface.surfaceType || surface.surfaceType === 'terminal')) {
          surface.viewMode = mode;
          return;
        }
      }
    }
  }),

  updateSurfaceTitle: (surfaceId, title) => set((state: StoreState) => {
    for (const ws of state.workspaces) {
      for (const pane of getWorkspaceLeafPanes(ws)) {
        const surface = pane.surfaces.find((s) => s.id === surfaceId);
        if (surface) {
          // The first rename keeps the title it replaces, for resetSurfaceTitle.
          if (!surface.titleLocked) surface.autoTitle = surface.title;
          surface.title = title;
          surface.titleLocked = true;
          return;
        }
      }
    }
  }),

  renameSurface: (surfaceId, name) => set((state: StoreState) => {
    // A coordinate-shaped name would shadow (or read as) a real pane's tag in
    // the resolver, so it never becomes a userName; the tab title still takes
    // it, so the rename is not silently dropped. Flatten first so a hidden
    // format/bidi character (`w<zwsp>1-2`) cannot smuggle the shape past.
    const addressable = !isAutoNameShape(flattenName(name));
    for (const ws of state.workspaces) {
      for (const pane of getWorkspaceLeafPanes(ws)) {
        const surface = pane.surfaces.find((s) => s.id === surfaceId);
        if (surface) {
          // The first rename keeps the title it replaces, for resetSurfaceTitle.
          if (!surface.titleLocked) surface.autoTitle = surface.title;
          surface.title = name;
          surface.titleLocked = true;
          if (addressable) surface.userName = name;
          else delete surface.userName;
          return;
        }
      }
    }
  }),

  linkContinuedSurfaces: (fromPtyId, toPtyId, handoff) => set((state: StoreState) => {
    if (!fromPtyId || !toPtyId) return;
    const surfaces = state.workspaces.flatMap((ws) => getWorkspaceLeafPanes(ws).flatMap((pane) => pane.surfaces));
    const from = surfaces.find((s) => s.ptyId === fromPtyId);
    const to = surfaces.find((s) => s.ptyId === toPtyId);
    if (!from || !to) return;
    from.continuedIn = to.id;
    to.continuedFrom = from.id;
    // A later handoff without one (not at a limit) leaves no stale offer behind.
    if (handoff) from.handoff = handoff;
    else delete from.handoff;
  }),

  clearSurfaceHandoff: (surfaceId) => set((state: StoreState) => {
    for (const ws of state.workspaces) {
      for (const pane of getWorkspaceLeafPanes(ws)) {
        const surface = pane.surfaces.find((s) => s.id === surfaceId);
        if (surface) { delete surface.handoff; return; }
      }
    }
  }),

  resetSurfaceTitle: (surfaceId) => set((state: StoreState) => {
    for (const ws of state.workspaces) {
      for (const pane of getWorkspaceLeafPanes(ws)) {
        const surface = pane.surfaces.find((s) => s.id === surfaceId);
        if (!surface) continue;
        if (surface.titleLocked) {
          surface.title = surface.autoTitle || surface.shell || surface.title;
          delete surface.titleLocked;
          delete surface.autoTitle;
          delete surface.userName;
        }
        return;
      }
    }
  }),

  updateSurfaceCwd: (ptyId, cwd) => set((state: StoreState) => {
    if (!ptyId) return;
    // 프롬프트 스크래핑 오탐 방어 — 구버전 데몬이 화면 텍스트에서 긁은
    // 불가능한 모양의 경로(맥에서 "C:\…")는 기존 cwd를 덮지 않는다.
    if (!isPlausibleCwd(cwd)) return;
    for (const ws of state.workspaces) {
      for (const pane of getWorkspaceLeafPanes(ws)) {
        const surface = pane.surfaces.find((s) => s.ptyId === ptyId);
        if (surface) { surface.cwd = cwd; return; }
      }
    }
  }),

  updateSurfaceTitleByPty: (ptyId, title) => set((state: StoreState) => {
    if (!ptyId) return;
    for (const ws of state.workspaces) {
      for (const pane of getWorkspaceLeafPanes(ws)) {
        const surface = pane.surfaces.find((s) => s.ptyId === ptyId);
        if (!surface) continue;
        // Terminal surfaces only, and never override a user's manual rename.
        if ((surface.surfaceType ?? 'terminal') === 'terminal' && !surface.titleLocked) {
          surface.title = title;
        }
        return;
      }
    }
  }),

  updateRemoteSurfaceTitle: (surfaceId, title) => set((state: StoreState) => {
    for (const ws of state.workspaces) {
      for (const pane of getWorkspaceLeafPanes(ws)) {
        const surface = pane.surfaces.find((s) => s.id === surfaceId);
        if (!surface) continue;
        if (surface.surfaceType === 'remote-terminal' && !surface.titleLocked) {
          surface.title = title;
        }
        return;
      }
    }
  }),

  updateBrowserUrl: (surfaceId, url) => set((state: StoreState) => {
    if (!isSafeBrowserUrl(url)) return;
    for (const ws of state.workspaces) {
      const updateInPane = (pane: Pane): boolean => {
        if (pane.type === 'leaf') {
          const surface = pane.surfaces.find((s) => s.id === surfaceId);
          if (!surface) return false;
          if (surface.surfaceType !== 'browser') return true; // found but not a browser — ignore
          if (surface.browserUrl !== url) surface.browserUrl = url;
          return true;
        }
        return pane.children.some(updateInPane);
      };
      if (updateInPane(ws.rootPane)) return;
    }
  }),

  updateBrowserPartition: (partition, surfaceId) => set((state: StoreState) => {
    for (const ws of state.workspaces) {
      const updateInPane = (pane: Pane): boolean => {
        if (pane.type === 'leaf') {
          let updated = false;
          for (const surface of pane.surfaces) {
            if (surface.surfaceType !== 'browser') continue;
            if (surfaceId && surface.id !== surfaceId) continue;
            // A profile switch never turns a private tab into a normal one or
            // back: that would move its browsing into (or out of) a persistent
            // session. A tab of a bot's own profile stays in it the same way.
            if (browserTabKind(surface.browserPartition) !== browserTabKind(partition)) continue;
            surface.browserPartition = partition;
            updated = true;
          }
          return updated;
        }
        return pane.children.some(updateInPane);
      };
      if (updateInPane(ws.rootPane) && surfaceId) return;
    }
  }),
});
