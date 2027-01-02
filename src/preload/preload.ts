import { PLUGIN_MANAGEMENT_IPC, type UiPluginInventory } from '../shared/pluginManagement';
import { PLUGIN_FRAME_IPC } from '../shared/pluginHost';
import { CONNECTOR_TERMINAL_IPC, type ConnectorTerminalResult, type ConnectorTerminalContext } from '../shared/connectorTerminal';
import { CONNECTOR_OAUTH_IPC, type ConnectorOAuthAction, type ConnectorOAuthClient, type ConnectorOAuthResult } from '../shared/connectorOAuth';
import { CONNECTOR_CATALOG_IPC, type ConnectorCatalogResult } from '../shared/connectorCatalog';
import { CONNECTOR_CHECK_IPC, type ConnectorCheckResult } from '../shared/connectorCheck';
import {
  BROWSER_PRIVATE_NETWORK_IPC,
  type AllowPrivateNetworkSetResult,
  type AllowPrivateNetworkState,
} from '../shared/browserBackend';
import { WORKFLOW_OWNER_IPC } from '../shared/botWorkflow';
import { WORK_ITEM_OWNER_IPC } from '../shared/botWorkItem';
import { SAVED_FROM_IPC, type SavedFromBridge } from '../shared/botSavedFrom';
import type { BrokerSetting, BrokerSettingPayload } from '../shared/mcpBroker';
import type { TerminalCoreSettings } from '../shared/terminalCoreSettings';
import type { LabsSettings, LabsStatus } from '../shared/labsSettings';
import type { PaneCloseSettings } from '../shared/paneCloseSettings';
import { CHAT_IPC } from '../shared/transcript/chatIpc';
import type { ChatBridgeApi } from '../shared/transcript/turnEvents';
import { CHATV2_IPC, type ChatV2BridgeApi, type ChatV2EventsPush, type ChatV2ResyncPush } from '../shared/chatv2/ipc';
import { EXTERNAL_SESSIONS_IPC, type ExternalSession, type ExternalSessionsApi } from '../shared/externalSessions';
import { contextBridge, ipcRenderer, webFrame, webUtils } from 'electron';
import { START_POLARITY_STORAGE_KEY, resolveStartPolarity, startPaintCss } from '../shared/windowStartPaint';
import { startLocaleFromArgv } from '../shared/startLocale';
import { localHostNameFromArgv } from '../shared/localHostName';
import { IPC } from '../shared/constants';
import { CLAUDE_FILE_SEND_IPC } from '../shared/claudeFileSend';
import { NEW_PACKAGE_NOTE_IPC } from '../shared/newPackageNote';
import type { A2aSpawnAskResult, A2aSpawnOutgoingList, A2aSpawnPolicySetResult, A2aSpawnPolicyV1, A2aSpawnRequestSummary, A2aSpawnUiAsk } from '../shared/a2aSpawn';
import type { A2aApprovalExposure } from '../shared/a2aRemote';
import type { SleepPreventionMode, SleepWindow } from '../shared/sleepPrevention';
import { ROOM_EVENT } from '../shared/room';
import { BOT_EVENT } from '../shared/bot';
import { BOT_APPROVAL_IPC } from '../shared/botApproval';
import { BOT_SECRET_IPC } from '../shared/botSecret';
import { APP_CARD_IPC } from '../shared/connectApp';
import { BOT_HAND_IPC } from '../shared/botHand';
import { CONNECTOR_IPC } from '../shared/botConnector';
import { GUEST_BOT_IPC } from '../shared/guestBots';
import { BOT_SKILL_IPC } from '../shared/botSkill';
import { BOT_MEMORY_IPC } from '../shared/botMemory';
import { BOT_ACTIVITY_IPC } from '../shared/botActivity';
import { TASK_ASKED_IPC } from '../shared/taskAsked';
import { BOT_WORK_FOLDER_IPC } from '../shared/botWorkFolder';
import { BOT_CONNECTED_IPC } from '../shared/botConnectedFolder';
import { BOT_FOLDER_CHANGE_IPC } from '../shared/botFolderChange';
import { MEMORY_TIDY_IPC } from '../shared/botMemoryTidy';
import { MEMORY_DIGEST_IPC } from '../shared/botMemoryDigest';
import { BOT_COMMAND_IPC } from '../shared/botCommand';
import { BOT_GROUP_IPC } from '../shared/botGroup';
import { BOT_FOLDER_IPC } from '../shared/botFolder';
import type { PaneLabelRejection } from '../shared/paneLabelRules';
import type { RemoteSendResult, RemoteSendSource, RemoteWriteResult } from '../shared/remoteUpload';
import { CHROME_PANE_IPC, type ChromePaneBindings } from '../shared/chromePaneBinding';
import {
  BROWSER_AGENT_CONTROL_IPC,
  type BrowserAgentControlIntent,
  type BrowserAgentControlState,
  type LentLiveTab,
} from '../shared/browserAgentControl';
import {
  BROWSER_POLICY_IPC,
  type BrowserPolicyReadResult,
  type BrowserPolicyWritePayload,
  type BrowserPolicyGrantsPayload,
  type BrowserPolicyWriteResult,
  type BrowserPolicyBlockedResult,
} from '../shared/browserPolicy';
import type {
  AgySensorInstallResult,
  AgySensorStatus,
  QuotaReadRequest,
  QuotaReadResult,
} from '../shared/tokenUsage/quotaTypes';
import type {
  ProviderInventory,
  SurfaceApplyResult,
  SurfaceChangeRequest,
  SurfaceInventoryRequest,
  SurfacePreview,
  SurfaceProviderId,
} from '../shared/tokenUsage/surfaceTypes';
import type {
  ApplyProfileOptions,
  ProfileApplyAggregateResult,
  ProfilePreviewResult,
  SaveProfileRequest,
  SaveProfileResult,
  SurfaceProfile,
} from '../shared/tokenUsage/profileTypes';
import type { SurfaceReconcileResult } from '../main/surfaces/reconcile';
import type {
  FirstBotRequest,
  FirstBotResult,
  FirstRunCheckResult,
  FirstRunFolderCheck,
  RegisterMcpResult,
  SampleTaskStartPayload,
} from '../shared/firstRun';
import type { AgentId, AgentSetupStatus } from '../shared/agentSetup';
import type { AgentSetupPlan, SetAgentPathResult } from '../shared/agentInstall';
import { isFileDrag } from '../shared/dragDrop';
import { parseWindowsBuildNumber } from '../shared/platform';
import type { NotificationCategory, SessionData, StallPrefillResult } from '../shared/types';
import type { ComputerUseSettingsPayload } from '../shared/computer/config';
import type { AgentMarkerEntry } from '../shared/computer/agentMarker';
import type { QuickLaunchSettingsPayload } from '../shared/quickLaunch';
import type { ResumeBinding } from '../shared/agentResume';
import type { PaneUsageLimit, PaneUsageLimitPatch, PaneUsageWindow } from '../shared/usageLimit';
import type { PaneProviderWait } from '../shared/providerWait';
import type { LeaseRow } from '../shared/leases';
import type { AuthLostEntry, ContinueAfterSignIn } from '../shared/agentAuthLost';
import type { DictationAssetsResult, DictationMicAccess, DictationModelState } from '../shared/dictation';
import type { PreviewChangedEvent, PreviewLinkEvent, PreviewOpenResult } from '../shared/filePreview';
import type {
  WorkspaceSettleChangedPayload,
  WorkspaceSettleCommand,
  WorkspaceSettleCommandResult,
  WorkspaceSettleSnapshot,
} from '../shared/workspaceSettle';
import type { DeadPaneRecovery } from '../shared/ptyRecovery';
import type { AgentSlug } from '../shared/events';
import type { BrowserHelpOutcome, BrowserHelpRequestInfo } from '../shared/browserHelp';
import type {
  RemoteInboxItem,
  LanLinkStatus,
  LanLinkConfigurePatch,
  LanLinkPairBeginResult,
  LanLinkPairingStatus,
  LanLinkPairJoinArgs,
  LanLinkJoinResult,
  LanLinkSendArgs,
  LanLinkPeersListResult,
} from '../shared/lanlink';
import type { FirewallActionResult, FirewallListener, InboundStatusView, NetworkSettingsUri } from '../shared/netFirewall';
import type { ListenProblemReport } from '../shared/netListen';
import type {
  A2aDiscoverCloseResult,
  A2aDiscoverConnectParams,
  A2aDiscoverConnectResult,
  A2aDiscoverDecideParams,
  A2aDiscoverDecideResult,
  A2aDiscoverOpenParams,
  A2aDiscoverOpenResult,
  A2aDiscoverOutgoingCancelResult,
  A2aDiscoverOutgoingConfirmResult,
  A2aDiscoverOutgoingStatus,
  A2aDiscoverScanResult,
  A2aDiscoverStatus,
  A2aRemoteExposureGetResult,
  A2aRemoteExposureSetResult,
  A2aRemoteHeldListResult,
  A2aRemoteHeldRejectResult,
  A2aRemoteHeldRetryResult,
  A2aRemoteHostStatus,
  A2aRemoteHostsStatusResult,
  A2aRemoteHostsExposedResult,
  A2aRemoteLinkEvent,
  A2aRemoteOfferAcceptParams,
  A2aRemoteOfferCreateResult,
  A2aRemoteOfferShareParams,
  A2aRemoteOfferEvent,
  A2aRemoteOfferResult,
  A2aRemoteOffersListResult,
  A2aRemoteLinkProposeParams,
  A2aRemoteLinkResult,
  A2aRemoteLinksListResult,
  A2aRemotePaneSnapshot,
  A2aRemoteHostsListResult,
  A2aRemoteHostsRemoveResult,
  A2aRemoteJoinResult,
  A2aRemotePairBeginResult,
  A2aRemotePairStatus,
  A2aRemotePeersListResult,
  A2aRemoteStatus,
} from '../shared/rpc';
import type {
  PairFlow,
  WebDeviceListError,
  WebDeviceRevokeResult,
  WebDeviceSetInputResult,
  WebDeviceSummary,
  WebStartArgs,
  WebGrantArgs,
  WebTerminalInfo,
  WebDiagnosis,
  WebTailscaleChecklist,
  WebTailscaleOpenResult,
  WebTailscaleOpenTarget,
} from '../shared/web';
import type { PushRelayChange, PushRelayStatus, PushTestAnswer } from '../shared/pushRelay';
import { PC_RAIL_IPC } from '../shared/pcRail';
import type {
  PcRailApprovalsRequest,
  PcRailApprovalsResult,
  PcRailAttentionEvent,
  PcRailMutesRequest,
  PcRailStreamEvent,
} from '../shared/pcRail';
import type { PcRailFeedEvent } from '../main/remote/pcRailWire';
import type { PairFailureReason, RemoteAttachmentDescriptor, RemoteErrorReason, RemoteHostPublic, RemoteHostStatus, RemoteWorkspaceSummary, SshAddProgress, SshAddResult, SshConfirmResult, SshServiceResult, SshTunnelState } from '../shared/remoteHosts';
import { REMOTE_SSH_IPC } from '../shared/remoteHosts';
import { SCREEN_READER_IPC } from '../shared/screenReader';
import { SECURITY_NOTICE_IPC, type SecurityNotice } from '../shared/securityNotice';

/** Mirrors {@link McpStatusPayload} in src/main/ipc/handlers/mcp.handler.ts. */
export interface McpTargetStatusPayload {
  id: string;
  displayName: string;
  format: 'json' | 'toml';
  configPath: string;
  configExists: boolean;
  configModified: string | null;
  verified: boolean;
  wmux: { registered: boolean; path: string | null };
}
export interface McpStatusPayload {
  targets: McpTargetStatusPayload[];
}
export interface McpRegisterTargetResult {
  id: string;
  success: boolean;
  error?: string;
  status: McpStatusPayload;
}


/** A bot.* call as the operator, with the router's envelope and the
 *  handler's refusal flattened to {ok, message?, code?}: the refusal's code
 *  (repo_mismatch, no_remote…) lets the renderer tell refusals apart.
 *  Each method sent here must be listed in RENDERER_RPC_METHODS
 *  (src/main/ipc/rpcInvoke.ts). */
async function factoryBotCall(method: string, params: Record<string, unknown>): Promise<{ ok: boolean; message?: string; code?: string }> {
  const resp = (await ipcRenderer.invoke(IPC.RPC_INVOKE, method, params)) as { ok?: unknown; result?: unknown; error?: unknown } | null;
  if (!resp || resp.ok !== true) return { ok: false, message: typeof resp?.error === 'string' ? resp.error : 'the bot call failed' };
  const result = (resp.result ?? {}) as { ok?: unknown; message?: unknown; code?: unknown };
  if (result.ok !== false) return { ok: true };
  return {
    ok: false,
    message: typeof result.message === 'string' ? result.message : 'refused',
    ...(typeof result.code === 'string' && result.code ? { code: result.code } : {}),
  };
}

const chat: ChatBridgeApi = {
  settings: (args) => ipcRenderer.invoke(CHAT_IPC.settings, args),
  skills: (args) => ipcRenderer.invoke(CHAT_IPC.skills, args),
  launchTerminal: (args) => ipcRenderer.invoke(CHAT_IPC.launchTerminal, args),
  controls: {
    close: (args) => ipcRenderer.invoke(CHAT_IPC.close, args),
    providers: () => ipcRenderer.invoke(CHAT_IPC.providers),
    start: (args) => ipcRenderer.invoke(CHAT_IPC.start, args),
    reconnect: (args) => ipcRenderer.invoke(CHAT_IPC.reconnect, args),
    cancel: (args) => ipcRenderer.invoke(CHAT_IPC.cancel, args),
    respond: (args) => ipcRenderer.invoke(CHAT_IPC.respond, args),
  },
  status: (id) => ipcRenderer.invoke(CHAT_IPC.status, id),
  snapshot: (id, before) => ipcRenderer.invoke(CHAT_IPC.snapshot, id, before),
  steps: (id) => ipcRenderer.invoke(CHAT_IPC.steps, id),
  subscribe: (id) => ipcRenderer.invoke(CHAT_IPC.subscribe, id),
  unsubscribe: (id) => ipcRenderer.invoke(CHAT_IPC.unsubscribe, id),
  codeBlock: (args) => ipcRenderer.invoke(CHAT_IPC.codeBlock, args),
  send: (args) => ipcRenderer.invoke(CHAT_IPC.send, args),
  interrupt: (args) => ipcRenderer.invoke(CHAT_IPC.interrupt, args),
  rewind: (args) => ipcRenderer.invoke(CHAT_IPC.rewind, args),
  attachment: (args) => ipcRenderer.invoke(CHAT_IPC.attachment, args),
  openGates: () => ipcRenderer.invoke(CHAT_IPC.openGates),
  onAppend: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, ...args: Parameters<typeof callback>) => callback(...args);
    ipcRenderer.on(CHAT_IPC.append, listener);
    return () => { ipcRenderer.removeListener(CHAT_IPC.append, listener); };
  },
  onGate: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, ...args: Parameters<typeof callback>) => callback(...args);
    ipcRenderer.on(CHAT_IPC.gate, listener);
    return () => { ipcRenderer.removeListener(CHAT_IPC.gate, listener); };
  },
};

// Chat v2: one generic call per contract method (main validates and forwards).
const chatv2: ChatV2BridgeApi = {
  call: (method, params) => ipcRenderer.invoke(CHATV2_IPC[method], params),
  stageAttachment: (path) => ipcRenderer.invoke(CHATV2_IPC.stageAttachment, path),
  pickAttachments: () => ipcRenderer.invoke(CHATV2_IPC.pickAttachments),
  onEvents: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, push: ChatV2EventsPush) => listener(push);
    ipcRenderer.on(CHATV2_IPC.events, handler);
    return () => { ipcRenderer.removeListener(CHATV2_IPC.events, handler); };
  },
  onResync: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, push: ChatV2ResyncPush) => listener(push);
    ipcRenderer.on(CHATV2_IPC.resync, handler);
    return () => { ipcRenderer.removeListener(CHATV2_IPC.resync, handler); };
  },
};

// The page's first paint comes before any script, from the stylesheet's dark
// `:root` block; main passes the saved theme's polarity so that paint is the
// window's start colour instead, and a light theme does not start dark (#2512).
// A reload takes the polarity the renderer last recorded, which follows a
// theme changed since the window was built.
function storedStartPolarity(): string | null {
  try {
    return window.sessionStorage.getItem(START_POLARITY_STORAGE_KEY);
  } catch {
    return null;
  }
}
const startPolarity = resolveStartPolarity(storedStartPolarity(), process.argv);
if (startPolarity) void webFrame.insertCSS(startPaintCss(startPolarity));

// Every Bots view subscribes to BOT_EVENT. One ipcRenderer listener fans the
// push out to them, so a page with many views does not trip Node's
// eleven-listener warning on the channel.
type BotEvent = import('../shared/bot').BotEventPayload;
const botEventSubscribers = new Set<(event?: BotEvent) => void>();
const onBotEventPush = (_e: unknown, event?: BotEvent): void => {
  for (const notify of [...botEventSubscribers]) {
    try {
      notify(event);
    } catch (err) {
      console.error('[preload] a bot event subscriber failed', err);
    }
  }
};

const electronAPI = {
  chat,
  // A Claude turn that seems stuck (the daemon's StallWatch).
  agentStall: {
    keepWaiting: (ptyId: string): Promise<{ ok: boolean }> => ipcRenderer.invoke(CHAT_IPC.stallKeepWaiting, { ptyId }),
    stopAndPrefill: (ptyId: string): Promise<{ result: StallPrefillResult }> => ipcRenderer.invoke(CHAT_IPC.stallPrefill, { ptyId }),
  },
  chatv2,
  // OS-aware shortcut mapping support — renderer cannot read process.platform
  // directly under sandbox + contextIsolation, so expose it here.
  // 'win32' | 'darwin' | 'linux' | 'aix' | 'freebsd' | 'openbsd' | 'sunos' | 'cygwin' | 'netbsd'
  platform: process.platform as NodeJS.Platform,
  // The saved theme's polarity main started the window in, or null: index.tsx
  // shows that polarity's default theme until the session's loads (#2512).
  startPolarity,
  // The UI locale saved in session.json, or null: index.tsx loads its table
  // before the first render (shared/startLocale.ts).
  startLocale: startLocaleFromArgv(process.argv),
  // This machine's host name, or null: a terminal `file://<host>/path` link
  // naming it is local (shared/localHostName.ts).
  localHostName: localHostNameFromArgv(process.argv),
  // The Windows build number (eg. 19045), or null off Windows / when it cannot
  // be read. xterm needs this SYNCHRONOUSLY at Terminal construction to pick
  // its ConPTY behaviour, so it is a static value here rather than an IPC call.
  //
  // `process.getSystemVersion()` and not `os.release()`: this preload IS
  // sandboxed (measured — `process.sandboxed === true`, and `require('node:os')`
  // throws "module not found"), and getSystemVersion is one of the process
  // methods Electron keeps in the sandboxed subset. Measured on Win11 26200:
  // both return the identical '10.0.26200'.
  windowsBuildNumber: process.platform === 'win32'
    ? parseWindowsBuildNumber(
      typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : null,
    )
    : null,
  // Raw OS locale (e.g. 'pl-PL', 'zh-Hant-TW') for first-run language
  // detection (workspaceSlice's loadSession). `navigator.language` and not an
  // IPC round-trip to `app.getLocale()`: sandboxed preload keeps the full Web
  // platform surface (only Node builtins are restricted — see the
  // getSystemVersion comment above), and Electron already seeds
  // `navigator.language` from the OS locale, so this is available
  // synchronously with no main-process hop. Static like the two fields above:
  // the OS locale cannot change mid-session, so there is nothing to keep in
  // sync.
  systemLocale: typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en',
  pty: {
    // `exec`/`supervision` (X8): set by the AppLayout funnel for a supervised
    // wmux.json leaf — `exec` runs the command as the pane's ROOT process and
    // `supervision` arms the daemon's PaneSupervisor (daemon mode only; the
    // local branch ignores them with a one-time warning toast).
    create: (options?: { shell?: string; cwd?: string; wslDistro?: string; wslFrom?: string; recoveryCwds?: Pick<DeadPaneRecovery, 'spawnCwd' | 'cwd' | 'sourceSessionId'>; cols?: number; rows?: number; workspaceId?: string; surfaceId?: string; env?: Record<string, string>; wslAccountLoginEnvKey?: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME'; wslAccountHomeKey?: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME'; wslUser?: string; ignoreAccountBinding?: boolean; initialCommand?: string; launchEnv?: Record<string, string>; exec?: string; supervision?: { restart: 'on-failure' | 'always'; limit?: { burst?: number; healthyUptimeSec?: number }; restorePermissionMode?: boolean }; fanoutTaskOf?: string; fanoutOrigin?: import('../shared/fanoutOrigin').FanoutOrigin; secretGrant?: string; fanoutLaunch?: { taskId: string; gen: number }; remoteSpawnOf?: string }) =>
      ipcRenderer.invoke(IPC.PTY_CREATE, options),
    write: (id: string, data: string) => {
      ipcRenderer.send(IPC.PTY_WRITE, id, data);
    },
    /** Type a launch line (a resume) into the pane, Enter too when `submit`.
     *  Rejects when main refuses the line (a bot worker's line it cannot guard).
     *  `origin: 'human'`: a person clicked for it; without it the line counts
     *  as typed by wmux on its own. */
    writeLaunch: (id: string, text: string, submit: boolean, origin?: 'human') =>
      ipcRenderer.invoke(IPC.PTY_WRITE_LAUNCH, id, text, submit, origin) as Promise<void>,
    /** A person's pane in the worker fence: its next claude launch is fenced or not. */
    setFence: (id: string, on: boolean) => ipcRenderer.invoke(IPC.PANE_FENCE_SET, id, on) as Promise<boolean>,
    schedules: {
      list: (ptyId: string) =>
        ipcRenderer.invoke(IPC.SESSION_PROMPT_SCHEDULES_LIST, { ptyId }) as Promise<{
          schedules: import('../shared/sessionPromptSchedule').SessionPromptSchedule[];
          available: boolean;
        }>,
      listAll: () =>
        ipcRenderer.invoke(IPC.SESSION_PROMPT_SCHEDULES_LIST, { includeAll: true }) as Promise<{
          schedules: import('../shared/sessionPromptSchedule').SessionPromptSchedule[];
          available: boolean;
        }>,
      create: (args: {
        ptyId: string;
        agentSlug: AgentSlug;
        prompt: string;
        nextRunAt: number;
        intervalMinutes?: number;
      }) =>
        ipcRenderer.invoke(IPC.SESSION_PROMPT_SCHEDULES_CREATE, args) as Promise<{
          ok: boolean;
          schedule?: import('../shared/sessionPromptSchedule').SessionPromptSchedule;
          code?: string;
        }>,
      update: (args: { ptyId: string; id: string; enabled: boolean }) =>
        ipcRenderer.invoke(IPC.SESSION_PROMPT_SCHEDULES_UPDATE, args) as Promise<{
          ok: boolean;
          code?: string;
        }>,
      remove: (ptyId: string, id: string) =>
        ipcRenderer.invoke(IPC.SESSION_PROMPT_SCHEDULES_DELETE, { ptyId, id }) as Promise<{
          ok: boolean;
        }>,
    },
    resize: (id: string, cols: number, rows: number) =>
      ipcRenderer.invoke(IPC.PTY_RESIZE, id, cols, rows),
    // #766 — fire-and-forget visibility report (send, not invoke: the renderer
    // has nothing useful to do with an ack, and a lost report self-heals on
    // the next visibility flip or the daemon's detach-time reset).
    setViewerVisibility: (id: string, visible: boolean) => {
      ipcRenderer.send(IPC.PTY_SET_VIEWER_VISIBILITY, id, visible);
    },
    dispose: (id: string) =>
      ipcRenderer.invoke(IPC.PTY_DISPOSE, id),
    // #1305 — cancel a create this surface still has in flight. The id is what
    // a create has not returned yet, so `dispose` cannot reach one; the surface
    // is the handle the caller already has. Resolves false when there is
    // nothing pending (it already spawned — dispose that id instead — or the
    // pane is a daemon one, where the daemon holds its own pending guard).
    cancelCreate: (surfaceId: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC.PTY_CANCEL_CREATE, surfaceId),
    // `supervision` (X8) is additive and present only on supervised daemon-mode
    // sessions — the renderer uses it to hydrate its supervision slice on boot
    // and daemon-reconnect. Absent in local mode and for unsupervised panes.
    // `includeSuspended` (Fix B) additionally returns cap-skipped suspended
    // sessions from the persisted state so reconcile can promote one on demand
    // instead of destructively clearing its ptyId.
    list: (opts?: { includeSuspended?: boolean; includeDead?: boolean }) =>
      // `surfaceId` (axis B, reboot-reattach): present only on sessions created
      // WITH a WMUX_SURFACE_ID (Terminal self-create path); reconcile uses it to
      // rebind a stale ptyId to the surviving session after a reboot.
      // `workspaceId`/`agentName` (#1101): origin identity for the orphaned
      // session list. `exec` (#2398): an exec unit. `wslDistro`: the
      // distribution a WSL pane runs.
      ipcRenderer.invoke(IPC.PTY_LIST, opts) as Promise<{ id: string; shell: string; wslDistro?: string; surfaceId?: string; createdAt?: string; state?: string; cwd?: string; spawnCwd?: string; workspaceId?: string; agentName?: string; supervision?: { status: 'armed' | 'stopped'; restartCount: number }; exec?: true; holdReason?: 'terminal-core-missing'; resumeAgent?: AgentSlug; resumeAgentOnScreen?: boolean; resumeWasRunning?: boolean; resumeCustomAgent?: { stem: string; name: string }; customAgentLive?: string; resumeBinding?: ResumeBinding; commandRunning?: boolean; agentProcessAlive?: boolean; liveAgent?: AgentSlug }[]>,
    // TASK-6 — per-pane agent RAM for the Fleet View cockpit. Given the ptyIds
    // currently shown as cards, returns { [ptyId]: { rss (bytes), image? } } by
    // walking each pane shell's descendant process tree from ONE CIM snapshot.
    // Empty map on non-Windows / local mode / snapshot failure (no chip shown).
    // Called ONLY while Fleet View is visible (renderer-gated) — never on a timer
    // here. `rss` is summed working-set bytes; `image` is the heaviest child's
    // process name (e.g. "claude.exe").
    resources: (ptyIds: string[]) =>
      ipcRenderer.invoke(IPC.PANE_RESOURCES, ptyIds) as Promise<Record<string, { rss: number; image?: string }>>,
    reconnect: (id: string, opts: { promote: boolean; joinOnly?: boolean }) =>
      // RCA A1 — `transient` distinguishes a recoverable failure (pipe not
      // writable yet, RPC threw during a handler-swap window) from a permanent
      // one (session genuinely dead). The renderer retries transient failures
      // instead of immediately clearing the ptyId and replacing the session.
      // `cwdMissing` (#1305) rides the recoveryPending shape: the WSL directory
      // itself is gone, so Retry cannot succeed until it is restored and the
      // pane is offered a fresh start in the home directory instead.
      // #2398 — `promote` is required: false (a hidden pane, a repaint) still
      // attaches a live session but holds a suspended one, answered
      // `deferred`; only true starts it. `joinOnly` (a stop key, a repaint)
      // also never starts the exec or supervised unit a promote:false
      // reconnect otherwise starts: it joins only a start in flight.
      ipcRenderer.invoke(IPC.PTY_RECONNECT, id, opts) as Promise<{ success: boolean; id?: string; shell?: string; cols?: number; rows?: number; error?: string; code?: string; transient?: boolean; recoveryPending?: boolean; cwdMissing?: boolean; deferred?: boolean; promoted?: boolean; resumeAgent?: string; resumeBinding?: ResumeBinding; recovery?: DeadPaneRecovery }>,
    // #2398 — the suspended sessions panes hold without promoting (their
    // panes are hidden or not mounted): the daemon keeps them from aging out.
    hold: (ids: string[]) => ipcRenderer.invoke(IPC.PTY_HOLD, ids) as Promise<void>,
    // Fix B — on-demand promote of a cap-skipped suspended session.
    // #1305 — `fresh` promotes it in the home directory WITHOUT resuming the
    // recorded conversation: the way out when its own directory is gone.
    promote: (id: string, opts?: { fresh?: boolean }) =>
      ipcRenderer.invoke(IPC.PTY_PROMOTE, id, opts) as Promise<{ success: boolean; error?: string; cwdMissing?: boolean }>,
    // Phase 3 PR-B — live-pipe re-flush. Unlike `reconnect` (opens a fresh
    // socket), this re-runs the flush on the EXISTING session socket, so input
    // never pauses. Three success shapes: a live re-flush ('snapshot'|'raw'), a
    // read-only snapshot of a dead/suspended session ('dead-snapshot', carries
    // the payload to paint), or a coded failure. `code:'legacy-daemon'` means
    // the daemon predates PR-B — the caller should fall back to `reconnect`.
    resync: (id: string, opts?: { scrollback?: number }) =>
      ipcRenderer.invoke(IPC.PTY_RESYNC, id, opts) as Promise<
        | { success: true; mode: 'snapshot' | 'raw' }
        | { success: true; mode: 'dead-snapshot'; payloadBase64: string; cols: number; rows: number }
        | { success: false; code: string; reason?: string; transient?: boolean }
      >,
    // TASK-9 cold-park — plain-text grid snapshot of a session from the daemon
    // ring (ANSI stripped, rows + wrap flags). Backs the search / readScreen
    // fallback for cold-parked panes that have no renderer xterm buffer.
    // The daemon answers from the ring's newest bytes when that gives the same
    // rows; `via` says whether it did ('tail') or read it all ('full').
    // `tail`: Fleet's preview, which the daemon counts apart.
    readText: (id: string, opts?: { scrollback?: number; tail?: boolean }) =>
      ipcRenderer.invoke(IPC.PTY_READ_TEXT, id, opts) as Promise<
        | { success: true; rows: Array<{ text: string; wrapped: boolean }>; bufferType?: 'normal' | 'alternate'; rowsBelowCursor?: number; truncated?: boolean; via?: 'tail' | 'full' }
        | { success: false; code: string; reason?: string }
      >,
    onData: (callback: (id: string, data: string, replay: boolean) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        id: string,
        data: string,
        replay = false,
      ) => callback(id, data, replay);
      ipcRenderer.on(IPC.PTY_DATA, listener);
      return () => { ipcRenderer.removeListener(IPC.PTY_DATA, listener); };
    },
    // How much live output the renderer is done with, so main stops reading a
    // pane that outruns it (main/ipc/handlers/rendererOutputFlow.ts).
    ackOutput: (id: string, chars: number) => {
      ipcRenderer.send(IPC.PTY_OUTPUT_ACK, id, chars);
    },
    // `signal` is the killing signal (non-zero) or null/0 for a normal exit;
    // node-pty reports a signalled process with exitCode 0.
    onExit: (callback: (id: string, exitCode: number, signal?: number | null) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, id: string, exitCode: number, signal?: number | null) =>
        callback(id, exitCode, signal);
      ipcRenderer.on(IPC.PTY_EXIT, listener);
      return () => { ipcRenderer.removeListener(IPC.PTY_EXIT, listener); };
    },
    // X8 — a supervised session was re-created under the same id with a fresh
    // PTY. The renderer prints an in-pane restart marker and re-attaches via
    // its reconnect machinery (useTerminal). Distinct from onExit: a restart is
    // NOT a death, so the died-path teardown must not run.
    onRestarted: (callback: (payload: { ptyId: string; restartCount: number; exitCode: number | null }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: { ptyId: string; restartCount: number; exitCode: number | null }) =>
        callback(payload);
      ipcRenderer.on(IPC.PTY_RESTARTED, listener);
      return () => { ipcRenderer.removeListener(IPC.PTY_RESTARTED, listener); };
    },
    // X8 — sticky supervision status changed (guard trip → 'stopped', manual
    // rearm/stop). Drives the pane/sidebar supervision badge. The guard-trip
    // toast is raised main-side; this channel is for in-app badge sync.
    onSupervisionChanged: (callback: (payload: { ptyId: string; status: 'armed' | 'stopped'; reason: 'guard-trip' | 'rearm' | 'manual-stop'; restartCount: number }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: { ptyId: string; status: 'armed' | 'stopped'; reason: 'guard-trip' | 'rearm' | 'manual-stop'; restartCount: number }) =>
        callback(payload);
      ipcRenderer.on(IPC.SUPERVISION_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.SUPERVISION_CHANGED, listener); };
    },
    // The pane's agent process died (the daemon tracker's death edge; a
    // successor process is not a death). Drops the pane's agent row.
    onAgentProcessExit: (callback: (payload: { ptyId: string; slug: string | null }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: { ptyId: string; slug: string | null }) =>
        callback(payload);
      ipcRenderer.on(IPC.AGENT_PROCESS_EXIT, listener);
      return () => { ipcRenderer.removeListener(IPC.AGENT_PROCESS_EXIT, listener); };
    },
    // Fires once per attach when the daemon's SessionPipe ring-buffer
    // flush completes. recoveredBytes is the exact byte count replayed
    // from the daemon's scrollback before the FLUSH_DONE_MARKER. 0 means
    // mismatch case (cap-skipped session or fresh create) — useTerminal
    // uses this to decide whether to keep its .txt-cache replay on
    // screen or wipe it for the daemon-authoritative replay.
    onFlushComplete: (callback: (id: string, recoveredBytes: number) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, id: string, recoveredBytes: number) =>
        callback(id, recoveredBytes);
      ipcRenderer.on(IPC.PTY_FLUSH_COMPLETE, listener);
      return () => { ipcRenderer.removeListener(IPC.PTY_FLUSH_COMPLETE, listener); };
    },
    // Main is re-flushing this pty on its own (its session pipe fell behind):
    // the replay and its flush-complete follow, or onResyncFailed.
    onResyncStarting: (callback: (id: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, id: string) => callback(id);
      ipcRenderer.on(IPC.PTY_RESYNC_STARTING, listener);
      return () => { ipcRenderer.removeListener(IPC.PTY_RESYNC_STARTING, listener); };
    },
    onResyncFailed: (callback: (id: string, code: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, id: string, code: string) => callback(id, code);
      ipcRenderer.on(IPC.PTY_RESYNC_FAILED, listener);
      return () => { ipcRenderer.removeListener(IPC.PTY_RESYNC_FAILED, listener); };
    },
    // Main dropped a write for this pty: the bytes never reached its shell.
    onWriteDropped: (callback: (id: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, id: string) => callback(id);
      ipcRenderer.on(IPC.PTY_WRITE_DROPPED, listener);
      return () => { ipcRenderer.removeListener(IPC.PTY_WRITE_DROPPED, listener); };
    },
  },
  // X8 supervision control (renderer-only, pane context menu). `rearm` resets a
  // tripped runaway guard and restarts the pane once; `stop` disarms it. Both
  // resolve `{ ok }` (false in local mode / for an unknown id). Only the user
  // drives these — external MCP/CLI clients are gated out daemon-side.
  supervise: {
    rearm: (ptyId: string) => ipcRenderer.invoke(IPC.SUPERVISE_REARM, ptyId) as Promise<{ ok: boolean }>,
    stop: (ptyId: string) => ipcRenderer.invoke(IPC.SUPERVISE_STOP, ptyId) as Promise<{ ok: boolean }>,
  },
  shell: {
    list: () => ipcRenderer.invoke(IPC.SHELL_LIST) as Promise<{ name: string; path: string; args?: string[] }[]>,
    // #1103 — WSL distro names for the default-terminal picker ([] off
    // Windows / on any enumeration failure).
    wslDistros: () => ipcRenderer.invoke(IPC.SHELL_WSL_DISTROS) as Promise<string[]>,
    openExternal: (url: string) => ipcRenderer.invoke(IPC.SHELL_OPEN_EXTERNAL, url) as Promise<void>,
    // Open an absolute filesystem path in the OS default app / explorer.
    // Backed by Electron's shell.openPath; main validates the path is
    // absolute, length-capped, and free of NUL bytes. Resolves with
    // { ok, error? } — when the open itself failed, main has already
    // revealed the parent folder via showItemInFolder; 'NOT_FOUND' and
    // 'BLOCKED_SENSITIVE' reveal nothing, so callers toast those.
    openPath: (filePath: string) =>
      ipcRenderer.invoke(IPC.SHELL_OPEN_PATH, filePath) as Promise<{ ok: boolean; error?: string }>,
    // Detect folder-opening apps available on the system (VS Code, Windows
    // Terminal, Cursor, etc.). Called on demand from the context menu.
    detectApps: () =>
      ipcRenderer.invoke(IPC.SHELL_DETECT_APPS) as Promise<{ id: string; name: string }[]>,
    // Open a folder with a specific detected app by id.
    openWith: (appId: string, folderPath: string) =>
      ipcRenderer.invoke(IPC.SHELL_OPEN_WITH, { appId, folderPath }) as Promise<{ ok: boolean; error?: string }>,
  },
  fonts: {
    // Best-effort list of installed font-family names for the Settings font
    // picker. Always resolves (never rejects); resolves [] on non-Windows or
    // any enumeration failure. The font input is free-text, so [] just means
    // "no autocomplete suggestions".
    list: () => ipcRenderer.invoke(IPC.FONTS_LIST) as Promise<string[]>,
  },
  session: {
    save: (data: unknown) => ipcRenderer.invoke(IPC.SESSION_SAVE, data),
    // A4: non-blocking periodic autosave — main writes async (no main-loop
    // block). Same payload/atomicity as save. Used by the 5s crash-safety tick.
    saveAsync: (data: unknown) => ipcRenderer.invoke(IPC.SESSION_SAVE_ASYNC, data),
    load: () => ipcRenderer.invoke(IPC.SESSION_LOAD) as Promise<{ data: SessionData | null; layoutUnknown: boolean }>,
  },
  system: {
    /**
     * Total app memory (bytes) across the whole Electron process tree —
     * main + GPU + every renderer + utility processes. Backed by
     * app.getAppMetrics() in main. Replaces the old renderer-only
     * performance.memory.usedJSHeapSize, which reported just this renderer's
     * V8 JS heap (~10MB) and under-reported real usage by ~10x.
     */
    getMemoryUsage: () => ipcRenderer.invoke(IPC.APP_MEMORY) as Promise<number>,
    /** CPU % of the whole machine used by wmux and all its child processes. */
    getCpuUsage: () => ipcRenderer.invoke(IPC.APP_CPU) as Promise<number | null>,
    /**
     * System woke from sleep (main's powerMonitor 'resume'). Used to rebuild
     * renderer GPU state that sleep can silently invalidate (shared glyph
     * atlas — terminal/atlasWakeRecovery.ts). Returns the unsubscribe.
     */
    onResumed: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on(IPC.SYSTEM_RESUMED, listener);
      return () => { ipcRenderer.removeListener(IPC.SYSTEM_RESUMED, listener); };
    },
    /** Windows: the system asks for reduced motion (Animation effects off).
     *  False elsewhere, where the media query already says it. */
    getReducedMotion: () => ipcRenderer.invoke(IPC.SYSTEM_REDUCED_MOTION) as Promise<boolean>,
    /** A screen reader is on (main/screenReader.ts). */
    getScreenReader: () => ipcRenderer.invoke(SCREEN_READER_IPC.get) as Promise<boolean>,
    /** A screen reader turned on or off. Returns the unsubscribe. */
    onScreenReaderChanged: (callback: (on: boolean) => void) => {
      const listener = (_event: unknown, on: boolean) => callback(on === true);
      ipcRenderer.on(SCREEN_READER_IPC.changed, listener);
      return () => { ipcRenderer.removeListener(SCREEN_READER_IPC.changed, listener); };
    },
  },
  // Keep the computer awake (main/power/sleepPrevention.ts).
  power: {
    setSleepMode: (mode: SleepPreventionMode) => ipcRenderer.send(IPC.POWER_SLEEP_MODE, mode),
    setAgentsWorking: (working: boolean) => ipcRenderer.send(IPC.POWER_AGENTS_WORKING, working),
    /** The system slept and woke: the stretch it slept through. Returns the unsubscribe. */
    onSlept: (callback: (window: SleepWindow) => void) => {
      const listener = (_event: unknown, window: SleepWindow) => callback(window);
      ipcRenderer.on(IPC.POWER_SLEPT, listener);
      return () => { ipcRenderer.removeListener(IPC.POWER_SLEPT, listener); };
    },
  },
  settings: {
    getTerminalCore: () => ipcRenderer.invoke(IPC.TERMINAL_CORE_SETTINGS_GET) as Promise<TerminalCoreSettings>,
    getLabs: () => ipcRenderer.invoke(IPC.LABS_SETTINGS_GET) as Promise<LabsStatus>,
    setLabs: (settings: LabsSettings) => ipcRenderer.invoke(IPC.LABS_SETTINGS_SET, settings) as Promise<LabsStatus>,
    getPaneClose: () => ipcRenderer.invoke(IPC.PANE_CLOSE_SETTINGS_GET) as Promise<PaneCloseSettings>,
    setPaneClose: (settings: PaneCloseSettings) => ipcRenderer.invoke(IPC.PANE_CLOSE_SETTINGS_SET, settings) as Promise<PaneCloseSettings>,
    getWongttyWasm: () => ipcRenderer.invoke(IPC.LABS_WONGTTY_WASM) as Promise<{ engine: Uint8Array; frontEnd: Uint8Array }>,
    setToastEnabled: (enabled: boolean) => ipcRenderer.send(IPC.TOAST_ENABLED, enabled),
    setMutedNotificationCategories: (categories: NotificationCategory[]) =>
      ipcRenderer.send(IPC.MUTED_NOTIFICATION_CATEGORIES, categories),
    setAutoUpdateEnabled: (enabled: boolean) => ipcRenderer.send(IPC.AUTO_UPDATE_ENABLED, enabled),
    setSecretGuardEnabled: (enabled: boolean) => ipcRenderer.send(IPC.SECRET_GUARD_ENABLED, enabled),
    setPrStatusEnabled: (enabled: boolean) => ipcRenderer.send(IPC.PR_STATUS_ENABLED, enabled),
    setPrFixCycleCap: (cap: number) => ipcRenderer.send(IPC.PR_FIX_CYCLE_CAP, cap),
    setReviewNudgeHoldMinutes: (minutes: number) => ipcRenderer.send(IPC.REVIEW_NUDGE_HOLD_MINUTES, minutes),
    setSpellcheckEnabled: (enabled: boolean) => ipcRenderer.send(IPC.SPELLCHECK_ENABLED, enabled),
    // #1103 — null clears the choice (back to wsl.exe's system default).
    setDefaultWslDistro: (distro: string | null) => ipcRenderer.send(IPC.SETTINGS_DEFAULT_WSL_DISTRO, distro),
    setDefaultShell: (shell: string | null) => ipcRenderer.send(IPC.SETTINGS_DEFAULT_SHELL, shell),
  },
  // Windows "start on login" toggle (issue #460). Backed by the per-user Run
  // registry key. `get`/`set` resolve to the live state; off-Windows both
  // report { enabled: false } so the Settings toggle simply stays hidden.
  autostart: {
    get: () => ipcRenderer.invoke(IPC.AUTOSTART_GET) as Promise<{ enabled: boolean }>,
    set: (enabled: boolean) => ipcRenderer.invoke(IPC.AUTOSTART_SET, enabled) as Promise<{ enabled: boolean }>,
  },
  // Desktop computer use (Settings › Computer use). The switch lives in
  // ~/.wmux/computer-use.json so the MCP server can read it too; `helper` says
  // whether this build has the native helper for this OS.
  computerUse: {
    get: () => ipcRenderer.invoke(IPC.COMPUTER_USE_GET) as Promise<ComputerUseSettingsPayload>,
    set: (patch: { enabled?: boolean; askPerApp?: boolean; overlay?: boolean; allowOtherWmux?: boolean; bringToFront?: 'always' | 'away' | 'never' }) =>
      ipcRenderer.invoke(IPC.COMPUTER_USE_SET, patch) as Promise<ComputerUseSettingsPayload>,
    // macOS: Request access, Reset access, Show helper in Finder.
    permissions: (op: 'request' | 'reset' | 'reveal') =>
      ipcRenderer.invoke(IPC.COMPUTER_USE_PERMISSIONS, { op }) as Promise<ComputerUseSettingsPayload>,
    // Each pane's computer-use marker colour (shared/computer/agentMarker.ts).
    agentMarkers: () => ipcRenderer.invoke(IPC.COMPUTER_AGENT_MARKERS) as Promise<AgentMarkerEntry[]>,
    onAgentMarkers: (callback: (entries: AgentMarkerEntry[]) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, entries: AgentMarkerEntry[]) => callback(entries);
      ipcRenderer.on(IPC.COMPUTER_AGENT_MARKERS, listener);
      return () => { ipcRenderer.removeListener(IPC.COMPUTER_AGENT_MARKERS, listener); };
    },
  },
  quickLaunch: {
    settingsGet: () => ipcRenderer.invoke(IPC.QUICK_LAUNCH_SETTINGS_GET) as Promise<QuickLaunchSettingsPayload>,
    settingsSet: (patch: { enabled?: boolean; accelerator?: string }) =>
      ipcRenderer.invoke(IPC.QUICK_LAUNCH_SETTINGS_SET, patch) as Promise<QuickLaunchSettingsPayload>,
  },
  notification: {
    // ptyId may be null for app-level notifications (e.g. external MCP
    // `notify` RPC, where no PTY originates the message). When null, the
    // renderer resolves via `data.workspaceId` or falls back to the active
    // workspace.
    onNew: (callback: (ptyId: string | null, data: { type: string; title: string; body: string; workspaceId?: string; category?: NotificationCategory }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, ptyId: string | null, data: { type: string; title: string; body: string; workspaceId?: string; category?: NotificationCategory }) =>
        callback(ptyId, data);
      ipcRenderer.on(IPC.NOTIFICATION, listener);
      return () => { ipcRenderer.removeListener(IPC.NOTIFICATION, listener); };
    },
    // X2 — OS toast click → pane jump. Main sends the toast's originating
    // context after restoring/focusing the window; the renderer resolves
    // ptyId → workspace/pane/surface (or workspaceId → workspace) and
    // activates it. Unresolvable ids are a silent no-op.
    onFocusRequest: (callback: (payload: { ptyId: string | null; workspaceId: string | null }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: { ptyId: string | null; workspaceId: string | null }) =>
        callback(payload);
      ipcRenderer.on(IPC.NOTIFICATION_FOCUS, listener);
      return () => { ipcRenderer.removeListener(IPC.NOTIFICATION_FOCUS, listener); };
    },
    // Renderer-decided OS toast: the notification policy emits `osToast`
    // only when the window is unfocused (with active-surface awareness main
    // can't have); main shows it without the legacy any-window-focused
    // suppression. ptyId/workspaceId become the toast's click-jump context.
    showOsToast: (payload: { title: string; body: string; ptyId?: string | null; workspaceId?: string | null; windowsFlashEnabled?: boolean; dockBounceEnabled?: boolean }) =>
      ipcRenderer.send(IPC.NOTIFICATION_OS_TOAST, payload),
    // E5 — push unread count to main for the dock/tray badge.
    setBadgeCount: (count: number) => ipcRenderer.send(IPC.NOTIFICATION_BADGE_COUNT, count),
    // Windows taskbar overlay setting + running flag (main/taskbarStatus.ts).
    setTaskbarState: (state: { enabled: boolean; running: boolean }) => ipcRenderer.send(IPC.NOTIFICATION_TASKBAR_STATE, state),
    // Daemon security notices (shared/securityNotice.ts): main keeps each one
    // until it is acknowledged, outside the notification policy.
    securityNotices: () => ipcRenderer.invoke(SECURITY_NOTICE_IPC.list) as Promise<SecurityNotice[]>,
    onSecurityNotice: (callback: (notice: SecurityNotice) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, notice: SecurityNotice) => callback(notice);
      ipcRenderer.on(SECURITY_NOTICE_IPC.added, listener);
      return () => { ipcRenderer.removeListener(SECURITY_NOTICE_IPC.added, listener); };
    },
    acknowledgeSecurityNotice: (id: string) => ipcRenderer.invoke(SECURITY_NOTICE_IPC.acknowledge, id) as Promise<void>,
    // Fired once when useNotificationListener's effect mounts and subscribes
    // — confirms to main that IPC.NOTIFICATION sends will actually reach a
    // live listener, not just a live (but reloading/unmounted) window.
    listenerReady: () => ipcRenderer.send(IPC.NOTIFICATION_LISTENER_READY),
    // J3 §3: initialCommand 재시도 소진(프롬프트 미발사) 통지 — fan-out 토스트 소비.
    onInitialCmdExhausted: (callback: (ptyId: string, reason?: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, ptyId: string, reason?: unknown) =>
        callback(ptyId, typeof reason === 'string' ? reason : undefined);
      ipcRenderer.on(IPC.PTY_INITIAL_CMD_EXHAUSTED, listener);
      return () => { ipcRenderer.removeListener(IPC.PTY_INITIAL_CMD_EXHAUSTED, listener); };
    },
    onCwdChanged: (callback: (ptyId: string, cwd: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, ptyId: string, cwd: string) =>
        callback(ptyId, cwd);
      ipcRenderer.on(IPC.CWD_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.CWD_CHANGED, listener); };
    },
    onGitBranchChanged: (callback: (ptyId: string, branch: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, ptyId: string, branch: string) =>
        callback(ptyId, branch);
      ipcRenderer.on(IPC.GIT_BRANCH_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.GIT_BRANCH_CHANGED, listener); };
    },
    onTitleChanged: (callback: (ptyId: string, title: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, ptyId: string, title: string) =>
        callback(ptyId, title);
      ipcRenderer.on(IPC.TERMINAL_TITLE_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.TERMINAL_TITLE_CHANGED, listener); };
    },
  },
  metadata: {
    request: (ptyId: string) =>
      ipcRenderer.invoke(IPC.METADATA_REQUEST, ptyId),
    // Single discriminated payload (MetadataUpdatePayload). All main-process
    // metadata channels (CWD/git polling, agent status, meta.rpc status/
    // progress) flow through this one shape. Renderer routes by ptyId
    // (preferred) or workspaceId (for surface-less updates like
    // meta.setStatus on the active workspace).
    onUpdate: (callback: (payload: { ptyId?: string; workspaceId?: string; gitBranch?: string; cwd?: string; listeningPorts?: number[]; agentStatus?: string; agentName?: string; status?: string; progress?: number; gitIsWorktree?: boolean; pr?: { number: number; state: 'open' | 'draft' | 'merged' | 'closed'; checks: 'pending' | 'passing' | 'failing' | null; url: string } | null; gitSync?: { dirty: number; ahead: number; behind: number; hasUpstream: boolean } | null; lastNotificationText?: { ts: number; title: string | null; body: string; source: 'osc9' | 'osc777' | 'osc99' }; activity?: string; teammatesWorking?: true; subagents?: number; shellPrompt?: { shape: 'yes-no' | 'enter' | 'secret'; question?: string } | null; pendingQuestion?: string; lastMessage?: string; lastActivity?: ''; paneId?: string; paneLabel?: string; paneRole?: string; agentSlug?: string | null; hookKind?: string; settled?: boolean; stoppedBy?: 'user' | 'session' | 'system'; daemonTurnOpen?: boolean; stalledSince?: number | null; stallCompactions?: number; chatHolds?: 'claude' | 'codex' | '' }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: { ptyId?: string; workspaceId?: string; gitBranch?: string; cwd?: string; listeningPorts?: number[]; agentStatus?: string; agentName?: string; status?: string; progress?: number; gitIsWorktree?: boolean; pr?: { number: number; state: 'open' | 'draft' | 'merged' | 'closed'; checks: 'pending' | 'passing' | 'failing' | null; url: string } | null; gitSync?: { dirty: number; ahead: number; behind: number; hasUpstream: boolean } | null; lastNotificationText?: { ts: number; title: string | null; body: string; source: 'osc9' | 'osc777' | 'osc99' }; activity?: string; teammatesWorking?: true; subagents?: number; shellPrompt?: { shape: 'yes-no' | 'enter' | 'secret'; question?: string } | null; pendingQuestion?: string; lastMessage?: string; lastActivity?: ''; paneId?: string; paneLabel?: string; paneRole?: string; agentSlug?: string | null; hookKind?: string; settled?: boolean; stoppedBy?: 'user' | 'session' | 'system'; daemonTurnOpen?: boolean; stalledSince?: number | null; stallCompactions?: number; chatHolds?: 'claude' | 'codex' | '' }) =>
        callback(payload);
      ipcRenderer.on(IPC.METADATA_UPDATE, listener);
      return () => { ipcRenderer.removeListener(IPC.METADATA_UPDATE, listener); };
    },
    // P2 bootstrap: one-shot pull of all current pane labels (paneId → label)
    // so the renderer's volatile mirror is seeded on mount after a restart
    // (MetadataStore.hydrate emits no events).
    snapshot: () =>
      ipcRenderer.invoke(IPC.METADATA_SNAPSHOT) as Promise<Array<{ paneId: string; label: string; role: string }>>,
    /** The failing required checks on the panes' PRs (Inbox to-dos). */
    prCiTodos: () =>
      ipcRenderer.invoke(IPC.PR_CI_TODOS_LIST) as Promise<import('../shared/prCiTodo').PrCiTodo[]>,
    /** A paused PR's to-do: resume the agent's nudges (one nudge now), or dismiss it. */
    prCiTodoResume: (url: string) => ipcRenderer.invoke(IPC.PR_CI_TODO_RESUME, url) as Promise<boolean>,
    prCiTodoDismiss: (url: string) => ipcRenderer.invoke(IPC.PR_CI_TODO_DISMISS, url) as Promise<boolean>,
    onPrCiTodosChanged: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on(IPC.PR_CI_TODOS_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.PR_CI_TODOS_CHANGED, listener); };
    },
    // P2 GUI pane rename. Routes through MetadataStore (the sole label authority)
    // so the change persists + relays back to every renderer via METADATA_UPDATE.
    // A label that breaks the pane label policy resolves { ok: false, code }.
    setLabel: (paneId: string, workspaceId: string, label: string) =>
      ipcRenderer.invoke(IPC.METADATA_SET, paneId, workspaceId, label) as Promise<
        { ok: true } | { ok: false; code: PaneLabelRejection; error: string }
      >,
    // Fleet dropdown → set a pane's operator-assigned orchestrator role. Routes
    // through MetadataStore (custom deep-merge) so it persists + relays back via
    // METADATA_UPDATE.paneRole. '' clears the assignment (unassigned sentinel).
    setRole: (paneId: string, workspaceId: string, role: string) =>
      ipcRenderer.invoke(IPC.METADATA_SET_ROLE, paneId, workspaceId, role) as Promise<{ ok: boolean }>,
    // gate로 확정된 agentName을 main 캐시에서 pull. running 수신 시 agentName이
    // 비어 있으면 호출해, 매핑 준비 전에 놓친 1회성 session:agent emit을 메운다.
    resolveAgent: (ptyId: string) =>
      ipcRenderer.invoke('detection:resolveAgent', ptyId) as Promise<string | null>,
  },
  rpc: {
    onCommand: (
      callback: (requestId: string, method: string, params: Record<string, unknown>) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        requestId: string,
        method: string,
        params: Record<string, unknown>,
      ) => callback(requestId, method, params);
      ipcRenderer.on(IPC.RPC_COMMAND, listener);
      return () => { ipcRenderer.removeListener(IPC.RPC_COMMAND, listener); };
    },
    respond: (requestId: string, result: unknown) =>
      ipcRenderer.send(`${IPC.RPC_RESPONSE}:${requestId}`, result),
    // Renderer-initiated RPC bridge. Routes through the pipe RpcRouter in
    // main (`src/main/ipc/registerHandlers.ts` → `rpc:invoke`) so the
    // in-renderer `__wmuxEventsPoll` and `__wmuxChannelsRpc` globals
    // (installed in `src/renderer/hooks/useRpcBridge.ts`) can dispatch
    // pipe-RPC methods like `events.poll` and `a2a.channel.*`. The
    // result envelope is the same `{ ok: true, ... } | { ok: false,
    // error }` (or method-native shape, e.g. events.poll returns
    // `{ events, nextCursor, resync? }`) the pipe router returns. Main
    // dispatches only the methods in RENDERER_RPC_METHODS
    // (src/main/ipc/rpcInvoke.ts) and refuses every other one.
    invoke: (method: string, params: Record<string, unknown>) =>
      ipcRenderer.invoke(IPC.RPC_INVOKE, method, params),
    // Renderer-only channel mutation (D5). Unlike `invoke` (which routes the
    // pipe RpcRouter, where a no-senderPtyId channel mutation fails closed),
    // this hits a dedicated ipcMain.handle that is unreachable from the pipe,
    // so the first-party channels UI (create + composer post) can mutate as the
    // renderer-supplied (process-boundary-trusted) workspace. See
    // channelLocal.handler.ts.
    mutateChannelLocal: (method: string, params: Record<string, unknown>) =>
      ipcRenderer.invoke(IPC.CHANNEL_MUTATE_LOCAL, method, params),
    // Paste + submit a non-operator delivery through main's approval gate.
    // Renderer-only; see IPC.GATED_SUBMIT.
    // `opts.newTask`: an a2a new task, whose pane may get a fresh context (#1680).
    gatedSubmit: (
      ptyId: string,
      text: string,
      agent?: string | null,
      opts?: import('../shared/ptyMessageDelivery').GatedSubmitOptions,
    ) =>
      ipcRenderer.invoke(IPC.GATED_SUBMIT, ptyId, text, agent ?? null, {
        newTask: opts?.newTask === true,
        ...(opts?.keepContext ? { keepContext: opts.keepContext } : {}),
        ...(opts?.taskId ? { taskId: opts.taskId } : {}),
        ...(opts?.pane ? { pane: opts.pane } : {}),
        // The Git page's hand-off: the typing hold and its checks.
        ...(opts?.waitQuiet ? { waitQuiet: true } : {}),
        ...(opts?.waitQuiet && opts.expectAgent ? { expectAgent: opts.expectAgent } : {}),
        ...(opts?.waitQuiet && opts.deadlineAt !== undefined ? { deadlineAt: opts.deadlineAt } : {}),
        ...(opts?.waitQuiet && typeof opts.guardKey === 'string' ? { guardKey: opts.guardKey } : {}),
        ...(Array.isArray(opts?.senderTaskIds) && opts.senderTaskIds.length > 0 ? { senderTaskIds: opts.senderTaskIds } : {}),
        ...(typeof opts?.senderSendKey === 'string' ? { senderSendKey: opts.senderSendKey } : {}),
        ...(Array.isArray(opts?.senderMentions) && opts.senderMentions.length > 0 ? { senderMentions: opts.senderMentions } : {}),
        ...(opts?.submitProof === true ? { submitProof: true } : {}),
      }) as Promise<
        import('../shared/ptyMessageDelivery').GatedSubmitResult
      >,
  },
  // J1 fan-out — 프롬프트 1개 → N 격리 태스크. 렌더러 다이얼로그가 요청을 조립해
  // main의 FanOutService로 보낸다(renderer-trusted 신원, 파이프 미노출).
  // Machine health: the latest local sample, its pushes, and the fan-out
  // spawn policy under critical pressure (Settings › Agents).
  machineHealth: {
    get: () => ipcRenderer.invoke(IPC.MACHINE_HEALTH_GET) as Promise<import('../shared/machineHealth').MachineHealthSnapshot>,
    onUpdate: (callback: (snapshot: import('../shared/machineHealth').MachineHealthSnapshot) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, snapshot: import('../shared/machineHealth').MachineHealthSnapshot) => callback(snapshot);
      ipcRenderer.on(IPC.MACHINE_HEALTH_UPDATE, listener);
      return () => { ipcRenderer.removeListener(IPC.MACHINE_HEALTH_UPDATE, listener); };
    },
    getSpawnPolicy: () =>
      ipcRenderer.invoke(IPC.MACHINE_HEALTH_POLICY_GET) as Promise<import('../shared/machineHealth').MachineHealthSpawnPolicy>,
    setSpawnPolicy: (value: import('../shared/machineHealth').MachineHealthSpawnPolicy) =>
      ipcRenderer.invoke(IPC.MACHINE_HEALTH_POLICY_SET, value) as Promise<import('../shared/machineHealth').MachineHealthSpawnPolicy>,
    getAutoPause: () =>
      ipcRenderer.invoke(IPC.MACHINE_HEALTH_AUTO_PAUSE_GET) as Promise<import('../shared/machineHealth').MachineHealthAutoPause>,
    setAutoPause: (value: import('../shared/machineHealth').MachineHealthAutoPause) =>
      ipcRenderer.invoke(IPC.MACHINE_HEALTH_AUTO_PAUSE_SET, value) as Promise<import('../shared/machineHealth').MachineHealthAutoPause>,
  },
  // Paused pane trees (shared/paneTreeUsage): `list` hydrates on boot and
  // reconnect, `onChanged` streams one pane (null = no longer paused), `act`
  // is the owner's Pause / Resume / Stop, relayed by main to the daemon.
  paneTree: {
    list: () => ipcRenderer.invoke(IPC.PANE_TREE_PAUSED_LIST) as Promise<Array<{ ptyId: string; paused: import('../shared/paneTreeUsage').PaneTreePausedInfo }>>,
    onChanged: (callback: (payload: { ptyId: string; paused: import('../shared/paneTreeUsage').PaneTreePausedInfo | null }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: { ptyId: string; paused: import('../shared/paneTreeUsage').PaneTreePausedInfo | null }) => callback(payload);
      ipcRenderer.on(IPC.PANE_TREE_PAUSED_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.PANE_TREE_PAUSED_CHANGED, listener); };
    },
    act: (action: import('../shared/paneTreeUsage').PaneTreeAction, ptyId: string) =>
      ipcRenderer.invoke(IPC.PANE_TREE_ACT, action, ptyId) as Promise<{ ok: true } | { ok: false; code: string }>,
  },
  // Deliveries main holds for a busy pane (shared/heldDelivery): `list`
  // hydrates on boot and reconnect, `onChanged` streams the whole list.
  heldDeliveries: {
    list: () => ipcRenderer.invoke(IPC.HELD_DELIVERIES_LIST) as Promise<import('../shared/heldDelivery').HeldDeliveryCount[]>,
    onChanged: (callback: (counts: import('../shared/heldDelivery').HeldDeliveryCount[]) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, counts: import('../shared/heldDelivery').HeldDeliveryCount[]) => callback(counts);
      ipcRenderer.on(IPC.HELD_DELIVERIES_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.HELD_DELIVERIES_CHANGED, listener); };
    },
  },
  fanout: {
    start: (req: Record<string, unknown>) => ipcRenderer.invoke(IPC.FANOUT_START, req),
    lineage: (workspaceIds: string[]) =>
      ipcRenderer.invoke(IPC.FANOUT_LINEAGE, workspaceIds) as Promise<Record<string, import('../shared/fanoutOrigin').FanoutLineageEntry>>,
    recentAudit: (limit: number) =>
      ipcRenderer.invoke(IPC.FANOUT_AUDIT_RECENT, limit) as Promise<
        import('../main/worktask/fanoutGuards').FanOutAuditRecord[]
      >,
    getRequireApproval: () => ipcRenderer.invoke(IPC.FANOUT_REQUIRE_APPROVAL_GET) as Promise<boolean>,
    setRequireApproval: (value: boolean) =>
      ipcRenderer.invoke(IPC.FANOUT_REQUIRE_APPROVAL_SET, value) as Promise<boolean>,
    // null: no limit.
    getLiveTaskCap: () => ipcRenderer.invoke(IPC.FANOUT_LIVE_CAP_GET) as Promise<number | null>,
    setLiveTaskCap: (value: number | null) => ipcRenderer.invoke(IPC.FANOUT_LIVE_CAP_SET, value) as Promise<number | null>,
    getHourlyTaskCap: () => ipcRenderer.invoke(IPC.FANOUT_HOURLY_CAP_GET) as Promise<number | null>,
    setHourlyTaskCap: (value: number | null) => ipcRenderer.invoke(IPC.FANOUT_HOURLY_CAP_SET, value) as Promise<number | null>,
    // A2A task retention in days; null: off.
    getTaskRetentionDays: () => ipcRenderer.invoke(IPC.A2A_TASK_RETENTION_GET) as Promise<number | null>,
    setTaskRetentionDays: (value: number | null) => ipcRenderer.invoke(IPC.A2A_TASK_RETENTION_SET, value) as Promise<number | null>,
    // The task supervisor workspace; null: none. SET resolves once the daemon has it.
    getTaskSupervisor: () =>
      ipcRenderer.invoke(IPC.A2A_TASK_SUPERVISOR_GET) as Promise<import('../shared/a2aTaskSupervisor').TaskSupervisorGrant>,
    setTaskSupervisor: (workspaceId: string | null) =>
      ipcRenderer.invoke(IPC.A2A_TASK_SUPERVISOR_SET, workspaceId) as Promise<import('../shared/a2aTaskSupervisor').TaskSupervisorSetResult>,
    // A workspace was closed: a grant naming it ends.
    taskSupervisorWorkspaceClosed: (workspaceId: string) =>
      ipcRenderer.invoke(IPC.A2A_TASK_SUPERVISOR_WORKSPACE_CLOSED, workspaceId) as Promise<boolean>,
    // Its Inbox records, held by main; read and marked from the Inbox only.
    taskSupervisorRecords: () =>
      ipcRenderer.invoke(IPC.A2A_TASK_SUPERVISOR_RECORDS_LIST) as Promise<import('../shared/a2aTaskSupervisor').TaskSupervisorInboxRecord[]>,
    markTaskSupervisorRecords: (ids: string[], op: import('../shared/a2aTaskSupervisor').TaskSupervisorInboxMarkOp) =>
      ipcRenderer.invoke(IPC.A2A_TASK_SUPERVISOR_RECORDS_MARK, ids, op) as Promise<boolean>,
    onTaskSupervisorRecord: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on(IPC.A2A_TASK_SUPERVISOR_RECORD_ADDED, listener);
      return () => { ipcRenderer.removeListener(IPC.A2A_TASK_SUPERVISOR_RECORD_ADDED, listener); };
    },
    getTasksPerCall: () => ipcRenderer.invoke(IPC.FANOUT_TASKS_PER_CALL_GET) as Promise<number>,
    setTasksPerCall: (value: number) => ipcRenderer.invoke(IPC.FANOUT_TASKS_PER_CALL_SET, value) as Promise<number>,
    getDepth: () => ipcRenderer.invoke(IPC.FANOUT_DEPTH_GET) as Promise<number>,
    setDepth: (value: number) => ipcRenderer.invoke(IPC.FANOUT_DEPTH_SET, value) as Promise<number>,
    getDepthResetNotice: () => ipcRenderer.invoke(IPC.FANOUT_DEPTH_RESET_NOTICE_GET) as Promise<number | null>,
    ackDepthResetNotice: (from: number) => ipcRenderer.invoke(IPC.FANOUT_DEPTH_RESET_NOTICE_ACK, from) as Promise<void>,
    getTrustAgyFolders: () => ipcRenderer.invoke(IPC.FANOUT_TRUST_AGY_FOLDERS_GET) as Promise<boolean>,
    setTrustAgyFolders: (value: boolean) =>
      ipcRenderer.invoke(IPC.FANOUT_TRUST_AGY_FOLDERS_SET, value) as Promise<boolean>,
    getAccountPool: () =>
      ipcRenderer.invoke(IPC.FANOUT_ACCOUNT_POOL_GET) as Promise<import('../shared/fanoutAccountPool').FanoutAccountPoolSettings>,
    setAccountPool: (patch: Partial<import('../shared/fanoutAccountPool').FanoutAccountPoolSettings>) =>
      ipcRenderer.invoke(IPC.FANOUT_ACCOUNT_POOL_SET, patch) as Promise<import('../shared/fanoutAccountPool').FanoutAccountPoolSettings>,
    getOwnerAnswers: () =>
      ipcRenderer.invoke(IPC.FANOUT_OWNER_ANSWERS_GET) as Promise<import('../shared/workerLaunch').FanoutOwnerAnswers>,
    setOwnerAnswers: (value: import('../shared/workerLaunch').FanoutOwnerAnswers) =>
      ipcRenderer.invoke(IPC.FANOUT_OWNER_ANSWERS_SET, value) as Promise<import('../shared/workerLaunch').FanoutOwnerAnswers>,
    getNestedClose: () =>
      ipcRenderer.invoke(IPC.FANOUT_NESTED_CLOSE_GET) as Promise<import('../shared/workerLaunch').FanoutNestedClose>,
    setNestedClose: (value: import('../shared/workerLaunch').FanoutNestedClose) =>
      ipcRenderer.invoke(IPC.FANOUT_NESTED_CLOSE_SET, value) as Promise<import('../shared/workerLaunch').FanoutNestedClose>,
    getWorkerFenceOff: (workspaceId: string) => ipcRenderer.invoke(IPC.WORKER_FENCE_OFF_GET, workspaceId) as Promise<boolean>,
    setWorkerFenceOff: (workspaceId: string, off: boolean) =>
      ipcRenderer.invoke(IPC.WORKER_FENCE_OFF_SET, workspaceId, off) as Promise<boolean>,
    getWorkerPermissionMode: () =>
      ipcRenderer.invoke(IPC.FANOUT_WORKER_MODE_GET) as Promise<
        import('../shared/workerLaunch').FanoutWorkerPermissionMode
      >,
    setWorkerPermissionMode: (mode: import('../shared/workerLaunch').FanoutWorkerPermissionMode) =>
      ipcRenderer.invoke(IPC.FANOUT_WORKER_MODE_SET, mode) as Promise<
        import('../shared/workerLaunch').FanoutWorkerPermissionMode
      >,
    getPresets: () =>
      ipcRenderer.invoke(IPC.FANOUT_PRESETS_GET) as Promise<{
        presets: import('../shared/fanoutPreset').FanoutPreset[];
        dropped: import('../shared/fanoutPreset').FanoutPresetDropped[];
        unreadable?: true;
      }>,
    setPresets: (presets: unknown[]) =>
      ipcRenderer.invoke(IPC.FANOUT_PRESETS_SET, presets) as Promise<
        | { ok: true; presets: import('../shared/fanoutPreset').FanoutPreset[] }
        | ({ ok: false } & import('../shared/fanoutPreset').FanoutIssue)
      >,
    getCustomAgents: () =>
      ipcRenderer.invoke(IPC.FANOUT_CUSTOM_AGENTS_GET) as Promise<{
        agents: import('../shared/customAgents').CustomAgent[];
        dropped: import('../shared/customAgents').CustomAgentDropped[];
        unreadable?: true;
        /** Per-agent extensions by stem (the Settings toggles read them). */
        extensions?: Record<string, import('../shared/customAgents').CustomAgentExtension>;
      }>,
    /** `extensions` by stem replaces the file's (the Settings toggles); omitted keeps them. */
    setCustomAgents: (agents: unknown[], extensions?: Record<string, unknown>) =>
      ipcRenderer.invoke(IPC.FANOUT_CUSTOM_AGENTS_SET, agents, ...(extensions ? [extensions] : [])) as Promise<
        | { ok: true; agents: import('../shared/customAgents').CustomAgent[]; extensions: Record<string, import('../shared/customAgents').CustomAgentExtension> }
        | ({ ok: false } & import('../shared/customAgents').CustomAgentIssue)
      >,
    /** Each listed custom agent's approval state, by stem. */
    getCustomAgentApprovals: () =>
      ipcRenderer.invoke(IPC.FANOUT_CUSTOM_AGENTS_APPROVALS) as Promise<{
        states: Record<string, 'approved' | 'needs-approval'>;
        persistent: boolean;
        /** The agents offered in the agent pickers. */
        pickers: import('../shared/customAgents').CustomAgentPickerEntry[];
        unreadable: boolean;
      }>,
    /** Ask main to open its approval dialog for one agent. Resolves with the
     *  state once answered (null: no such agent). */
    askCustomAgentApproval: (stem: string) =>
      ipcRenderer.invoke(IPC.FANOUT_CUSTOM_AGENTS_ASK_APPROVAL, stem) as Promise<'approved' | 'needs-approval' | null>,
  },
  // Command Deck Phase 2 — the Commander brain. `send` runs one orchestrator
  // turn (resolves with the accept/reject verdict; the turn's content streams
  // over `onStream`). Renderer-trusted, pipe-unreachable — same boundary as
  // fanout. A brain stream is NOT channel semantics, so it rides a dedicated
  // push channel, never the channels plumbing.
  // Multi-account registry (M1). Main owns accounts.json; the renderer only
  // reads snapshots + requests mutations. Onboarding: onboardPrepare() creates
  // an isolated (hybrid-shared) config dir, the renderer spawns a login pane
  // pointed at it, polls credentialStatus() until login lands, then add()s.
  quickCommands: {
    list: () => ipcRenderer.invoke(IPC.QUICK_COMMAND_LIST) as Promise<import('../shared/quickCommands').QuickCommandSnapshot>,
    replace: (snapshot: import('../shared/quickCommands').QuickCommandSnapshot) => ipcRenderer.invoke(IPC.QUICK_COMMAND_REPLACE, snapshot) as Promise<import('../shared/quickCommands').QuickCommandSnapshot>,
  },
  accounts: {
    list: () =>
      ipcRenderer.invoke(IPC.ACCOUNT_LIST) as Promise<{
        accounts: import('../main/ipc/handlers/account.handler').AccountRow[];
        bindings: Record<string, Partial<Record<'claude' | 'codex', string>>>;
      }>,
    onboardPrepare: (args: { vendor: 'claude' | 'codex'; share?: boolean }) =>
      ipcRenderer.invoke(IPC.ACCOUNT_ONBOARD_PREPARE, args) as Promise<
        import('../main/ipc/handlers/account.handler').OnboardPrepareResult
      >,
    add: (args: { name: string; vendor: 'claude' | 'codex'; configDir: string }) =>
      ipcRenderer.invoke(IPC.ACCOUNT_ADD, args) as Promise<
        import('../main/account/accountStore').Account
      >,
    // A new Claude account from the `claude setup-token` token on the
    // clipboard; main reads the clipboard, so no value crosses here.
    addWithToken: (args: { name: string; share?: boolean; group?: string }) =>
      ipcRenderer.invoke(IPC.ACCOUNT_ADD_WITH_TOKEN, args) as Promise<
        import('../main/ipc/handlers/account.handler').AddWithTokenResult
      >,
    rename: (args: { id: string; name: string }) =>
      ipcRenderer.invoke(IPC.ACCOUNT_RENAME, args) as Promise<{ ok: boolean }>,
    setGroup: (args: { id: string; group: string }) =>
      ipcRenderer.invoke(IPC.ACCOUNT_SET_GROUP, args) as Promise<{ ok: boolean }>,
    remove: (id: string) =>
      ipcRenderer.invoke(IPC.ACCOUNT_REMOVE, { id }) as Promise<{
        ok: boolean;
        affectedWorkspaceIds: string[];
      }>,
    setBinding: (args: { workspaceId: string; vendor: 'claude' | 'codex'; accountId?: string }) =>
      ipcRenderer.invoke(IPC.ACCOUNT_SET_BINDING, args) as Promise<{ ok: boolean }>,
    credentialStatus: (args: { vendor: 'claude' | 'codex'; configDir: string }) =>
      ipcRenderer.invoke(IPC.ACCOUNT_CREDENTIAL_STATUS, args) as Promise<
        import('../main/ipc/handlers/account.handler').CredentialStatus
      >,
    // Account vault: names and metadata only; no call sends or returns a value.
    vault: {
      list: (accountId: string) =>
        ipcRenderer.invoke(IPC.ACCOUNT_VAULT_LIST, { accountId }) as Promise<{
          ok: boolean;
          entries: import('../main/account/accountVault').AccountVaultEntry[];
          /** Most values one account holds. */
          max: number;
          /** Why nothing can be saved on this computer, or null. */
          cannotStore: ReturnType<import('../main/account/accountVault').AccountVault['storeRefusal']>;
        }>,
      saveFromClipboard: (args: { accountId: string; name: string; expectPrefix?: string; inject?: boolean }) =>
        ipcRenderer.invoke(IPC.ACCOUNT_VAULT_SAVE_CLIPBOARD, args) as Promise<
          import('../main/account/accountVault').AccountVaultSetResult & { clipboardCleared?: boolean; clipboardCleanupFailed?: true; onboardingWarning?: string }
        >,
      generate: (args: { accountId: string; name: string; length?: number }) =>
        ipcRenderer.invoke(IPC.ACCOUNT_VAULT_GENERATE, args) as Promise<import('../main/account/accountVault').AccountVaultSetResult>,
      setInject: (args: { accountId: string; name: string; inject: boolean }) =>
        ipcRenderer.invoke(IPC.ACCOUNT_VAULT_SET_INJECT, args) as Promise<{ ok: boolean }>,
      remove: (args: { accountId: string; name: string }) =>
        ipcRenderer.invoke(IPC.ACCOUNT_VAULT_DELETE, args) as Promise<{ ok: boolean }>,
    },
    // Continue the pane's own Claude conversation on another account (same pane, or a new one).
    // The pane may run on the new account from here on: idle rises stop
    // attributing it (main/usage/idleRise.ts) before the move starts.
    continuePane: (args: { ptyId: string; accountId: string; workspaceId?: string }) => {
      ipcRenderer.send(IPC.IDLE_RISE_PANE_MOVED, args.ptyId);
      return ipcRenderer.invoke(IPC.ACCOUNT_CONTINUE_PANE, args) as Promise<
        import('../main/account/continueOnAccount.handler').ContinuePaneResult
      >;
    },
    // M2 — per-account usage (hook-gated, opt-in). usageList() pulls the current
    // cache on mount; usageRefresh(accountId) forces a manual probe (explicit
    // user action); onUsageUpdate() subscribes to per-account pushes.
    usageList: () =>
      ipcRenderer.invoke(IPC.ACCOUNT_USAGE_LIST) as Promise<
        import('../main/account/AccountUsageService').AccountUsageEntry[]
      >,
    // Each WSL account home's sign-in and usage, as WSL panes reported them.
    wslStatus: () =>
      ipcRenderer.invoke(IPC.ACCOUNT_WSL_STATUS) as Promise<
        import('../main/account/wslAccountState').WslAccountStatus[]
      >,
    usageRefresh: (accountId: string) => ipcRenderer.send(IPC.ACCOUNT_USAGE_REFRESH, accountId),
    // Idle rises: every account's records with the copy-ready report, and a
    // change notice (the page lists again).
    idleRiseList: () =>
      ipcRenderer.invoke(IPC.IDLE_RISE_LIST) as Promise<import('../shared/idleRise').IdleRiseList>,
    onIdleRiseUpdate: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on(IPC.IDLE_RISE_UPDATE, listener);
      return () => { ipcRenderer.removeListener(IPC.IDLE_RISE_UPDATE, listener); };
    },
    onUsageUpdate: (
      callback: (entry: import('../main/account/AccountUsageService').AccountUsageEntry) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        entry: import('../main/account/AccountUsageService').AccountUsageEntry,
      ) => callback(entry);
      ipcRenderer.on(IPC.ACCOUNT_USAGE_UPDATE, listener);
      return () => { ipcRenderer.removeListener(IPC.ACCOUNT_USAGE_UPDATE, listener); };
    },
  },
  // Quota-driven account choice for Claude/Codex launches: per-vendor switch
  // and each registered account's last quota reading (no secrets).
  accountRotation: {
    get: () =>
      ipcRenderer.invoke(IPC.ACCOUNT_ROTATION_GET) as Promise<{
        settings: import('../main/account/AccountRotationService').RotationSettings;
        rows: import('../main/account/AccountRotationService').RotationAccountRow[];
      }>,
    set: (vendor: 'claude' | 'codex', on: boolean) =>
      ipcRenderer.invoke(IPC.ACCOUNT_ROTATION_SET, { vendor, on }) as Promise<{ ok: boolean }>,
  },
  // agy (Antigravity CLI) accounts: one machine-wide sign-in, swapped by main.
  // Snapshots carry emails, labels and quota fractions only — never a credential.
  agyAccounts: {
    list: () =>
      ipcRenderer.invoke(IPC.AGY_ACCOUNT_LIST) as Promise<
        import('../shared/agyAccounts').AgyAccountsSnapshot & {
          login: import('../main/account/AgyAccountService').AgyLoginState;
        }
      >,
    addCurrent: (label?: string) =>
      ipcRenderer.invoke(IPC.AGY_ACCOUNT_ADD_CURRENT, { label }) as Promise<import('../shared/agyAccounts').AgyAccount>,
    beginLogin: () =>
      ipcRenderer.invoke(IPC.AGY_ACCOUNT_LOGIN_BEGIN) as Promise<import('../main/account/AgyAccountService').AgyLoginState>,
    cancelLogin: () => ipcRenderer.invoke(IPC.AGY_ACCOUNT_LOGIN_CANCEL) as Promise<{ ok: boolean }>,
    activate: (id: string) => ipcRenderer.invoke(IPC.AGY_ACCOUNT_ACTIVATE, { id }) as Promise<{ ok: boolean }>,
    rename: (id: string, label: string) =>
      ipcRenderer.invoke(IPC.AGY_ACCOUNT_RENAME, { id, label }) as Promise<{ ok: boolean }>,
    remove: (id: string) => ipcRenderer.invoke(IPC.AGY_ACCOUNT_REMOVE, { id }) as Promise<{ ok: boolean }>,
    setAutoRotate: (on: boolean) =>
      ipcRenderer.invoke(IPC.AGY_ACCOUNT_SET_AUTO_ROTATE, { on }) as Promise<{ ok: boolean }>,
    onChanged: (callback: () => void) => {
      const listener = (): void => callback();
      ipcRenderer.on(IPC.AGY_ACCOUNT_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.AGY_ACCOUNT_CHANGED, listener); };
    },
  },
  // Scheduled runs. Invokes pass through to the daemon's automation.* RPCs and
  // never reject for a missing daemon (empty lists / `{ ok:false }`). onPush
  // carries daemon events + connect-time snapshots; onOpenRun is an OS toast
  // click asking to open a run's terminal (or the schedule, for a draft).
  automation: {
    list: () =>
      ipcRenderer.invoke(IPC.AUTOMATION_LIST) as Promise<{
        automations: import('../shared/automation').Automation[];
        available: boolean;
        /** Set on a transient failure: keep what is shown. */
        error?: string;
      }>,
    runs: (automationId?: string) =>
      ipcRenderer.invoke(IPC.AUTOMATION_RUNS, automationId) as Promise<{
        runs: import('../shared/automation').AutomationRun[];
      }>,
    snapshot: (runId: string) =>
      ipcRenderer.invoke(IPC.AUTOMATION_SNAPSHOT, runId) as Promise<{ text: string | null }>,
    create: (draft: import('../shared/automation').AutomationDraft, enabled?: boolean) =>
      ipcRenderer.invoke(IPC.AUTOMATION_CREATE, draft, enabled) as Promise<
        import('../shared/automation').AutomationMutationResult
      >,
    update: (id: string, draft: import('../shared/automation').AutomationDraft) =>
      ipcRenderer.invoke(IPC.AUTOMATION_UPDATE, id, draft) as Promise<
        import('../shared/automation').AutomationMutationResult
      >,
    remove: (id: string) =>
      ipcRenderer.invoke(IPC.AUTOMATION_REMOVE, id) as Promise<import('../shared/automation').AutomationOkResult>,
    setEnabled: (id: string, enabled: boolean) =>
      ipcRenderer.invoke(IPC.AUTOMATION_SET_ENABLED, id, enabled) as Promise<
        import('../shared/automation').AutomationMutationResult
      >,
    // browserIdentity: the operator's pick (main resolves and confirms it), null to remove one.
    grant: (
      id: string,
      mode: import('../shared/automation').AutomationPermissionMode,
      allowedTools?: string[],
      browserIdentity?: { workspaceId: string; paneId: string; paneLabel: string } | null,
    ) =>
      ipcRenderer.invoke(IPC.AUTOMATION_GRANT, id, mode, allowedTools, ...(browserIdentity === undefined ? [] : [browserIdentity])) as Promise<
        import('../shared/automation').AutomationMutationResult
      >,
    runNow: (id: string, kind: 'manual' | 'test', endSessionOf?: string) =>
      ipcRenderer.invoke(IPC.AUTOMATION_RUN_NOW, id, kind, ...(endSessionOf === undefined ? [] : [endSessionOf])) as Promise<import('../shared/automation').AutomationRunNowResult>,
    cancelRun: (runId: string) =>
      ipcRenderer.invoke(IPC.AUTOMATION_CANCEL_RUN, runId) as Promise<import('../shared/automation').AutomationOkResult>,
    /** Null when the daemon is not reachable or too old to have them. */
    settings: () =>
      ipcRenderer.invoke(IPC.AUTOMATION_SETTINGS) as Promise<import('../shared/automation').AutomationSettings | null>,
    setSettings: (settings: import('../shared/automation').AutomationSettings) =>
      ipcRenderer.invoke(IPC.AUTOMATION_SET_SETTINGS, settings) as Promise<import('../shared/automation').AutomationSettingsResult>,
    // The UI locale id only; main owns the toast words.
    setUiLocale: (locale: string) => ipcRenderer.send(IPC.AUTOMATION_TOAST_LABELS, locale),
    onPush: (callback: (push: import('../main/automation/AutomationBridge').AutomationPush) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        push: import('../main/automation/AutomationBridge').AutomationPush,
      ) => callback(push);
      ipcRenderer.on(IPC.AUTOMATION_PUSH, listener);
      return () => { ipcRenderer.removeListener(IPC.AUTOMATION_PUSH, listener); };
    },
    onOpenRun: (callback: (request: import('../main/automation/AutomationBridge').AutomationOpenRequest) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        request: import('../main/automation/AutomationBridge').AutomationOpenRequest,
      ) => callback(request);
      ipcRenderer.on(IPC.AUTOMATION_OPEN_RUN, listener);
      return () => { ipcRenderer.removeListener(IPC.AUTOMATION_OPEN_RUN, listener); };
    },
  },
  agentModels: {
    /** Models an agent CLI reports; `refresh` bypasses main's cache. */
    list: (agent: string, refresh = false) =>
      ipcRenderer.invoke(IPC.AGENT_MODELS_LIST, { agent, refresh }) as Promise<
        import('../shared/modelCatalog').ModelCatalogResult
      >,
    /** Fan-out only: trust the task folder agy is about to launch in. */
    trustAgyFolder: (folder: string) =>
      ipcRenderer.invoke(IPC.AGY_TRUST_FOLDER, folder) as Promise<
        import('../main/agents/agyTrust').AgyTrustResult
      >,
  },
  deck: {
    // Every workspace's pending decision (Fleet's tickets, the phone sidebar);
    // onChanged says one moved.
    moa: {
      decisions: () =>
        ipcRenderer.invoke(IPC.DECK_MOA_DECISIONS) as Promise<{ decisions: import('../shared/moa').MoaPendingDecision[] }>,
      onChanged: (callback: () => void) => {
        const listener = (): void => callback();
        ipcRenderer.on(IPC.DECK_MOA_CHANGED, listener);
        return () => { ipcRenderer.removeListener(IPC.DECK_MOA_CHANGED, listener); };
      },
    },
    // The pending decisions an earlier version raised that this startup
    // removed (no card answers them), taken once for a one-time notice.
    expiredDecisions: () =>
      ipcRenderer.invoke(IPC.DECK_EXPIRED_DECISIONS) as Promise<{
        decisions: import('../main/deck/deckDecisionStore').ExpiredDecision[];
      }>,
    // Claude Code hook bridge (in-app `wmux setup-hooks`). STATUS feeds the
    // install prompt (launch + off→assist/auto mode switch); INSTALL is the
    // explicit user-clicked install — never auto-run.
    hooksBridge: {
      status: () =>
        ipcRenderer.invoke(IPC.HOOKS_BRIDGE_STATUS) as Promise<
          import('../main/ipc/handlers/hooksBridge.handler').HooksBridgeStatus
        >,
      install: () =>
        ipcRenderer.invoke(IPC.HOOKS_BRIDGE_INSTALL) as Promise<
          import('../cli/commands/setupHooks').InstallOutcome
        >,
      // #2404 — Settings' Update: adds only what a newer build expects.
      update: () =>
        ipcRenderer.invoke(IPC.HOOKS_BRIDGE_UPDATE) as Promise<
          import('../cli/commands/setupHooks').UpdateOutcome
        >,
      // The same Update for one Claude account folder, named by account id.
      updateAccount: (accountId: string) =>
        ipcRenderer.invoke(IPC.HOOKS_BRIDGE_UPDATE_ACCOUNT, accountId) as Promise<
          import('../cli/commands/setupHooks').UpdateOutcome
        >,
      allowWorkerTools: () =>
        ipcRenderer.invoke(IPC.HOOKS_BRIDGE_ALLOW_WORKER_TOOLS) as Promise<
          import('../cli/commands/setupHooks').AllowWorkerToolsOutcome
        >,
      // Durable "Don't ask again". GET is consulted before the prompt shows;
      // SET is written only by that explicit click and cleared from Settings.
      // "Later" never reaches here — it is session-scoped renderer state.
      getPromptPreference: () =>
        ipcRenderer.invoke(IPC.HOOKS_BRIDGE_PROMPT_PREF_GET) as Promise<
          import('../main/hooks/hooksPromptPreference').HooksPromptPreference
        >,
      setPromptPreference: (suppressed: boolean) =>
        ipcRenderer.invoke(IPC.HOOKS_BRIDGE_PROMPT_PREF_SET, suppressed) as Promise<
          import('../main/hooks/hooksPromptPreference').HooksPromptPreference
        >,
    },
    // Per-account usage statusline (in-app `wmux setup-statusline`). Mirrors
    // hooksBridge — STATUS feeds the Settings/install prompt; INSTALL is the
    // explicit user-clicked install.
    statuslineBridge: {
      status: () =>
        ipcRenderer.invoke(IPC.STATUSLINE_BRIDGE_STATUS) as Promise<
          import('../main/ipc/handlers/statuslineBridge.handler').StatuslineBridgeStatus
        >,
      install: (opts?: { force?: boolean }) =>
        ipcRenderer.invoke(IPC.STATUSLINE_BRIDGE_INSTALL, opts) as Promise<
          import('../cli/commands/setupStatusline').StatuslineOutcome
        >,
    },
    // A fan-out worker of a brain-less owner ended its turn: a pointer for
    // the requester pane's one-line nudge (renderer/hooks/fanoutCallerNudge).
    onFanoutCaller: (
      callback: (ev: import('../main/deck/fanoutCallerNotify').FanoutCallerEvent) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        ev: import('../main/deck/fanoutCallerNotify').FanoutCallerEvent,
      ) => callback(ev);
      ipcRenderer.on(IPC.DECK_FANOUT_CALLER, listener);
      return () => { ipcRenderer.removeListener(IPC.DECK_FANOUT_CALLER, listener); };
    },
    // A PR event for a brain-less workspace: a pointer for the PR owner
    // pane's one-line nudge (same queue as the fan-out caller nudge).
    onPrOwner: (
      callback: (ev: import('../main/deck/prOwnerNotify').PrOwnerEvent) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        ev: import('../main/deck/prOwnerNotify').PrOwnerEvent,
      ) => callback(ev);
      ipcRenderer.on(IPC.DECK_PR_OWNER, listener);
      return () => { ipcRenderer.removeListener(IPC.DECK_PR_OWNER, listener); };
    },
    fanoutCallerSession: (ptyId: string) =>
      ipcRenderer.invoke(IPC.DECK_FANOUT_CALLER_SESSION, ptyId) as Promise<{ incarnationId: string } | null>,
    fanoutCallerSubmit: (payload: {
      ptyId: string;
      ownerWorkspaceId: string;
      incarnationId: string;
      text: string;
      /** The PRs the line names, with the url the owner was resolved by. */
      prs?: { number: number; url: string }[];
      /** The fan-out tasks the line is about (full ids). */
      tasks?: string[];
    }) =>
      ipcRenderer.invoke(IPC.DECK_FANOUT_CALLER_SUBMIT, payload) as Promise<
        import('../main/deck/fanoutCallerSubmit').FanoutCallerSubmitReply
      >,
  },
  // WorkspaceMirror push — fire-and-forget full snapshot of the workspace tree +
  // per-pane agent status. Keeps the main-process mirror warm so routing / hook
  // resolution is served locally instead of via a `workspace.list` round-trip
  // (see main/workspace/WorkspaceMirror.ts). Snapshot-only; never read by the UI.
  workspaceMirror: {
    push: (payload: import('../shared/workspaceMirror').WorkspaceMirrorPushPayload) =>
      ipcRenderer.send(IPC.WORKSPACE_MIRROR_PUSH, payload),
  },
  browser: {
    registerWebview: (surfaceId: string, webContentsId: number, workspaceId?: string) =>
      ipcRenderer.invoke('browser:register-webview', surfaceId, webContentsId, workspaceId),
    /** Save the inspector-picked element's on-screen box as a PNG; resolves to
     *  its path as `ptyId`'s shell sees it, or null when it could not be taken. */
    captureElement: (webContentsId: number, rect: unknown, ptyId?: string): Promise<string | null> =>
      ipcRenderer.invoke('browser:capture-element', webContentsId, rect, ptyId),
    // #517 lightweight mode signals
    setVisibility: (surfaceId: string, visible: boolean) =>
      ipcRenderer.invoke('browser:set-visibility', surfaceId, visible),
    setLightweight: (enabled: boolean) =>
      ipcRenderer.invoke('browser:set-lightweight', enabled),
    // #517 slice C — memory relief (discard long-invisible guests)
    setDiscard: (enabled: boolean) =>
      ipcRenderer.invoke('browser:set-discard', enabled),
    // Private tabs: wipe the shared in-memory session once the last one closes.
    clearPrivateSession: (): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('browser:clear-private-session'),
    // #517 backend choice — main owns the persisted value; renderer mirrors it
    getBackend: (): Promise<'builtin' | 'external' | 'chrome'> =>
      ipcRenderer.invoke('browser:get-backend'),
    // Synchronous boot read (#517) — the renderer store initializes from this
    // before first render to close the async-hydration race that could spawn a
    // webview in external mode. Blocking, but a one-time boot cost.
    getBackendSync: (): 'builtin' | 'external' | 'chrome' =>
      ipcRenderer.sendSync('browser:get-backend-sync'),
    setBackend: (backend: 'builtin' | 'external' | 'chrome') =>
      ipcRenderer.invoke('browser:set-backend', backend),
    // Settings → Browser → Allow private network addresses. Main owns it; the
    // set resolves to the value now in force and whether the file kept it.
    getAllowPrivateNetwork: (): Promise<AllowPrivateNetworkState> => ipcRenderer.invoke(BROWSER_PRIVATE_NETWORK_IPC.get),
    setAllowPrivateNetwork: (allow: boolean): Promise<AllowPrivateNetworkSetResult> =>
      ipcRenderer.invoke(BROWSER_PRIVATE_NETWORK_IPC.set, allow),
    // Phase 2.5 — chrome-backend profiles + workspace bindings.
    chromeProfiles: {
      list: (): Promise<{
        profiles: string[];
        bindings: Record<string, string>;
        paneBindings?: ChromePaneBindings;
        /** The last-used profile an unbound workspace may be offered. */
        lastUsed?: string;
      }> => ipcRenderer.invoke('browser:chrome-profiles:list'),
      create: (name: string): Promise<{ ok: boolean; error?: string }> =>
        ipcRenderer.invoke('browser:chrome-profiles:create', name),
      bind: (workspaceId: string, profileName: string | null): Promise<{ ok: boolean; error?: string }> =>
        ipcRenderer.invoke('browser:chrome-profiles:bind', { workspaceId, profileName }),
      // Per-pane binding (src/shared/chromePaneBinding.ts).
      bindPane: (
        paneId: string,
        workspaceId: string,
        profileName: string | null,
      ): Promise<{ ok: boolean; error?: string }> =>
        ipcRenderer.invoke(CHROME_PANE_IPC.bind, { paneId, workspaceId, profileName }),
      revealPane: (paneId: string, workspaceId: string): Promise<{ ok: boolean; error?: string }> =>
        ipcRenderer.invoke(CHROME_PANE_IPC.reveal, { paneId, workspaceId }),
      /** An unbound workspace's browser call used the shared default profile (once per workspace per run of the app). */
      onFallback: (callback: (info: { workspaceId: string; suggested?: string }) => void): (() => void) => {
        const listener = (_e: Electron.IpcRendererEvent, info: { workspaceId: string; suggested?: string }) => callback(info);
        ipcRenderer.on(IPC.CHROME_PROFILE_FALLBACK, listener);
        return () => {
          ipcRenderer.removeListener(IPC.CHROME_PROFILE_FALLBACK, listener);
        };
      },
    },
    // Protected browser panes (src/shared/browserPolicy.ts). Operator-only:
    // main accepts these from the main window's top frame alone.
    policy: {
      get: (workspaceId: string, paneId: string): Promise<BrowserPolicyReadResult> =>
        ipcRenderer.invoke(BROWSER_POLICY_IPC.get, { workspaceId, paneId }),
      set: (payload: BrowserPolicyWritePayload): Promise<BrowserPolicyWriteResult> =>
        ipcRenderer.invoke(BROWSER_POLICY_IPC.set, payload),
      // Revoke standing consent ("Always on this pane"); revocation only.
      grants: (payload: BrowserPolicyGrantsPayload): Promise<BrowserPolicyWriteResult> =>
        ipcRenderer.invoke(BROWSER_POLICY_IPC.grants, payload),
      // Hosts the pane's protected proxy refused recently (#2063); read only.
      blocked: (workspaceId: string, paneId: string): Promise<BrowserPolicyBlockedResult> =>
        ipcRenderer.invoke(BROWSER_POLICY_IPC.blocked, { workspaceId, paneId }),
    },
    onDiscarded: (callback: (surfaceId: string) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, surfaceId: string) => callback(surfaceId);
      ipcRenderer.on('browser:discarded', listener);
      return () => { ipcRenderer.removeListener('browser:discarded', listener); };
    },
    onWake: (callback: (surfaceId: string) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, surfaceId: string) => callback(surfaceId);
      ipcRenderer.on('browser:wake', listener);
      return () => { ipcRenderer.removeListener('browser:wake', listener); };
    },
    // "Agent is driving" marker + Stop / Take over (src/shared/browserAgentControl.ts).
    // Main owns the state; the renderer reads it and sends the user's intents.
    agentControl: {
      list: (): Promise<BrowserAgentControlState[]> => ipcRenderer.invoke(BROWSER_AGENT_CONTROL_IPC.list),
      intent: (
        surfaceId: string,
        intent: BrowserAgentControlIntent,
      ): Promise<{ ok: boolean; changed?: boolean; state?: BrowserAgentControlState; error?: string }> =>
        ipcRenderer.invoke(BROWSER_AGENT_CONTROL_IPC.intent, { surfaceId, intent }),
      onChanged: (callback: (state: BrowserAgentControlState) => void) => {
        const listener = (_e: Electron.IpcRendererEvent, state: BrowserAgentControlState) => callback(state);
        ipcRenderer.on(BROWSER_AGENT_CONTROL_IPC.changed, listener);
        return () => { ipcRenderer.removeListener(BROWSER_AGENT_CONTROL_IPC.changed, listener); };
      },
      personActs: (surfaceId: string): Promise<unknown> => ipcRenderer.invoke(BROWSER_AGENT_CONTROL_IPC.personActs, surfaceId),
      /** `surfaceId` null: a tab main does not know yet, by its page's id. */
      onDownloadStopped: (callback: (surfaceId: string | null, name: string, webContentsId: number) => void) => {
        const listener = (_e: Electron.IpcRendererEvent, surfaceId: string | null, name: string, webContentsId: number) => callback(surfaceId, name, webContentsId);
        ipcRenderer.on(BROWSER_AGENT_CONTROL_IPC.downloadStopped, listener);
        return () => { ipcRenderer.removeListener(BROWSER_AGENT_CONTROL_IPC.downloadStopped, listener); };
      },
      // Live Chrome: the user's own tabs lent to a workspace, and Return to me.
      lentTabs: (workspaceId: string): Promise<{ ok: boolean; tabs?: LentLiveTab[]; error?: string }> =>
        ipcRenderer.invoke(BROWSER_AGENT_CONTROL_IPC.lentTabs, { workspaceId }),
      returnTab: (workspaceId: string, surfaceId: string): Promise<{ ok: boolean; returned?: boolean; error?: string }> =>
        ipcRenderer.invoke(BROWSER_AGENT_CONTROL_IPC.returnTab, { workspaceId, surfaceId }),
    },
  },
  fs: {
    readDir: (dirPath: string) => ipcRenderer.invoke(IPC.FS_READ_DIR, dirPath),
    readFile: (filePath: string) => ipcRenderer.invoke(IPC.FS_READ_FILE, filePath) as Promise<string | null>,
    writeFile: (filePath: string, content: string) => ipcRenderer.invoke(IPC.FS_WRITE_FILE, filePath, content) as Promise<boolean>,
    watch: (dirPath: string) => ipcRenderer.invoke(IPC.FS_WATCH, dirPath),
    unwatch: (dirPath: string) => ipcRenderer.invoke(IPC.FS_UNWATCH, dirPath),
    onChanged: (callback: (dirPath: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, dirPath: string) => callback(dirPath);
      ipcRenderer.on(IPC.FS_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.FS_CHANGED, listener); };
    },
  },
  // File preview (#2150): bytes are served by wmux-preview://<token>/…
  preview: {
    open: (filePath: string) => ipcRenderer.invoke(IPC.PREVIEW_OPEN, filePath) as Promise<PreviewOpenResult>,
    close: (token: string) => ipcRenderer.invoke(IPC.PREVIEW_CLOSE, token) as Promise<void>,
    onChanged: (callback: (event: PreviewChangedEvent) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: PreviewChangedEvent) => callback(payload);
      ipcRenderer.on(IPC.PREVIEW_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.PREVIEW_CHANGED, listener); };
    },
    // HTML preview: the page is offline until its tab allows the network.
    setNetwork: (token: string, allowed: boolean) => ipcRenderer.invoke(IPC.PREVIEW_SET_NETWORK, token, allowed) as Promise<boolean>,
    onLink: (callback: (event: PreviewLinkEvent) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: PreviewLinkEvent) => callback(payload);
      ipcRenderer.on(IPC.PREVIEW_LINK, listener);
      return () => { ipcRenderer.removeListener(IPC.PREVIEW_LINK, listener); };
    },
  },
  git: {
    status: (cwd: string) => ipcRenderer.invoke(IPC.GIT_STATUS, cwd) as Promise<string>,
  },
  // J2 — diff 리뷰·hunk 채택. worktreePath는 태스크 워크트리, targetHeadOid는
  // 태스크가 분기한 시점의 타겟 HEAD(드리프트 게이트 재료).
  // Deck Git 탭 PR 섹션 — gh CLI 기반 PR 목록·코멘트(렌더러 전용).
  github: {
    // force=true는 수동 새로고침 — main의 30s TTL 캐시를 건너뛴다.
    prList: (repoPath: string, force?: boolean) =>
      ipcRenderer.invoke(IPC.GITHUB_PR_LIST, repoPath, force ?? false) as Promise<
        import('../main/ipc/handlers/github.handler').GithubPrListResult
      >,
    prDetail: (repoPath: string, number: number, updatedAt: string) =>
      ipcRenderer.invoke(IPC.GITHUB_PR_DETAIL, repoPath, number, updatedAt) as Promise<
        import('../main/ipc/handlers/github.handler').GithubPrDetailResult
      >,
    // host/owner/repo of origin (lowercased), or null — groups clones of one repo.
    repoKey: (repoPath: string) =>
      ipcRenderer.invoke(IPC.GITHUB_REPO_KEY, repoPath) as Promise<{ key: string | null }>,
    // Open issues (filtered) and one issue's detail; force skips the 30s TTL.
    issueList: (repoPath: string, filter: import('../shared/issueSurface').IssueFilter, force?: boolean) =>
      ipcRenderer.invoke(IPC.GITHUB_ISSUE_LIST, repoPath, filter, force ?? false) as Promise<
        import('../shared/issueSurface').IssueListResult
      >,
    issueDetail: (repoPath: string, number: number, updatedAt: string) =>
      ipcRenderer.invoke(IPC.GITHUB_ISSUE_DETAIL, repoPath, number, updatedAt) as Promise<
        import('../shared/issueSurface').IssueDetailResult
      >,
    // The signed-in gh login (lowercased) and the viewer's role on the repo
    // with the login it was read under; null when unknown. force re-reads both.
    viewerLogin: (repoPath: string, force?: boolean) =>
      ipcRenderer.invoke(IPC.GITHUB_VIEWER_LOGIN, repoPath, force === true) as Promise<{ login: string | null }>,
    repoPermission: (repoPath: string, force?: boolean) =>
      ipcRenderer.invoke(IPC.GITHUB_REPO_PERMISSION, repoPath, force === true) as Promise<{
        permission: import('../shared/issueSurface').RepoPermission | null;
        login: string | null;
      }>,
    // PR review and CI: reads, and writes tied to the head the person saw
    // (main re-reads it right before writing and refuses if it moved).
    prChecks: (repoPath: string, prUrl: string, force?: boolean) =>
      ipcRenderer.invoke(IPC.PR_REVIEW_CHECKS, repoPath, prUrl, force === true) as Promise<
        import('../shared/prReview').PrReviewRead<import('../shared/prReview').PrChecksState>
      >,
    prFiles: (repoPath: string, prUrl: string, headRefOid: string) =>
      ipcRenderer.invoke(IPC.PR_REVIEW_FILES, repoPath, prUrl, headRefOid) as Promise<
        import('../shared/prReview').PrReviewRead<import('../shared/prReview').PrFilesState>
      >,
    prThreads: (repoPath: string, prUrl: string, headRefOid: string, force?: boolean) =>
      ipcRenderer.invoke(IPC.PR_REVIEW_THREADS, repoPath, prUrl, headRefOid, force === true) as Promise<
        import('../shared/prReview').PrReviewRead<import('../shared/prReview').PrThreadsState>
      >,
    prComment: (repoPath: string, prUrl: string, req: import('../shared/prReview').PrCommentRequest) =>
      ipcRenderer.invoke(IPC.PR_REVIEW_COMMENT, repoPath, prUrl, req) as Promise<import('../shared/prReview').PrWriteResult>,
    prReply: (repoPath: string, prUrl: string, commentId: number, body: string) =>
      ipcRenderer.invoke(IPC.PR_REVIEW_REPLY, repoPath, prUrl, commentId, body) as Promise<import('../shared/prReview').PrWriteResult>,
    prSubmitReview: (repoPath: string, prUrl: string, req: import('../shared/prReview').PrSubmitReviewRequest) =>
      ipcRenderer.invoke(IPC.PR_REVIEW_SUBMIT, repoPath, prUrl, req) as Promise<import('../shared/prReview').PrWriteResult>,
    prMerge: (repoPath: string, prUrl: string, req: import('../shared/prReview').PrMergeRequest) =>
      ipcRenderer.invoke(IPC.PR_REVIEW_MERGE, repoPath, prUrl, req) as Promise<import('../shared/prReview').PrWriteResult>,
    prRunLog: (repoPath: string, prUrl: string, runId: string) =>
      ipcRenderer.invoke(IPC.PR_REVIEW_RUN_LOG, repoPath, prUrl, runId) as Promise<
        import('../shared/prReview').PrReviewRead<import('../shared/prReview').PrRunLog>
      >,
    prRerunFailed: (repoPath: string, prUrl: string, runId: string) =>
      ipcRenderer.invoke(IPC.PR_REVIEW_RERUN, repoPath, prUrl, runId) as Promise<import('../shared/prReview').PrWriteResult>,
    // Ship button: the current branch's status and its writes (each re-checked in main).
    // byItself: the page reads again although nobody opened or pressed anything.
    shipStatus: (repoPath: string, ask?: boolean, byItself?: boolean) =>
      ipcRenderer.invoke(IPC.GIT_SHIP_STATUS, repoPath, ask, byItself) as Promise<import('../main/git/shipActions').ShipStatusResult>,
    // Settings: automatic pre-commit secret check (off also uninstalls it, restoring the user's hook).
    secretHookGet: () => ipcRenderer.invoke(IPC.GIT_SECRET_HOOK_GET) as Promise<{ autoInstall: boolean }>,
    secretHookSet: (on: boolean) =>
      ipcRenderer.invoke(IPC.GIT_SECRET_HOOK_SET, on) as Promise<{ autoInstall: boolean; failed: string[] }>,
    // Settings: withhold credential-named env vars from agent panes (default on).
    credentialEnvGet: () => ipcRenderer.invoke(IPC.CREDENTIAL_ENV_GET) as Promise<{ withholdFromAgents: boolean }>,
    credentialEnvSet: (on: boolean) =>
      ipcRenderer.invoke(IPC.CREDENTIAL_ENV_SET, on) as Promise<{ withholdFromAgents: boolean }>,
    // Each write names the branch + HEAD it was asked for; main refuses if either moved.
    shipCommit: (repoPath: string, message: string, expect: import('../main/git/shipActions').ShipExpect, opts?: import('../main/git/shipActions').ShipCommitOptions) =>
      ipcRenderer.invoke(IPC.GIT_SHIP_COMMIT, repoPath, message, expect, opts) as Promise<import('../main/git/shipActions').ShipActionResult>,
    shipPush: (repoPath: string, expect: import('../main/git/shipActions').ShipExpect) =>
      ipcRenderer.invoke(IPC.GIT_SHIP_PUSH, repoPath, expect) as Promise<import('../main/git/shipActions').ShipActionResult>,
    shipCreatePr: (repoPath: string, title: string, expect: import('../main/git/shipActions').ShipExpect) =>
      ipcRenderer.invoke(IPC.GIT_SHIP_CREATE_PR, repoPath, title, expect) as Promise<import('../main/git/shipActions').ShipActionResult>,
    // Hand an issue / PR to an agent pane (gated, typing-held delivery) or to a new worktree.
    handoffSend: (req: import('../shared/gitHandoff').HandoffSendRequest) =>
      ipcRenderer.invoke(IPC.GIT_HANDOFF_SEND, req) as Promise<import('../shared/gitHandoff').HandoffSendResult>,
    handoffStartWorktree: (req: import('../shared/gitHandoff').HandoffStartRequest) =>
      ipcRenderer.invoke(IPC.GIT_HANDOFF_START_WORKTREE, req) as Promise<import('../shared/gitHandoff').HandoffStartResult>,
    // One-step connect: main runs gh auth login --web; events carry the device code and the outcome.
    loginStart: () => ipcRenderer.invoke(IPC.GH_LOGIN_START) as Promise<import('../shared/ghDeviceLogin').GhLoginStartResult>,
    loginCancel: () => ipcRenderer.invoke(IPC.GH_LOGIN_CANCEL) as Promise<void>,
    onLoginEvent: (callback: (event: import('../shared/ghDeviceLogin').GhLoginEvent) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, event: import('../shared/ghDeviceLogin').GhLoginEvent) => callback(event);
      ipcRenderer.on(IPC.GH_LOGIN_EVENT, listener);
      return () => { ipcRenderer.removeListener(IPC.GH_LOGIN_EVENT, listener); };
    },
  },
  // "Star on GitHub" (sidebar foot row, Settings › About). checkStarred asks
  // gh only when it is signed in; star uses gh or opens the repository page.
  starPrompt: {
    checkStarred: () => ipcRenderer.invoke(IPC.STAR_PROMPT_CHECK_STARRED) as Promise<import('../shared/starPrompt').StarredCheck>,
    star: () => ipcRenderer.invoke(IPC.STAR_PROMPT_STAR) as Promise<import('../shared/starPrompt').StarActionResult>,
    drainSessions: () => ipcRenderer.invoke(IPC.STAR_PROMPT_DRAIN_SESSIONS) as Promise<number>,
    onAgentSession: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on(IPC.STAR_PROMPT_AGENT_SESSION, listener);
      return () => { ipcRenderer.removeListener(IPC.STAR_PROMPT_AGENT_SESSION, listener); };
    },
  },
  // Agent factory rooms (main/ipc/handlers/room.handler.ts): the owner's
  // reads, posts and answers; onEvent carries every card main writes.
  rooms: {
    status: () => ipcRenderer.invoke(IPC.ROOM_STATUS) as Promise<import('../main/ipc/handlers/room.handler').RoomStatus | import('../main/ipc/handlers/room.handler').RoomRefusal>,
    read: (params: import('../shared/room').RoomReadParams & { workspaceId: string }) =>
      ipcRenderer.invoke(IPC.ROOM_READ, params) as Promise<import('../shared/room').RoomReadResult | import('../main/ipc/handlers/room.handler').RoomRefusal>,
    threads: (workspaceId: string) =>
      ipcRenderer.invoke(IPC.ROOM_THREADS, { workspaceId }) as Promise<{ ok: true; workspaceId: string; threads: import('../shared/room').ThreadSummary[] } | import('../main/ipc/handlers/room.handler').RoomRefusal>,
    /** The Bots list's search: conversations whose messages match, with a snippet each. */
    searchConversations: (query: string) =>
      ipcRenderer.invoke(IPC.ROOM_SEARCH_CONVERSATIONS, { query }) as Promise<import('../main/ipc/handlers/room.handler').ConversationSearchResult>,
    /** The message a link names (shared/messageLink.ts), with those around it. */
    message: (workspaceId: string, cardId: string) =>
      ipcRenderer.invoke(IPC.ROOM_MESSAGE, { workspaceId, cardId }) as Promise<import('../main/ipc/handlers/room.handler').LinkedMessageResult>,
    // `attachmentPaths`: photos the owner picked, pasted or dropped (main
    // copies them into the room's store before it posts).
    post: (params: { workspaceId: string; threadId?: import('../shared/room').ThreadId; title: string; body?: string; mentions?: string[]; to?: import('../shared/bot').BotRole; replyTo?: string; learn?: true; clientPostId?: string; attachmentPaths?: string[] }) =>
      ipcRenderer.invoke(IPC.ROOM_POST, { ...params, kind: 'human' }) as Promise<import('../main/ipc/handlers/room.handler').RoomPostResponse | import('../main/ipc/handlers/room.handler').RoomPhotoRefusal>,
    /** A photo of an owner card, as a data URL. */
    attachment: (params: { workspaceId: string; attachmentId: string }) =>
      ipcRenderer.invoke(IPC.ROOM_ATTACHMENT, params) as Promise<{ ok: true; dataUrl: string; width?: number; height?: number } | { ok: false }>,
    /** A file a bot attached to its card: text, or a data URL. */
    fileRead: (params: import('../shared/roomFiles').RoomFileReadParams) =>
      ipcRenderer.invoke(IPC.ROOM_FILE_READ, params) as Promise<import('../shared/roomFiles').RoomFileReadResult>,
    /** Save a copy of a bot's file where the owner picks. */
    fileSave: (params: import('../shared/roomFiles').RoomFileSaveParams) =>
      ipcRenderer.invoke(IPC.ROOM_FILE_SAVE, params) as Promise<import('../shared/roomFiles').RoomFileSaveResult>,
    /** The composer's photo picker: absolute paths, empty when cancelled. */
    pickAttachments: () => ipcRenderer.invoke(IPC.ROOM_PICK_ATTACHMENTS) as Promise<string[] | { ok: false }>,
    resolve: (params: import('../shared/room').RoomResolveParams) =>
      ipcRenderer.invoke(IPC.ROOM_RESOLVE, params) as Promise<{ ok: true; card: import('../shared/room').RoomCard } | import('../main/ipc/handlers/room.handler').RoomRefusal>,
    decision: (workspaceId: string, cardId: string) =>
      ipcRenderer.invoke(IPC.ROOM_DECISION, { workspaceId, cardId }) as Promise<{ decision: import('../main/deck/deckDecisionStore').WorkspaceDecision | null } | import('../main/ipc/handlers/room.handler').RoomRefusal>,
    actors: () =>
      ipcRenderer.invoke(IPC.ROOM_ACTORS) as Promise<{ actors: Record<string, import('../main/ipc/handlers/room.handler').RoomActor> } | import('../main/ipc/handlers/room.handler').RoomRefusal>,
    onEvent: (callback: (payload: import('../main/factory/roomWriter').RoomEventPayload) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, payload: import('../main/factory/roomWriter').RoomEventPayload) => callback(payload);
      ipcRenderer.on(ROOM_EVENT, listener);
      return () => { ipcRenderer.removeListener(ROOM_EVENT, listener); };
    },
  },
  // Agent factory bots and settings (the room dock's chips, the HQ strip and
  // Settings › Factory; shapes in renderer/components/Room/factoryPorts.ts).
  // Bot actions go through the pipe router as the operator (bot.* handlers
  // are the gate); a refusal comes back as {ok:false, message}.
  factory: {
    listBots: (req?: { workspaceId?: string }) =>
      ipcRenderer.invoke(IPC.FACTORY_BOT_LIST, req ?? {}) as Promise<{ bots: import('../main/ipc/handlers/factory.handler').FactoryBotRow[] }>,
    onBotEvent: (callback: (event?: import('../shared/bot').BotEventPayload) => void) => {
      const notify = (event?: BotEvent) => callback(event);
      if (botEventSubscribers.size === 0) ipcRenderer.on(BOT_EVENT, onBotEventPush);
      botEventSubscribers.add(notify);
      return () => {
        if (!botEventSubscribers.delete(notify)) return;
        if (botEventSubscribers.size === 0) ipcRenderer.removeListener(BOT_EVENT, onBotEventPush);
      };
    },
    // `parkedAt`: resume only the park made then. `wakeId`: interrupt only that turn, or add to it.
    botAction: (action: 'wake' | 'park' | 'resume' | 'interrupt' | 'addNow', botId: string, parkedAt?: number, wakeId?: string) =>
      factoryBotCall(`bot.${action}`, { botId, ...(parkedAt !== undefined ? { parkedAt } : {}), ...(wakeId !== undefined ? { wakeId } : {}) }),
    updateBot: (botId: string, patch: Record<string, unknown>) =>
      factoryBotCall('bot.update', { botId, patch }),
    // Remove a bot: its work is stopped, its routines go, its history stays
    // (`hue`: its colour slot, kept for the cards it wrote).
    removeBot: (botId: string, hue?: number) =>
      factoryBotCall('bot.remove', { botId, ...(hue !== undefined ? { hue } : {}) }),
    readWorkflows: (req: import('../shared/botWorkflow').OwnerWorkflowRequest) =>
      ipcRenderer.invoke(WORKFLOW_OWNER_IPC.read, req) as Promise<import('../shared/botWorkflow').OwnerWorkflowReadResult>,
    cancelWorkflow: (req: import('../shared/botWorkflow').OwnerWorkflowCancelRequest) =>
      ipcRenderer.invoke(WORKFLOW_OWNER_IPC.cancel, req) as Promise<import('../shared/botWorkflow').OwnerWorkflowCancelResult>,
    createBot: (req: import('../shared/botCreate').FactoryBotCreateRequest) =>
      ipcRenderer.invoke(IPC.FACTORY_BOT_CREATE, req) as Promise<import('../shared/botCreate').FactoryBotCreateResult>,
    createBotTeam: (req: import('../shared/botCreate').FactoryBotCreateTeamRequest) =>
      ipcRenderer.invoke(IPC.FACTORY_BOT_CREATE_TEAM, req) as Promise<import('../shared/botCreate').FactoryBotCreateTeamResult>,
    // A bot as a file (shared/botPackage.ts).
    botExportPreview: (botId: string) =>
      ipcRenderer.invoke(IPC.FACTORY_BOT_EXPORT_PREVIEW, { botId }) as Promise<import('../shared/botPackage').BotExportPreviewResult>,
    exportBot: (botId: string) =>
      ipcRenderer.invoke(IPC.FACTORY_BOT_EXPORT, { botId }) as Promise<import('../shared/botPackage').BotExportResult>,
    pickBotFile: () =>
      ipcRenderer.invoke(IPC.FACTORY_BOT_IMPORT_PICK) as Promise<import('../shared/botPackage').BotImportPickResult>,
    importBot: (req: import('../shared/botPackage').BotImportRequest) =>
      ipcRenderer.invoke(IPC.FACTORY_BOT_IMPORT, req) as Promise<import('../shared/botPackage').BotImportResult>,
    // A bot's look around (shared/botLookAround.ts).
    lookView: (botId: string) =>
      ipcRenderer.invoke(IPC.FACTORY_LOOK_VIEW, { botId }) as Promise<import('../shared/botLookAround').LookViewResult>,
    lookSet: (botId: string, settings: import('../shared/botLookAround').LookSettings) =>
      ipcRenderer.invoke(IPC.FACTORY_LOOK_SET, { botId, settings }) as Promise<import('../shared/botLookAround').LookSettingsResult>,
    lookNow: (botId: string) =>
      ipcRenderer.invoke(IPC.FACTORY_LOOK_NOW, { botId }) as Promise<import('../shared/botLookAround').LookActionResult>,
    lookDismiss: (botId: string, suggestionId: string) =>
      ipcRenderer.invoke(IPC.FACTORY_LOOK_DISMISS, { botId, suggestionId }) as Promise<import('../shared/botLookAround').LookActionResult>,
    lookStart: (botId: string, suggestionId: string) =>
      ipcRenderer.invoke(IPC.FACTORY_LOOK_START, { botId, suggestionId }) as Promise<import('../shared/botLookAround').LookStartResult>,
    lookClearDraft: (botId: string, sent: boolean) =>
      ipcRenderer.invoke(IPC.FACTORY_LOOK_CLEAR_DRAFT, { botId, sent }) as Promise<import('../shared/botLookAround').LookActionResult>,
    // The owner's inbox (shared/inbox.ts).
    inboxList: () =>
      ipcRenderer.invoke(IPC.INBOX_LIST) as Promise<import('../shared/inbox').InboxListResult>,
    inboxMark: (patches: import('../shared/inbox').InboxMarkPatch[]) =>
      ipcRenderer.invoke(IPC.INBOX_MARK, { patches }) as Promise<import('../shared/inbox').InboxMarkResult>,
    // The Inbox's Catch up view (shared/inboxCatchUp.ts).
    catchUpList: () =>
      ipcRenderer.invoke(IPC.CATCHUP_LIST) as Promise<import('../shared/inboxCatchUp').CatchUpListResult>,
    catchUpMarkSeen: (seen: import('../shared/inboxCatchUp').CatchUpSeen) =>
      ipcRenderer.invoke(IPC.CATCHUP_MARK_SEEN, seen) as Promise<import('../shared/inboxCatchUp').CatchUpMarkResult>,
    listImportApps: () =>
      ipcRenderer.invoke(IPC.FACTORY_BOT_IMPORT_APPS_LIST) as Promise<import('../shared/botImportApps').BotImportAppsListResult>,
    pickImportApp: (req: import('../shared/botImportApps').BotImportAppsPickRequest) =>
      ipcRenderer.invoke(IPC.FACTORY_BOT_IMPORT_APPS_PICK, req) as Promise<import('../shared/botPackage').BotImportPickResult>,
    // A bot's work items (shared/botWorkItem.ts): the owner reads, moves and
    // comments on them; snooze is an inbox mark (inboxMark).
    workItemsList: (req: import('../shared/botWorkItem').OwnerWorkItemsRequest) =>
      ipcRenderer.invoke(WORK_ITEM_OWNER_IPC.list, req) as Promise<import('../shared/botWorkItem').OwnerWorkItemsResult>,
    workItemsStatus: (req: import('../shared/botWorkItem').OwnerWorkItemStatusRequest) =>
      ipcRenderer.invoke(WORK_ITEM_OWNER_IPC.status, req) as Promise<import('../shared/botWorkItem').OwnerWorkItemsResult>,
    workItemsComment: (req: import('../shared/botWorkItem').OwnerWorkItemCommentRequest) =>
      ipcRenderer.invoke(WORK_ITEM_OWNER_IPC.comment, req) as Promise<import('../shared/botWorkItem').OwnerWorkItemsResult>,
    pickBotAvatar: () =>
      ipcRenderer.invoke(IPC.FACTORY_BOT_PICK_AVATAR) as Promise<import('../shared/botCreate').FactoryBotAvatarPickResult>,
    setBotAvatar: (botId: string, avatar: string | null) =>
      ipcRenderer.invoke(IPC.FACTORY_BOT_SET_AVATAR, { botId, avatar }) as Promise<import('../shared/botCreate').FactoryBotAvatarSetResult>,
    suggestBotRepo: (workspaceId: string) =>
      ipcRenderer.invoke(IPC.FACTORY_BOT_SUGGEST_REPO, { workspaceId }) as Promise<import('../shared/botCreate').FactoryBotRepoSuggestion>,
    checkBotRepo: (folder: string) =>
      ipcRenderer.invoke(IPC.FACTORY_BOT_CHECK_REPO, { folder }) as Promise<import('../shared/botCreate').FactoryBotRepoSuggestion>,
    clearRemovedBot: (botId: string) =>
      ipcRenderer.invoke(IPC.FACTORY_BOT_CLEAR_REMOVED, { botId }) as Promise<import('../shared/botCreate').FactoryBotClearRemovedResult>,
    getSettings: () => ipcRenderer.invoke(IPC.FACTORY_SETTINGS_GET) as Promise<import('../shared/factorySettings').FactorySettings>,
    setSettings: (patch: Partial<import('../shared/factorySettings').FactorySettings>) =>
      ipcRenderer.invoke(IPC.FACTORY_SETTINGS_SET, patch) as Promise<import('../shared/factorySettings').FactorySettings | null>,
    // How bots sign in to Claude (Settings › Bots): the saved API key's
    // status (set, last four characters), never the key; the key goes out
    // once, in setKey.
    claudeAuth: {
      status: () => ipcRenderer.invoke(IPC.FACTORY_CLAUDE_AUTH_STATUS) as Promise<import('../main/factory/claudeApiKey').ClaudeApiKeyStatus | null>,
      setKey: (key: string) =>
        ipcRenderer.invoke(IPC.FACTORY_CLAUDE_KEY_SET, { key }) as Promise<{ ok: true; status: import('../main/factory/claudeApiKey').ClaudeApiKeyStatus; checked: import('../main/factory/claudeApiKey').ClaudeApiKeyCheck } | { ok: false; code: string; status?: number; message: string }>,
      removeKey: () => ipcRenderer.invoke(IPC.FACTORY_CLAUDE_KEY_REMOVE) as Promise<{ ok: boolean; status?: import('../main/factory/claudeApiKey').ClaudeApiKeyStatus }>,
      check: () => ipcRenderer.invoke(IPC.FACTORY_CLAUDE_KEY_CHECK) as Promise<import('../main/factory/claudeApiKey').ClaudeApiKeyCheck | { ok: false; code: string; message: string }>,
    },
    // The owner's stop of running bot work: every bot, or one bot.
    stopAll: () => ipcRenderer.invoke(IPC.FACTORY_STOP_ALL) as Promise<import('../main/factory/factoryStop').FactoryStopResult>,
    stopBot: (botId: string) =>
      ipcRenderer.invoke(IPC.FACTORY_STOP_BOT, { botId }) as Promise<import('../main/factory/factoryStop').FactoryStopResult>,
    // The owner's New conversation for a bot: its next wake starts clean.
    newConversation: (botId: string) =>
      ipcRenderer.invoke(IPC.FACTORY_BOT_NEW_CONVERSATION, { botId }) as Promise<{ ok: boolean; code?: string; message?: string }>,
    // The owner's message again in a new conversation, from its card.
    rerun: (card: { workspaceId: string; cardId: string }) =>
      ipcRenderer.invoke(IPC.FACTORY_BOT_RERUN, card) as Promise<{ ok: true } | { ok: false; code: string; message: string }>,
    // The owner's stop of one bot task's worker (its task cancelled).
    stopTask: (taskId: string) =>
      ipcRenderer.invoke(IPC.FACTORY_STOP_TASK, { taskId }) as Promise<import('../main/factory/factoryStop').FactoryStopResult>,
    // The owner resumes the stopped worker of an ended bot task.
    resumeWorker: (taskId: string) =>
      ipcRenderer.invoke(IPC.FACTORY_WORKER_RESUME, { taskId }) as Promise<import('../main/factory/workerReclaim').WorkerResumeResult>,
    // The owner applies a bot task's changes to the bot's repository folder, unstaged.
    applyTask: (taskId: string) =>
      ipcRenderer.invoke(IPC.FACTORY_TASK_APPLY, { taskId }) as Promise<import('../shared/botTask').FactoryTaskApplyResult>,
    // Can the default bot engine (Claude) run here? Checked without a model turn.
    factoryEngineReadiness: () =>
      ipcRenderer.invoke(IPC.FACTORY_ENGINE_READINESS) as Promise<import('../shared/factoryEngine').FactoryEngineReadiness>,
    // Start the Claude sign-in (`claude auth login` in a terminal tab of the
    // active workspace); rejects when no tab could be opened. Poll
    // factoryEngineReadiness to see it land.
    factoryEngineLogin: (req?: { botId: string }) => ipcRenderer.invoke(IPC.FACTORY_ENGINE_LOGIN, req) as Promise<void>,
    // Can the Hermes bot engine run here? Checked without a model turn.
    // `fresh`: never the answer main cached for the polling (an owner's Check again).
    factoryHermesReadiness: (opts?: { fresh?: boolean }) =>
      ipcRenderer.invoke(IPC.FACTORY_HERMES_READINESS, opts) as Promise<import('../shared/hermesEngine').HermesReadiness>,
    // Start Hermes's own model setup for wmux's Hermes home in a terminal tab
    // of the active workspace; rejects when no tab could be opened. Poll
    // factoryHermesReadiness to see it land.
    factoryHermesSetup: () => ipcRenderer.invoke(IPC.FACTORY_HERMES_SETUP) as Promise<void>,
    // The owner picks a bot's engine: Claude (SDK), wmux's Hermes, or My
    // Hermes (the owner's own Hermes profile; main asks in its own confirm).
    setBotEngine: (botId: string, engine: 'claude-sdk' | 'hermes' | 'my-hermes', hermesProfile?: string) =>
      ipcRenderer.invoke(IPC.FACTORY_BOT_SET_ENGINE, { botId, engine, ...(hermesProfile !== undefined ? { hermesProfile } : {}) }) as Promise<{ ok: boolean; code?: string; message?: string }>,
    // The owner's own Hermes profiles, and with `profile` whether it could
    // serve a bot (read-only). `fresh`: not main's cached answer.
    factoryMyHermes: (req?: { profile?: string; fresh?: boolean }) =>
      ipcRenderer.invoke(IPC.FACTORY_MY_HERMES, req) as Promise<import('../shared/hermesEngine').MyHermesStatus>,
    // The engines a bot's workers may run on, and which are installed here.
    workerAgents: () =>
      ipcRenderer.invoke(IPC.FACTORY_WORKER_AGENTS) as Promise<import('../shared/botWorkerAgent').BotWorkerAgentOption[]>,
    taskFolderUsage: () =>
      ipcRenderer.invoke(IPC.FACTORY_TASK_FOLDERS_USAGE) as Promise<import('../shared/botTask').FactoryTaskFolderUsage | null>,
    cleanTaskFolders: () =>
      ipcRenderer.invoke(IPC.FACTORY_TASK_FOLDERS_CLEAN) as Promise<import('../shared/botTask').FactoryTaskFolderCleanResult>,
    // Every bot's routines, read-only (routine.list as the operator). Rejects
    // when they could not be read: that is not an empty list.
    listRoutines: async (): Promise<import('../shared/botRoutine').BotRoutine[]> => {
      const resp = (await ipcRenderer.invoke(IPC.RPC_INVOKE, 'routine.list', {})) as { ok?: unknown; result?: { ok?: unknown; routines?: unknown } } | null;
      if (resp?.ok !== true || resp.result?.ok !== true || !Array.isArray(resp.result.routines)) throw new Error('the routines could not be read');
      return resp.result.routines as import('../shared/botRoutine').BotRoutine[];
    },
    // Routines kept and not run here: how many a newer wmux made, and whether
    // the file of the monthly ones could not be read.
    keptRoutines: async (): Promise<{ newer: number; unread: boolean }> => {
      const resp = (await ipcRenderer.invoke(IPC.RPC_INVOKE, 'routine.list', {})) as { result?: { newer?: unknown; unread?: unknown } } | null;
      return { newer: typeof resp?.result?.newer === 'number' ? resp.result.newer : 0, unread: resp?.result?.unread === true };
    },
    // The owner's controls for one routine of a bot (routine.ownerPause /
    // ownerRun / ownerRemove as the operator): the result, or why not.
    routineOwner: async (
      action: 'pause' | 'resume' | 'run' | 'remove' | 'drop-app',
      botId: string,
      routineId: string,
      /** Run only: the "Couldn't start" card it was asked from (resolved once it runs). */
      card?: { workspaceId: string; cardId: string },
      /** drop-app only: the app the routine reads no more. */
      app?: string,
    ): Promise<{ ok: true } | { ok: false; code: string; message: string }> => {
      const resp = (await (action === 'run'
        ? ipcRenderer.invoke(IPC.RPC_INVOKE, 'routine.ownerRun', { botId, routineId, ...(card ? { workspaceId: card.workspaceId, cardId: card.cardId } : {}) })
        : action === 'remove'
          ? ipcRenderer.invoke(IPC.RPC_INVOKE, 'routine.ownerRemove', { botId, routineId })
          : action === 'drop-app' ? ipcRenderer.invoke(IPC.RPC_INVOKE, 'routine.ownerDropApp', { botId, routineId, app })
          : ipcRenderer.invoke(IPC.RPC_INVOKE, 'routine.ownerPause', { botId, routineId, paused: action === 'pause' }))) as { ok?: unknown; error?: unknown; result?: { ok?: unknown; code?: unknown; message?: unknown } } | null;
      if (resp?.ok === true && resp.result?.ok === true) return { ok: true };
      const r = resp?.ok === true ? resp.result : undefined;
      return { ok: false, code: typeof r?.code === 'string' ? r.code : 'failed', message: typeof r?.message === 'string' ? r.message : typeof resp?.error === 'string' ? resp.error : 'not done' };
    },
    // A routine of the owner's that new files start (routine.ownerSet as the
    // operator): made, or changed with its id.
    routineSet: async (params: import('../shared/botRoutine').RoutineOwnerSetParams): Promise<{ ok: true; id: string } | { ok: false; message: string }> => {
      const resp = (await ipcRenderer.invoke(IPC.RPC_INVOKE, 'routine.ownerSet', params)) as { ok?: unknown; error?: unknown; result?: { ok?: unknown; message?: unknown; routine?: { id?: unknown } } } | null;
      const r = resp?.ok === true ? resp.result : undefined;
      if (r?.ok === true && typeof r.routine?.id === 'string') return { ok: true, id: r.routine.id };
      return { ok: false, message: typeof r?.message === 'string' ? r.message : typeof resp?.error === 'string' ? resp.error : 'not done' };
    },
    // Access requests (renderer/components/Room/accessRequestsStore.ts):
    // the asks bots dropped because of who asked, and the owner's answer.
    access: {
      list: async (): Promise<{ ok: true; requests: import('../shared/botAskers').AccessRequestView[]; overflow: Record<string, number> } | { ok: false; message: string }> => {
        const resp = (await ipcRenderer.invoke(IPC.RPC_INVOKE, 'access.list', {})) as { ok?: unknown; result?: { ok?: unknown; requests?: unknown; overflow?: unknown; message?: unknown }; error?: unknown } | null;
        if (resp?.ok !== true || resp.result?.ok !== true || !Array.isArray(resp.result.requests)) {
          return { ok: false, message: typeof resp?.result?.message === 'string' ? resp.result.message : typeof resp?.error === 'string' ? resp.error : 'access requests are not available' };
        }
        const overflow = resp.result.overflow && typeof resp.result.overflow === 'object' ? resp.result.overflow as Record<string, number> : {};
        return { ok: true, requests: resp.result.requests as import('../shared/botAskers').AccessRequestView[], overflow };
      },
      decide: async (id: string, decision: 'allow' | 'deny' | 'dismiss'): Promise<{ ok: boolean; code?: string; message?: string }> => {
        const resp = (await ipcRenderer.invoke(IPC.RPC_INVOKE, 'access.decide', { id, decision })) as { ok?: unknown; result?: { ok?: unknown; code?: unknown; message?: unknown }; error?: unknown } | null;
        if (resp?.ok !== true) return { ok: false, message: typeof resp?.error === 'string' ? resp.error : 'the answer was not sent' };
        if (resp.result?.ok === true) return { ok: true };
        return {
          ok: false,
          ...(typeof resp.result?.code === 'string' ? { code: resp.result.code } : {}),
          message: typeof resp.result?.message === 'string' ? resp.result.message : 'refused',
        };
      },
    },
    // Bot secrets and logins (renderer/components/Room/botSecrets.ts): names
    // and use come back, never a value.
    secrets: {
      list: () => ipcRenderer.invoke(BOT_SECRET_IPC.list) as Promise<import('../renderer/components/Room/botSecrets').SecretListResult>,
      set: (req: { name: string; value: string; workspaceId?: string; cardId?: string }) =>
        ipcRenderer.invoke(BOT_SECRET_IPC.set, req) as Promise<import('../renderer/components/Room/botSecrets').SecretSetResult>,
      state: (name: string, botId?: string) => ipcRenderer.invoke(BOT_SECRET_IPC.state, { name, botId }) as Promise<import('../renderer/components/Room/botSecrets').SecretStateResult>,
      decline: (req: { workspaceId: string; cardId: string }) =>
        ipcRenderer.invoke(BOT_SECRET_IPC.decline, req) as Promise<import('../renderer/components/Room/botSecrets').SecretDeclineResult>,
      allow: (req: { workspaceId: string; cardId: string }) =>
        ipcRenderer.invoke(BOT_SECRET_IPC.allow, req) as Promise<import('../renderer/components/Room/botSecrets').SecretDeclineResult>,
      rule: (req: { name: string; bots?: string[] | null; endsAt?: number | null; ask?: boolean }) =>
        ipcRenderer.invoke(BOT_SECRET_IPC.rule, req) as Promise<import('../renderer/components/Room/botSecrets').SecretSetResult>,
      lock: (on: boolean) => ipcRenderer.invoke(BOT_SECRET_IPC.lock, { on }) as Promise<import('../renderer/components/Room/botSecrets').KeysLockResult>,
      stopHolders: () => ipcRenderer.invoke(BOT_SECRET_IPC.stopHolders) as Promise<import('../renderer/components/Room/botSecrets').StopHoldersResult>,
      delete: (name: string) => ipcRenderer.invoke(BOT_SECRET_IPC.delete, { name }) as Promise<{ ok: boolean }>,
      login: (req: { workspaceId: string; cardId: string; done?: boolean }) =>
        ipcRenderer.invoke(BOT_SECRET_IPC.login, req) as Promise<import('../renderer/components/Room/botSecrets').LoginResult>,
      // An app card's answer (shared/connectApp.ts).
      appCard: (req: import('../shared/connectApp').AppCardRequest) =>
        ipcRenderer.invoke(APP_CARD_IPC, req) as Promise<import('../shared/connectApp').AppCardAnswer>,
    },
    // The connection library (renderer/components/Room/botConnectors.ts):
    // a key's value goes out once, in save; nothing reads one back.
    connectors: {
      list: () => ipcRenderer.invoke(CONNECTOR_IPC.list) as Promise<import('../shared/botConnector').ConnectorListResult>,
      save: (req: import('../shared/botConnector').ConnectorSaveRequest) =>
        ipcRenderer.invoke(CONNECTOR_IPC.save, req) as Promise<import('../shared/botConnector').ConnectorSaveResult>,
      remove: (req: import('../shared/botConnector').ConnectorRemoveRequest) =>
        ipcRenderer.invoke(CONNECTOR_IPC.remove, req) as Promise<import('../shared/botConnector').ConnectorRemoveResult>,
      setOffForBot: (req: { id: string; botId: string; off: boolean }) =>
        ipcRenderer.invoke(CONNECTOR_IPC.setOffForBot, req) as Promise<import('../shared/botConnector').ConnectorSimpleResult>,
      setEnabled: (req: { id: string; enabled: boolean }) =>
        ipcRenderer.invoke(CONNECTOR_IPC.setEnabled, req) as Promise<import('../shared/botConnector').ConnectorSimpleResult>,
    },
    // Panes the owner hands a bot (renderer/components/Bots/botHands.ts):
    // made, extended and taken back from this window only; changes arrive
    // as BOT_EVENT {type:'hands-changed'}.
    hands: {
      // A real boolean: the browser build's shim answers every member it
      // lacks with a callable stub, so only this says the bridge is here.
      available: true,
      list: (req?: { botId?: string }) =>
        ipcRenderer.invoke(BOT_HAND_IPC.list, req ?? {}) as Promise<{ ok: true; grants: import('../shared/botHand').HandGrant[] } | { ok: false; code: string; message: string }>,
      grant: (req: import('../shared/botHand').HandGrantRequest) =>
        ipcRenderer.invoke(BOT_HAND_IPC.grant, req) as Promise<import('../shared/botHand').HandResult<{ grant: import('../shared/botHand').HandGrant }>>,
      extend: (req: { grantId: string; until: number }) =>
        ipcRenderer.invoke(BOT_HAND_IPC.extend, req) as Promise<import('../shared/botHand').HandResult<{ grant: import('../shared/botHand').HandGrant }>>,
      takeBack: (req: { grantId: string } | { botId: string } | { ptyId: string }) =>
        ipcRenderer.invoke(BOT_HAND_IPC.takeBack, req) as Promise<import('../shared/botHand').HandResult<{ ended: number }>>,
      check: (req: { workspaceId: string; ptyIds: string[]; botId?: string }) =>
        ipcRenderer.invoke(BOT_HAND_IPC.check, req) as Promise<{ ok: true; panes: import('../shared/botHand').HandPaneCheck[] } | { ok: false; code: string; message: string }>,
    },
    // A bot's skills (renderer/components/Bots/BotSkills.tsx): the list, one
    // skill's text and the owner's Archive; changes arrive as BOT_EVENT {type:'skills-changed'}.
    skills: {
      list: (botId: string) => ipcRenderer.invoke(BOT_SKILL_IPC.list, { botId }) as Promise<import('../shared/botSkill').SkillListResult>,
      view: (req: import('../shared/botSkill').SkillViewRequest) =>
        ipcRenderer.invoke(BOT_SKILL_IPC.view, req) as Promise<import('../shared/botSkill').SkillViewResult>,
      archive: (req: import('../shared/botSkill').SkillArchiveRequest) =>
        ipcRenderer.invoke(BOT_SKILL_IPC.archive, req) as Promise<import('../shared/botSkill').SkillArchiveResult>,
      offer: (req: import('../shared/botSkill').SkillOfferRequest) =>
        ipcRenderer.invoke(BOT_SKILL_IPC.offer, req) as Promise<import('../shared/botSkill').SkillOfferResult>,
      windowOpen: (req: import('../shared/botSkill').SkillWindowOpenRequest) =>
        ipcRenderer.invoke(BOT_SKILL_IPC.windowOpen, req) as Promise<import('../shared/botSkill').SkillWindowOpenResult>,
      windowDecide: (req: import('../shared/botSkill').SkillWindowDecideRequest) =>
        ipcRenderer.invoke(BOT_SKILL_IPC.windowDecide, req) as Promise<import('../shared/botSkill').SkillWindowDecideResult>,
      overview: () => ipcRenderer.invoke(BOT_SKILL_IPC.overview, {}) as Promise<import('../shared/botSkill').SkillOverviewResult>,
      library: () => ipcRenderer.invoke(BOT_SKILL_IPC.library, {}) as Promise<import('../shared/botSkill').SkillLibraryResult>,
      libraryPick: (req: import('../shared/botSkill').SkillPickRequest) =>
        ipcRenderer.invoke(BOT_SKILL_IPC.libraryPick, req) as Promise<import('../shared/botSkill').SkillPickResult>,
      libraryKeep: (req: import('../shared/botSkill').SkillKeepRequest) =>
        ipcRenderer.invoke(BOT_SKILL_IPC.libraryKeep, req) as Promise<import('../shared/botSkill').SkillKeepResult>,
      libraryRemove: (id: string) => ipcRenderer.invoke(BOT_SKILL_IPC.libraryRemove, { id }) as Promise<import('../shared/botSkill').SkillLibraryResult>,
    },
    // A bot's notes, the owner's profile and people (renderer/components/Bots/
    // BotMemory.tsx): read, and the owner's Save, Remove and Clear; changes arrive
    // as BOT_EVENT {type:'memory-changed'}.
    // Which connected folders a bot's saved words come from (shared/botSavedFrom.ts).
    savedFrom: {
      read: (req) => ipcRenderer.invoke(SAVED_FROM_IPC.read, req),
      set: (req) => ipcRenderer.invoke(SAVED_FROM_IPC.set, req),
      elsewhere: (botId) => ipcRenderer.invoke(SAVED_FROM_IPC.elsewhere, { botId }),
    } satisfies SavedFromBridge as SavedFromBridge,
    memory: {
      read: (botId: string) => ipcRenderer.invoke(BOT_MEMORY_IPC.read, { botId }) as Promise<import('../shared/botMemory').MemoryReadResult>,
      save: (req: import('../shared/botMemory').MemorySaveRequest) =>
        ipcRenderer.invoke(BOT_MEMORY_IPC.save, req) as Promise<import('../shared/botMemory').MemorySaveResult>,
      remove: (req: import('../shared/botMemory').MemoryRemoveRequest) =>
        ipcRenderer.invoke(BOT_MEMORY_IPC.remove, req) as Promise<import('../shared/botMemory').MemorySimpleResult>,
      clear: (req: import('../shared/botMemory').MemoryClearRequest) =>
        ipcRenderer.invoke(BOT_MEMORY_IPC.clear, req) as Promise<import('../shared/botMemory').MemorySimpleResult>,
      // A store's history, and the owner's Undo of one change of it.
      history: (req: import('../shared/botMemory').MemoryHistoryRequest) => ipcRenderer.invoke(BOT_MEMORY_IPC.history, req) as Promise<import('../shared/botMemory').MemoryHistoryResult>,
      historyUndo: (req: import('../shared/botMemory').MemoryHistoryUndoRequest) =>
        ipcRenderer.invoke(BOT_MEMORY_IPC.historyUndo, req) as Promise<import('../shared/botMemory').MemoryHistoryUndoResult>,
      // The nightly tidy-up of a bot's notes (shared/botMemoryTidy.ts).
      tidy: {
        read: (botId: string) => ipcRenderer.invoke(MEMORY_TIDY_IPC.read, { botId }) as Promise<import('../shared/botMemoryTidy').TidyReadResult>,
        undo: (req: import('../shared/botMemoryTidy').TidyUndoRequest) => ipcRenderer.invoke(MEMORY_TIDY_IPC.undo, req) as Promise<import('../shared/botMemoryTidy').TidyUndoResult>,
        setEnabled: (req: import('../shared/botMemoryTidy').TidySetEnabledRequest) =>
          ipcRenderer.invoke(MEMORY_TIDY_IPC.setEnabled, req) as Promise<import('../shared/botMemoryTidy').TidySimpleResult>,
        runNow: (botId: string) => ipcRenderer.invoke(MEMORY_TIDY_IPC.runNow, { botId }) as Promise<import('../shared/botMemoryTidy').TidySimpleResult>,
      },
      // What the night proposes to remember (shared/botMemoryDigest.ts).
      digest: {
        read: () => ipcRenderer.invoke(MEMORY_DIGEST_IPC.read) as Promise<import('../shared/botMemoryDigest').DigestReadResult>,
        answer: (req: import('../shared/botMemoryDigest').DigestAnswerRequest) => ipcRenderer.invoke(MEMORY_DIGEST_IPC.answer, req) as Promise<import('../shared/botMemoryDigest').DigestAnswerResult>,
      },
    },
    // A bot's commands (renderer/components/Bots/BotCommands.tsx): the
    // owner's switch, the decision log, Always allow and the rules; changes
    // arrive as BOT_EVENT {type:'commands-changed'}.
    commands: {
      read: (botId: string) => ipcRenderer.invoke(BOT_COMMAND_IPC.read, { botId }) as Promise<import('../shared/botCommand').BotCommandReadResult>,
      setEnabled: (req: import('../shared/botCommand').BotCommandSetEnabledRequest) =>
        ipcRenderer.invoke(BOT_COMMAND_IPC.setEnabled, req) as Promise<import('../shared/botCommand').BotCommandSimpleResult>,
      allow: (req: import('../shared/botCommand').BotCommandAllowRequest) =>
        ipcRenderer.invoke(BOT_COMMAND_IPC.allow, req) as Promise<import('../shared/botCommand').BotCommandSimpleResult>,
      removeRule: (req: import('../shared/botCommand').BotCommandRemoveRuleRequest) =>
        ipcRenderer.invoke(BOT_COMMAND_IPC.removeRule, req) as Promise<import('../shared/botCommand').BotCommandSimpleResult>,
    },
    // What a bot asked the worker of a task (shared/taskAsked.ts).
    taskAsked: (taskId: string) => ipcRenderer.invoke(TASK_ASKED_IPC.read, { taskId }) as Promise<import('../shared/taskAsked').TaskAsked>,
    // What a bot did in the last 30 days (shared/botActivity.ts).
    activity: (botId: string) => ipcRenderer.invoke(BOT_ACTIVITY_IPC.list, { botId }) as Promise<import('../shared/botActivity').BotActivityList>,
    // The connected apps it reads itself, and when it last did.
    appReads: (botId: string) => ipcRenderer.invoke(BOT_ACTIVITY_IPC.reads, { botId }) as Promise<import('../shared/botActivity').BotAppReads>,
    // A bot's work folder (renderer/components/Bots/BotWorkFolder.tsx): main
    // knows where it is; a drop is named by its token, never by a path.
    workFolder: {
      read: (botId: string) => ipcRenderer.invoke(BOT_WORK_FOLDER_IPC.read, { botId }) as Promise<import('../shared/botWorkFolder').BotWorkFolderView>,
      open: (botId: string) => ipcRenderer.invoke(BOT_WORK_FOLDER_IPC.open, { botId }) as Promise<import('../shared/botWorkFolder').BotWorkFolderSimpleResult>,
      put: (req: import('../shared/botWorkFolder').BotWorkFolderPutRequest) => ipcRenderer.invoke(BOT_WORK_FOLDER_IPC.put, req) as Promise<import('../shared/botWorkFolder').BotWorkFolderPutResult>,
      putPhotos: (req: import('../shared/botWorkFolder').BotWorkFolderPhotosRequest) => ipcRenderer.invoke(BOT_WORK_FOLDER_IPC.putPhotos, req) as Promise<import('../shared/botWorkFolder').BotWorkFolderPutResult>,
      restore: (req: { botId: string; id: string }) => ipcRenderer.invoke(BOT_WORK_FOLDER_IPC.restore, req) as Promise<import('../shared/botWorkFolder').BotWorkFolderSimpleResult>,
      preview: (name: string) => ipcRenderer.invoke(BOT_WORK_FOLDER_IPC.preview, { name }) as Promise<import('../shared/botWorkFolder').BotWorkPreview>,
      root: () => ipcRenderer.invoke(BOT_WORK_FOLDER_IPC.root) as Promise<import('../shared/botWorkFolder').BotWorkRootView>,
      chooseRoot: () => ipcRenderer.invoke(BOT_WORK_FOLDER_IPC.chooseRoot) as Promise<import('../shared/botWorkFolder').BotWorkRootView>,
      resetRoot: () => ipcRenderer.invoke(BOT_WORK_FOLDER_IPC.resetRoot) as Promise<import('../shared/botWorkFolder').BotWorkRootView>,
      files: (req: import('../shared/botFilesList').BotFilesListRequest) => ipcRenderer.invoke(BOT_WORK_FOLDER_IPC.files, req) as Promise<import('../shared/botFilesList').BotFilesList>,
      fileRead: (req: import('../shared/botFilesList').BotFileRequest) => ipcRenderer.invoke(BOT_WORK_FOLDER_IPC.fileRead, req) as Promise<import('../shared/botFilesList').BotFileReadResult>,
      fileReveal: (req: import('../shared/botFilesList').BotFileRequest) => ipcRenderer.invoke(BOT_WORK_FOLDER_IPC.fileReveal, req) as Promise<import('../shared/botWorkFolder').BotWorkFolderSimpleResult>,
    },
    // Proposed changes in connected folders (renderer/components/Room/FolderChange.tsx).
    folderChange: {
      get: (id: string) => ipcRenderer.invoke(BOT_FOLDER_CHANGE_IPC.get, { id }) as Promise<import('../shared/botFolderChange').FolderChangeAnswer>,
      approve: (req: { id: string; hash: string }) => ipcRenderer.invoke(BOT_FOLDER_CHANGE_IPC.approve, req) as Promise<import('../shared/botFolderChange').FolderChangeAnswer>,
      deny: (id: string) => ipcRenderer.invoke(BOT_FOLDER_CHANGE_IPC.deny, { id }) as Promise<import('../shared/botFolderChange').FolderChangeAnswer>,
      finish: (id: string) => ipcRenderer.invoke(BOT_FOLDER_CHANGE_IPC.finish, { id }) as Promise<import('../shared/botFolderChange').FolderChangeAnswer>,
      putBack: (id: string) => ipcRenderer.invoke(BOT_FOLDER_CHANGE_IPC.putBack, { id }) as Promise<import('../shared/botFolderChange').FolderChangeAnswer>,
      release: (id: string) => ipcRenderer.invoke(BOT_FOLDER_CHANGE_IPC.release, { id }) as Promise<import('../shared/botFolderChange').FolderChangeAnswer>,
      show: (req: { id: string; step: number }) => ipcRenderer.invoke(BOT_FOLDER_CHANGE_IPC.show, req) as Promise<{ ok: true } | { ok: false; error: string }>,
      open: () => ipcRenderer.invoke(BOT_FOLDER_CHANGE_IPC.open) as Promise<import('../shared/botFolderChange').FolderChangeOpen>,
      dismiss: (id: string) => ipcRenderer.invoke(BOT_FOLDER_CHANGE_IPC.dismiss, { id }) as Promise<{ ok: true } | { ok: false; error: string }>,
    },
    connected: {
      list: (botId: string) => ipcRenderer.invoke(BOT_CONNECTED_IPC.list, { botId }) as Promise<import('../shared/botConnectedFolder').BotConnectedView>,
      connect: (botId: string) => ipcRenderer.invoke(BOT_CONNECTED_IPC.connect, { botId }) as Promise<import('../shared/botConnectedFolder').BotConnectedView>,
      set: (req: import('../shared/botConnectedFolder').BotConnectedSetRequest) => ipcRenderer.invoke(BOT_CONNECTED_IPC.set, req) as Promise<import('../shared/botConnectedFolder').BotConnectedView>,
      disconnect: (req: { botId: string; path: string }) => ipcRenderer.invoke(BOT_CONNECTED_IPC.disconnect, req) as Promise<import('../shared/botConnectedFolder').BotConnectedView>,
      pick: (req: { tokens: string[] }) => ipcRenderer.invoke(BOT_CONNECTED_IPC.pick, req) as Promise<import('../shared/botConnectedFolder').BotConnectedPick>,
      attach: (req: { botId: string; tokens: string[] }) => ipcRenderer.invoke(BOT_CONNECTED_IPC.attach, req) as Promise<import('../shared/botConnectedFolder').BotConnectedView>,
    },
    // Guest bots (renderer/components/Bots/guestBots.ts): an outside agent's
    // token comes back once, from create; nothing reads one back.
    guestBots: {
      list: () => ipcRenderer.invoke(GUEST_BOT_IPC.list) as Promise<import('../shared/guestBots').GuestBotListResult>,
      create: (req: { name: string; scope: import('../shared/guestBots').GuestScope }) =>
        ipcRenderer.invoke(GUEST_BOT_IPC.create, req) as Promise<import('../shared/guestBots').GuestBotCreateResult>,
      revoke: (guestId: string) => ipcRenderer.invoke(GUEST_BOT_IPC.revoke, { guestId }) as Promise<import('../shared/guestBots').GuestBotSimpleResult>,
      setEnabled: (enabled: boolean) => ipcRenderer.invoke(GUEST_BOT_IPC.setEnabled, { enabled }) as Promise<import('../shared/guestBots').GuestBotSimpleResult>,
      markWorkspace: (workspaceId: string) => ipcRenderer.invoke(GUEST_BOT_IPC.markWorkspace, { workspaceId }) as Promise<import('../shared/guestBots').GuestWorkspaceMarkResult>,
    },
    // The owner's group chats (shared/botGroup.ts); changes arrive as
    // BOT_EVENT {type:'groups-changed'}.
    groups: {
      list: (req?: { workspaceId?: string }) =>
        ipcRenderer.invoke(BOT_GROUP_IPC.list, req ?? {}) as Promise<import('../shared/botGroup').BotGroupListResult>,
      create: (req: import('../shared/botGroup').BotGroupCreateRequest) =>
        ipcRenderer.invoke(BOT_GROUP_IPC.create, req) as Promise<import('../shared/botGroup').BotGroupResult>,
      update: (req: import('../shared/botGroup').BotGroupUpdateRequest) =>
        ipcRenderer.invoke(BOT_GROUP_IPC.update, req) as Promise<import('../shared/botGroup').BotGroupResult>,
      remove: (id: string) =>
        ipcRenderer.invoke(BOT_GROUP_IPC.remove, { id }) as Promise<import('../shared/botGroup').BotGroupRemoveResult>,
      repair: (name: string) =>
        ipcRenderer.invoke(BOT_GROUP_IPC.repair, { name }) as Promise<import('../shared/botGroup').BotGroupRemoveResult>,
    },
    // The owner's bot folders (shared/botFolder.ts); changes arrive as
    // BOT_EVENT {type:'folders-changed'}.
    folders: {
      list: () => ipcRenderer.invoke(BOT_FOLDER_IPC.list, {}) as Promise<import('../shared/botFolder').BotFolderListResult>,
      create: (name: string) =>
        ipcRenderer.invoke(BOT_FOLDER_IPC.create, { name }) as Promise<import('../shared/botFolder').BotFolderResult>,
      rename: (id: string, name: string) =>
        ipcRenderer.invoke(BOT_FOLDER_IPC.rename, { id, name }) as Promise<import('../shared/botFolder').BotFolderResult>,
      setCollapsed: (id: string, collapsed: boolean) =>
        ipcRenderer.invoke(BOT_FOLDER_IPC.setCollapsed, { id, collapsed }) as Promise<import('../shared/botFolder').BotFolderResult>,
      assign: (botId: string, folderId: string | null) =>
        ipcRenderer.invoke(BOT_FOLDER_IPC.assign, { botId, folderId }) as Promise<import('../shared/botFolder').BotFolderOkResult>,
      assignMany: (botIds: string[], folderId: string | null) =>
        ipcRenderer.invoke(BOT_FOLDER_IPC.assignMany, { botIds, folderId }) as Promise<import('../shared/botFolder').BotFolderOkResult>,
      remove: (id: string) =>
        ipcRenderer.invoke(BOT_FOLDER_IPC.remove, { id }) as Promise<import('../shared/botFolder').BotFolderOkResult>,
    },
  },
  // Owner approvals of what bots ask for (main/ipc/handlers/approval.handler.ts:
  // main-window only). Changes arrive as BOT_EVENT (factory.onBotEvent).
  approvals: {
    list: (workspaceId?: string) =>
      ipcRenderer.invoke(BOT_APPROVAL_IPC.list, workspaceId ? { workspaceId } : {}) as Promise<import('../main/ipc/handlers/approval.handler').ApprovalListResponse>,
    decide: (req: import('../shared/botApproval').ApprovalDecideRequest) =>
      ipcRenderer.invoke(BOT_APPROVAL_IPC.decide, req) as Promise<import('../main/ipc/handlers/approval.handler').ApprovalDecideResponse>,
    rules: () => ipcRenderer.invoke(BOT_APPROVAL_IPC.rules) as Promise<import('../main/ipc/handlers/approval.handler').ApprovalRulesResponse>,
    revokeRule: (ruleId: string) =>
      ipcRenderer.invoke(BOT_APPROVAL_IPC.revokeRule, { ruleId }) as Promise<{ ok: true } | { ok: false; code: string; message: string }>,
  },
  // Work links (docs/work-links.md): read-only here, main is the only writer.
  // onChanged hands over the changed link ids; re-read what you show.
  workLinks: {
    list: (filter?: import('../shared/workLink').WorkLinkFilter) =>
      ipcRenderer.invoke(IPC.WORK_LINK_LIST, filter ?? {}) as Promise<import('../shared/workLink').WorkLink[]>,
    get: (id: string) =>
      ipcRenderer.invoke(IPC.WORK_LINK_GET, id) as Promise<import('../shared/workLink').WorkLink | null>,
    onChanged: (callback: (ids: string[]) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, ids: string[]) => callback(ids);
      ipcRenderer.on(IPC.WORK_LINK_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.WORK_LINK_CHANGED, listener); };
    },
  },
  // To hand out (shared/handOut.ts): main keeps the list and derives each
  // item's state from its work links; onChanged says to re-read it.
  handOut: {
    list: () => ipcRenderer.invoke(IPC.HAND_OUT_LIST) as Promise<import('../shared/handOut').HandOutEntry[]>,
    add: (request: import('../shared/handOut').HandOutAddRequest) =>
      ipcRenderer.invoke(IPC.HAND_OUT_ADD, request) as Promise<import('../shared/handOut').HandOutAddResult>,
    remove: (id: string) => ipcRenderer.invoke(IPC.HAND_OUT_REMOVE, id) as Promise<{ ok: boolean }>,
    pick: (request: import('../shared/handOut').HandOutPickRequest) =>
      ipcRenderer.invoke(IPC.HAND_OUT_PICK, request) as Promise<import('../shared/handOut').HandOutPickResult>,
    onChanged: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on(IPC.HAND_OUT_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.HAND_OUT_CHANGED, listener); };
    },
  },
  // Company presets: write each seat's brief file and get its launch line.
  company: {
    seatLaunches: (req: import('../main/company/seatLaunch').SeatLaunchRequest) =>
      ipcRenderer.invoke(IPC.COMPANY_SEAT_LAUNCHES, req) as Promise<import('../main/company/seatLaunch').SeatLaunchResult>,
    // One seat added to a company that already runs.
    hireSeat: (req: import('../main/company/seatLaunch').HireSeatRequest) =>
      ipcRenderer.invoke(IPC.COMPANY_HIRE_SEAT, req) as Promise<import('../main/company/seatLaunch').HireSeatResult>,
    // Whether seats in this folder get their own worktrees, or why not; makes nothing.
    worktreeCheck: (folder: string) =>
      ipcRenderer.invoke(IPC.COMPANY_WORKTREE_CHECK, folder) as Promise<import('../main/company/seatLaunch').SeatWorktreeCheck>,
  },
  // Fleet's Plan card: Claude's plan dialogs and the answer to one (main window only).
  planApprovals: {
    list: () => ipcRenderer.invoke(IPC.PLAN_APPROVALS_LIST) as Promise<import('../shared/planApproval').PlanApprovalView[]>,
    answer: (request: import('../shared/planApproval').PlanApprovalAnswerRequest) =>
      ipcRenderer.invoke(IPC.PLAN_APPROVALS_ANSWER, request) as Promise<import('../shared/planApproval').PlanApprovalAnswerResult>,
    onChanged: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on(IPC.PLAN_APPROVALS_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.PLAN_APPROVALS_CHANGED, listener); };
    },
  },
  // Fleet's Answered group: dialogs answered recently, and the option picked (main window only).
  answeredApprovals: {
    list: () => ipcRenderer.invoke(IPC.ANSWERED_APPROVALS_LIST) as Promise<import('../shared/answeredApproval').AnsweredApprovalView[]>,
    onChanged: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on(IPC.ANSWERED_APPROVALS_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.ANSWERED_APPROVALS_CHANGED, listener); };
    },
  },
  // Moa's track record: the weekly retro card and its settings.
  trackRecord: {
    getRetro: (workspaceId: string) =>
      ipcRenderer.invoke(IPC.TRACK_RECORD_RETRO_GET, { workspaceId }) as Promise<{ card: import('../shared/trackRecord').RetroCard | null }>,
    dismissRetro: () => ipcRenderer.invoke(IPC.TRACK_RECORD_RETRO_DISMISS) as Promise<{ ok: boolean }>,
    getSchedule: () => ipcRenderer.invoke(IPC.TRACK_RECORD_SCHEDULE_GET) as Promise<import('../shared/trackRecord').RetroSchedule>,
    setSchedule: (patch: Partial<import('../shared/trackRecord').RetroSchedule>) =>
      ipcRenderer.invoke(IPC.TRACK_RECORD_SCHEDULE_SET, patch) as Promise<import('../shared/trackRecord').RetroSchedule>,
    clear: () => ipcRenderer.invoke(IPC.TRACK_RECORD_CLEAR) as Promise<{ ok: boolean }>,
    onChanged: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on(IPC.TRACK_RECORD_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.TRACK_RECORD_CHANGED, listener); };
    },
  },
  // Deck Git 탭 — worktree list/add/remove(렌더러 전용, 파이프 미노출).
  worktree: {
    list: (repoPath: string) =>
      ipcRenderer.invoke(IPC.WORKTREE_LIST, repoPath) as Promise<
        import('../main/ipc/handlers/worktree.handler').WorktreeListResult
      >,
    add: (repoPath: string, branch: string) =>
      ipcRenderer.invoke(IPC.WORKTREE_ADD, repoPath, branch) as Promise<
        import('../main/ipc/handlers/worktree.handler').WorktreeMutateResult
      >,
    remove: (repoPath: string, worktreePath: string) =>
      ipcRenderer.invoke(IPC.WORKTREE_REMOVE, repoPath, worktreePath) as Promise<
        import('../main/ipc/handlers/worktree.handler').WorktreeMutateResult
      >,
    // 머지 세션 — 격리 integration 워크트리(start/status/land/discard). sourcePath는
    // 머지할 feature 워크트리, repoPath는 그 repo의 임의 워크트리 경로(main 도출용).
    mergeStart: (repoPath: string, sourcePath: string) =>
      ipcRenderer.invoke(IPC.WORKTREE_MERGE_START, repoPath, sourcePath) as Promise<
        import('../main/ipc/handlers/worktree.handler').MergeStartResult
      >,
    mergeStatus: (repoPath: string) =>
      ipcRenderer.invoke(IPC.WORKTREE_MERGE_STATUS, repoPath) as Promise<
        import('../main/ipc/handlers/worktree.handler').MergeStatusResult
      >,
    // Start the checks of a merge that was found on the disk.
    mergeVerify: (repoPath: string) =>
      ipcRenderer.invoke(IPC.WORKTREE_MERGE_VERIFY, repoPath) as Promise<
        import('../main/ipc/handlers/worktree.handler').MergeStatusResult
      >,
    mergeLand: (repoPath: string) =>
      ipcRenderer.invoke(IPC.WORKTREE_MERGE_LAND, repoPath) as Promise<
        import('../main/ipc/handlers/worktree.handler').MergeActionResult
      >,
    mergeDiscard: (repoPath: string) =>
      ipcRenderer.invoke(IPC.WORKTREE_MERGE_DISCARD, repoPath) as Promise<
        import('../main/ipc/handlers/worktree.handler').MergeActionResult
      >,
    // Sibling collision watch: the pane folders + setting go to main; main
    // pushes a snapshot whenever what two siblings both touch changes.
    watchSiblings: (req: import('../shared/siblingCollision').SiblingCollisionWatchRequest) =>
      ipcRenderer.send(IPC.SIBLING_COLLISION_WATCH, req),
    pokeSiblings: () => ipcRenderer.send(IPC.SIBLING_COLLISION_POKE),
    onSiblingCollisions: (callback: (snapshot: import('../shared/siblingCollision').SiblingCollisionSnapshot) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, snapshot: import('../shared/siblingCollision').SiblingCollisionSnapshot): void => callback(snapshot);
      ipcRenderer.on(IPC.SIBLING_COLLISION_UPDATE, listener);
      return () => { ipcRenderer.removeListener(IPC.SIBLING_COLLISION_UPDATE, listener); };
    },
  },
  diff: {
    // Fleet Ready to review — change counts only; `unchanged` when the state key matches.
    summary: (worktreePath: string, knownStateKey?: string) =>
      ipcRenderer.invoke(IPC.DIFF_SUMMARY, worktreePath, knownStateKey ?? '') as Promise<
        import('../shared/diffParse').DiffSummaryResult | import('../shared/diffParse').DiffReadError
      >,
    // Git page Worktrees — the count of paths with uncommitted changes (git status only).
    status: (worktreePath: string) =>
      ipcRenderer.invoke(IPC.DIFF_STATUS, worktreePath) as Promise<
        import('../shared/diffParse').DiffStatusResult | import('../shared/diffParse').DiffReadError
      >,
    // 워크스페이스 diff — 임의 cwd를 자기 worktree toplevel로 정규화(비-git이면 ok:false).
    // `requested`: the person asked for it, so its repository is read wherever it is.
    resolveRepo: (cwd: string, requested = false) =>
      ipcRenderer.invoke(IPC.DIFF_RESOLVE_REPO, cwd, requested) as Promise<
        { ok: true; repoPath: string } | { ok: false; unread?: true }
      >,
    // Git page — the repos in a non-repo folder's subfolders (#2438).
    scanRepos: (cwd: string) =>
      ipcRenderer.invoke(IPC.DIFF_SCAN_REPOS, cwd) as Promise<
        { ok: true; repoPaths: string[] } | { ok: false }
      >,
    // mode='workspace'는 cwd repo/worktree 자신의 미커밋 변경만(본 repo 매핑 없음).
    // mode='since': the same folder's changes since targetHeadOid, committed or not.
    read: (worktreePath: string, targetHeadOid?: string, mode?: 'task' | 'workspace' | 'since') =>
      ipcRenderer.invoke(IPC.DIFF_READ, worktreePath, targetHeadOid ?? '', mode ?? 'task') as Promise<
        import('../shared/diffParse').DiffReadResult | import('../shared/diffParse').DiffReadError
      >,
    applyHunks: (
      req: import('../shared/diffParse').DiffApplyRequest,
      worktreePath: string,
    ) =>
      ipcRenderer.invoke(IPC.DIFF_APPLY_HUNKS, req, worktreePath) as Promise<
        import('../shared/diffParse').DiffApplyResult
      >,
  },
  // J3 태스크 수명주기 — close(remove→close)·1클릭 PR(gh 4중 게이트)·정리 스캔·
  // 미발사 재발사. 물질화 필드는 main이 데몬 projection에서 역참조하므로 렌더러는
  // taskId + verifiedWorkspaceId만 싣는다.
  workTask: {
    /** `keepFolder`: Close and keep folder — the task closes and its folder
     *  stays on disk as it is (#2388). */
    close: (taskId: string, verifiedWorkspaceId: string, opts?: { keepFolder?: boolean }) =>
      ipcRenderer.invoke(IPC.TASK_CLOSE, { taskId, verifiedWorkspaceId, ...(opts?.keepFolder === true ? { keepFolder: true } : {}) }) as Promise<
        import('../shared/workTask').CloseTaskResultWire
      >,
    createPr: (taskId: string, verifiedWorkspaceId: string) =>
      ipcRenderer.invoke(IPC.TASK_CREATE_PR, { taskId, verifiedWorkspaceId }) as Promise<
        import('../shared/workTask').CreatePrResultWire
      >,
    /** `keep`: every folder a live, stashed or archived pane is in; without
     *  it no company seat folder is listed. */
    scan: (
      verifiedWorkspaceId: string,
      knownOpen?: Array<{ taskId: string; title: string; worktreePath?: string }>,
      keep?: string[],
    ) =>
      ipcRenderer.invoke(IPC.WORKTASK_SCAN, { verifiedWorkspaceId, knownOpen, ...(keep ? { keep } : {}) }) as Promise<
        import('../shared/workTask').WorktaskScanResultWire
      >,
    // F2 — 재발사: prompt.md 실존 검사 후 원래 initialCommand를 정상 경로와 동일
    // sanitize로 재전송(맨 셸이 프롬프트를 실행하는 오배선 방지).
    countPanes: (worktreePaths: string[]) =>
      ipcRenderer.invoke(IPC.WORKTASK_COUNT_PANES, worktreePaths) as Promise<number>,
    refire: (params: { ptyId: string; worktreePath: string; initialCommand: string }) =>
      ipcRenderer.invoke(IPC.WORKTASK_REFIRE, params) as Promise<
        { ok: true } | { ok: false; error: string }
      >,
    removePhone: (worktreePath: string, force: boolean) =>
      ipcRenderer.invoke(IPC.WORKTASK_REMOVE_PHONE, { worktreePath, force }) as Promise<
        import('../shared/workTask').RemovePhoneWorktreeResultWire
      >,
    deletePhoneBranch: (repo: string, branch: string) =>
      ipcRenderer.invoke(IPC.WORKTASK_DELETE_PHONE_BRANCH, { repo, branch }) as Promise<{ ok: boolean; error?: string }>,
    removeCompanySeat: (worktreePath: string, force: boolean) =>
      ipcRenderer.invoke(IPC.WORKTASK_REMOVE_COMPANY_SEAT, { worktreePath, force }) as Promise<
        import('../shared/workTask').RemovePhoneWorktreeResultWire
      >,
    /** Only `company/<slug>` of that seat folder. */
    deleteCompanySeatBranch: (worktreePath: string, repo: string, branch: string, oid: string) =>
      ipcRenderer.invoke(IPC.WORKTASK_DELETE_COMPANY_SEAT_BRANCH, { worktreePath, repo, branch, oid }) as Promise<{ ok: boolean; error?: string }>,
    /** Remove the company seat worktrees nothing uses any more; `keep`: every
     *  folder a live, stashed or archived pane is in. */
    sweepCompanySeats: (keep: string[]) =>
      ipcRenderer.invoke(IPC.WORKTASK_SWEEP_COMPANY_SEATS, { keep }) as Promise<
        import('../shared/workTask').CompanySeatSweepResultWire
      >,
  },
  dialog: {
    pickFolder: (defaultPath?: string) => ipcRenderer.invoke(IPC.DIALOG_PICK_FOLDER, defaultPath) as Promise<string[]>,
  },
  // Project config (X5 wmux.json). `get` resolves a workspace cwd to the
  // nearest wmux.json + trust state; `setTrust` persists a user decision
  // bound to the contentHash the approval dialog displayed.
  projectConfig: {
    get: (cwd: string) =>
      ipcRenderer.invoke(IPC.PROJECT_CONFIG_GET, cwd) as Promise<import('../shared/wmuxProjectConfig').ProjectConfigState>,
    text: (cwd: string) =>
      ipcRenderer.invoke(IPC.PROJECT_CONFIG_TEXT, cwd) as Promise<import('../shared/wmuxProjectConfig').ProjectConfigText | null>,
    // `companyReviewed`: the approving dialog showed the file's company.
    setTrust: (root: string, decision: 'trusted' | 'denied' | 'clear', contentHash?: string, unattended?: boolean, companyReviewed?: boolean) =>
      ipcRenderer.invoke(IPC.PROJECT_CONFIG_SET_TRUST, root, decision, contentHash, unattended === true, companyReviewed === true) as Promise<{ ok: boolean }>,
    // New workspace setup: read the section, and save it (the save is the
    // trust approval of the written bytes).
    prepGet: (cwd: string) =>
      ipcRenderer.invoke(IPC.PROJECT_PREP_GET, cwd) as Promise<import('../shared/workspacePrepSettings').WorkspacePrepSettingsView>,
    prepSave: (cwd: string, settings: import('../shared/workspacePrepSettings').WorkspacePrepSettings, expectedHash?: string) =>
      ipcRenderer.invoke(IPC.PROJECT_PREP_SAVE, cwd, settings, expectedHash ?? null) as Promise<import('../shared/workspacePrepSettings').WorkspacePrepSaveResult>,
    // The folder's company: read before saving, and save (the save is the
    // trust approval of the written bytes, the company marked reviewed).
    companyGet: (folder: string) =>
      ipcRenderer.invoke(IPC.PROJECT_COMPANY_GET, folder) as Promise<import('../shared/companyFile').CompanyFileView>,
    companySave: (folder: string, company: Record<string, unknown>, expectedHash?: string) =>
      ipcRenderer.invoke(IPC.PROJECT_COMPANY_SAVE, folder, company, expectedHash ?? null) as Promise<import('../shared/companyFile').CompanyFileSaveResult>,
  },
  // A new worktree's preparation notice from main (a Quick Launch worktree,
  // whose composer closes on start): shown as a toast in this window.
  workspacePrepNotice: {
    on: (cb: (notice: import('../shared/gitHandoff').HandoffPrepNotice) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, notice: import('../shared/gitHandoff').HandoffPrepNotice) => cb(notice);
      ipcRenderer.on(IPC.WORKSPACE_PREP_NOTICE, listener);
      return () => { ipcRenderer.removeListener(IPC.WORKSPACE_PREP_NOTICE, listener); };
    },
  },
  // "Preparing" cards of worktrees a person opened (main owns them; the
  // renderer draws them and answers a failed setup).
  workspacePrep: {
    onCard: (cb: (card: import('../shared/workspacePrepCard').WorkspacePrepCard) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, card: import('../shared/workspacePrepCard').WorkspacePrepCard) => cb(card);
      ipcRenderer.on(IPC.WORKSPACE_PREP_EVENT, listener);
      return () => { ipcRenderer.removeListener(IPC.WORKSPACE_PREP_EVENT, listener); };
    },
    list: () => ipcRenderer.invoke(IPC.WORKSPACE_PREP_LIST) as Promise<import('../shared/workspacePrepCard').WorkspacePrepCard[]>,
    decide: (id: string, decision: import('../shared/workspacePrepCard').WorkspacePrepDecision) =>
      ipcRenderer.invoke(IPC.WORKSPACE_PREP_DECIDE, id, decision) as Promise<{ ok: boolean }>,
  },
  // Plugin host (B-1). `list` returns loaded UI plugin summaries + load
  // failures; `rpc` forwards a host-validated bridge request from a plugin
  // iframe to main, where it dispatches through the shared RpcRouter with
  // clientName pinned to the plugin (full permission enforcement applies).
  connectorTerminal: {
    launch: (id: string, agent: 'claude' | 'codex', ptyId: string) => ipcRenderer.invoke(CONNECTOR_TERMINAL_IPC, id, agent, ptyId) as Promise<ConnectorTerminalResult>,
    targets: () => ipcRenderer.invoke(`${CONNECTOR_TERMINAL_IPC}:targets`) as Promise<ConnectorTerminalContext | null>,
  },
  connectorOAuth: {
    action: (action: ConnectorOAuthAction, id: string, consentId?: string, client?: ConnectorOAuthClient, changes?: true) => ipcRenderer.invoke(CONNECTOR_OAUTH_IPC, action, id, consentId, client, changes) as Promise<ConnectorOAuthResult>,
  },
  connectorCatalog: {
    list: (search: string, cursor?: string) => ipcRenderer.invoke(CONNECTOR_CATALOG_IPC, search, cursor) as Promise<ConnectorCatalogResult>,
  },
  connectorChecks: {
    check: (id: string) => ipcRenderer.invoke(CONNECTOR_CHECK_IPC, id) as Promise<ConnectorCheckResult>,
  },
  pluginManagement: {
    list: () => ipcRenderer.invoke(PLUGIN_MANAGEMENT_IPC.list) as Promise<UiPluginInventory>,
    install: (id: string) => ipcRenderer.invoke(PLUGIN_MANAGEMENT_IPC.install, id) as Promise<void>,
    setEnabled: (name: string, enabled: boolean) => ipcRenderer.invoke(PLUGIN_MANAGEMENT_IPC.enabled, name, enabled) as Promise<void>,
    remove: (name: string) => ipcRenderer.invoke(PLUGIN_MANAGEMENT_IPC.remove, name) as Promise<void>,
    onChanged: (callback: (name: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, name: string) => callback(name);
      ipcRenderer.on(PLUGIN_MANAGEMENT_IPC.changed, listener);
      return () => { ipcRenderer.removeListener(PLUGIN_MANAGEMENT_IPC.changed, listener); };
    },
  },
  plugins: {
    frameReady: (pluginName: string, frameName: string, nonce: string) =>
      ipcRenderer.invoke(PLUGIN_FRAME_IPC.ready, pluginName, frameName, nonce) as Promise<boolean>,
    onFrameNavigation: (callback: (frameName: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, frameName: string) => callback(frameName);
      ipcRenderer.on(PLUGIN_FRAME_IPC.navigated, listener);
      return () => { ipcRenderer.removeListener(PLUGIN_FRAME_IPC.navigated, listener); };
    },
    list: () => ipcRenderer.invoke(IPC.PLUGINS_LIST) as Promise<{
      plugins: unknown[];
      failures: Array<{ name: string; errors: string[] }>;
    }>,
    // `hostWorkspaceId` is the workspace the HOST is showing (#922) — a
    // mandatory position with a nullable value, so a future call site cannot
    // silently omit the binding, while a host that genuinely has no workspace
    // yet can still say so. `hostRailPage`: the asking frame is a rail page
    // (the host knows which kind of frame it mounted); omitted for the others.
    rpc: (
      pluginName: string,
      method: string,
      params: Record<string, unknown> | undefined,
      hostWorkspaceId: string | undefined,
      hostRailPage?: boolean,
    ) =>
      ipcRenderer.invoke(IPC.PLUGINS_RPC, pluginName, method, params, hostWorkspaceId, hostRailPage) as Promise<unknown>,
    requestApproval: (pluginName: string) =>
      ipcRenderer.invoke(IPC.PLUGINS_REQUEST_APPROVAL, pluginName) as Promise<{ approved: boolean }>,
    onPaneDecoration: (callback: (decoration: {
      plugin: string;
      paneId: string;
      badge: string | null;
      tooltip?: string;
      color?: string;
    }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, decoration: Parameters<typeof callback>[0]) => callback(decoration);
      ipcRenderer.on(IPC.PLUGIN_PANE_DECORATION, listener);
      return () => { ipcRenderer.removeListener(IPC.PLUGIN_PANE_DECORATION, listener); };
    },
  },
  daemon: {
    onConnected: (callback: (info?: { replaced: boolean }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, info?: { replaced: boolean }) => callback(info);
      ipcRenderer.on('daemon:connected', listener);
      return () => { ipcRenderer.removeListener('daemon:connected', listener); };
    },
    // Phase A — A6. Companion to onConnected. The renderer subscribes to
    // both so its reactive daemon-mode state machine can update when the
    // daemon drops out at runtime (e.g., daemon process dies), not only
    // when it appears for the first time. Used to gate the .txt scrollback
    // write/load IPCs so local-mode users keep their fallback path.
    onDisconnected: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on('daemon:disconnected', listener);
      return () => { ipcRenderer.removeListener('daemon:disconnected', listener); };
    },
    // Issue #54. Respawn-loop telemetry — fired before each backoff so the
    // renderer can show a "Daemon reconnecting (attempt N)…" toast/badge
    // instead of leaving the user with a silent local-only degrade.
    onReconnecting: (callback: (info: { attempt: number; backoffMs: number }) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, info: { attempt: number; backoffMs: number }) => callback(info);
      ipcRenderer.on('daemon:reconnecting', listener);
      return () => { ipcRenderer.removeListener('daemon:reconnecting', listener); };
    },
    // B′ stale-daemon auto-replacement started (session-preserving
    // suspend → respawn → recover). One-shot toast cue: without it the
    // pane freeze + scrollback replay looks like an unexplained glitch.
    onReplacing: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on('daemon:replacing', listener);
      return () => { ipcRenderer.removeListener('daemon:replacing', listener); };
    },
    // Fires once a respawned client is healthy again. Distinct from
    // `onConnected` so the renderer can choose to show recovery UX
    // (e.g. "Daemon reconnected — sessions restored") rather than the
    // cold-boot path.
    onReconnected: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on('daemon:reconnected', listener);
      return () => { ipcRenderer.removeListener('daemon:reconnected', listener); };
    },
    // Budget exhausted — user should be told the app is permanently in
    // local-only mode for this session and that restarting wmux will
    // attempt a fresh daemon launch.
    onRespawnExhausted: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on('daemon:respawn-exhausted', listener);
      return () => { ipcRenderer.removeListener('daemon:respawn-exhausted', listener); };
    },
    /**
     * Resolves once main has finalized the daemon-vs-local decision.
     * Returns `{ connected: bool }` reflecting the CURRENT state at
     * invoke time (so a renderer reloaded after the daemon disconnected
     * mid-session sees the live answer, not a stale "connected at
     * startup" record).
     *
     * Implemented as `ipcRenderer.invoke` rather than a one-shot event
     * listener so renderers created after main already decided — for
     * example, the `mainWindow.reload()` paths used by renderer crash
     * recovery — can still query the state on demand. An event-based
     * promise would deadlock here because the event was already
     * consumed by the previous (now-destroyed) preload instance.
     */
    /** The older daemon the app stayed attached to after an update, or null. */
    keptOlder: (): Promise<{ version: string } | null> => ipcRenderer.invoke(IPC.DAEMON_KEPT_OLDER),
    /** End that daemon and start this version's own; its panes close and are restored. */
    restartKept: (): Promise<boolean> => ipcRenderer.invoke(IPC.DAEMON_RESTART_KEPT),
    whenReady: (): Promise<{ connected: boolean }> =>
      ipcRenderer.invoke('daemon:get-ready-state') as Promise<{ connected: boolean }>,
  },
  mcp: {
    check: () => ipcRenderer.invoke(IPC.MCP_CHECK) as Promise<McpStatusPayload>,
    reregister: () => ipcRenderer.invoke(IPC.MCP_REREGISTER) as Promise<McpStatusPayload>,
    unregister: () => ipcRenderer.invoke(IPC.MCP_UNREGISTER) as Promise<McpStatusPayload>,
    registerTarget: (targetId: string) =>
      ipcRenderer.invoke(IPC.MCP_REGISTER_TARGET, targetId) as Promise<McpRegisterTargetResult>,
    brokerSetting: () => ipcRenderer.invoke(IPC.MCP_BROKER_SETTING_GET) as Promise<BrokerSettingPayload>,
    setBrokerSetting: (setting: BrokerSetting) =>
      ipcRenderer.invoke(IPC.MCP_BROKER_SETTING_SET, setting) as Promise<BrokerSettingPayload>,
  },
  tokenUsage: {
    readQuota: (request?: QuotaReadRequest) =>
      ipcRenderer.invoke(IPC.TOKEN_QUOTA_READ, request) as Promise<QuotaReadResult>,
    agySensorStatus: () => ipcRenderer.invoke(IPC.TOKEN_QUOTA_SENSOR_STATUS) as Promise<AgySensorStatus>,
    installAgySensor: () =>
      ipcRenderer.invoke(IPC.TOKEN_QUOTA_SENSOR_INSTALL) as Promise<AgySensorInstallResult>,
    readInventory: (request: SurfaceInventoryRequest) =>
      ipcRenderer.invoke(IPC.TOKEN_SURFACE_INVENTORY, request) as Promise<ProviderInventory>,
    previewChanges: (request: SurfaceChangeRequest) =>
      ipcRenderer.invoke(IPC.TOKEN_SURFACE_PREVIEW, request) as Promise<SurfacePreview>,
    applyChanges: (request: SurfaceChangeRequest) =>
      ipcRenderer.invoke(IPC.TOKEN_SURFACE_APPLY, request) as Promise<SurfaceApplyResult>,
    listProfiles: () =>
      ipcRenderer.invoke(IPC.TOKEN_PROFILES_LIST) as Promise<SurfaceProfile[]>,
    saveProfile: (nameOrRequest: string | SaveProfileRequest, maybeProviders?: SurfaceProviderId[]) => {
      const payload: SaveProfileRequest =
        typeof nameOrRequest === 'string'
          ? { name: nameOrRequest, providers: maybeProviders }
          : nameOrRequest;
      return ipcRenderer.invoke(IPC.TOKEN_PROFILES_SAVE, payload) as Promise<SaveProfileResult>;
    },
    deleteProfile: (id: string) =>
      ipcRenderer.invoke(IPC.TOKEN_PROFILES_DELETE, { id }) as Promise<boolean>,
    previewProfile: (id: string) =>
      ipcRenderer.invoke(IPC.TOKEN_PROFILES_PREVIEW, { id }) as Promise<ProfilePreviewResult>,
    applyProfile: (id: string) =>
      ipcRenderer.invoke(IPC.TOKEN_PROFILES_APPLY, { id }) as Promise<ProfileApplyAggregateResult>,
    reconcileSurface: (provider: SurfaceProviderId) =>
      ipcRenderer.invoke(IPC.TOKEN_SURFACE_RECONCILE, { provider }) as Promise<SurfaceReconcileResult>,
  },
  firstRun: {
    check: () => ipcRenderer.invoke(IPC.FIRST_RUN_CHECK) as Promise<FirstRunCheckResult>,
    complete: () => ipcRenderer.invoke(IPC.FIRST_RUN_COMPLETE) as Promise<void>,
    dismiss: () => ipcRenderer.invoke(IPC.FIRST_RUN_DISMISS) as Promise<void>,
    reopen: () => ipcRenderer.invoke(IPC.FIRST_RUN_REOPEN) as Promise<FirstRunCheckResult>,
    registerMcp: () => ipcRenderer.invoke(IPC.FIRST_RUN_REGISTER_MCP) as Promise<RegisterMcpResult>,
    agentStatus: () => ipcRenderer.invoke(IPC.FIRST_RUN_AGENT_STATUS) as Promise<AgentSetupStatus[]>,
    agentPlan: (agent: AgentId, paneShell?: string) =>
      ipcRenderer.invoke(IPC.FIRST_RUN_AGENT_PLAN, agent, paneShell) as Promise<AgentSetupPlan>,
    setAgentPath: (agent: AgentId, input: string | null) =>
      ipcRenderer.invoke(IPC.FIRST_RUN_AGENT_SET_PATH, agent, input) as Promise<SetAgentPathResult>,
    startSampleTask: (payload: SampleTaskStartPayload) =>
      ipcRenderer.invoke(IPC.FIRST_RUN_START_SAMPLE_TASK, payload) as Promise<void>,
    checkFolder: (folder: string) =>
      ipcRenderer.invoke(IPC.FIRST_RUN_CHECK_FOLDER, folder) as Promise<FirstRunFolderCheck>,
    firstBot: (req: FirstBotRequest) =>
      ipcRenderer.invoke(IPC.FIRST_RUN_FIRST_BOT, req) as Promise<FirstBotResult>,
    onSampleTaskReady: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on(IPC.FIRST_RUN_SAMPLE_TASK_READY, listener);
      return () => { ipcRenderer.removeListener(IPC.FIRST_RUN_SAMPLE_TASK_READY, listener); };
    },
    onSampleTaskTimeout: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on(IPC.FIRST_RUN_SAMPLE_TASK_TIMEOUT, listener);
      return () => { ipcRenderer.removeListener(IPC.FIRST_RUN_SAMPLE_TASK_TIMEOUT, listener); };
    },
  },
  // Phase 1.5 — Claude Code plugin signal-health push. Main fires whenever
  // SignalLatencyMeter stats change (throttled to 1Hz). Payload mirrors
  // `LatencyStats` from src/main/hooks/SignalLatencyMeter.ts. Mirrored here
  // to avoid a renderer→main type import; renderer uses the structural
  // shape only.
  signalHealth: {
    onUpdate: (
      callback: (stats: {
        total: number;
        count: number;
        p50: number | null;
        p95: number | null;
        lastSignalAt: number | null;
        perAgent: Record<string, number>;
        workspaceMatchRate: { matched: number; missed: number };
      }) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        stats: {
          total: number;
          count: number;
          p50: number | null;
          p95: number | null;
          lastSignalAt: number | null;
          perAgent: Record<string, number>;
          workspaceMatchRate: { matched: number; missed: number };
        },
      ) => callback(stats);
      ipcRenderer.on(IPC.SIGNAL_HEALTH_UPDATE, listener);
      return () => { ipcRenderer.removeListener(IPC.SIGNAL_HEALTH_UPDATE, listener); };
    },
  },
  // Phase 2 — Anthropic 5h/7d usage meter. Push channel from UsagePoller.
  // Shape mirrors `PollerState` from src/main/claude/UsagePoller.ts.
  // The renderer treats the snapshot as opaque: it's read but never
  // mutated, and the access token is intentionally absent from the
  // payload (the poller strips it before emitting).
  usage: {
    onUpdate: (
      callback: (state: {
        status:
          | 'idle'
          | 'ok'
          | 'token-missing'
          | 'unauthorized'
          | 'http-error'
          | 'network-error'
          | 'read-error';
        snapshot: {
          sessionPct?: number;
          sessionResetEpochSec?: number;
          weeklyPct?: number;
          weeklyResetEpochSec?: number;
          fetchedAtMs: number;
          scoped?: Array<{
            kind: string;
            group: string;
            pct: number;
            resetEpochSec: number | null;
            scope: string | null;
          }>;
        } | null;
        lastError: string | null;
        subscriptionType: string | null;
      }) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        state: Parameters<typeof callback>[0],
      ) => callback(state);
      ipcRenderer.on(IPC.USAGE_UPDATE, listener);
      return () => { ipcRenderer.removeListener(IPC.USAGE_UPDATE, listener); };
    },
    /** Toggle the poller on/off. Persisted in uiSlice and synced to
     *  main on every change. Main starts/stops the interval. */
    setEnabled: (enabled: boolean) => ipcRenderer.send(IPC.USAGE_TOGGLE, enabled),
    /** Manual refresh. UI is responsible for the 5-minute cooldown. */
    refresh: () => ipcRenderer.send(IPC.USAGE_REFRESH),
    /** The usage reserve setting (main persists and enforces it). */
    reserve: {
      get: () => ipcRenderer.invoke(IPC.USAGE_RESERVE_GET) as Promise<{ enabled: boolean }>,
      set: (enabled: boolean) => ipcRenderer.invoke(IPC.USAGE_RESERVE_SET, enabled) as Promise<{ ok: boolean }>,
    },
  },
  /** Whether install approvals note packages the project lacks (shared/newPackageNote.ts). */
  newPackageNote: {
    get: () => ipcRenderer.invoke(NEW_PACKAGE_NOTE_IPC.GET) as Promise<{ enabled: boolean }>,
    set: (enabled: boolean) => ipcRenderer.invoke(NEW_PACKAGE_NOTE_IPC.SET, enabled) as Promise<{ ok: boolean }>,
  },
  /** Whether new panes let Claude send files to the phone (shared/claudeFileSend.ts). */
  claudeFileSend: {
    get: () => ipcRenderer.invoke(CLAUDE_FILE_SEND_IPC.GET) as Promise<{ enabled: boolean }>,
    set: (enabled: boolean) => ipcRenderer.invoke(CLAUDE_FILE_SEND_IPC.SET, enabled) as Promise<{ ok: boolean }>,
  },
  // N4 — agents whose sign-in was lost (shared/agentAuthLost), one entry per
  // agent and account; `loginState` asks the agent's own status for an entry
  // main already holds (main drops the entry when it says signed in).
  agentAuth: {
    list: () => ipcRenderer.invoke(IPC.AGENT_AUTH_LOST_LIST) as Promise<AuthLostEntry[]>,
    onChanged: (callback: (entries: AuthLostEntry[]) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, entries: AuthLostEntry[]) => callback(entries);
      ipcRenderer.on(IPC.AGENT_AUTH_LOST_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.AGENT_AUTH_LOST_CHANGED, listener); };
    },
    // Whether panes stopped by an expired sign-in are continued once the account works, and which never are.
    setContinue: (state: ContinueAfterSignIn) =>
      ipcRenderer.invoke(IPC.AGENT_AUTH_SET_CONTINUE, state) as Promise<{ ok: boolean }>,
    loginState: (key: string) =>
      ipcRenderer.invoke(IPC.AGENT_AUTH_LOGIN_STATE, key) as Promise<{ known: false } | { known: true; signedIn: boolean | null }>,
  },
  // Named resource leases (shared/leases), display only: `list` hydrates on
  // boot and reconnect, `onChanged` streams one name at a time (row null =
  // the name is free).
  leases: {
    list: () => ipcRenderer.invoke(IPC.LEASE_LIST) as Promise<LeaseRow[]>,
    onChanged: (callback: (payload: { name: string; row: LeaseRow | null }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: { name: string; row: LeaseRow | null }) => callback(payload);
      ipcRenderer.on(IPC.LEASE_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.LEASE_CHANGED, listener); };
    },
  },
  // Pane usage-limit pause (shared/usageLimit). The daemon owns the state;
  // `list` hydrates on boot, `onChanged` streams per-pane changes (null =
  // cleared), `update` edits one pane (auto-resume, dismiss, resume now).
  usageLimit: {
    list: () => ipcRenderer.invoke(IPC.USAGE_LIMIT_LIST) as Promise<PaneUsageLimit[]>,
    onChanged: (callback: (payload: { ptyId: string; limit: PaneUsageLimit | null }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: { ptyId: string; limit: PaneUsageLimit | null }) =>
        callback(payload);
      ipcRenderer.on(IPC.USAGE_LIMIT_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.USAGE_LIMIT_CHANGED, listener); };
    },
    update: (ptyId: string, patch: PaneUsageLimitPatch) =>
      ipcRenderer.invoke(IPC.USAGE_LIMIT_UPDATE, { ptyId, patch }) as Promise<{ ok: boolean }>,
    // Each pane's 5-hour window from its statusline: the boot read, then the whole map on each change.
    windows: () => ipcRenderer.invoke(IPC.USAGE_LIMIT_WINDOWS_LIST) as Promise<Record<string, PaneUsageWindow>>,
    onWindows: (callback: (windows: Record<string, PaneUsageWindow>) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, windows: Record<string, PaneUsageWindow>) => callback(windows);
      ipcRenderer.on(IPC.USAGE_LIMIT_WINDOWS, listener);
      return () => { ipcRenderer.removeListener(IPC.USAGE_LIMIT_WINDOWS, listener); };
    },
  },
  // Codex panes waiting on their provider (shared/providerWait). The daemon
  // owns the state; `list` hydrates on boot, `onChanged` streams per-pane
  // changes (null = cleared). Shown only, never acted on.
  providerWait: {
    list: () => ipcRenderer.invoke(IPC.PROVIDER_WAIT_LIST) as Promise<Array<{ ptyId: string; wait: PaneProviderWait }>>,
    onChanged: (callback: (payload: { ptyId: string; wait: PaneProviderWait | null }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: { ptyId: string; wait: PaneProviderWait | null }) =>
        callback(payload);
      ipcRenderer.on(IPC.PROVIDER_WAIT_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.PROVIDER_WAIT_CHANGED, listener); };
    },
  },
  // External sessions (shared/externalSessions.ts): agents running outside
  // wmux, status only. `onChanged` always carries the full list.
  externalSessions: {
    list: () => ipcRenderer.invoke(EXTERNAL_SESSIONS_IPC.list) as Promise<ExternalSession[]>,
    hide: (id: string) => ipcRenderer.invoke(EXTERNAL_SESSIONS_IPC.hide, id) as Promise<void>,
    onChanged: (callback: (sessions: ExternalSession[]) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, sessions: ExternalSession[]) => callback(sessions);
      ipcRenderer.on(EXTERNAL_SESSIONS_IPC.changed, listener);
      return () => { ipcRenderer.removeListener(EXTERNAL_SESSIONS_IPC.changed, listener); };
    },
  } satisfies ExternalSessionsApi,
  // Voice dictation (shared/dictation): the model's state and its one-time
  // download (called only from the owner's consent), the engine's assets,
  // and the microphone's OS access.
  dictation: {
    status: () => ipcRenderer.invoke(IPC.DICTATION_STATUS) as Promise<DictationModelState>,
    download: () => ipcRenderer.invoke(IPC.DICTATION_DOWNLOAD) as Promise<DictationModelState>,
    cancel: () => ipcRenderer.invoke(IPC.DICTATION_CANCEL) as Promise<void>,
    assets: () => ipcRenderer.invoke(IPC.DICTATION_ASSETS) as Promise<DictationAssetsResult>,
    micAccess: () => ipcRenderer.invoke(IPC.DICTATION_MIC_ACCESS) as Promise<DictationMicAccess>,
    onState: (callback: (state: DictationModelState) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: DictationModelState) => callback(state);
      ipcRenderer.on(IPC.DICTATION_STATE, listener);
      return () => { ipcRenderer.removeListener(IPC.DICTATION_STATE, listener); };
    },
  },
  // Workspace settle / snooze (shared/workspaceSettle). Main owns the state;
  // `get` hydrates on boot, `onChanged` streams the snapshot and the changes
  // behind it, `command` sends the user's verbs (settle, snooze, undo, ...).
  workspaceSettle: {
    get: () => ipcRenderer.invoke(IPC.WORKSPACE_SETTLE_GET) as Promise<WorkspaceSettleSnapshot>,
    command: (command: WorkspaceSettleCommand) =>
      ipcRenderer.invoke(IPC.WORKSPACE_SETTLE_COMMAND, command) as Promise<WorkspaceSettleCommandResult>,
    onChanged: (callback: (payload: WorkspaceSettleChangedPayload) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: WorkspaceSettleChangedPayload) => callback(payload);
      ipcRenderer.on(IPC.WORKSPACE_SETTLE_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.WORKSPACE_SETTLE_CHANGED, listener); };
    },
  },
  window: {
    hide: () => ipcRenderer.send(IPC.WINDOW_HIDE),
    // T6 Notification System Expansion — recall the user via the Windows
    // taskbar attention flash (dock bounce on macOS) when a notification
    // arrives while the window is unfocused. Main-side guard:
    // `BrowserWindow.isDestroyed()` is checked before the native call, so
    // post-shutdown sends are silently dropped. Main also clears the flash
    // automatically on `'focus'`, so callers do not need to send a paired
    // `flashFrame(false)` after the user reacts.
    flashFrame: (on: boolean) => {
      ipcRenderer.send(IPC.WINDOW_FLASH_FRAME, on);
    },
    // Bridge redesign — restyle the Windows titleBarOverlay (native window
    // controls drawn over the custom titlebar) to match the active theme.
    // Main validates the payload and no-ops on non-Windows platforms.
    setTitleBarOverlay: (opts: { color: string; symbolColor: string }) => {
      ipcRenderer.send(IPC.WINDOW_SET_TITLEBAR_OVERLAY, opts);
    },
    // Window glass: match the app's appearance to the theme so the material
    // behind the window has the theme's tone, or 'system' with glass off.
    // Main validates it.
    setAppearance: (appearance: 'dark' | 'light' | 'system') => {
      ipcRenderer.send(IPC.WINDOW_SET_APPEARANCE, appearance);
    },
    // Windows window glass: switch the acrylic material for a glass level.
    // The colour pair is the solid overlay colour the frame paints with glass
    // off (overlayColors()). Main validates it and no-ops off Windows.
    setGlass: (opts: { level: 'off' | 'soft' | 'clear'; color?: string; symbolColor?: string }) => {
      ipcRenderer.send(IPC.WINDOW_SET_GLASS, opts);
    },
    // Whole-interface zoom (#822): push the persisted factor to main, which
    // scales the renderer and re-places the native chrome. The overlay color
    // pair is the same theme colors sent to setTitleBarOverlay (Windows only).
    setUiScale: (opts: { factor: number; color?: string; symbolColor?: string }) => {
      ipcRenderer.send(IPC.WINDOW_SET_UI_SCALE, opts);
    },
    /** macOS titlebar reserve: mount-time fullscreen state (pull). */
    isFullScreen: () => ipcRenderer.invoke(IPC.WINDOW_IS_FULLSCREEN) as Promise<boolean>,
    /** macOS titlebar reserve: live fullscreen transitions (push). */
    onFullscreenChanged: (cb: (fullscreen: boolean) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, payload: { fullscreen?: boolean }) =>
        cb(payload?.fullscreen === true);
      ipcRenderer.on(IPC.WINDOW_FULLSCREEN_CHANGED, listener);
      return () => ipcRenderer.removeListener(IPC.WINDOW_FULLSCREEN_CHANGED, listener);
    },
    /** Sheet frame: mount-time maximized state (pull). */
    isMaximized: () => ipcRenderer.invoke(IPC.WINDOW_IS_MAXIMIZED) as Promise<boolean>,
    /** Sheet frame: live maximize / unmaximize transitions (push). */
    onMaximizedChanged: (cb: (maximized: boolean) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, payload: { maximized?: boolean }) =>
        cb(payload?.maximized === true);
      ipcRenderer.on(IPC.WINDOW_MAXIMIZED_CHANGED, listener);
      return () => ipcRenderer.removeListener(IPC.WINDOW_MAXIMIZED_CHANGED, listener);
    },
    /**
     * #882 — is anyone looking at this window (not minimized, not hidden to
     * tray, screen not locked)? Mount-time pull; the push below carries the
     * transitions. Feeds the #766 viewer-visibility report, whose window term
     * was dead on Windows because `document.visibilityState` never reports any
     * of those states there.
     */
    isDisplayed: () => ipcRenderer.invoke(IPC.WINDOW_IS_DISPLAYED) as Promise<boolean>,
    /** #882 — live transitions of the above (push). */
    onDisplayedChanged: (cb: (displayed: boolean) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, payload: { displayed?: boolean }) =>
        cb(payload?.displayed === true);
      ipcRenderer.on(IPC.WINDOW_DISPLAYED_CHANGED, listener);
      return () => ipcRenderer.removeListener(IPC.WINDOW_DISPLAYED_CHANGED, listener);
    },
  },
  events: {
    /**
     * One-way publish of a pane lifecycle event to the main-process EventBus.
     * Caller passes a partial event object (`type`, `workspaceId`, plus
     * type-specific fields); main stamps `seq` and `ts`. Failures are
     * swallowed — telemetry must never break a state mutation.
     */
    publish: (input: { type: string; workspaceId: string; [k: string]: unknown }) =>
      ipcRenderer.send(IPC.EVENTS_PUBLISH, input),
  },
  scrollback: {
    dump: (surfaceId: string, content: string) =>
      ipcRenderer.invoke(IPC.SCROLLBACK_DUMP, surfaceId, content),
    load: (surfaceId: string) =>
      ipcRenderer.invoke(IPC.SCROLLBACK_LOAD, surfaceId) as Promise<string | null>,
  },
  updater: {
    checkForUpdates: () =>
      ipcRenderer.invoke(IPC.UPDATE_CHECK) as Promise<{ status: string }>,
    // #1525 — `installAnyway` is the Smart App Control warning's "Install
    // anyway" action: it skips that one pre-quit check for this call only.
    installUpdate: (opts?: { installAnyway?: boolean }) =>
      ipcRenderer.invoke(IPC.UPDATE_INSTALL, opts),
    // #866 — collect (and clear) the reason a previous install was refused.
    // Pulled by an always-mounted renderer surface, because the push-on-boot
    // version landed in a window whose only listener was the Settings panel.
    takeRefusedInstall: () =>
      ipcRenderer.invoke(IPC.UPDATE_TAKE_REFUSED_INSTALL) as Promise<string | null>,
    // #897 — what is downloaded and waiting. A READ, not a take: still true
    // after you look, and stays true until the install actually happens.
    getPendingInstall: () =>
      ipcRenderer.invoke(IPC.UPDATE_GET_PENDING_INSTALL) as Promise<
        { version: string; currentVersion: string } | null
      >,
    // What Settings › Updates says without an event: updates off for this
    // instance (data suffix), or a published update that failed verification.
    /** Whether installing now can leave the running panes alone. */
    keepsPanes: () => ipcRenderer.invoke(IPC.UPDATE_KEEPS_PANES) as Promise<boolean>,
    getNotice: () =>
      ipcRenderer.invoke(IPC.UPDATE_GET_NOTICE) as Promise<
        { instanceDisabled: boolean; verifyFailedVersion: string | null }
      >,
    onUpdateAvailable: (callback: (data: { status: string; releaseName?: string }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: { status: string; releaseName?: string }) =>
        callback(data);
      ipcRenderer.on(IPC.UPDATE_AVAILABLE, listener);
      return () => { ipcRenderer.removeListener(IPC.UPDATE_AVAILABLE, listener); };
    },
    onUpdateNotAvailable: (callback: (data: { status: string }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: { status: string }) =>
        callback(data);
      ipcRenderer.on(IPC.UPDATE_NOT_AVAILABLE, listener);
      return () => { ipcRenderer.removeListener(IPC.UPDATE_NOT_AVAILABLE, listener); };
    },
    onUpdateError: (callback: (data: { status: string; message: string; source?: 'install'; code?: 'in-progress' | 'smart-app-control' | 'verify-failed'; releaseName?: string }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: { status: string; message: string; source?: 'install'; code?: 'in-progress' | 'smart-app-control' | 'verify-failed'; releaseName?: string }) =>
        callback(data);
      ipcRenderer.on(IPC.UPDATE_ERROR, listener);
      return () => { ipcRenderer.removeListener(IPC.UPDATE_ERROR, listener); };
    },
    onUpdateProgress: (callback: (data: { status: string; percent: number | null }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: { status: string; percent: number | null }) =>
        callback(data);
      ipcRenderer.on(IPC.UPDATE_DOWNLOAD, listener);
      return () => { ipcRenderer.removeListener(IPC.UPDATE_DOWNLOAD, listener); };
    },
  },
};

// File drag-and-drop: capture in preload where File.path is accessible
/** Asks main for a token naming this drop's paths (memoized; null when main refuses). */
type RegisterDrop = () => Promise<string | null>;
const fileDropCallbacks: ((paths: string[], registerDrop: RegisterDrop) => void)[] = [];

document.addEventListener('DOMContentLoaded', () => {
  document.addEventListener('dragover', (e) => {
    if (!isFileDrag(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  document.addEventListener('drop', (e) => {
    if (!isFileDrag(e.dataTransfer)) return;
    e.preventDefault();
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;
    const paths: string[] = [];
    for (let i = 0; i < files.length; i++) {
      const filePath = webUtils.getPathForFile(files[i]);
      if (filePath) paths.push(filePath);
    }
    if (paths.length > 0) {
      // Only paths from a real OS drop can be registered: this closure is the
      // one way to name them to main (a send to another PC's pane uses it).
      let token: Promise<string | null> | null = null;
      const registerDrop: RegisterDrop = () => {
        token ??= (ipcRenderer.invoke(IPC.REMOTE_DROP_REGISTER, paths) as Promise<string | null>).catch(() => null);
        return token;
      };
      fileDropCallbacks.forEach((cb) => cb(paths, registerDrop));
    }
  });
});

(electronAPI as Record<string, unknown>).onFileDrop = (callback: (paths: string[], registerDrop: RegisterDrop) => void) => {
  fileDropCallbacks.push(callback);
  return () => {
    const idx = fileDropCallbacks.indexOf(callback);
    if (idx >= 0) fileDropCallbacks.splice(idx, 1);
  };
};

// Phase 2.2 — MCP plugin permission approval bridge.
// #898 — main fires this once at startup when a Claude Code plugin install is
// still running a bridge that forces a permission prompt. Read-only report:
// wmux never edits another tool's plugin cache, so the renderer's job is to
// tell the user which command fixes it.
(electronAPI as Record<string, unknown>).onStalePluginGate = (
  callback: (
    found: Array<{
      pluginKey: string;
      version: string;
      installPath: string;
      updateCommand: string;
    }>,
  ) => void,
) => {
  const listener = (_event: unknown, found: Parameters<typeof callback>[0]) => callback(found);
  ipcRenderer.on(IPC.PLUGIN_GATE_STALE, listener);
  return () => {
    ipcRenderer.removeListener(IPC.PLUGIN_GATE_STALE, listener);
  };
};

(electronAPI as Record<string, unknown>).claimPortableDataNotice = (): Promise<boolean> =>
  ipcRenderer.invoke(IPC.PORTABLE_DATA_NOTICE_CLAIM);

// Main fires PERMISSION_PROMPT_OPEN with the ApprovalPromptInfo payload
// when an unconfirmed plugin needs the user's approval; the renderer's
// PermissionApprovalDialog renders it and sends the decision back via
// PERMISSION_PROMPT_RESOLVE. Both channels are shape-validated downstream
// so a stale renderer can't corrupt the queue.
(electronAPI as Record<string, unknown>).permissionPrompt = {
  onOpen: (
    callback: (info: {
      promptId: string;
      clientName: string;
      declaredCapabilities: string[];
      rationale?: string;
    }) => void,
  ) => {
    const listener = (_event: unknown, info: Parameters<typeof callback>[0]) => callback(info);
    ipcRenderer.on(IPC.PERMISSION_PROMPT_OPEN, listener);
    return () => {
      ipcRenderer.removeListener(IPC.PERMISSION_PROMPT_OPEN, listener);
    };
  },
  // `opts.remember` ("Always on this pane", browser-action prompts only) is
  // added to the payload only when set, so every other resolve is unchanged.
  resolve: (promptId: string, approved: boolean, opts?: { remember?: boolean }) =>
    ipcRenderer.invoke(IPC.PERMISSION_PROMPT_RESOLVE, {
      promptId,
      approved,
      ...(opts?.remember === true && { remember: true }),
    }) as Promise<{ ok: boolean; error?: string }>,
  onClosed: (callback: (payload: { promptId: string }) => void) => {
    const listener = (_event: unknown, payload: { promptId: string }) => callback(payload);
    ipcRenderer.on(IPC.PERMISSION_PROMPT_CLOSED, listener);
    return () => {
      ipcRenderer.removeListener(IPC.PERMISSION_PROMPT_CLOSED, listener);
    };
  },
};

// browser_request_help — main pushes an open help request over
// BROWSER_HELP_OPEN, the renderer answers Done / Cancel over
// BROWSER_HELP_RESOLVE, and BROWSER_HELP_CLOSED clears the row whatever settled
// it (the human, the page condition, or main's deadline). Same three-channel
// shape as permissionPrompt above, for the same reason: the payload is an
// agent-authored string with a two-button answer, so it never touches the
// RPC_COMMAND path.
(electronAPI as Record<string, unknown>).browserHelp = {
  onOpen: (callback: (info: BrowserHelpRequestInfo) => void) => {
    const listener = (_event: unknown, info: BrowserHelpRequestInfo) => callback(info);
    ipcRenderer.on(IPC.BROWSER_HELP_OPEN, listener);
    return () => {
      ipcRenderer.removeListener(IPC.BROWSER_HELP_OPEN, listener);
    };
  },
  resolve: (requestId: string, outcome: BrowserHelpOutcome) =>
    ipcRenderer.invoke(IPC.BROWSER_HELP_RESOLVE, { requestId, outcome }) as Promise<{
      ok: boolean;
      error?: string;
    }>,
  onClosed: (callback: (payload: { requestId: string }) => void) => {
    const listener = (_event: unknown, payload: { requestId: string }) => callback(payload);
    ipcRenderer.on(IPC.BROWSER_HELP_CLOSED, listener);
    return () => {
      ipcRenderer.removeListener(IPC.BROWSER_HELP_CLOSED, listener);
    };
  },
};

// LanLink PR-2 — dedicated channel for materialized read-only REMOTE inbox
// items. Mirrors the permissionPrompt bridge: main pushes over IPC.LANLINK_REMOTE
// and the renderer's useRemoteInboxBridge projects into the remoteInbox slice.
// A dedicated channel (NOT RPC_COMMAND) keeps a remote message structurally
// unable to reach submitToPty / the a2a execute funnel.
(electronAPI as Record<string, unknown>).lanlink = {
  onRemote: (callback: (item: RemoteInboxItem) => void) => {
    const listener = (_event: unknown, item: RemoteInboxItem) => callback(item);
    ipcRenderer.on(IPC.LANLINK_REMOTE, listener);
    return () => {
      ipcRenderer.removeListener(IPC.LANLINK_REMOTE, listener);
    };
  },
  // Renderer → main replay request. Fire AFTER the onRemote listener is
  // installed so main re-pulls the full inbox from cursor 0 (reload / cold-start
  // recovery; the renderer's isNew guard dedups).
  requestResync: () => {
    ipcRenderer.send(IPC.LANLINK_RESYNC);
  },
  // LanLink PR-3 control plane (Settings → LanLink section). Request/response via
  // invoke (mirrors mcp). status reads daemon enable/NIC state + live NICs;
  // configure applies a partial enable/NIC update and echoes the new status.
  status: () => ipcRenderer.invoke(IPC.LANLINK_STATUS) as Promise<LanLinkStatus>,
  configure: (patch: LanLinkConfigurePatch) =>
    ipcRenderer.invoke(IPC.LANLINK_CONFIGURE, patch) as Promise<LanLinkStatus>,
  // The listener state may have changed (a nudge: re-read status). Returns an unsubscribe fn.
  onStatusChanged: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on(IPC.LANLINK_STATUS_CHANGED, listener);
    return () => {
      ipcRenderer.removeListener(IPC.LANLINK_STATUS_CHANGED, listener);
    };
  },
  // LanLink PR-5 pairing/peer control plane (Settings → LanLink pairing section).
  // Outbound-only (pair/send) + read-only queries; structurally unable to reach a
  // local PTY. Extends THIS literal in place (never a second .lanlink assignment).
  pairBegin: () => ipcRenderer.invoke(IPC.LANLINK_PAIR_BEGIN) as Promise<LanLinkPairBeginResult>,
  pairStatus: () => ipcRenderer.invoke(IPC.LANLINK_PAIR_STATUS) as Promise<LanLinkPairingStatus>,
  pairCancel: () => ipcRenderer.invoke(IPC.LANLINK_PAIR_CANCEL) as Promise<{ ok: true }>,
  pairJoin: (args: LanLinkPairJoinArgs) =>
    ipcRenderer.invoke(IPC.LANLINK_PAIR_JOIN, args) as Promise<LanLinkJoinResult>,
  send: (args: LanLinkSendArgs) =>
    ipcRenderer.invoke(IPC.LANLINK_SEND, args) as Promise<{ ok: true }>,
  peersList: () => ipcRenderer.invoke(IPC.LANLINK_PEERS_LIST) as Promise<LanLinkPeersListResult>,
  peersRemove: (peerUuid: string) =>
    ipcRenderer.invoke(IPC.LANLINK_PEERS_REMOVE, peerUuid) as Promise<{ ok: true }>,
};

// Firewall and port problems of the listeners other PCs reach. The Fix and
// Remove each show one OS consent prompt; main refuses them from anything but
// the main window.
(electronAPI as Record<string, unknown>).netFirewall = {
  status: (listener: FirewallListener, fresh?: boolean) =>
    ipcRenderer.invoke(IPC.NET_FIREWALL_STATUS, listener, fresh === true) as Promise<InboundStatusView>,
  listenProblem: (listener: FirewallListener) =>
    ipcRenderer.invoke(IPC.NET_LISTEN_PROBLEM, listener) as Promise<ListenProblemReport | null>,
  fix: (listener: FirewallListener) => ipcRenderer.invoke(IPC.NET_FIREWALL_FIX, listener) as Promise<FirewallActionResult>,
  remove: (listener: FirewallListener) => ipcRenderer.invoke(IPC.NET_FIREWALL_REMOVE, listener) as Promise<FirewallActionResult>,
  open: (which: 'firewall' | 'network', page?: NetworkSettingsUri) =>
    (page === undefined ? ipcRenderer.invoke(IPC.NET_FIREWALL_OPEN, which) : ipcRenderer.invoke(IPC.NET_FIREWALL_OPEN, which, page)) as Promise<{ ok: boolean }>,
};

// Cross-host A2A control plane (Settings → LAN). Request/response via invoke,
// mirroring .lanlink above; the daemon re-validates every argument.
(electronAPI as Record<string, unknown>).a2aRemote = {
  status: () => ipcRenderer.invoke(IPC.A2A_REMOTE_STATUS) as Promise<A2aRemoteStatus>,
  configure: (patch: { enabled?: boolean; port?: number }) =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_CONFIGURE, patch) as Promise<A2aRemoteStatus>,
  pairBegin: () => ipcRenderer.invoke(IPC.A2A_REMOTE_PAIR_BEGIN) as Promise<A2aRemotePairBeginResult>,
  pairCancel: () => ipcRenderer.invoke(IPC.A2A_REMOTE_PAIR_CANCEL) as Promise<{ ok: true }>,
  pairStatus: () => ipcRenderer.invoke(IPC.A2A_REMOTE_PAIR_STATUS) as Promise<A2aRemotePairStatus>,
  join: (invite: string) => ipcRenderer.invoke(IPC.A2A_REMOTE_JOIN, invite) as Promise<A2aRemoteJoinResult>,
  hostsList: () => ipcRenderer.invoke(IPC.A2A_REMOTE_HOSTS_LIST) as Promise<A2aRemoteHostsListResult>,
  hostsRemove: (hostId: string) =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_HOSTS_REMOVE, hostId) as Promise<A2aRemoteHostsRemoveResult>,
  peersList: () => ipcRenderer.invoke(IPC.A2A_REMOTE_PEERS_LIST) as Promise<A2aRemotePeersListResult>,
  peersRevoke: (peerId: string) => ipcRenderer.invoke(IPC.A2A_REMOTE_PEERS_REVOKE, peerId) as Promise<{ ok: boolean }>,
  discoverOpen: (params: A2aDiscoverOpenParams = {}) =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_DISCOVER_OPEN, params) as Promise<A2aDiscoverOpenResult>,
  discoverClose: () => ipcRenderer.invoke(IPC.A2A_REMOTE_DISCOVER_CLOSE) as Promise<A2aDiscoverCloseResult>,
  discoverStatus: () => ipcRenderer.invoke(IPC.A2A_REMOTE_DISCOVER_STATUS) as Promise<A2aDiscoverStatus>,
  discoverDecide: (params: A2aDiscoverDecideParams) =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_DISCOVER_DECIDE, params) as Promise<A2aDiscoverDecideResult>,
  discoverScan: () => ipcRenderer.invoke(IPC.A2A_REMOTE_DISCOVER_SCAN) as Promise<A2aDiscoverScanResult>,
  discoverConnect: (params: A2aDiscoverConnectParams) =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_DISCOVER_CONNECT, params) as Promise<A2aDiscoverConnectResult>,
  discoverOutgoingStatus: () =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_DISCOVER_OUTGOING_STATUS) as Promise<A2aDiscoverOutgoingStatus>,
  discoverOutgoingCancel: () =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_DISCOVER_OUTGOING_CANCEL) as Promise<A2aDiscoverOutgoingCancelResult>,
  discoverOutgoingConfirm: () =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_DISCOVER_OUTGOING_CONFIRM) as Promise<A2aDiscoverOutgoingConfirmResult>,
  snapshot: (snapshot: A2aRemotePaneSnapshot) =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_SNAPSHOT, snapshot) as Promise<{ ok: boolean }>,
  exposureGet: (hostId: string) =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_EXPOSURE_GET, hostId) as Promise<A2aRemoteExposureGetResult>,
  exposureSet: (hostId: string, workspaceIds: string[], paneIds: Record<string, string[]>, brain: boolean, expected?: A2aRemoteExposureGetResult['exposure']) =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_EXPOSURE_SET, hostId, workspaceIds, paneIds, brain, expected) as Promise<A2aRemoteExposureSetResult>,
  spawnPolicyGet: () => ipcRenderer.invoke(IPC.A2A_REMOTE_SPAWN_POLICY_GET) as Promise<{ policy: A2aSpawnPolicyV1 }>,
  spawnPolicySet: (policy: A2aSpawnPolicyV1) =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_SPAWN_POLICY_SET, policy) as Promise<A2aSpawnPolicySetResult>,
  spawnRequestsList: () =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_SPAWN_REQUESTS_LIST) as Promise<{ requests: A2aSpawnRequestSummary[] }>,
  approvalsGet: () =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_APPROVALS_GET) as Promise<{ hosts: Record<string, A2aApprovalExposure>; damaged: boolean }>,
  approvalsSet: (hostId: string, exposure: 'off' | A2aApprovalExposure, expected?: 'off' | A2aApprovalExposure) =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_APPROVALS_SET, hostId, exposure, expected) as Promise<{ ok: true; hosts: Record<string, A2aApprovalExposure> } | { ok: false; error: string; conflict?: true }>,
  spawnAsk: (ask: A2aSpawnUiAsk) => ipcRenderer.invoke(IPC.A2A_REMOTE_SPAWN_ASK, ask) as Promise<A2aSpawnAskResult>,
  spawnOutgoing: () => ipcRenderer.invoke(IPC.A2A_REMOTE_SPAWN_OUTGOING) as Promise<A2aSpawnOutgoingList>,
  hostsExposed: (hostId: string) =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_HOSTS_EXPOSED, hostId) as Promise<A2aRemoteHostsExposedResult>,
  linksList: () => ipcRenderer.invoke(IPC.A2A_REMOTE_LINKS_LIST) as Promise<A2aRemoteLinksListResult>,
  linksPropose: (params: A2aRemoteLinkProposeParams) =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_LINKS_PROPOSE, params) as Promise<A2aRemoteLinkResult>,
  linksAccept: (linkId: string) => ipcRenderer.invoke(IPC.A2A_REMOTE_LINKS_ACCEPT, linkId) as Promise<A2aRemoteLinkResult>,
  linksReject: (linkId: string) => ipcRenderer.invoke(IPC.A2A_REMOTE_LINKS_REJECT, linkId) as Promise<A2aRemoteLinkResult>,
  linksRevoke: (linkId: string) => ipcRenderer.invoke(IPC.A2A_REMOTE_LINKS_REVOKE, linkId) as Promise<A2aRemoteLinkResult>,
  linksRefresh: (linkId: string) => ipcRenderer.invoke(IPC.A2A_REMOTE_LINKS_REFRESH, linkId) as Promise<A2aRemoteLinkResult>,
  offersList: () => ipcRenderer.invoke(IPC.A2A_REMOTE_OFFERS_LIST) as Promise<A2aRemoteOffersListResult>,
  offersAccept: (params: A2aRemoteOfferAcceptParams) =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_OFFERS_ACCEPT, params) as Promise<A2aRemoteOfferResult>,
  offersDecline: (offerId: string) => ipcRenderer.invoke(IPC.A2A_REMOTE_OFFERS_DECLINE, offerId) as Promise<A2aRemoteOfferResult>,
  offersCreate: (params: A2aRemoteOfferShareParams) =>
    ipcRenderer.invoke(IPC.A2A_REMOTE_OFFERS_CREATE, params) as Promise<A2aRemoteOfferCreateResult>,
  offersWithdraw: (offerId: string) => ipcRenderer.invoke(IPC.A2A_REMOTE_OFFERS_WITHDRAW, offerId) as Promise<A2aRemoteOfferResult>,
  /** Link nudges, and share offer nudges (`a2a.remote.offer.changed`). */
  onLinkEvent: (callback: (event: A2aRemoteLinkEvent | A2aRemoteOfferEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: A2aRemoteLinkEvent | A2aRemoteOfferEvent) => callback(payload);
    ipcRenderer.on(IPC.A2A_REMOTE_LINK_EVENT, listener);
    return () => { ipcRenderer.removeListener(IPC.A2A_REMOTE_LINK_EVENT, listener); };
  },
  hostsStatus: () => ipcRenderer.invoke(IPC.A2A_REMOTE_HOSTS_STATUS) as Promise<A2aRemoteHostsStatusResult>,
  onHostStatus: (callback: (status: A2aRemoteHostStatus) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: A2aRemoteHostStatus) => callback(payload);
    ipcRenderer.on(IPC.A2A_REMOTE_HOST_STATUS_EVENT, listener);
    return () => { ipcRenderer.removeListener(IPC.A2A_REMOTE_HOST_STATUS_EVENT, listener); };
  },
  heldList: () => ipcRenderer.invoke(IPC.A2A_REMOTE_HELD_LIST) as Promise<A2aRemoteHeldListResult>,
  heldRetry: (taskId: string) => ipcRenderer.invoke(IPC.A2A_REMOTE_HELD_RETRY, taskId) as Promise<A2aRemoteHeldRetryResult>,
  heldReject: (taskId: string) => ipcRenderer.invoke(IPC.A2A_REMOTE_HELD_REJECT, taskId) as Promise<A2aRemoteHeldRejectResult>,
};

// wmux web — titlebar toggle bridge (renderer → main → daemon control pipe).
// Request/response via invoke (mirrors mcp / lanlink). Every call resolves a
// WebTerminalInfo; the main handler never rejects (daemon-unreachable is
// reported as `{ running:false, error }`), so callers read `.error` instead of
// try/catch. Extends the electronAPI literal in place (mirrors .lanlink above).
(electronAPI as Record<string, unknown>).web = {
  status: (args?: { verifyFront?: boolean }) =>
    ipcRenderer.invoke(IPC.WEB_STATUS, args ?? {}) as Promise<WebTerminalInfo>,
  pairRefresh: () => ipcRenderer.invoke(IPC.WEB_PAIR_REFRESH) as Promise<WebTerminalInfo>,
  pairStart: (name: string, allowInput = false, flow?: PairFlow) =>
    ipcRenderer.invoke(IPC.WEB_PAIR_START, { name, allowInput, ...(flow ? { flow } : {}) }) as Promise<WebTerminalInfo>,
  pairCancel: () => ipcRenderer.invoke(IPC.WEB_PAIR_CANCEL) as Promise<WebTerminalInfo>,
  start: (args: WebStartArgs) =>
    ipcRenderer.invoke(IPC.WEB_START, args) as Promise<WebTerminalInfo>,
  setGrants: (args: WebGrantArgs) =>
    ipcRenderer.invoke(IPC.WEB_SET_GRANTS, args) as Promise<WebTerminalInfo>,
  stop: () => ipcRenderer.invoke(IPC.WEB_STOP) as Promise<WebTerminalInfo>,
  diagnose: () => ipcRenderer.invoke(IPC.WEB_DIAGNOSE) as Promise<WebDiagnosis>,
  tailscaleCheck: (peer?: string) =>
    ipcRenderer.invoke(IPC.WEB_TAILSCALE_CHECK, peer ? { peer } : {}) as Promise<WebTailscaleChecklist>,
  tailscaleOpen: (target: WebTailscaleOpenTarget) =>
    ipcRenderer.invoke(IPC.WEB_TAILSCALE_OPEN, target) as Promise<WebTailscaleOpenResult>,
  // Roster surface. Unlike the calls above these do NOT resolve a
  // WebTerminalInfo: the device roster is owned by the store, not by a running
  // server, so it answers even while the server is stopped.
  deviceList: () =>
    ipcRenderer.invoke(IPC.WEB_DEVICE_LIST) as Promise<{ devices: WebDeviceSummary[]; error?: WebDeviceListError }>,
  deviceRevoke: (deviceId: string) =>
    ipcRenderer.invoke(IPC.WEB_DEVICE_REVOKE, { deviceId }) as Promise<WebDeviceRevokeResult>,
  deviceSetInput: (deviceId: string, allowInput: boolean) =>
    ipcRenderer.invoke(IPC.WEB_DEVICE_SET_INPUT, { deviceId, allowInput }) as Promise<WebDeviceSetInputResult>,
};

// The push relay of one's own (Settings › Remote & phone). The secret goes out with `save` only.
(electronAPI as Record<string, unknown>).pushRelay = {
  status: () => ipcRenderer.invoke(IPC.PUSH_RELAY_STATUS) as Promise<PushRelayStatus | 'older-daemon'>,
  save: (relayUrl: string, relaySecret?: string) =>
    ipcRenderer.invoke(IPC.PUSH_RELAY_SAVE, { relayUrl, relaySecret }) as Promise<PushRelayChange>,
  setOn: (on: boolean) => ipcRenderer.invoke(IPC.PUSH_RELAY_SET_ON, { on }) as Promise<PushRelayChange>,
  remove: () => ipcRenderer.invoke(IPC.PUSH_RELAY_REMOVE) as Promise<PushRelayChange>,
  test: () => ipcRenderer.invoke(IPC.PUSH_RELAY_TEST) as Promise<PushTestAnswer>,
};

// Remote workspace attach — registered remote wmux web hosts + the per-pane
// attach/detach/write/push bridge. Request/response via invoke (mirrors
// lanlink/web); paneWrite is fire-and-forget (send), like pty.write.
// Extends the electronAPI literal in place (mirrors .lanlink/.web above).
(electronAPI as Record<string, unknown>).remote = {
  hostsList: () => ipcRenderer.invoke(IPC.REMOTE_HOSTS_LIST) as Promise<RemoteHostPublic[]>,
  hostsAdd: (rawUrl: string, label?: string) =>
    ipcRenderer.invoke(IPC.REMOTE_HOSTS_ADD, rawUrl, label) as Promise<
      { ok: true; host: RemoteHostPublic } | { ok: false; error: string }
    >,
  hostsPair: (origin: string, code: string, label?: string, replaceHostId?: string) =>
    ipcRenderer.invoke(
      IPC.REMOTE_HOSTS_PAIR, origin, code, label, ...(replaceHostId ? [replaceHostId] : []),
    ) as Promise<
      | { ok: true; host: RemoteHostPublic }
      | { ok: false; reason: PairFailureReason; attemptsLeft?: number }
    >,
  hostsRemove: (id: string) => ipcRenderer.invoke(IPC.REMOTE_HOSTS_REMOVE, id) as Promise<boolean>,
  hostsStatus: (force?: boolean) =>
    ipcRenderer.invoke(IPC.REMOTE_HOSTS_STATUS, force === true) as Promise<Record<string, RemoteHostStatus>>,
  workspacesList: (hostId: string) =>
    ipcRenderer.invoke(IPC.REMOTE_WORKSPACES_LIST, hostId) as Promise<
      { ok: true; workspaces: RemoteWorkspaceSummary[] } | { ok: false; error: string; reason?: RemoteErrorReason }
    >,
  workspaceCreate: (hostId: string, workspaceId: string, cwd?: string, name?: string) =>
    ipcRenderer.invoke(IPC.REMOTE_WORKSPACE_CREATE, hostId, workspaceId, cwd, name) as Promise<
      { ok: true; sessionId: string } | { ok: false; error: string; reason?: RemoteErrorReason }
    >,
  sessionClose: (hostId: string, sessionId: string) =>
    ipcRenderer.invoke(IPC.REMOTE_SESSION_CLOSE, hostId, sessionId) as Promise<
      { ok: true } | { ok: false; error: string; reason?: RemoteErrorReason }
    >,
  attachmentsList: () =>
    ipcRenderer.invoke(IPC.REMOTE_ATTACHMENTS_LIST) as Promise<RemoteAttachmentDescriptor[]>,
  attachmentsAdd: (descriptor: RemoteAttachmentDescriptor) =>
    ipcRenderer.invoke(IPC.REMOTE_ATTACHMENTS_ADD, descriptor) as Promise<boolean>,
  attachmentsRemove: (key: string) =>
    ipcRenderer.invoke(IPC.REMOTE_ATTACHMENTS_REMOVE, key) as Promise<boolean>,
  paneAttach: (hostId: string, sessionId: string) =>
    ipcRenderer.invoke(IPC.REMOTE_PANE_ATTACH, hostId, sessionId) as Promise<
      { ok: true; attachId: string } | { ok: false; error: string }
    >,
  paneDetach: (attachId: string) => ipcRenderer.invoke(IPC.REMOTE_PANE_DETACH, attachId) as Promise<void>,
  paneWrite: (attachId: string, data: string) => {
    ipcRenderer.send(IPC.REMOTE_PANE_WRITE, attachId, data);
  },
  paneSendFiles: (attachId: string, source: RemoteSendSource, opts: { wsl: boolean }) =>
    ipcRenderer.invoke(IPC.REMOTE_PANE_SEND_FILES, attachId, source, opts) as Promise<RemoteSendResult>,
  paneWriteChecked: (attachId: string, data: string) =>
    ipcRenderer.invoke(IPC.REMOTE_PANE_WRITE_CHECKED, attachId, data) as Promise<RemoteWriteResult>,
  paneResize: (attachId: string, cols: number, rows: number) =>
    ipcRenderer.invoke(IPC.REMOTE_PANE_RESIZE_REQUEST, attachId, cols, rows) as Promise<
      { ok: true; cols: number; rows: number } | { ok: false; reason: string }
    >,
  onPaneMeta: (callback: (e: { attachId: string; cols: number; rows: number; snapshotB64: string; truncated?: boolean; omittedBytes?: number }) => void) => {
    const listener = (_event: unknown, payload: { attachId: string; cols: number; rows: number; snapshotB64: string; truncated?: boolean; omittedBytes?: number }) => callback(payload);
    ipcRenderer.on(IPC.REMOTE_PANE_META, listener);
    return () => { ipcRenderer.removeListener(IPC.REMOTE_PANE_META, listener); };
  },
  onPaneResize: (callback: (e: { attachId: string; cols: number; rows: number }) => void) => {
    const listener = (_event: unknown, payload: { attachId: string; cols: number; rows: number }) => callback(payload);
    ipcRenderer.on(IPC.REMOTE_PANE_RESIZE, listener);
    return () => { ipcRenderer.removeListener(IPC.REMOTE_PANE_RESIZE, listener); };
  },
  onPaneData: (callback: (e: { attachId: string; dataB64: string }) => void) => {
    const listener = (_event: unknown, payload: { attachId: string; dataB64: string }) => callback(payload);
    ipcRenderer.on(IPC.REMOTE_PANE_DATA, listener);
    return () => { ipcRenderer.removeListener(IPC.REMOTE_PANE_DATA, listener); };
  },
  onPaneExit: (callback: (e: { attachId: string }) => void) => {
    const listener = (_event: unknown, payload: { attachId: string }) => callback(payload);
    ipcRenderer.on(IPC.REMOTE_PANE_EXIT, listener);
    return () => { ipcRenderer.removeListener(IPC.REMOTE_PANE_EXIT, listener); };
  },
  onPaneError: (callback: (e: { attachId: string; message: string; reason?: RemoteErrorReason }) => void) => {
    const listener = (_event: unknown, payload: { attachId: string; message: string; reason?: RemoteErrorReason }) => callback(payload);
    ipcRenderer.on(IPC.REMOTE_PANE_ERROR, listener);
    return () => { ipcRenderer.removeListener(IPC.REMOTE_PANE_ERROR, listener); };
  },
  // #1391 — ask main for the liveness-poll cadence. Main's timers are not
  // throttled when the window is backgrounded; a renderer `setInterval` is, and
  // that is what made remote agent status go a minute stale.
  //
  // RESOLVES to the unsubscribe, and REJECTS if the subscribe did not land (no
  // handler registered — main disposed, or a main bundle reloaded under a live
  // window). Swallowing that would leave the caller believing it is subscribed
  // and polling nothing at all, which is worse than the throttle this replaces;
  // the caller arms its own interval instead. The tick carries no payload.
  pollSubscribe: async () => {
    await ipcRenderer.invoke(IPC.REMOTE_POLL_SUBSCRIBE);
    return () => {
      // A failed unsubscribe means main already forgot us (disposed, or the
      // WebContents teardown path got there first) — the desired state either way.
      void ipcRenderer.invoke(IPC.REMOTE_POLL_UNSUBSCRIBE).catch(() => undefined);
    };
  },
  onPollTick: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on(IPC.REMOTE_POLL_TICK, listener);
    return () => { ipcRenderer.removeListener(IPC.REMOTE_POLL_TICK, listener); };
  },
  // Add PC over SSH: main runs ssh; the renderer only names the destination.
  sshCandidates: () => ipcRenderer.invoke(REMOTE_SSH_IPC.CANDIDATES) as Promise<string[]>,
  sshAdd: (alias: string, requestId: string, label?: string, startAfterReboot?: boolean) =>
    ipcRenderer.invoke(REMOTE_SSH_IPC.ADD, alias, requestId, label, startAfterReboot) as Promise<SshAddResult>,
  sshService: (hostId: string, on: boolean) => ipcRenderer.invoke(REMOTE_SSH_IPC.SERVICE, hostId, on) as Promise<SshServiceResult>,
  sshStates: () => ipcRenderer.invoke(REMOTE_SSH_IPC.STATES) as Promise<Record<string, SshTunnelState>>,
  sshConfirm: (hostId: string, accept?: { resolvedHost: string; hostKeyFingerprint: string }) =>
    ipcRenderer.invoke(REMOTE_SSH_IPC.CONFIRM, hostId, accept) as Promise<SshConfirmResult>,
  sshRepair: (hostId: string) => ipcRenderer.invoke(REMOTE_SSH_IPC.REPAIR, hostId) as Promise<SshAddResult>,
  sshCancel: (requestId: string) => ipcRenderer.invoke(REMOTE_SSH_IPC.CANCEL, requestId) as Promise<boolean>,
  onSshProgress: (callback: (e: SshAddProgress) => void) => {
    const listener = (_event: unknown, payload: SshAddProgress) => callback(payload);
    ipcRenderer.on(REMOTE_SSH_IPC.PROGRESS, listener);
    return () => { ipcRenderer.removeListener(REMOTE_SSH_IPC.PROGRESS, listener); };
  },
};

// PC rail — the computer column's feeds (main polls every web-paired host and
// holds one attention stream per host while at least one subscribe is live).
// `subscribe` returns its own release, so one mount balances one count.
export interface PcRailBridge {
  subscribe(): () => void;
  onFeed(callback: (e: PcRailFeedEvent) => void): () => void;
  onAttention(callback: (e: PcRailAttentionEvent) => void): () => void;
  onStream(callback: (e: PcRailStreamEvent) => void): () => void;
  approvalsList(request: PcRailApprovalsRequest): Promise<PcRailApprovalsResult>;
  setMutes(request: PcRailMutesRequest): Promise<void>;
  refresh(request: { hostId: string }): Promise<boolean>;
}

function onPcRailPush<T>(channel: string, callback: (payload: T) => void): () => void {
  const listener = (_event: unknown, payload: T) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => { ipcRenderer.removeListener(channel, listener); };
}

const pcRailBridge: PcRailBridge = {
  subscribe: () => {
    ipcRenderer.send(PC_RAIL_IPC.SUBSCRIBE);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      ipcRenderer.send(PC_RAIL_IPC.UNSUBSCRIBE);
    };
  },
  onFeed: (callback) => onPcRailPush(PC_RAIL_IPC.FEED_EVENT, callback),
  onAttention: (callback) => onPcRailPush(PC_RAIL_IPC.ATTENTION_EVENT, callback),
  onStream: (callback) => onPcRailPush(PC_RAIL_IPC.STREAM_EVENT, callback),
  approvalsList: (request) => ipcRenderer.invoke(PC_RAIL_IPC.APPROVALS_LIST, request) as Promise<PcRailApprovalsResult>,
  setMutes: (request) => ipcRenderer.invoke(PC_RAIL_IPC.MUTES_SET, request) as Promise<void>,
  refresh: (request) => ipcRenderer.invoke(PC_RAIL_IPC.REFRESH, request) as Promise<boolean>,
};
(electronAPI as Record<string, unknown>).pcRail = pcRailBridge;

contextBridge.exposeInMainWorld('electronAPI', electronAPI);

/**
 * clipboardAPI — bridge to Electron's clipboard module.
 *
 * IMPORTANT (renderer contract):
 *   `writeText` MAY throw. The main-process handler validates input, enforces
 *   a size cap, and surfaces clipboard-lock failures via thrown errors with
 *   one of these codes attached: CLIPBOARD_TOO_LARGE, CLIPBOARD_INVALID_TYPE,
 *   CLIPBOARD_WRITE_FAILED. Callers MUST `await` and `try/catch` so the user
 *   can be notified and the source selection preserved for retry.
 */
contextBridge.exposeInMainWorld('clipboardAPI', {
  /**
   * Write `text` to the system clipboard. Resolves on success, REJECTS with a
   * coded Error on validation/size/lock failure (see header above).
   */
  writeText: (text: string) => ipcRenderer.invoke(IPC.CLIPBOARD_WRITE, text) as Promise<void>,
  readText: () => ipcRenderer.invoke(IPC.CLIPBOARD_READ) as Promise<string>,
  /** `ptyId` lets main return the path as THAT pane's shell sees it (a WSL
   *  pane needs /mnt/...). Omit it and the host path is returned verbatim. */
  readImage: (ptyId?: string) => ipcRenderer.invoke(IPC.CLIPBOARD_READ_IMAGE, ptyId) as Promise<string | null>,
  hasImage: () => ipcRenderer.invoke(IPC.CLIPBOARD_HAS_IMAGE) as Promise<boolean>,
  /** `ssh` when the pane's foreground is a remote session, else null. */
  paneRemoteShell: (ptyId: string) => ipcRenderer.invoke(IPC.CLIPBOARD_PANE_REMOTE_SHELL, ptyId) as Promise<string | null>,
  /** Write text main takes back off after `ttlMs` or on quit, if still there. */
  writeEphemeral: (text: string, ttlMs: number) =>
    ipcRenderer.invoke(IPC.CLIPBOARD_WRITE_EPHEMERAL, text, ttlMs) as Promise<void>,
  /** Clear the ephemeral text now unless it is `stillValid` (`''` = nothing is). */
  keepEphemeral: (stillValid: string) =>
    ipcRenderer.invoke(IPC.CLIPBOARD_KEEP_EPHEMERAL, stillValid) as Promise<void>,
});

export type ElectronAPI = typeof electronAPI;
