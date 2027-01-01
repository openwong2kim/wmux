import { registerTerminalCoreHandlers } from './handlers/terminalCore.handler';
import type { BrokerDownReason } from '../../shared/mcpSessions';
import { registerLabsHandlers } from './handlers/labs.handler';
import { registerPaneCloseHandlers } from './handlers/paneClose.handler';
import { registerQuickCommandHandlers } from './handlers/quickCommand.handler';
import { registerUsageLimitHandlers } from '../usageLimit/usageLimit.handler';
import { registerProviderWaitHandlers } from '../providerWait/providerWait.handler';
import { registerLeaseHandlers } from '../leases/lease.handler';
import { registerExternalSessionsHandlers } from '../externalSessions/externalSessions.handler';
import { registerAgentAuthHandlers } from '../agentAuth/agentAuthLost';
import { registerRemoteApprovalNotifications } from '../a2aRemote/approvalNotification';
import { registerDictationHandlers } from '../dictation/dictation.handler';
import { registerContinueOnAccountHandler } from '../account/continueOnAccount.handler';
import { registerIdleRiseHandlers } from './handlers/idleRise.handler';
import { registerMachineHealthHandlers } from './handlers/machineHealth.handler';
import { registerWorkspaceSettle } from '../workspace/settle/workspaceSettleHost';
import { app, ipcMain, nativeTheme, type BrowserWindow } from 'electron';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import { PTYManager } from '../pty/PTYManager';
import { PTYBridge } from '../pty/PTYBridge';
import { DaemonClient } from '../DaemonClient';
import { McpRegistrar } from '../mcp/McpRegistrar';
import { registerPTYHandlers } from './handlers/pty.handler';
// NOTE: registerSessionHandlers is deliberately NOT imported here. It is
// installed once at module-load from src/main/index.ts and stays alive for
// the entire process lifetime. Including it in `registerAllHandlers` would
// reintroduce the v2.8.1 Bug 3 race class: the daemon-connect handler swap
// (cleanup → re-register) would briefly remove `scrollback:load` and
// `session:load` between the two calls. A renderer mass-mount that fires
// scrollback.load during that microsecond window receives "No handler
// registered" rejections, the silent .catch resolves, and the next 5s
// autosave overwrites the previous scrollback files on disk.
import { registerShellHandlers } from './handlers/shell.handler';
import { registerFontHandlers } from './handlers/fonts.handler';
import { getCwd, prCiTodosSettingChanged, registerMetadataHandlers } from './handlers/metadata.handler';
import { startLocalContextWatch } from '../metadata/localContextWatch';
import { registerClipboardHandlers } from './handlers/clipboard.handler';
import { registerAgentModelsHandlers } from './handlers/agentModels.handler';
import { registerHooksBridgeHandlers } from './handlers/hooksBridge.handler';
import { registerStatuslineBridgeHandlers } from './handlers/statuslineBridge.handler';
import { registerFsHandlers } from './handlers/fs.handler';
import { registerToolbarHandlers } from './handlers/toolbar.handler';
import { registerDiffHandlers } from './handlers/diff.handler';
import type { ListedTask } from '../worktask/nestedParent';
import { registerWorktreeHandlers } from './handlers/worktree.handler';
import { registerSiblingCollisionHandlers } from './handlers/siblingCollision.handler';
import { registerGithubHandlers } from './handlers/github.handler';
import { registerPrReviewHandlers } from './handlers/prReview.handler';
import { registerWorkLinkHandlers } from './handlers/workLink.handler';
import { registerCompanyHandlers } from './handlers/company.handler';
import { registerTrackRecordHandlers } from './handlers/trackRecord.handler';
import { registerWorkflowHandlers } from './handlers/workflow.handler';
import { registerWorkItemHandlers } from './handlers/workItem.handler';
import { registerFactoryHandlers } from './handlers/factory.handler';
import { registerGitShipHandlers } from './handlers/gitShip.handler';
import { registerGhLoginHandlers } from './handlers/ghLogin.handler';
import { registerStarPromptHandlers } from './handlers/starPrompt.handler';
import { registerMcpHandlers } from './handlers/mcp.handler';
import { registerTokenUsageQuotaHandlers } from './handlers/tokenUsageQuota.handler';
import { registerTokenUsageSurfaceHandlers } from './handlers/tokenUsageSurface.handler';
import { registerTokenUsageProfilesHandlers } from './handlers/tokenUsageProfiles.handler';
import { registerLanLinkHandlers } from './handlers/lanlink.handler';
import { registerA2aRemoteHandlers } from './handlers/a2aRemote.handler';
import { registerNetFirewallHandlers } from './handlers/netFirewall.handler';
import { registerPaneResourcesHandlers } from './handlers/paneResources.handler';
import { registerChatHandlers } from './handlers/chat.handler';
import { registerChatV2Handlers } from './handlers/chatv2.handler';
import { registerGuestBotHandlers } from './handlers/guestBots.handler';
import { registerWebHandlers } from './handlers/web.handler';
import { registerPushRelayHandlers } from './handlers/pushRelay.handler';
import { fixtureTailscaleExec } from '../../cli/tailscale';
import { registerAutomationHandlers } from './handlers/automation.handler';
import { registerAccountHandlers } from './handlers/account.handler';
import { registerAccountRotationHandlers } from './handlers/accountRotation.handler';
import { registerAgyAccountHandlers } from './handlers/agyAccount.handler';
import { liveFactoryState, registerRoomIpcHandlers } from './handlers/room.handler';
import { registerApprovalIpcHandlers } from './handlers/approval.handler';
import { registerPlanApprovalHandlers } from './handlers/planApproval.handler';
import { registerAnsweredApprovalHandlers } from './handlers/answeredApproval.handler';
import { createRpcInvokeHandler } from './rpcInvoke';
import { createFlashFrameHandler } from '../window/flashFrame';
import { applyUiZoom } from '../window/uiZoom';
import {
  applyAppearance,
  applyTitleBarColors,
  applyWindowsGlass,
  overlayColorFor,
  parseGlassRequest,
  windowsGlassSupported,
} from '../window/windowGlass';
import { IPC } from '../../shared/constants';
import { toastManager } from '../pipe/handlers/notify.rpc';
import { markRendererNotificationListenerReady } from '../notification/rendererNotificationReadiness';
import { setMutedNotificationCategories } from '../notification/mutedCategories';
import { setDefaultWslDistro, enumerateWslDistros } from '../pty/defaultWslDistro';
import { setDefaultShellMirror } from '../pty/defaultShellMirror';
import { setSecretGuardEnabled } from '../git/secretGuardSetting';
import { setPrStatusEnabled } from '../metadata/prStatusSetting';
import { setPrFixCycleCap } from '../metadata/prFixCycleSetting';
import { setReviewNudgeHoldMinutes } from '../deck/reviewNudgeHold';
import { setSpellcheckEnabled } from '../spellcheckSetting';
import { updateUnreadBadge } from '../tray';
import { updateTaskbarState } from '../taskbarStatus';
import { eventBus } from '../events/EventBus';
import { WMUX_EVENT_TYPES, type WmuxEventType } from '../../shared/events';
import { VALID_TRANSITIONS, type TaskState } from '../../shared/types';
import { windowDisplayedReporter } from '../window/windowDisplayed';

const EVENT_TYPE_SET = new Set<WmuxEventType>(WMUX_EVENT_TYPES);

// --- a2a.task publish trust boundary ---
// `from`/`to` become the dual-party scoping key in the events.poll filter
// (events.rpc.ts), so they MUST be well-formed before they reach the ring.
// The allowed-value sets are derived from the canonical TaskState enum
// (VALID_TRANSITIONS' keys) and A2aTaskEvent.kind so they can't drift from
// the shared schema.
const A2A_TASK_STATE_SET = new Set<TaskState>(Object.keys(VALID_TRANSITIONS) as TaskState[]);
const A2A_TASK_KIND_SET = new Set<string>(['created', 'updated', 'cancelled']);
/** Upper bound on the sanitized messagePreview length (chars). */
const A2A_PREVIEW_MAX = 200;

/**
 * Build an ALLOW-LISTED a2a.task EmitInput from a renderer-supplied object.
 * Returns null (→ caller drops the publish, no ring entry) when any required
 * field is missing/malformed. Critically:
 *   - `from`/`to`/`taskId` must be non-empty strings (the matcher never
 *     compares undefined; a scope-less entry can never be created).
 *   - `workspaceId` is stamped server-side === `from` — a renderer-supplied
 *     workspaceId is ignored entirely for a2a.task (fail-safe: a consumer that
 *     ignores the type still scopes to the sender, never a third party).
 *   - `state`/`kind` are validated against their enums; an invalid value is a
 *     reject (not a silent coercion) so a forged shape can't smuggle state.
 *   - `messagePreview`, if present, is coerced to a string and truncated.
 *   - `verifiedItemCount`, if present, is included ONLY when a non-negative
 *     integer (§6.M PR-C grade). Strings/negatives/floats/other types are
 *     dropped — a forged or malformed value never rides through onto the event
 *     (this is the boundary Codex flagged: without it the renderer could emit
 *     the field but the server would silently strip it).
 * The renderer object is NEVER spread — only these fields cross the boundary.
 *
 * Exported so the dual-party scoping suite (events.rpc.test.ts) can assert the
 * reject path (missing/empty from/to → null → no ring entry) without standing
 * up the Electron IPC handler. This is the exact predicate `onEventsPublish`
 * uses for `type === 'a2a.task'`.
 */
export function buildA2aTaskEmitInput(
  obj: Record<string, unknown>,
): { type: 'a2a.task'; workspaceId: string; [k: string]: unknown } | null {
  const from = obj['from'];
  const to = obj['to'];
  const taskId = obj['taskId'];
  if (typeof from !== 'string' || from.length === 0) return null;
  if (typeof to !== 'string' || to.length === 0) return null;
  if (typeof taskId !== 'string' || taskId.length === 0) return null;

  const state = obj['state'];
  if (typeof state !== 'string' || !A2A_TASK_STATE_SET.has(state as TaskState)) return null;
  const kind = obj['kind'];
  if (typeof kind !== 'string' || !A2A_TASK_KIND_SET.has(kind)) return null;

  const emit: { type: 'a2a.task'; workspaceId: string; [k: string]: unknown } = {
    type: 'a2a.task',
    // Base workspaceId is stamped server-side === from. Any renderer-supplied
    // workspaceId is ignored.
    workspaceId: from,
    from,
    to,
    taskId,
    state: state as TaskState,
    kind,
  };

  const preview = obj['messagePreview'];
  if (preview !== undefined && preview !== null) {
    emit['messagePreview'] = String(preview).slice(0, A2A_PREVIEW_MAX);
  }

  // §6.M PR-C: verified evidence-item count. Strict — only a non-negative
  // integer crosses. No coercion: a forged string/negative/float/NaN is
  // dropped so it can never masquerade as a grade on the event.
  const verifiedItemCount = obj['verifiedItemCount'];
  if (
    typeof verifiedItemCount === 'number' &&
    Number.isInteger(verifiedItemCount) &&
    verifiedItemCount >= 0
  ) {
    emit['verifiedItemCount'] = verifiedItemCount;
  }

  return emit;
}

export interface RegisterHandlersOptions {
  /** McpRegistrar instance shared with main/index — exposes Settings MCP IPC. */
  mcpRegistrar?: McpRegistrar;
  /** Lazy accessor for the live pipe-server auth token, used by mcp:reregister. */
  getMcpAuthToken?: () => string | null;
  /** Why the MCP broker is not running (BrokerSupervisor), for Settings. */
  mcpBrokerDownReason?: () => BrokerDownReason | null;
  /**
   * Renderer-initiated RPC entrypoint. Wired in main/index to the live
   * `RpcRouter` so the in-renderer `__wmuxEventsPoll` /
   * `__wmuxChannelsRpc` bridges (installed in `useRpcBridge.ts`) can
   * reach the pipe dispatch layer. The renderer is a trusted
   * first-party surface — no separate capability check runs here; the
   * router's own PermissionEnforcer applies per-method.
   */
  invokeRendererRpc?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  /**
   * #2398 — whether a daemon may still come (back) while the handlers are
   * local; the local pty:reconnect answers "session gone" only once it may not.
   */
  daemonMayReturn?: () => boolean;
}

export function registerAllHandlers(
  ptyManager: PTYManager,
  ptyBridge: PTYBridge,
  getWindow: () => BrowserWindow | null,
  daemonClient?: DaemonClient,
  options: RegisterHandlersOptions = {},
): () => void {
  const cleanupPty = registerPTYHandlers(ptyManager, ptyBridge, daemonClient, getWindow, { daemonMayReturn: options.daemonMayReturn });
  const cleanupUsageLimit = registerUsageLimitHandlers(daemonClient, getWindow);
  const cleanupProviderWait = registerProviderWaitHandlers(daemonClient, getWindow);
  const cleanupLeases = registerLeaseHandlers(daemonClient, getWindow);
  const cleanupExternalSessions = registerExternalSessionsHandlers(daemonClient, getWindow);
  const cleanupAgentAuth = registerAgentAuthHandlers(daemonClient, getWindow);
  // Another PC's allow or deny typed into a pane here: a notification (never the command).
  const cleanupRemoteApprovalNotices = registerRemoteApprovalNotifications(daemonClient, getWindow);
  const cleanupDictation = registerDictationHandlers(getWindow);
  const cleanupContinueOnAccount = registerContinueOnAccountHandler(daemonClient);
  const cleanupIdleRise = registerIdleRiseHandlers(getWindow);
  const cleanupMachineHealth = registerMachineHealthHandlers(getWindow, daemonClient);
  const cleanupWorkspaceSettle = registerWorkspaceSettle(getWindow, { daemonClient, ptyManager });
  // session/scrollback handlers: installed elsewhere (module-load in
  // main/index.ts) and intentionally NOT in this swap cycle. See the
  // import-block note above for the race rationale.
  const cleanupShell = registerShellHandlers();
  // Warm the WSL distro cache once so the first + menu answers from it.
  if (process.platform === 'win32') void enumerateWslDistros();
  const cleanupTerminalCore = registerTerminalCoreHandlers(daemonClient);
  const cleanupLabs = registerLabsHandlers(daemonClient);
  const cleanupPaneClose = registerPaneCloseHandlers(daemonClient);
  const cleanupFonts = registerFontHandlers();
  const cleanupMetadata = registerMetadataHandlers(ptyManager, getWindow, {
    // X1: daemon-backed sessions never appear in ptyManager — disable the
    // local liveness prune so daemon-mode cwd/branch caches survive between
    // event-driven updates (cleanup rides session:died via the context router).
    localPtyOwnership: !daemonClient,
  });
  registerClipboardHandlers({
    // The pane's shell pid, from whoever owns the PTY: a local PTYManager
    // instance, else the daemon's session list (same source as PANE_RESOURCES).
    shellPidFor: async (ptyId) => {
      const local = ptyManager.get(ptyId)?.process.pid;
      if (local) return local;
      if (!daemonClient) return undefined;
      const sessions = (await daemonClient.rpc('daemon.listSessions', {})) as Array<{ id: string; pid?: number; state?: string }>;
      const s = sessions.find((x) => x.id === ptyId);
      return s && s.state !== 'dead' && s.state !== 'suspended' ? s.pid : undefined;
    },
  });
  registerAgentModelsHandlers();
  registerHooksBridgeHandlers();
  registerStatuslineBridgeHandlers();
  const cleanupFs = registerFsHandlers();
  const cleanupToolbar = registerToolbarHandlers();
  // J2 — diff:read / diff:applyHunks. git 전용(데몬 무관) — 항상 등록.
  // #3021 — a nested task's diff lands on its parent task's branch, found
  // through the daemon's task list; without a daemon that is a refusal.
  const cleanupDiff = registerDiffHandlers({
    listTasks: async (verifiedWorkspaceId) => {
      if (!daemonClient) return { code: 'UNAVAILABLE', message: 'the daemon is not connected, so the task this one lands on cannot be read' };
      try {
        const res = (await daemonClient.rpc('task.mission.list', { verifiedWorkspaceId })) as { ok?: boolean; tasks?: unknown };
        return res && res.ok === true && Array.isArray(res.tasks)
          ? { tasks: res.tasks as ListedTask[] }
          : { code: 'UNAVAILABLE', message: 'the daemon could not list the tasks this one lands on' };
      } catch (err) {
        return { code: 'UNAVAILABLE', message: `the daemon could not be reached to list the tasks (${(err as Error).message})` };
      }
    },
  });
  // Deck Git 탭 — worktree list/add/remove. git 전용(데몬 무관) — 항상 등록.
  const cleanupWorktree = registerWorktreeHandlers();
  const cleanupSiblingCollision = registerSiblingCollisionHandlers(getWindow);
  // Deck Git 탭 PR 섹션 — gh CLI 기반(미설치/미인증은 fail-closed 안내).
  const cleanupGithub = registerGithubHandlers();
  // PR review and CI on the Git page's detail pane.
  const cleanupPrReview = registerPrReviewHandlers();
  // Work links — read-only for the renderer (docs/work-links.md).
  const cleanupWorkLinks = registerWorkLinkHandlers(getWindow);
  // Company presets: each seat's launch line and brief file.
  const cleanupCompany = registerCompanyHandlers();
  // Moa's track record — the retro card and its schedule (Settings → Moa).
  const cleanupTrackRecord = registerTrackRecordHandlers(getWindow);
  // Agent factory bots: list, status and settings for the renderer.
  const cleanupWorkflows = registerWorkflowHandlers(getWindow);
  const cleanupWorkItems = registerWorkItemHandlers(getWindow, options.invokeRendererRpc);
  const cleanupFactory = registerFactoryHandlers(getWindow, {
    cwdOf: getCwd,
    // A WSL pane's distro, for its Linux cwd (botCreate.ts workspaceFolders).
    ...(daemonClient ? { daemonRpc: (method, params) => daemonClient.rpc(method, params) } : {}),
  });
  const cleanupGitShip = registerGitShipHandlers();
  const cleanupGhLogin = registerGhLoginHandlers(getWindow);
  const cleanupStarPrompt = registerStarPromptHandlers(getWindow);
  // Agent factory rooms: the room dock reads, posts and answers as the owner.
  const cleanupRooms = registerRoomIpcHandlers(getWindow, { invoke: options.invokeRendererRpc, factoryState: liveFactoryState });
  // Owner approvals of bots' requests: decided only from the main window.
  const cleanupApprovals = registerApprovalIpcHandlers(getWindow);
  const cleanupMcp = options.mcpRegistrar
    ? registerMcpHandlers(options.mcpRegistrar, options.getMcpAuthToken ?? (() => null), options.mcpBrokerDownReason)
    : null;
  const cleanupTokenUsageQuota = registerTokenUsageQuotaHandlers();
  const cleanupTokenUsageSurface = registerTokenUsageSurfaceHandlers();
  const cleanupTokenUsageProfiles = registerTokenUsageProfilesHandlers();
  // LanLink PR-3 control plane — daemon-mode only (the enable/NIC state lives in
  // the daemon). Without a DaemonClient there is no control pipe to forward to, so
  // the handlers stay unregistered and the Settings section hides itself.
  const cleanupLanLink = daemonClient ? registerLanLinkHandlers(daemonClient) : null;
  // Cross-host A2A control plane — daemon-mode only (its state lives in the
  // daemon), but registered before the daemon connects too: the renderer
  // reads the Remote feed at start, and its reads wait for the client.
  const cleanupA2aRemote = registerA2aRemoteHandlers(daemonClient ?? null);
  // Firewall and port problems of the listeners other PCs reach. Unconditional:
  // with no daemon the checks reject (the UI says it could not read them).
  const cleanupNetFirewall = registerNetFirewallHandlers(() => daemonClient ?? null, getWindow);

  // TASK-6 Fleet View resource attribution — daemon-mode only (the shell PIDs
  // live in the daemon session list). Renderer polls this ONLY while Fleet View
  // is visible, so a closed cockpit costs nothing.
  const cleanupPaneResources = daemonClient ? registerPaneResourcesHandlers(daemonClient) : null;
  // Fleet's Plan card: Claude's plan dialogs live in the daemon's approval registry.
  const cleanupPlanApprovals = daemonClient ? registerPlanApprovalHandlers(getWindow, daemonClient) : null;
  // Fleet's Answered group: the dialogs answered recently, and the option picked.
  const cleanupAnsweredApprovals = daemonClient ? registerAnsweredApprovalHandlers(getWindow, daemonClient) : null;

  // wmux web — registered UNCONDITIONALLY (unlike LanLink above) so the titlebar
  // toggle always resolves. The getter closes over the `daemonClient` snapshot;
  // this whole function is re-run on every daemon connect/disconnect, so the
  // snapshot is refreshed each swap. With no daemon the handler resolves
  // `{ running:false, error }` rather than throwing (see web.handler.ts).
  const cleanupChat = registerChatHandlers(daemonClient, getWindow);
  // Chat v2 — unconditional like chat: with no daemon every call answers `unavailable`.
  const cleanupChatV2 = registerChatV2Handlers(daemonClient, getWindow);
  // Development only: WMUX_DEV_TAILSCALE_STATUS names a JSON file that stands
  // in for `tailscale status --json` (a missing file reads as "not installed"),
  // so a checklist state can be shown without touching this machine's
  // Tailscale. Ignored by a packaged build; the fixture refuses every write.
  const devTailscaleStatus = app?.isPackaged === false ? process.env.WMUX_DEV_TAILSCALE_STATUS : undefined;
  const cleanupWeb = registerWebHandlers(
    () => daemonClient ?? null,
    devTailscaleStatus ? fixtureTailscaleExec(devTailscaleStatus, (f) => readFile(f, 'utf8')) : undefined,
  );
  const cleanupPushRelay = registerPushRelayHandlers(() => daemonClient ?? null);
  // Guest bots (Bots page): unconditional like web, main window only.
  const cleanupGuestBots = registerGuestBotHandlers(() => daemonClient ?? null, getWindow);
  // Scheduled runs — unconditional like web: with no daemon the calls resolve
  // empty / refused instead of meeting a missing handler.
  // A browser identity is granted from the main window's top frame only.
  const cleanupAutomation = registerAutomationHandlers(() => daemonClient ?? null, undefined, getWindow);

  // Multi-account registry (M1) — renderer-only, mode-agnostic (main owns
  // accounts.json in both local and daemon mode; spawn env is resolved in main).
  const cleanupAccounts = registerAccountHandlers(getWindow);
  const cleanupAccountRotation = registerAccountRotationHandlers();
  const cleanupAgyAccounts = registerAgyAccountHandlers(getWindow);
  const cleanupQuickCommands = registerQuickCommandHandlers();

  // X1 local-mode context watchers (git HEAD fs.watch + PID-tree ports).
  // Daemon mode gets the same data from the daemon process via
  // WorkspaceContextRouter, so this only mounts when main owns the PTYs.
  const cleanupLocalContext = daemonClient ? null : startLocalContextWatch(ptyManager, getWindow);

  // Sync toast setting from renderer
  const onToastEnabled = (_event: Electron.IpcMainEvent, enabled: boolean): void => {
    toastManager.enabled = enabled;
  };
  ipcMain.removeAllListeners(IPC.TOAST_ENABLED);
  ipcMain.on(IPC.TOAST_ENABLED, onToastEnabled);

  // #1103 — mirror the renderer's WSL distro choice; pty.create injects it
  // as `wsl.exe -d <distro>` at the shell-resolution choke point. Rejected
  // values degrade to no-args at use time, never to a broken spawn.
  const onDefaultWslDistro = (_event: Electron.IpcMainEvent, distro: unknown): void => {
    setDefaultWslDistro(typeof distro === 'string' ? distro : null);
  };
  ipcMain.removeAllListeners(IPC.SETTINGS_DEFAULT_WSL_DISTRO);
  ipcMain.on(IPC.SETTINGS_DEFAULT_WSL_DISTRO, onDefaultWslDistro);

  // The renderer's default shell, for the fan-out account pool's prediction
  // of where a task pane runs (pty/defaultShellMirror.ts). Never spawned from.
  const onDefaultShell = (_event: Electron.IpcMainEvent, shell: unknown): void => {
    setDefaultShellMirror(shell);
  };
  ipcMain.removeAllListeners(IPC.SETTINGS_DEFAULT_SHELL);
  ipcMain.on(IPC.SETTINGS_DEFAULT_SHELL, onDefaultShell);

  // Mirror the secret guard switch; anything but an explicit false keeps it on.
  ipcMain.removeAllListeners(IPC.SECRET_GUARD_ENABLED);
  ipcMain.on(IPC.SECRET_GUARD_ENABLED, (_event: Electron.IpcMainEvent, enabled: unknown) => setSecretGuardEnabled(enabled !== false));
  ipcMain.removeAllListeners(IPC.PR_STATUS_ENABLED);
  ipcMain.on(IPC.PR_STATUS_ENABLED, (_event: Electron.IpcMainEvent, enabled: unknown) => {
    setPrStatusEnabled(enabled !== false);
    prCiTodosSettingChanged();
  });
  ipcMain.removeAllListeners(IPC.PR_FIX_CYCLE_CAP);
  ipcMain.on(IPC.PR_FIX_CYCLE_CAP, (_event: Electron.IpcMainEvent, cap: unknown) => {
    setPrFixCycleCap(cap);
    prCiTodosSettingChanged();
  });
  ipcMain.removeAllListeners(IPC.REVIEW_NUDGE_HOLD_MINUTES);
  ipcMain.on(IPC.REVIEW_NUDGE_HOLD_MINUTES, (_event: Electron.IpcMainEvent, minutes: unknown) => {
    setReviewNudgeHoldMinutes(minutes);
  });
  ipcMain.removeAllListeners(IPC.SPELLCHECK_ENABLED);
  ipcMain.on(IPC.SPELLCHECK_ENABLED, (_event: Electron.IpcMainEvent, enabled: unknown) => setSpellcheckEnabled(enabled !== false));

  // #516 — mirror the renderer's per-category mute so the no-renderer toast
  // fallback in dispatchNotification can honor it.
  const onMutedCategories = (_event: Electron.IpcMainEvent, categories: unknown): void => {
    setMutedNotificationCategories(categories);
  };
  ipcMain.removeAllListeners(IPC.MUTED_NOTIFICATION_CATEGORIES);
  ipcMain.on(IPC.MUTED_NOTIFICATION_CATEGORIES, onMutedCategories);

  // Window hide (prefix-d detach)
  const onWindowHide = (): void => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.hide();
  };
  ipcMain.removeAllListeners(IPC.WINDOW_HIDE);
  ipcMain.on(IPC.WINDOW_HIDE, onWindowHide);

  // Windows taskbar attention recall (T6 of the Notification System
  // Expansion). Renderer fires this from `useNotificationListener` when a
  // notification arrives AND the window is unfocused. The focus auto-clear
  // listener is attached at window construction in `createWindow.ts`, so the
  // renderer is not required to send a matching `flashFrame(false)`.
  const flashFrame = createFlashFrameHandler(getWindow);
  const onFlashFrame = (_event: Electron.IpcMainEvent, on: unknown): void => {
    // Trust boundary — coerce the renderer-supplied payload to boolean
    // instead of forwarding `undefined`/`null`/objects into Electron's
    // native flashFrame, which throws on non-boolean arguments.
    flashFrame(on === true);
  };
  ipcMain.removeAllListeners(IPC.WINDOW_FLASH_FRAME);
  ipcMain.on(IPC.WINDOW_FLASH_FRAME, onFlashFrame);

  // Renderer-decided OS toast (notification policy `osToast` action). The
  // policy already established the window is unfocused — and, unlike main,
  // it knows whether the exact originating surface is being watched — so
  // this shows via showDirect (no any-window-focused suppression). Trust
  // boundary: title/body must be strings; click-context ids are coerced to
  // string-or-null before reaching ToastManager.
  const onOsToast = (_event: Electron.IpcMainEvent, payload: unknown): void => {
    if (!payload || typeof payload !== 'object') return;
    const { title, body, ptyId, workspaceId, windowsFlashEnabled, dockBounceEnabled } = payload as {
      title?: unknown; body?: unknown; ptyId?: unknown; workspaceId?: unknown;
      windowsFlashEnabled?: unknown; dockBounceEnabled?: unknown;
    };
    if (typeof title !== 'string' || title.length === 0) return;
    if (typeof body !== 'string') return;
    toastManager.showDirect(title, body, {
      ptyId: typeof ptyId === 'string' ? ptyId : null,
      workspaceId: typeof workspaceId === 'string' ? workspaceId : null,
      // This IPC channel is exclusively fed by the renderer's osToast relay,
      // which always sends windowsFlashEnabled:false (it owns Windows flash
      // itself via a separately-throttled action — see useNotificationListener.ts).
      // A missing/malformed value defaults to the SAFE side for this specific
      // channel: false, not the legacy true, so a mismatched/old preload can't
      // reintroduce the double-flash-bypasses-throttle bug.
      windowsFlashEnabled: typeof windowsFlashEnabled === 'boolean' ? windowsFlashEnabled : false,
      // macOS has no renderer-side equivalent at all, so a malformed value
      // here defaults to true (preserve the only attention signal mac has)
      // rather than false.
      dockBounceEnabled: typeof dockBounceEnabled === 'boolean' ? dockBounceEnabled : true,
    });
  };
  ipcMain.removeAllListeners(IPC.NOTIFICATION_OS_TOAST);
  ipcMain.on(IPC.NOTIFICATION_OS_TOAST, onOsToast);

  // E5 — Dock/tray unread badge. Renderer sends a count whenever the total
  // unread changes; main applies it to the platform badge surface. A hostile or
  // buggy renderer value is normalized to a non-negative integer here so the
  // platform call can never receive NaN / a fraction / a negative.
  ipcMain.removeAllListeners(IPC.NOTIFICATION_BADGE_COUNT);
  ipcMain.on(IPC.NOTIFICATION_BADGE_COUNT, (_event: Electron.IpcMainEvent, count: number) => {
    const safe = typeof count === 'number' && Number.isFinite(count) && count > 0
      ? Math.floor(count)
      : 0;
    updateUnreadBadge(safe);
  });

  // Windows taskbar overlay setting + running flag. Anything but two booleans
  // is dropped, so a malformed message cannot flip the taskbar state.
  ipcMain.removeAllListeners(IPC.NOTIFICATION_TASKBAR_STATE);
  ipcMain.on(IPC.NOTIFICATION_TASKBAR_STATE, (_event: Electron.IpcMainEvent, state: unknown) => {
    if (!state || typeof state !== 'object') return;
    const { enabled, running } = state as { enabled?: unknown; running?: unknown };
    if (typeof enabled !== 'boolean' || typeof running !== 'boolean') return;
    updateTaskbarState({ enabled, running });
  });

  // Renderer confirms useNotificationListener's effect has subscribed —
  // dispatchNotification consults this before trusting webContents.send to
  // actually reach a listener. See rendererNotificationReadiness.ts.
  const onNotificationListenerReady = (): void => {
    markRendererNotificationListenerReady();
  };
  ipcMain.removeAllListeners(IPC.NOTIFICATION_LISTENER_READY);
  ipcMain.on(IPC.NOTIFICATION_LISTENER_READY, onNotificationListenerReady);

  // Bridge redesign — theme-following titleBarOverlay restyle. The custom
  // titlebar (renderer) sends the active theme's mantle/sub colors whenever
  // the theme changes so the native Windows window controls stay coherent
  // with the chrome. Trust boundary: only #RGB/#RRGGBB strings pass — a
  // malformed payload must never reach the native call (it throws).
  // setTitleBarOverlay exists only when the window was created with
  // titleBarOverlay (Windows); guarded so macOS/Linux are silent no-ops.
  const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
  const onSetTitleBarOverlay = (_event: Electron.IpcMainEvent, opts: unknown): void => {
    if (process.platform !== 'win32') return;
    if (!opts || typeof opts !== 'object') return;
    const { color, symbolColor } = opts as { color?: unknown; symbolColor?: unknown };
    if (typeof color !== 'string' || !HEX_COLOR.test(color)) return;
    if (typeof symbolColor !== 'string' || !HEX_COLOR.test(symbolColor)) return;
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    try {
      // Height tracks the live zoom (#822): the UI-scale handler and this
      // theme handler both restyle the same overlay, and a renderer zoom makes
      // the 36px chrome render `36 * zoom` points tall. Hard-coding 36 here
      // would let a theme change race ahead of the zoom handler and reset the
      // overlay height out from under it, so read the current factor. Zoom
      // defaults to 1, so with no UI scale applied this is still 36.
      // While the window shows glass the strip is transparent, or it would
      // sit as a solid band across the acrylic; an opaque window's background
      // follows the frame colour too (windowGlass.ts).
      applyTitleBarColors(win, { color, symbolColor });
    } catch {
      // Window created without titleBarOverlay (e.g. future flag/rollback) —
      // restyling is cosmetic, never let it crash main.
    }
  };
  ipcMain.removeAllListeners(IPC.WINDOW_SET_TITLEBAR_OVERLAY);
  ipcMain.on(IPC.WINDOW_SET_TITLEBAR_OVERLAY, onSetTitleBarOverlay);

  // Window glass: the material follows the app's appearance (macOS vibrancy,
  // Windows 11 acrylic), so the renderer sets it from the theme (a dark theme
  // gets the dark material on a light desktop). App-wide by design: native
  // menus and the in-app browser's prefers-color-scheme follow the theme too.
  // Windows without glass and Linux keep the system appearance.
  const winGlassSupported = windowsGlassSupported(process.platform, os.release());
  const onSetAppearance = (_event: Electron.IpcMainEvent, appearance: unknown): void => {
    applyAppearance(nativeTheme, appearance, process.platform, winGlassSupported);
  };
  ipcMain.removeAllListeners(IPC.WINDOW_SET_APPEARANCE);
  ipcMain.on(IPC.WINDOW_SET_APPEARANCE, onSetAppearance);

  // Windows window glass at runtime: the Settings level switches the acrylic
  // material, the background and the overlay colour together, no restart.
  // Trust boundary as above: a whitelisted level, and only hex colours
  // (parseGlassRequest).
  const onSetGlass = (_event: Electron.IpcMainEvent, opts: unknown): void => {
    if (process.platform !== 'win32' || !winGlassSupported) return;
    const request = parseGlassRequest(opts);
    if (!request) return;
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    try {
      applyWindowsGlass(win, request.level, request.colors);
    } catch {
      // A torn-down window can throw from the native setters; the switch is
      // cosmetic, so never let it crash main.
    }
  };
  ipcMain.removeAllListeners(IPC.WINDOW_SET_GLASS);
  ipcMain.on(IPC.WINDOW_SET_GLASS, onSetGlass);

  // Whole-interface zoom (#822). The renderer owns the persisted factor and
  // pushes it here whenever it changes (Settings slider, session hydration).
  // applyUiZoom clamps to UI_ZOOM_MIN/MAX, scales the renderer with
  // setZoomFactor, and re-places the native chrome (macOS traffic lights /
  // Windows overlay height). The overlay color pair is the same one the
  // renderer sends to WINDOW_SET_TITLEBAR_OVERLAY, re-applied here because the
  // overlay height changes with zoom on Windows. Cosmetic — guarded like the
  // titleBarOverlay handler so a bad payload or missing API never crashes main.
  const HEX_COLOR_ZOOM = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
  const onSetUiScale = (_event: Electron.IpcMainEvent, opts: unknown): void => {
    if (!opts || typeof opts !== 'object') return;
    const { factor, color, symbolColor } = opts as {
      factor?: unknown;
      color?: unknown;
      symbolColor?: unknown;
    };
    if (typeof factor !== 'number' || !Number.isFinite(factor)) return;
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    // Only forward overlay colors when both are valid hex; applyUiZoom no-ops
    // the Windows branch when they are absent/invalid.
    const overlay =
      typeof color === 'string' && HEX_COLOR_ZOOM.test(color) &&
      typeof symbolColor === 'string' && HEX_COLOR_ZOOM.test(symbolColor)
        ? { color: overlayColorFor(win, color), symbolColor }
        : undefined;
    try {
      applyUiZoom(win, factor, overlay);
    } catch {
      // setZoomFactor / setWindowButtonPosition can throw on a torn-down
      // window — never let a cosmetic resync crash main.
    }
  };
  ipcMain.removeAllListeners(IPC.WINDOW_SET_UI_SCALE);
  ipcMain.on(IPC.WINDOW_SET_UI_SCALE, onSetUiScale);

  // macOS fullscreen ↔ traffic-light reserve (Titlebar.tsx paddingLeft).
  // Pull for mount-time state; the push lives in createWindow (the window
  // events exist there). Harmless on other platforms (renderer only consults
  // it when isMac).
  ipcMain.removeHandler(IPC.WINDOW_IS_FULLSCREEN);
  ipcMain.handle(IPC.WINDOW_IS_FULLSCREEN, () => {
    const win = getWindow();
    return !!win && !win.isDestroyed() && win.isFullScreen();
  });
  // Mount-time maximized state for the sheet frame; the push is in createWindow.
  ipcMain.removeHandler(IPC.WINDOW_IS_MAXIMIZED);
  ipcMain.handle(IPC.WINDOW_IS_MAXIMIZED, () => {
    const win = getWindow();
    return !!win && !win.isDestroyed() && win.isMaximized();
  });

  // #882 — mount-time pull for "is anyone looking at this window". The push
  // lives in createWindow with the other window events. The pull is what makes
  // a renderer that loads while the window is hidden (start to tray, reload
  // after a crash) start from the truth instead of the optimistic default.
  ipcMain.removeHandler(IPC.WINDOW_IS_DISPLAYED);
  ipcMain.handle(IPC.WINDOW_IS_DISPLAYED, () => windowDisplayedReporter.current());

  // EventBus publish from renderer (one-way). Validates the event type and
  // workspaceId at the trust boundary so a misbehaving renderer can't poison
  // the ring with arbitrary shapes; type-specific fields ride through as-is.
  const onEventsPublish = (_event: Electron.IpcMainEvent, input: unknown): void => {
    if (!input || typeof input !== 'object') return;
    const obj = input as Record<string, unknown>;
    const type = obj['type'];
    if (typeof type !== 'string' || !EVENT_TYPE_SET.has(type as WmuxEventType)) return;
    // Main-only: the event that wakes Moa for another PC's work.
    if (type === 'a2a.received') return;

    // a2a.task is the access-control anchor: `from`/`to` are the dual-party
    // scoping key (events.rpc.ts), so this type gets a dedicated, ALLOW-LISTED
    // construction BEFORE emit — we never spread the renderer object and never
    // trust a renderer-supplied workspaceId (it is stamped === from). A
    // missing/malformed from/to/taskId/state/kind drops the publish with no
    // ring entry. This runs before the generic non-empty-workspaceId gate
    // below because a2a.task derives its workspaceId from `from`, not the
    // renderer field.
    if (type === 'a2a.task') {
      const emit = buildA2aTaskEmitInput(obj);
      if (!emit) return;
      try {
        eventBus.emit(emit);
      } catch {
        // Telemetry must not crash the IPC channel — swallow and move on.
      }
      return;
    }

    const workspaceId = obj['workspaceId'];
    if (typeof workspaceId !== 'string' || workspaceId.length === 0) return;
    try {
      eventBus.emit({ ...obj, type: type as WmuxEventType, workspaceId });
    } catch {
      // Telemetry must not crash the IPC channel — swallow and move on.
    }
  };
  ipcMain.removeAllListeners(IPC.EVENTS_PUBLISH);
  ipcMain.on(IPC.EVENTS_PUBLISH, onEventsPublish);

  // Renderer-initiated RPC bridge: the main window's top frame dispatches as
  // the operator (rpcInvoke.ts); any other sender is refused. Returns the
  // dispatch result verbatim so the renderer's bridge can project
  // success/error the same way a pipe client would.
  const onRpcInvoke = createRpcInvokeHandler(getWindow, () => options.invokeRendererRpc);
  // RPC_INVOKE is an ipcMain.handle() handler, NOT an .on() listener — it must
  // be cleared with removeHandler(), not removeAllListeners() (which is a no-op
  // for handle handlers). Without this, the SECOND registerAllHandlers() (on a
  // daemon reconnect/respawn) threw "Attempted to register a second handler for
  // 'rpc:invoke'", which aborted the connect bootstrap BEFORE it re-wired the
  // DaemonNotificationRouter onto the new DaemonClient — silently killing every
  // daemon→main EventBus tee (channel.message live delivery, agent.lifecycle, …)
  // until an app restart.
  ipcMain.removeHandler(IPC.RPC_INVOKE);
  ipcMain.handle(IPC.RPC_INVOKE, onRpcInvoke);

  return () => {
    cleanupPty();
    cleanupUsageLimit();
    cleanupProviderWait();
    cleanupLeases();
    cleanupExternalSessions();
    cleanupAgentAuth();
    cleanupRemoteApprovalNotices();
    cleanupDictation();
    cleanupContinueOnAccount();
    cleanupIdleRise();
    cleanupMachineHealth();
    cleanupWorkspaceSettle();
    // cleanupSession deliberately omitted — session/scrollback handlers
    // live outside this swap cycle (see import-block note above).
    cleanupShell();
    cleanupTerminalCore();
    cleanupLabs();
    cleanupPaneClose();
    cleanupFonts();
    cleanupMetadata();
    if (cleanupLocalContext) cleanupLocalContext();
    cleanupFs();
    cleanupToolbar();
    cleanupDiff();
    cleanupWorktree();
    cleanupSiblingCollision();
    cleanupGithub();
    cleanupPrReview();
    cleanupWorkLinks();
    cleanupCompany();
    cleanupTrackRecord();
    cleanupWorkflows();
    cleanupWorkItems();
    cleanupFactory();
    cleanupGitShip();
    cleanupGhLogin();
    cleanupStarPrompt();
    cleanupRooms();
    cleanupApprovals();
    if (cleanupMcp) cleanupMcp();
    cleanupTokenUsageQuota();
    cleanupTokenUsageSurface();
    cleanupTokenUsageProfiles();
    if (cleanupLanLink) cleanupLanLink();
    if (cleanupA2aRemote) cleanupA2aRemote();
    cleanupNetFirewall();
    if (cleanupPaneResources) cleanupPaneResources();
    if (cleanupPlanApprovals) cleanupPlanApprovals();
    if (cleanupAnsweredApprovals) cleanupAnsweredApprovals();
    cleanupWeb();
    cleanupPushRelay();
    cleanupGuestBots();
    cleanupAutomation();
    cleanupChat();
    cleanupChatV2();
    cleanupAccounts();
    cleanupAccountRotation();
    cleanupAgyAccounts();
    cleanupQuickCommands();
    // Mirror the register-side removeHandler so a teardown leaves no stale
    // handle behind (handle handlers are not .on listeners — see above).
    ipcMain.removeHandler(IPC.RPC_INVOKE);
    ipcMain.removeAllListeners(IPC.TOAST_ENABLED);
    ipcMain.removeAllListeners(IPC.MUTED_NOTIFICATION_CATEGORIES);
    ipcMain.removeAllListeners(IPC.SETTINGS_DEFAULT_WSL_DISTRO);
    ipcMain.removeAllListeners(IPC.SETTINGS_DEFAULT_SHELL);
    ipcMain.removeAllListeners(IPC.SECRET_GUARD_ENABLED);
    ipcMain.removeAllListeners(IPC.PR_STATUS_ENABLED);
    ipcMain.removeAllListeners(IPC.PR_FIX_CYCLE_CAP);
    ipcMain.removeAllListeners(IPC.REVIEW_NUDGE_HOLD_MINUTES);
    ipcMain.removeAllListeners(IPC.SPELLCHECK_ENABLED);
    ipcMain.removeAllListeners(IPC.WINDOW_HIDE);
    ipcMain.removeAllListeners(IPC.WINDOW_FLASH_FRAME);
    ipcMain.removeAllListeners(IPC.NOTIFICATION_OS_TOAST);
    ipcMain.removeAllListeners(IPC.NOTIFICATION_BADGE_COUNT);
    ipcMain.removeAllListeners(IPC.NOTIFICATION_TASKBAR_STATE);
    ipcMain.removeAllListeners(IPC.NOTIFICATION_LISTENER_READY);
  };
}
