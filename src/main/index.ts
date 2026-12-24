// Must stay the first import: turns off working-directory executable lookup (Windows) before any module runs.
import '../shared/exeSearchGuard';
import { registerPluginManagementHandlers } from './ipc/handlers/pluginManagement.handler';
import { UiPluginManager } from './plugins/UiPluginManager';
import { PLUGIN_MANAGEMENT_IPC } from '../shared/pluginManagement';
import { warmLoginShellPath } from './claude/resolveClaudeExecutable';
import { terminalCoreSelection } from '../shared/terminalCoreSettings';
import { randomUUID as phoneBrowserRequestId } from 'node:crypto';
import { webContents as phoneWebContents } from 'electron';
import { withPhoneBrowserInputFocus, dispatchPhoneBrowserScroll, phoneBrowserHistoryEntry, phoneBrowserNativeBounds } from './phone/PhoneBrowserInput';
import { focusBuiltinTab, handlePhoneBrowser } from './phone/PhoneBrowser';
import { readFocus } from './phone/PhoneBrowserFocus';
import { presetViewScale } from './phone/PhoneBrowserGeometry';
import { createPhoneChromeDeps, phoneChromeHelpTabs, type PhoneChromeRegistry } from './phone/PhoneBrowserChrome';
import { phonePaneProfiles } from './phone/phonePaneProfiles';
import { validateResolvedNavigationUrl } from './security/navigationPolicy';
import { navigationPolicyOptions } from '../shared/types';
import { handlePhoneWorkspaces } from './phone/PhoneWorkspaces';
import { handlePhoneQuickCommands } from './quickCommands/QuickCommandStore';
import { installPhoneBridge } from './phone/installPhoneBridge';
import { createPhoneBrowserStreams, phoneBrowserStreamEnabled } from './phone/PhoneBrowserStream';
import { installKeepAwakeLink } from './power/keepAwakeLink';
import { pushPaneCloseSetting } from './ipc/handlers/paneClose.handler';
import { botApprovalPushTable, createBotApprovalPushFeed, setBotApprovalPushFeed } from './phone/BotApprovalPushFeed';
import { createBotPromptPushFeed, openBotPromptRows, setBotPromptPushFeed } from './phone/BotPromptPushFeed';
import { createBrowserHelpFeed, setPhoneBrowserHelpStore } from './phone/PhoneBrowserHelp';
import { BROWSER_HELP_SET_METHOD } from '../shared/phoneBrowserHelp';
import { handlePhoneMoaWake } from './factory/phoneMessage';
import { MOA_WAKE_COMMAND } from '../shared/moaWake';
import { handlePhoneAccounts } from './phone/PhoneAccounts';
// #582: Suppress Electron's dev-only "Insecure Content-Security-Policy"
// warning at the earliest possible point — before `app` ready and before any
// BrowserWindow is created. Vite's HMR requires `unsafe-eval`, so the warning
// is unavoidable in dev; the production CSP (enforced in createWindow) is
// strict with no `unsafe-eval`, so this is dev-only noise reduction, not a
// security trade-off. This MUST run before createWindow()/loadMainRenderer()
// so the override is active before the first renderer navigates — setting it
// inside createWindow (after loadMainRenderer) leaves a window where Electron
// reads the flag before the override lands.
if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
  process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = 'true';
}

// Never report a broken inherited stdio pipe back into that same pipe. Only
// during early boot: once initLogSink() runs, the tee consumes stdio errors
// itself, so a broken-pipe code arriving here after that came from some other
// stream and deserves a normal report.
const isUnreportableStdioError = (error: unknown): boolean =>
  !stdioErrorsConsumed() && isBrokenPipeError(error);

process.on('unhandledRejection', (reason) => {
  if (isUnreportableStdioError(reason)) return;
  console.error('[Main] Unhandled rejection:', reason);
});
process.on('uncaughtException', (err) => {
  if (isUnreportableStdioError(err)) return;
  console.error('[Main] Uncaught exception:', err);
});

// MUST stay the first import: ESM import hoisting means evaluation order ==
// import order, and bootTrace's module body stamps `js-start` (the first JS
// the main process runs). Moving it below another import skews every boot
// phase measurement by that import's eval cost.
import { markBoot, emitBootSummary } from './util/bootTrace';
import * as path from 'path';
import * as os from 'os';
import { app, BrowserWindow, dialog, ipcMain, powerMonitor, shell } from 'electron';
import { checkUserDataIsolation, claimPortableDataNotice, mayInstallDarwinCliShim, PORTABLE_DATA_SUFFIX, shouldUsePortableData } from './dataIsolation';
import { createWindow, loadMainRenderer } from './window/createWindow';
import { attachDesktopPresenceReporter, reportDesktopPresence } from './window/desktopPresence';
import { clearHostWindow, hostWindowHandle, reportHostWindow } from './window/conptyHostWindow';
import { installSleepPrevention } from './power/installSleepPrevention';
import { PTYManager } from './pty/PTYManager';
import { PTYBridge } from './pty/PTYBridge';
import { createLocalApprovalScreenReader } from './pty/localApprovalScreen';
import { pruneDaemonPidMapAtConnect } from './pty/pidMap';
import { getUserShellRecord, HELD_START_CONNECTED_WAIT_MS, startHeldUserShells } from './pty/userShellRecord';
import { prunePaneFenceSessions } from './agents/paneFenceSessions';
import { WSL_RPC_TIMEOUT_MS } from '../shared/wslTimeouts';
import { resyncShellPromptsAtConnect } from './shellPrompt/shellPromptMirror';
import { registerAllHandlers } from './ipc/registerHandlers';
import { clearEphemeralClipboard } from './ipc/handlers/clipboard.handler';
import { registerConnectorTerminalHandlers } from './ipc/handlers/connectorTerminal.handler';
import { registerConnectorOAuthHandlers } from './ipc/handlers/connectorOAuth.handler';
import { setWorkerGatewayOAuth } from './connectors/workerGateway';
import { registerConnectorCatalogHandlers } from './ipc/handlers/connectorCatalog.handler';
import { registerSecurityNoticeHandlers } from './notification/securityNotices';
import { registerConnectorCheckHandlers } from './ipc/handlers/connectorCheck.handler';
import { RpcRouter } from './pipe/RpcRouter';
import type { RpcMethod } from '../shared/rpc';
import { liveNoChangesCheck } from './factory/noChangesCheck';
import { getBotDirectory, getBotStore } from './factory/botStore';
import { getApprovalService } from './factory/approvals';
import { getRoomWriter } from './factory/roomWriter';
import { PipeServer } from './pipe/PipeServer';
import { registerWorkspaceRpc } from './pipe/handlers/workspace.rpc';
import { registerSurfaceRpc } from './pipe/handlers/surface.rpc';
import { registerPaneRpc } from './pipe/handlers/pane.rpc';
import { registerInputRpc, makeRoleBindingResolver } from './pipe/handlers/input.rpc';
import { gatedSubmitSenders, gatedSubmitTaskContext } from './pipe/handlers/a2aOpenTasks';
import { registerGitHandoffHandlers } from './ipc/handlers/gitHandoff.handler';
import { registerHandOutHandlers } from './ipc/handlers/handOut.handler';
import { registerAgentReportRpc } from './pipe/handlers/agentReport.rpc';
import { registerDeckRpc } from './pipe/handlers/deck.rpc';
import { registerNotifyRpc } from './pipe/handlers/notify.rpc';
import { registerAppActionRpc } from './pipe/handlers/appAction.rpc';
import { registerMetaRpc } from './pipe/handlers/meta.rpc';
import { registerSystemRpc } from './pipe/handlers/system.rpc';
import { registerCodexRpc } from './pipe/handlers/codex.rpc';
import { registerPerfRpc } from './pipe/handlers/perf.rpc';
import { registerMcpSessionsRpc } from './pipe/handlers/mcpSessions.rpc';
import { McpSessionTracker } from './mcp/mcpSessionTracker';
import { registerComputerRpc } from './pipe/handlers/computer.rpc';
import { resolvePtyOwnerWorkspace } from './workspace/ptyOwnership';
import { createFanoutCallerSubmit } from './deck/fanoutCallerSubmit';
import { fanoutCallerTaskClosed } from './deck/fanoutCallerNotify';
import { setWorkerPaneSubmit } from './factory/workerReportNudge';
import { setHandPaneSubmit } from './pipe/handlers/handSend.rpc';
import { getHandGrants } from './factory/handGrants';
import { COMPUTER_ABORT_ACCELERATOR, createComputerService, disposeComputerUse, registerComputerUseIpc } from './computer';
import { createComputerConsentRequester } from './computer/computerConsent';
import type { ComputerService } from './computer/ComputerService';
import { revealStatsAggregator } from './perf/revealStatsAggregator';
import { createGlyphRepaintLogSummary } from './perf/glyphRepaintLogSummary';
import { registerHooksRpc } from './pipe/handlers/hooks.rpc';
import { registerUsageRpc, registerUsageTrailRpc, type WslUsagePane } from './pipe/handlers/usage.rpc';
import { getPtyShell } from './pty/ptyShellRegistry';
import { getWslAccountState, seedWslAccountState, wslStateKey } from './account/wslAccountState';
import { isWslShell, validWslTarget } from '../shared/wslTarget';
import { registerFsWriteRpc } from './pipe/handlers/fsWrite.rpc';
import { registerFsRpc } from './pipe/handlers/fs.rpc';
import { setToolRefusalSource } from './agents/toolRefusals';
import { registerCommitOriginRpc } from './pipe/handlers/commitOrigin.rpc';
import { UsageTrailStore } from './usage/usageTrailStore';
import { registerPcEnvRpc } from './pipe/handlers/pcEnv.rpc';
import { cachedAgentEnvSummary } from './pcdiff/agentEnv';
import { AGENT_ENV_COMMAND } from '../shared/agentEnvSummary';
import { UsageReserve, setUsageReserve } from './usage/usageReserve';
import { learnLiveWslHomes, poolAccountOfWorkspace, setFanoutAccountPoolHost } from './worktask/fanoutAccountPool';
import { accountsWithoutCurrentHooks, isUncPath, primaryHookPaths } from './ipc/handlers/hooksBridge.handler';
import { poolCallerFallbackToastText, usageReserveToastText } from './automation/toastText';
import { formatResetClock } from '../shared/usageLimit';
import { CompletionAlarm } from '../shared/hooks/CompletionAlarm';
import { UsagePoller } from './claude/UsagePoller';
import { setUsageClientVersion, type UsageSnapshot } from './claude/UsageApi';
import { AccountUsageService } from './account/AccountUsageService';
import { getAccountRotationService } from './account/AccountRotationService';
import { getAccountStore } from './account/accountStore';
import { appAccountVault } from './account/accountVault';
import { IPC, getWmuxHomeDir, dataSuffix } from '../shared/constants';
import { HookSignalRouter } from './hooks/HookSignalRouter';
import { sampleDaemonProcess } from '../shared/daemon/daemonProgress';
import { SignalLatencyMeter } from './hooks/SignalLatencyMeter';
import { activeDevicePreset, registerBrowserRpc, resetDevicePreset, type CallerBrowserProtection } from './pipe/handlers/browser.rpc';
import { registerA2aRpc } from './pipe/handlers/a2a.rpc';
import { registerA2aChannelRpc } from './pipe/handlers/a2a.channel.rpc';
import { registerEventsRpc } from './pipe/handlers/events.rpc';
import { PluginHostLoader } from './plugins/PluginHostLoader';
import { registerPluginProtocolHandler } from './plugins/pluginProtocol';
import { registerPrivilegedSchemes } from './privilegedSchemes';
import { denyMediaOutsideMainWindow } from './browser-session/mediaPermission';
import { installSpellcheckSetting } from './spellcheckSetting';
import { setPrStatusEnabled } from './metadata/prStatusSetting';
import { setPrFixCycleCap } from './metadata/prFixCycleSetting';
import { setReviewNudgeHoldMinutes } from './deck/reviewNudgeHold';
import { registerPreviewProtocol } from './preview/previewProtocol';
import { isHtmlPreviewContents, registerHtmlPreview } from './preview/previewHtml';
import { applyGuestRules } from './browser-session/guestPage';
import { BotPages } from './browser-session/BotPages';
import { BotPageWindow } from './browser-session/BotPageWindow';
import { endAfterPerson, getFactoryStopPorts } from './factory/factoryStop';
import { BROWSER_HELP_OUTSIDE_NOTE } from '../shared/browserHelp';
import type { LedgerEntry } from '../shared/ledger';
import { BOT_PAGES_IPC, readBotPageLook, readBotTabs } from '../shared/botPages';
import { registerPluginHostHandlers } from './ipc/handlers/pluginHost.handler';
import { registerProjectConfigHandlers } from './ipc/handlers/projectConfig.handler';
import { getWorkspacePrepCards } from './worktask/workspacePrepCards';
import { registerChannelLocalHandlers } from './ipc/handlers/channelLocal.handler';
import { registerRemoteSurfaces } from './ipc/handlers/remoteRegistration';
import { RemoteHostsStore } from './remote/RemoteHostsStore';
import { RemoteAttachmentsStore } from './remote/RemoteAttachmentsStore';
import { registerFanOutHandler, startGuiFanOut } from './ipc/handlers/fanout.handler';
import { initQuickLaunch } from './quickLaunch';
import { focusedPrimaryWindow } from './window/auxiliaryWindows';
import { createFanOutService } from './worktask/createFanOutService';
import { getWorkerTempDirSweeper, liveTempDirsFromSessions } from './worktask/fanoutTempDir';
import { registerFanOutRpc } from './pipe/handlers/fanout.rpc';
import { registerRemoteSpawnRpc } from './pipe/handlers/remoteSpawn.rpc';
import { registerRemoteAnswerRpc } from './pipe/handlers/remoteAnswer.rpc';
import { registerRemoteApprovalRpc } from './pipe/handlers/remoteApproval.rpc';
import { registerHandOutRpc } from './pipe/handlers/handOut.rpc';
import { registerLedgerRpc } from './pipe/handlers/ledger.rpc';
import { registerLeaseRpc } from './pipe/handlers/lease.rpc';
import { registerHistoryRpc } from './pipe/handlers/history.rpc';
import { registerTaskPushRpc } from './pipe/handlers/taskPush.rpc';
import { registerVerifyRpc } from './pipe/handlers/verify.rpc';
import { registerFactoryRpc } from './factory/factoryHost';
import { getHermesHost } from './factory/hermesHost';
import { shutdownOwnHermesHosts } from './factory/myHermesHost';
import { getFactorySettings, onFactorySettingsChanged } from './factory/factorySettings';
// The agent factory's modules register themselves on import.
import './factory/modules';
import { prVerdictHostPorts } from './github/prVerdictHost';
import { registerAutomationRpc } from './pipe/handlers/automation.rpc';
import { registerWorktaskHandlers, type WorktaskServices } from './ipc/handlers/worktask.handler';
import { registerWorktaskRpc } from './pipe/handlers/worktask.rpc';
import { TaskAdoptService } from './worktask/TaskAdoptService';
import { TaskGateRunner, setSharedTaskGateRunner } from './worktask/TaskGateRunner';
import { createHostedLedgerPort } from './worktask/ledgerPort';
import { getProjectConfigStore } from './project/ProjectConfigStore';
import { invalidateAutonomyCache } from './workspace/workspaceAutonomy';
import { reconcileOwnerDowngrades } from './worktask/taskAutonomy';
import { paneOwnCwdOf } from './workspace/paneCwd';
import { getTaskLedger } from './deck/taskLedgerHost';
import { createTrackRecordFeed, setTrackRecordFeed, type TrackApprovalRecord } from './deck/trackRecordFeed';
import { getTrackRecordStore } from './deck/trackRecordStore';
import { loadDeckDecisions, onDecisionsChanged } from './deck/deckDecisionStore';
import { getWorkLinkStore } from './workLink/workLinkStore';
import { reconcileRemoteLinks } from './workLink/a2aProducer';
import { agentSlug } from '../shared/trackRecord';
import { onAutonomyWritten } from './deck/deckAutonomyStore';
import { registerDeckHandler } from './ipc/handlers/deck.handler';
import { registerWorkspaceMirrorHandler } from './ipc/handlers/workspaceMirror.handler';
import { getWorkspaceMirror } from './workspace/WorkspaceMirror';
import { registerUiPluginRpc } from './pipe/handlers/uiPlugin.rpc';
import { registerMcpPluginRpc } from './pipe/handlers/mcp.rpc';
import { getPluginTrustStore } from './mcp/PluginTrustStore';
import { ShadowRejectionLogger } from './audit/shadowRejectionLog';
import { LegacyTrafficCounter } from './audit/legacyTrafficCounter';
import { ApprovalQueue } from './mcp/ApprovalQueue';
import { createBorrowApprovalRequester } from './browser-session/liveBorrowApproval';
import { DangerousActionConsent } from './browser-session/dangerousActionConsent';
import { registerBrowserConsentRpc } from './pipe/handlers/browserConsent.rpc';
import { registerBrowserConsentGrantsIpc } from './ipc/handlers/browserConsentGrants.handler';
import { registerBrowserAgentControlIpc } from './ipc/handlers/browserAgentControl.handler';
import { registerBrowserHelpIpc } from './ipc/handlers/browserHelp.handler';
import { BrowserAgentControl } from './browser-session/BrowserAgentControl';
import { BROWSER_AGENT_CONTROL_IPC } from '../shared/browserAgentControl';
import type { BorrowApprovalRequester } from '../shared/liveWriteScope';
import { resolveEnforcementMode } from './mcp/enforcementMode';
import { setConfiguredFirstPartyClients } from './mcp/firstParty';
import { readConfiguredFirstPartyClients } from './mcp/firstPartyConfig';
import { ClaudeWorker } from './a2a/ClaudeWorker';
import { AutoUpdater } from './updater/AutoUpdater';
import { squirrelInstallRootFor, warnOnInstallIntegrityGap } from './updater/installIntegrity';
import { keepOneStartMenuEntry, shouldWriteStartMenuEntry } from './notification/startMenuEntry';
import { readDaemonPid } from './updater/installTeardown';
import { isAltF4Held, isAltF4KeyDown } from './altF4';
import { McpRegistrar } from './mcp/McpRegistrar';
import { BrokerSupervisor, brokerSettingAtStart, isMcpBrokerEnabled } from './mcp/BrokerSupervisor';
import { startBrokerAndRegister } from './mcp/brokerBoot';
import { brokerFlag, brokerFlagValue } from '../shared/mcpBroker';
import { identitySummary, notePeerReadCheck, setBrokerIdentitySource, setBrokerStampSource, setUnownedBrokerSource } from './pipe/handlers/peerPidShadow';
import { WebviewCdpManager } from './browser-session/WebviewCdpManager';
import { claimCdpPort, dropDebuggingSwitches, probeCdpEndpointWithRetry, releaseCdpPortOnExit } from './browser-session/cdpPort';
import { clearPrivateBrowserSession, trackPrivateBrowserContents } from './browser-session/privateSession';
import { browserWorkerAnswer } from './browser-session/botBrowserAccess';
import { browserTasksChanged, onBrowserTasksChanged, openBrowserTaskWorkspaces } from './browser-session/openBrowserTasks';
import { BotBrowserState, noteOwnerActedInTab, noteOwnerLeftTab, setBotBrowserState } from './browser-session/BotBrowserState';
import { BROWSER_PRESET } from '../shared/botBrowser';
import { guardBotBrowserPartition, clearBotBrowserData, clearDeletedBotBrowsers, getBotBrowserClearer, setBotBrowserClearer } from './browser-session/botBrowserSession';
import { BrowserBackendStore } from './browser-session/BrowserBackendStore';
import { registerBrowserPrivateNetworkIpc } from './ipc/handlers/browserPrivateNetwork.handler';
import { ChromeLauncherRegistry, closeRelayClients, setRelayAdmission } from './browser-session/ChromeLauncher';
import { wireRelayClientTriggers } from './browser-session/relayClientTriggers';
import { onPaneClaimChange } from './workspace/workspaceClaimTrust';
import { ChromeProfileStore, LIVE_CHROME_PROFILE, reconcilePaneBindingsFromMirror } from './browser-session/ChromeProfileStore';
import { createChromeProfileUseHandler, setChromeProfileUseListener } from './browser-session/profileFallback';
import { noteRunBrowserProfileUnbound } from './automation/runIdentity';
import { CHROME_PANE_IPC } from '../shared/chromePaneBinding';
import { BrowserPolicyStore, reconcileBrowserPoliciesFromMirror } from './browser-session/BrowserPolicyStore';
import { isTrustedMainFrameSender, registerBrowserPolicyIpc, UNTRUSTED_SENDER_ERROR } from './ipc/handlers/browserPolicy.handler';
import { registerElementShotHandler } from './ipc/handlers/browserElementShot.handler';
import { ChromeSurfaceStore } from './browser-session/ChromeSurfaceStore';
import { getActionCacheStore } from './browser-session/ActionCacheStore';
import { getPromotedSkillStore } from './browser-session/PromotedSkillStore';
import { getSiteMemoryStore } from './browser-session/SiteMemoryStore';
import { isBrowserBackend } from '../shared/browserBackend';
import { DaemonClient, getDaemonPipeName, readDaemonAuthToken } from './DaemonClient';
import { raceDaemonShutdown } from './daemonShutdownRace';
import { migrateScrollbackOnce } from './scrollback/legacyMigration';
import { DaemonNotificationRouter } from './notification/DaemonNotificationRouter';
import { resyncAfterResubscribe, serialResync, type DaemonSessionRow } from './notification/resubscribeResync';
import { isRendererNotificationListenerReady, markRendererNotificationListenerNotReady, onRendererNotificationListenerReady } from './notification/rendererNotificationReadiness';
import { sendNotification } from './notification/sendNotification';
import { electronSecretCrypto } from './factory/secretStore';
import { getTaskSupervisorGrant, initTaskSupervisorGrant } from './a2a/taskSupervisorGrant';
import { initCustomAgentApprovals } from './worktask/customAgentApprovals';
import { getTaskSupervisorRecords, initTaskSupervisorRecords } from './a2a/taskSupervisorRecord';
import { registerTaskSupervisorInboxHandlers, TaskSupervisorInbox } from './a2a/taskSupervisorInbox';
import { A2A_SUPERVISOR_RPC, type A2aSupervisorSetResult } from '../shared/a2aTaskSupervisor';
import { RemoteInboxBridge } from './lanlink/RemoteInboxBridge';
import { RemoteA2aBridge, rendererReadyProbe } from './a2a/RemoteA2aBridge';
import { CompanyReleaseBridge, CompanySlotGate, readCompanyWorkingSeats, type CompanyReleaseMark } from './a2a/CompanyReleaseBridge';
import { RemoteSpawnCoordinator } from './a2aRemote/remoteSpawnCoordinator';
import { remoteFanoutDepsOf, remoteTaskReconciler } from './worktask/remoteFanout';
import { A2A_SPAWN_OUTGOING_EVENT } from '../shared/a2aSpawn';
import { ContinueStarter } from './a2aRemote/continueStarter';
import { daemonRemoteA2aRpcDeps } from './a2a/remoteA2aRpcDeps';
import { setA2aRemoteBridge } from './ipc/handlers/a2aRemote.handler';
import { sendToRenderer } from './pipe/handlers/_bridge';
import { AutomationBridge, getAutomationUiLocale } from './automation/AutomationBridge';
import { AutomationClient } from './automation/AutomationClient';
import { toastManager } from './notification/ToastManager';
import { WorkspaceContextRouter } from './metadata/WorkspaceContextRouter';
import { ensureDaemon, killDaemonByPidFile, describeDaemonKillOutcome, killVerifiedDaemonPid, checkProcessLiveness, isDaemonPipeGone } from './daemon/launcher';
import { DaemonRespawnController } from './daemon/DaemonRespawnController';
import { createDaemonExitWatch } from './daemon/daemonExitWatch';
import { loadConfig, getWmuxDir, isFailClosedConfig } from '../daemon/config';
import { atomicWriteJSON } from '../daemon/util/atomicWrite';
import { CLAUDE_FILE_SEND_IPC } from '../shared/claudeFileSend';
import { claudeFileSendPath, readClaudeFileSend } from '../daemon/claudeFileSendSetting';
import { NEW_PACKAGE_NOTE_IPC } from '../shared/newPackageNote';
import { newPackageNotePath, readNewPackageNote } from '../daemon/newPackageNoteSetting';
import { CHANNELS_EPOCH } from '../shared/channels';
import { createTray, destroyTray, updateTraySessionCount } from './tray';
import { bindTaskbarWindow } from './taskbarStatus';
import { installApplicationMenu } from './menu/appMenu';
import { FirstRunOrchestrator } from './firstRun/FirstRunOrchestrator';
import { registerFirstRunHandlers } from './firstRun';
import { isSquirrelInstallerEvent } from './squirrel';
import { FIRSTRUN_RELAUNCH_ENV, hookShouldRelaunch, relaunchWaitMs, relaunchWithoutInheritance } from './squirrelRelaunch';
import { hookTimeLeftMs, terminateRunningAppInstances, terminateStagedDaemons } from './squirrelTeardown';
import { STOPPED_DAEMON_EXIT_WAIT_MS, daemonStageRootIn, removeDaemonRuntimeStagesAfterExit } from './daemon/daemonRuntimeStage';
// Static imports (NOT require('./...')) so rollup inlines these into the
// single .vite/build/index.js bundle. A dynamic require left literal in the
// bundle has no adjacent chunk to resolve at runtime and throws
// MODULE_NOT_FOUND — silently swallowed by the best-effort catches below,
// which would break autostart registration / CLI-shim install during
// Squirrel events entirely (issue #463).
import * as autostart from './autostart';
import * as cliShim from './cliShim';
import { SQUIRREL_INTEGRATIONS_BUDGET_MS, formatIntegrationItem, removeAgentIntegrations } from '../cli/commands/uninstallIntegrations';
import * as shortcutHygiene from './shortcutHygiene';
import { runPostInstallReconcile } from './postInstallReconcile';
import {
  hookUserDataDir,
  isExistingProfile,
  markProfileActive,
  markProfileUninstalled,
  planInstallHook,
} from './installProfile';
import { requestRendererSessionSave } from './quit/rendererSessionSave';
import {
  refreshStatuslineScriptAtBoot,
  defaultPaths as defaultStatuslinePaths,
} from '../cli/commands/setupStatusline';
import {
  refreshHookBridgeAtBoot,
  refreshHookBridgeAtBootFor,
  refreshClaudeNativeAtBootFor,
  hookTargets,
  defaultPaths as defaultHooksPaths,
} from '../cli/commands/setupHooks';
import { claudeConfigDirEnv } from './hooks/claudeConfigDirProbe';
import { refreshWslHookAtBoot } from '../shared/wslGlobalHook';
import { findWslClaudeBridge } from '../shared/wslIntegration';
import { detectStalePluginGates } from './hooks/stalePluginGate';
import { ProcessMonitor } from '../daemon/ProcessMonitor';
import { metadataStore } from './metadata/MetadataStore';
import { collectLegacyMetadata } from './metadata/legacyMigration';
import { sessionManager, registerSessionHandlers } from './ipc/handlers/session.handler';
import { eventBus } from './events/EventBus';
import { broadcastMetadataUpdate, currentPrOfPty, getCwd, resetPollCacheOnRendererLoad } from './ipc/handlers/metadata.handler';
import { broadcastSettledIdle } from './notification/turnSettle';
import { readOrchRole } from '../shared/orchestratorRole';
import { selfCheckPeerPid } from '../shared/peerPid';
import { initLogSink, isBrokenPipeError, logLine, stdioErrorsConsumed } from './util/logSink';
import { botWorkerTaskOf, isFencedBotWorkerSession } from './agents/botWorkerMergeGuard';
import { startScreenReaderMonitor } from './screenReaderService';

markBoot('imports-done');

// Force English for Chromium internal messages to avoid encoding corruption
// on non-ASCII locales (e.g. Korean Windows where cp949 garbles console output).
app.commandLine.appendSwitch('lang', 'en-US');

// Handle Squirrel installer events.
// We must run Update.exe to create/remove shortcuts, then exit cleanly.
// The original electron-squirrel-startup had a race between its async
// app.quit() callback and our synchronous app.quit(). We avoid that by
// using spawn + 'close' event and only calling process.exit() once.
//
// IMPORTANT: Set a flag so the rest of the app initialization is skipped
// during Squirrel events. Without this, PTYManager/PipeServer/etc.
// initialize and the before-quit handler tries cleanup — causing errors.
//
// Only the four INSTALLER lifecycle events (install/updated/uninstall/obsolete)
// are handled-and-exited here. '--squirrel-firstrun' is NOT an installer hook —
// Squirrel passes it on the first normal launch, so it must fall through to
// appInit() where the single-instance lock dedupes it against an instance the
// install hook relaunched (it skips that when the in-app updater says firstrun
// will, #3280). (A bare startsWith('--squirrel-') guard
// used to catch firstrun, set the flag, match no handler, never quit, and skip
// appInit() — leaving an invisible zombie that spawned its own gpu/network procs.
// See isSquirrelInstallerEvent + src/main/squirrel.ts.)
let isSquirrelEvent = false;
/** The uninstall hook's time, counted from process start: Squirrel cancels it
 *  at 10 s, and this leaves room for Electron's boot and a slow machine. */
const UNINSTALL_HOOK_BUDGET_MS = 8_000;
/** Kept back from the staged daemon's stop for the shortcut and PATH steps after it. */
const UNINSTALL_PATH_EDIT_RESERVE_MS = 2_000;
/**
 * #3280: the install and updated hooks' last step. Relaunch the app through
 * the shell unless the in-app updater said Squirrel's firstrun will, then end
 * the hook once the shell has answered (squirrelRelaunch.ts).
 */
function relaunchThenExit(hook: string): void {
  const relaunch = hookShouldRelaunch(process.env);
  console.log(`[Squirrel] ${hook} hook relaunch: ${relaunch ? 'by the hook' : 'left to Squirrel firstrun'}`);
  if (!relaunch) process.exit(0);
  void relaunchWithoutInheritance(process.execPath, (p) => shell.openPath(p), relaunchWaitMs(process.uptime() * 1000))
    .finally(() => process.exit(0));
}
if (process.platform === 'win32') {
  const squirrelCmd = process.argv[1];
  if (isSquirrelInstallerEvent(squirrelCmd)) {
    isSquirrelEvent = true;
    // eslint-disable-next-line @typescript-eslint/no-var-requires -- Preserve installer-only module loading.
    const path = require('path');
    // eslint-disable-next-line @typescript-eslint/no-var-requires -- Preserve installer-only module loading.
    const { spawn, execFileSync } = require('child_process');
    const updateExe = path.resolve(path.dirname(process.execPath), '..', 'Update.exe');
    const target = path.basename(process.execPath);

    // #502: running Setup.exe while wmux was still open crashed the update —
    // Update.exe's shortcut/old-version work collides with the live
    // instance, and the post-install relaunch dies on its single-instance
    // lock (silently leaving the user on the OLD version). This hook process
    // runs the NEW exe's code, so take the running instance down FIRST,
    // before any Update.exe work. Helpers, the daemon (live sessions — the
    // persistence promise), and concurrent hook processes are all spared;
    // see squirrelTeardown.ts. Skipped for --squirrel-obsolete: that fires
    // mid-update on the version being superseded, where the NEWER version's
    // install/updated hook owns the takeover. Best-effort — a kill failure
    // must never block the install itself.
    // The hook branches below are the ONLY production callers of the shortcut
    // hygiene pass, and they run in a packaged Windows process with no parent
    // console: without the sink, every console.warn they emit — including the
    // one that now says WHY a repair pass could not run (#962) — goes nowhere
    // at all. initLogSink is idempotent and resolves its path lazily, so
    // calling it here just makes install-time output land in
    // %APPDATA%\wmux\logs alongside everything else.
    try { initLogSink(); } catch { /* best-effort — never block an install */ }

    if (squirrelCmd !== '--squirrel-obsolete') {
      try {
        const killed = terminateRunningAppInstances();
        if (killed.length > 0) {
          console.log(`[Squirrel] terminated running wmux instance(s) before install work: ${killed.join(', ')}`);
        }
      } catch { /* best-effort */ }
    }

    // Where this profile's userData is: the hook runs before appInit applies
    // WMUX_DATA_SUFFIX, so installProfile adds it the same way.
    let hookUserData: string | null = null;
    try { hookUserData = hookUserDataDir(app.getPath('userData'), process.env); } catch { /* best-effort */ }

    if (squirrelCmd === '--squirrel-install') {
      // Every in-app update is a Squirrel full install, so this branch runs on
      // updates too, not only on a first install. A profile that already uses
      // wmux keeps the autostart and Desktop shortcut choices its user made;
      // see installProfile.ts.
      let existingProfile = false;
      try { existingProfile = hookUserData !== null && isExistingProfile(hookUserData); } catch { /* best-effort */ }
      const hookPlan = planInstallHook(existingProfile);
      console.log(
        `[Squirrel] install hook: ${existingProfile ? 'existing profile (update)' : 'first install'} — ` +
        `autostart ${hookPlan.autostart}, shortcuts ${hookPlan.shortcutLocations ?? 'none'}`,
      );

      // Register Windows startup entry so wmux survives reboot. Autostart
      // defaults ON at a first install; users can turn it off in Settings →
      // General (Settings toggle + squirrel-updated both go through
      // ./autostart, which treats the Run key as the source of truth). On an
      // existing profile only the path is refreshed, and only if it is on.
      try {
        if (hookPlan.autostart === 'enable') autostart.enableAutostart(process.execPath);
        else autostart.refreshAutostartEntry(process.execPath);
      } catch { /* best-effort */ }

      // X4: drop the `wmux` CLI shim into <root>\bin and register it on the
      // user PATH. Internally best-effort — never blocks the install. The
      // broadcast is detached: this thread owns windows it cannot pump while
      // it waits, and a broadcast it waited for waited 5 s on each (#3017).
      try { cliShim.installCliShim(process.execPath, { detachBroadcast: true }); } catch { /* best-effort */ }

      // #863: stage <root>\app.ico from the packaged icon so shortcut icons
      // stop depending on Squirrel's iconUrl download. Best-effort.
      let installIcon: string | null = null;
      try { installIcon = shortcutHygiene.stageRootIcon(process.execPath); } catch { /* best-effort */ }

      // The Start Menu entry is written by the app at startup (notification/
      // startMenuEntry.ts, #2971), never by Update.exe.
      if (hookPlan.shortcutLocations) {
        // First install: Update.exe makes the Desktop link on its own, and the
        // hook quits without waiting for it. Squirrel launches the app itself
        // (`--squirrel-firstrun`; not after a silent install, on purpose), and
        // the app repairs pinned shortcuts once per version
        // (postInstallReconcile.ts, #3263). Update.exe stays the hook's only
        // child here: a longer-lived one could inherit Squirrel's redirected
        // output and keep Setup.exe from finishing.
        const installShortcutArgs = ['--createShortcut', target, '--shortcut-locations', hookPlan.shortcutLocations];
        if (installIcon) installShortcutArgs.push('--icon', installIcon);
        // Nothing reads its output once the hook is gone, so it gets none.
        spawn(updateExe, installShortcutArgs, { detached: true, stdio: 'ignore', windowsHide: true })
          .on('error', (err: Error) => console.warn('[Squirrel] Update.exe --createShortcut failed:', err))
          .unref();
        app.quit();
      } else {
        // #863: repair leftover pins, then relaunch the app (an existing
        // profile: an in-app update or a package-manager upgrade). Not when
        // Squirrel's firstrun relaunches it (the in-app updater), and never
        // as our own child, which would hold Squirrel's output pipe open
        // until the app exits (#3280; squirrelRelaunch.ts).
        try { shortcutHygiene.repairInstalledShortcuts(process.execPath); } catch { /* best-effort */ }
        relaunchThenExit('install');
      }
    } else if (squirrelCmd === '--squirrel-updated') {
      // Refresh the startup entry's exe path (it changes on every update) —
      // but ONLY if autostart is still on. Re-adding unconditionally would
      // silently re-enable it for a user who turned it off. See ./autostart.
      try { autostart.refreshAutostartEntry(process.execPath); } catch { /* best-effort */ }

      // X4: regenerate the CLI shim — it embeds the absolute app-X.Y.Z path,
      // which changes on every update. Broadcast detached, as in the install hook.
      try { cliShim.installCliShim(process.execPath, { detachBroadcast: true }); } catch { /* best-effort */ }

      // #863: same shortcut hygiene as the install hook — an update is when
      // versioned shortcut targets (old app-X.Y.Z paths) actually die. The
      // staged icon is what retargeted pins point at.
      try { shortcutHygiene.stageRootIcon(process.execPath); } catch { /* best-effort */ }

      // No --createShortcut: an update must not bring back a Desktop shortcut
      // the user deleted, and the Start Menu entry is the app's own
      // (notification/startMenuEntry.ts, #2971).
      try { shortcutHygiene.repairInstalledShortcuts(process.execPath); } catch { /* best-effort */ }
      // #502: relaunch the updated app — the pre-update instance was taken
      // down above (or quit itself in the in-app "Restart to install" flow),
      // and the single-instance lock dedupes if Squirrel also launches one
      // itself. Not as our own child: it would hold Squirrel's output pipe
      // open until the app exits (#3280; squirrelRelaunch.ts).
      relaunchThenExit('updated');
    } else if (squirrelCmd === '--squirrel-uninstall') {
      // Squirrel cancels this hook 10 s after starting it (the install hook
      // gets about 16 s), and a cancelled hook leaves the app folder, the Start
      // Menu link and a running daemon behind. So every step fits inside
      // UNINSTALL_HOOK_BUDGET_MS of process start, and one that doesn't is
      // logged as skipped instead of running into the cancel.
      const hookTimeLeft = (): number => hookTimeLeftMs(UNINSTALL_HOOK_BUDGET_MS, process.uptime());

      // Remove startup registry entry
      try { autostart.disableAutostart(); } catch { /* best-effort */ }

      // userData outlives the uninstall, so say so in it: a later install is
      // a first install again (autostart on, Desktop shortcut).
      try { if (hookUserData !== null) markProfileUninstalled(hookUserData); } catch { /* best-effort */ }

      // Take wmux out of the other agents' configs while the install still
      // stands, so none is left on a dead MCP server or failing hooks. Only this
      // branch: an update runs --squirrel-updated and --squirrel-obsolete. The
      // running instances were stopped above, so none can write them back.
      try {
        const report = removeAgentIntegrations({
          home: os.homedir(),
          startDir: __dirname,
          // Squirrel runs this hook on the installed copy; its root holds every app-*.
          copy: { installed: true, roots: [path.dirname(path.dirname(process.execPath))] },
          deadlineMs: SQUIRREL_INTEGRATIONS_BUDGET_MS,
        });
        if (report.skipped) console.log(`[Squirrel] ${report.skipped}`);
        for (const item of report.items) {
          if (item.outcome !== 'not-present') console.log(`[Squirrel] ${formatIntegrationItem(item)}`);
        }
      } catch { /* best-effort */ }

      // The daemon runs from a copy outside the install (daemonRuntimeStage.ts),
      // which Squirrel's uninstall neither stops nor deletes: stop its daemon
      // here, and remove the copies last. Each step of the stop is bounded, so
      // a slow one cannot eat the time the shortcut and PATH steps need.
      let stagedDaemons: number[] | null = null;
      try {
        const stageRoot = daemonStageRootIn(getWmuxDir());
        stagedDaemons = terminateStagedDaemons(stageRoot, { liveness: checkProcessLiveness }, () => Math.max(1_000, hookTimeLeft() - UNINSTALL_PATH_EDIT_RESERVE_MS));
        if (stagedDaemons && stagedDaemons.length > 0) console.log(`[Squirrel] stopped the staged daemon(s) before uninstall: ${stagedDaemons.join(', ')}`);
      } catch { /* best-effort */ }

      // Update.exe removes its own shortcuts. The hook waits for it here and
      // then exits itself, instead of exiting from the spawned child's 'close'
      // event: a runner trace showed the hook still alive 7 s after its last
      // step, until Squirrel cancelled it, and the app folder stayed.
      try {
        execFileSync(updateExe, ['--removeShortcut', target], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: Math.max(1_000, hookTimeLeft()),
        });
      } catch { /* best-effort */ }

      // #2971: the Start Menu entry and the toast activator classes Electron's
      // toast setup wrote are not Update.exe's, so --removeShortcut leaves
      // them.
      try { shortcutHygiene.removeToastEntries(process.execPath, undefined, Math.max(1_000, hookTimeLeft())); } catch { /* best-effort */ }

      // X4: remove the CLI shim + strip <root>\bin from the user PATH. The
      // WM_SETTINGCHANGE broadcast runs detached: it alone can outlast the hook.
      if (hookTimeLeft() > 0) {
        try { cliShim.uninstallCliShim(process.execPath, { detachBroadcast: true, timeoutMs: Math.max(1_000, hookTimeLeft()) }); } catch { /* best-effort */ }
      } else {
        console.warn('[Squirrel] out of time before the PATH edit; <root>\\bin stays on the user PATH');
      }

      // Last: how long some 450 MB take to delete is the disk's to say, so
      // every other step is done by then.
      try {
        const stageRoot = daemonStageRootIn(getWmuxDir());
        if (stagedDaemons === null) {
          // Not knowing whether a daemon runs from a copy is not "none": keep them.
          console.warn(`[Squirrel] could not list the staged daemons; ${stageRoot} is left for the next run`);
        } else if (hookTimeLeft() <= 0) {
          console.warn(`[Squirrel] out of time before deleting ${stageRoot}; it stays`);
        } else {
          const waitMs = Math.max(0, Math.min(STOPPED_DAEMON_EXIT_WAIT_MS, hookTimeLeft()));
          const { exiting, removed } = removeDaemonRuntimeStagesAfterExit(stageRoot, stagedDaemons, { liveness: checkProcessLiveness, waitMs });
          if (exiting.length > 0) console.warn(`[Squirrel] staged daemon(s) ${exiting.join(', ')} still exiting; ${stageRoot} is left for the next run`);
          else if (!removed) console.warn(`[Squirrel] could not remove ${stageRoot} completely`);
        }
      } catch { /* best-effort */ }
      console.log(`[Squirrel] uninstall hook done at ${Math.round(process.uptime() * 1000)} ms`);
      // Ends the process at once. In this hook process neither process.exit()
      // nor app.exit() returns or emits 'exit': runner probes of both stayed
      // alive until Squirrel cancelled the hook at 10 s, while a self-kill
      // ended it at 1.5 s and Squirrel finished cleanly. The steps above write
      // synchronously, so nothing is left to flush. (In the install hook the
      // same hang was traced to koffi's DLL detach, which calls
      // FlushFileBuffers on stdout: on Squirrel's pipe, unread until the hook
      // exits, that never returns. #3017 stopped main loading koffi at module
      // load; the self-kill also covers any native module loaded later.)
      process.kill(process.pid, 'SIGKILL');
    } else if (squirrelCmd === '--squirrel-obsolete') {
      process.exit(0);
    }
  }
}

// Skip all app initialization during Squirrel installer events.
// Squirrel handlers above end the process themselves: at once, from a
// callback, or (install and updated, #3280) once the shell answers the
// relaunch, up to 5 s later. Module-scope code below this block still runs in
// a hook process during that wait, so keep startup work inside appInit().
if (!isSquirrelEvent) {
appInit();
// All module-level construction is done (PTYManager, PipeServer ctor's sync
// token-file read, handler registration). ready-fired minus this mark =
// pure Electron app-ready wait.
markBoot('module-eval-end');
}

function appInit(): void {

// The firstrun launch after an in-app update inherits the install waiter's
// note to the hook (squirrelRelaunch.ts); keep it out of the daemon and the
// shells it starts.
delete process.env[FIRSTRUN_RELAUNCH_ENV];

// 인스턴스 격리: dev 빌드(!app.isPackaged)는 packaged 빌드 및 다른 체크아웃의
// 빌드와 SingletonLock·userData·소켓·~/.wmux를 공유해 충돌한다(둘 다 productName
// "wmux"). dev일 때 WMUX_DATA_SUFFIX='-dev'를 박아 모든 경로(소켓/토큰/데몬/홈)를
// 격리하고, userData도 분리한다. daemon은 spawn 시 이 env를 상속받아 같은 suffix
// 경로를 쓴다. packaged 기본은 suffix 빈 문자열이라 기존 경로와 100% 동일.
// setPath('userData')는 app ready 전에 호출해야 효력이 있으므로 lock 체크보다 먼저 둔다.
if (!app.isPackaged && !process.env.WMUX_DATA_SUFFIX) {
  process.env.WMUX_DATA_SUFFIX = '-dev';
}
// A packaged copy run outside /Applications (DMG, AppTranslocation, forge out/,
// Downloads) gets its own data too, so it cannot take over the installed app's
// daemon, socket, token or CLI shim. One realpath; see shouldUsePortableData.
let portableDataForced = false;
if (process.platform === 'darwin' && app.isPackaged && !process.env.WMUX_DATA_SUFFIX) {
  let realExecPath = process.execPath;
  // eslint-disable-next-line @typescript-eslint/no-var-requires -- Keep this early portable-data check's loading order.
  try { realExecPath = require('fs').realpathSync(process.execPath); } catch { /* keep execPath */ }
  if (shouldUsePortableData(realExecPath, os.homedir(), process.env)) {
    portableDataForced = true;
    process.env.WMUX_DATA_SUFFIX = PORTABLE_DATA_SUFFIX;
    console.log(
      `[Main] packaged copy outside /Applications (${realExecPath}) → isolated data ` +
      `(WMUX_DATA_SUFFIX=${PORTABLE_DATA_SUFFIX}); set WMUX_ALLOW_PRODUCTION_DATA=1 to use production data`,
    );
  }
}
if (process.env.WMUX_DATA_SUFFIX) {
  const suffix = process.env.WMUX_DATA_SUFFIX;
  const originalUserData = app.getPath('userData');
  try {
    app.setPath('userData', originalUserData + suffix);
  } catch (err) {
    console.error('[Main] userData 격리 setPath 실패:', err);
  }
  // Diagnostics + fail-loud: confirm the suffix actually landed in userData. If
  // setPath threw / no-op'd, userData stayed at the PRODUCTION dir and an
  // isolated instance would boot onto prod's session.json — silently restoring
  // the wrong workspaces (the "a fresh suffix restored an old workspace" bug).
  // Hard-exit rather than corrupt prod state. Only trips on a real mismatch;
  // an empty suffix (normal production) never enters this block. app.exit (not
  // throw) because the top-level uncaughtException handler above would swallow a
  // throw and let the boot continue onto the prod dir.
  const resolvedUserData = app.getPath('userData');
  console.log(`[Main] WMUX_DATA_SUFFIX="${suffix}" → userData="${resolvedUserData}"`);
  const isolation = checkUserDataIsolation(suffix, resolvedUserData, originalUserData);
  if (!isolation.ok) {
    console.error(`[Main] FATAL: ${isolation.error}`);
    app.exit(1);
  }
}

// Windows taskbar identity: bind the running window to the Squirrel-installed
// shortcut's AppUserModelID so the taskbar button groups/pins against it (and
// Windows resolves the shortcut's icon for the button) instead of spawning a
// second, ungrouped button under a process-derived ID. Squirrel sets the
// shortcut AUMID to `com.squirrel.<package>.<exe>` = `com.squirrel.wmux.wmux`
// (MakerSquirrel name 'wmux' + wmux.exe). Must run before any BrowserWindow.
// Packaged-only: in dev there is no Squirrel-created shortcut whose AUMID
// matches this id, so setting it unpackaged can muddle taskbar grouping. Gate
// on app.isPackaged, mirroring the WMUX_DATA_SUFFIX dev/packaged split above.
if (process.platform === 'win32' && app.isPackaged) {
  app.setAppUserModelId('com.squirrel.wmux.wmux');
}

// CDP (Chrome DevTools Protocol) remote debugging.
//
// Must run AFTER the WMUX_DATA_SUFFIX block above: loadConfig() reads
// ~/.wmux{suffix}/config.json, and the suffix is only resolved once that block
// has executed. Reading it earlier would consult the production config in a dev
// build (or vice-versa).
//
// Enabled by default — webview-based browser automation (MCP browser tools,
// screenshots, DOM snapshots) depends on it — but configurable via
// `~/.wmux/config.json` `browser.cdp.enabled` (issue #613). The
// `WMUX_DISABLE_CDP=true` env var remains and force-disables regardless of
// config. Closing the port is the single largest same-user surface reduction
// in the app: CDP only needs a loopback socket, unlike other same-user vectors
// which need filesystem or process control. See docs/SECURITY.md §3.
dropDebuggingSwitches(app.commandLine);
const bootConfig = loadConfig();
// An unusable config.json turns CDP off for the session (failClosedConfig);
// say that, not "disabled by configuration", which points at a setting.
const cdpOffForUnusableConfig = process.env.WMUX_DISABLE_CDP !== 'true' && isFailClosedConfig(bootConfig);
const cdpEnabled =
  process.env.WMUX_DISABLE_CDP !== 'true' &&
  bootConfig.browser?.cdp?.enabled !== false;
let cdpPort = 0;
// Gives the claim back; replaced below once there is one. Process exit runs
// it; a Windows session end, which runs no exit handlers, calls it itself, as
// does the duplicate that loses the single-instance lock (it claims before it
// finds out).
let releaseCdpClaim = (): void => undefined;
if (cdpEnabled) {
  // The port is still drawn at random within the range, to keep it
  // unpredictable to a scanner — but it is CLAIMED rather than merely drawn
  // (#1331). A bare draw collided with a second wmux instance about once in a
  // hundred launches; Chromium then failed to bind, came up with no listening
  // CDP port at all, and the line below still said "enabled". Every browser
  // tool was dead with nothing anywhere to say why.
  const claim = claimCdpPort();
  cdpPort = claim.port;
  releaseCdpClaim = releaseCdpPortOnExit(claim, process);
  app.commandLine.appendSwitch('remote-debugging-port', cdpPort.toString());
  // REQUESTED, not enabled. Whether it is enabled is not knowable yet: the
  // switch is a request to Chromium, which has not started. The truth is
  // logged by the probe below, once there is a fact to log.
  console.log(
    `[WinMux] CDP requested on port ${cdpPort}` +
      (claim.claimed ? '' : ' (port not claimed exclusively — every port in the range is held)'),
  );

} else if (cdpOffForUnusableConfig) {
  console.log('[WinMux] CDP off — config.json could not be used (see the warning above); fix it and restart wmux');
} else {
  console.log('[WinMux] CDP disabled — browser automation will be unavailable (enable via ~/.wmux/config.json browser.cdp.enabled)');
}

let isQuitting = false;
// tmux-style persistence: a normal Quit (window-close intercept / tray
// "Quit (keep sessions running)") only DETACHES from the daemon — live PTY
// sessions keep running and the next launch reattaches to them. This flag is
// flipped ONLY by the tray "Shut down wmux (close all sessions)" item and
// tells before-quit to additionally tear the daemon down (daemon.shutdown +
// pid-kill backstop) for an explicit full exit.
let fullShutdownRequested = false;
// The daemon's exit report for a deliberate stop (the tray's full shutdown or
// the menu's "Quit and Stop Sessions"). The watch is taken from the respawn
// controller before it is disposed and reported on before the stop begins, so
// a daemon that dies natively during its teardown still has its exit code
// logged; before-quit waits for it before quitting.
let stopExitReport: Promise<void> | null = null;
function startStopExitReport(): void {
  if (stopExitReport) return;
  const watch = daemonRespawnController?.takeExitWatch() ?? null;
  if (watch) stopExitReport = watch.report('full shutdown').catch(() => { /* evidence only */ });
}
// How long before-quit waits for that report once the stop is done. The daemon
// exits within about 1 s of acking daemon.shutdown (50 ms pipe teardown, a 1 s
// forced exit), and at once after the pid-kill; a daemon still running after
// this is one the stop did not end, and holding the quit for the report's own
// 15 s budget would only delay the exit.
const STOP_EXIT_REPORT_WAIT_MS = 2_000;
// Windows sends WM_ENDSESSION to every top-level window, so a logoff can
// reach more than one main window's 'session-end' listener (an update-recovery
// window adopted while the old one is still being torn down). The emergency
// save and daemon race must run once.
let sessionEndHandled = false;

// Prevent multiple instances — focus existing window instead
const gotLock = app.requestSingleInstanceLock();
console.log(`[DEBUG] gotLock = ${gotLock}`);
if (!gotLock) {
  console.log('[DEBUG] failed to get single instance lock, quitting');
  releaseCdpClaim();
  app.quit();
  return;
} else {
  // Mark only on the success path — the duplicate-instance branch quits and
  // must not leave a "lock-acquired" lie in the boot trace.
  markBoot('lock-acquired');
  app.on('second-instance', () => {
    if (isQuitting) return;
    if (mainWindow) {
      mainWindow.show();
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

terminalCoreSelection();
markBoot('construction-start');
const ptyManager = new PTYManager();
let mainWindow: BrowserWindow | null = null;
/** The daemon process the last connection reached (daemon:connected). */
let lastConnectedDaemonPid: number | null = null;
let sleepPrevention: ReturnType<typeof installSleepPrevention> | null = null;
// Forward-declared: PTYBridge captures this binding by reference and reads it
// at runtime (after the actual HookSignalRouter is constructed further down
// in this file). Lets the detector tee call `recordDetector` on emit without
// reordering hook/router boot earlier than the PTY layer.
let hookSignalRouter: HookSignalRouter | null = null;
// Forward-declared the same way: the local-mode CompletionAlarm (verdict gate
// for the daemon-UNREACHABLE hook fallback and the detector path) is built
// later in boot order alongside the router. ONE instance is shared by
// PTYBridge and registerHooksRpc — the detector's provisional window and the
// hook's Stop candidate must arbitrate against the same pane gate.
let localCompletionAlarm: CompletionAlarm | null = null;
const ptyBridge = new PTYBridge(ptyManager, () => mainWindow, () => hookSignalRouter, () => localCompletionAlarm);
ptyBridge.setApprovalScreenReader(createLocalApprovalScreenReader({
  getPty: (id) => ptyManager.get(id),
  getWindow: () => mainWindow,
  read: (id) => sendToRenderer(() => mainWindow, 'input.readScreen', { ptyId: id, approvalScreen: true }, { timeoutMs: 4500 }),
}));
// The hooks carry the two things the updater cannot reach: the quit flag that
// lets windows actually close (without it quitAndInstall never installs — see
// prepareInstallQuit) and the way back if that handoff stalls.
const autoUpdater = new AutoUpdater(() => mainWindow, {
  onBeforeInstallQuit: () => prepareInstallQuit(),
  onInstallQuitAborted: () => abortInstallQuit(),
  // #866: the Windows installer deletes the install root, and the daemon runs
  // out of it. Flip the same flag the tray's "Shut down wmux" item uses so
  // before-quit takes the daemon.shutdown branch instead of detaching.
  onInstallRequiresFullShutdown: () => { fullShutdownRequested = true; },
  // The daemon this app is connected to: the install spares exactly that one
  // from its kill lists, because before-quit's full shutdown stops exactly
  // that one. Its pid is the one recorded when the connection was made (the
  // connect-time ping's answer), so nothing is asked of a daemon that may be
  // too busy to answer at install time. The pid file is the fallback.
  getDaemon: () => ({
    connected: daemonRespawnController?.isHealthy ?? false,
    connectedPid: daemonRespawnController?.connectedDaemonPid ?? null,
    pidFilePid: readDaemonPid(getWmuxDir()),
  }),
  // #1250: seed the updater's enabled flag from session.json. The renderer
  // sends the toggle during loadSession, but that send races this module's
  // own ready sequence; a locked session.json can stop it from ever arriving.
  // The disk read fills the silence; the renderer's IPC still wins when it
  // lands (AutoUpdater.start applies the read only if nothing arrived).
  readAutoUpdateEnabled: () => sessionManager.readAutoUpdateEnabled(),
});

// #1046: a Squirrel install can half-complete (an AV lock race inside the
// installer aborts it mid-copy) and leave an installation that RUNS but can
// never update or uninstall -- Update.exe was simply never written. Detect
// that shape once the app is up and say so, instead of letting every later
// update fail with no visible reason. The dead-on-arrival half of the class
// (icudtl.dat missing) cannot reach any in-app check by definition; the
// install waiter's post-exit verification (installTeardown.ts) covers it on
// the update path.
void app.whenReady().then(() => { try { warnOnInstallIntegrityGap(); } catch { /* best-effort */ } });
// Moa's claude lookup: read the login shell's PATH in the background (a Finder
// launch misses nvm/fnm/volta). Never awaited; resolution works without it.
void app.whenReady().then(() => { void warmLoginShellPath(); });
// Screen-reader users only: watch for a screen reader (screenReader.ts).
void app.whenReady().then(() => { startScreenReaderMonitor(); });
// The account vault loads at once, so its values are redacted from the first
// bot-facing read on (a pane that survived the restart may still show one).
void app.whenReady().then(() => { try { appAccountVault(); } catch { /* best-effort */ } });
// #2971: the installed app writes its one Start Menu entry through Electron's
// toast setup, so it exists from the first launch rather than the first toast.
void app.whenReady().then(() => {
  const probe = {
    platform: process.platform,
    isPackaged: app.isPackaged,
    dataSuffix: dataSuffix(),
    squirrelRoot: squirrelInstallRootFor(process.execPath),
  };
  if (shouldWriteStartMenuEntry(probe)) keepOneStartMenuEntry(process.execPath, app.getAppPath());
});

// ── Promoted browser flows: the idle sweep ─────────────────────────────────
//
// Promoted flows are permanent by design, which is precisely why they need a
// sweep: without one, a flow promoted for a page that has since been redesigned
// out of existence would be announced on every landing forever.
//
// Boot plus a 24h timer, rather than a timer alone. wmux is frequently quit and
// relaunched, so a machine that never stays up for a day would otherwise never
// sweep at all; and a machine that stays up for months would never sweep
// without the timer. The two together cover both.
//
// Deliberately not awaited and never allowed to reject: an unsweepable store
// must not delay or fail startup. The ladder itself (30 days to the archive,
// 90 to deletion) is enforced in the pure layer against the record's own
// lastRunAt, so a missed sweep only ever postpones a decision.
const PROMOTED_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Per-site memory expires on its own ladder, and this timer is the ONLY thing
 * that carries it out.
 *
 * The store's read paths drop stale ENTRIES in memory, which is enough to stop
 * serving them but never removes the file. Without this registration the
 * 180-day delete would simply never happen and an abandoned domain's record
 * would sit on disk forever.
 */
function sweepSiteMemory(): void {
  void getSiteMemoryStore()
    .sweep()
    .then(({ removed }) => {
      if (removed > 0) console.log(`[Main] site memory swept: ${removed} record(s) deleted`);
    })
    .catch((err) => console.warn('[Main] site memory sweep failed:', err));
}

function sweepPromotedSkills(): void {
  void getPromotedSkillStore()
    .sweep()
    .then(({ archived, removed }) => {
      if (archived > 0 || removed > 0) {
        console.log(
          `[Main] promoted browser flows swept: ${archived} archived, ${removed} deleted`,
        );
      }
    })
    .catch((err) => console.warn('[Main] promoted flow sweep failed:', err));
}

void app.whenReady().then(() => {
  sweepPromotedSkills();
  const timer = setInterval(sweepPromotedSkills, PROMOTED_SWEEP_INTERVAL_MS);
  // Housekeeping must never be the reason the process stays alive.
  timer.unref?.();
  // Same boot-plus-timer shape, for the same reason: a machine that is quit
  // every evening would never reach a timer-only sweep, and one left up for
  // months would never reach a boot-only one.
  sweepSiteMemory();
  const siteTimer = setInterval(sweepSiteMemory, PROMOTED_SWEEP_INTERVAL_MS);
  siteTimer.unref?.();
});

const rpcRouter = new RpcRouter();
markBoot('pre-pipe-server-ctor');
const pipeServer = new PipeServer(rpcRouter);
// Isolates the PipeServer constructor: its loadOrCreateToken() shells out to
// PowerShell for token-file ACL hardening (secureWriteTokenFile /
// reHardenTokenFileAcl) — a prime cold-start suspect.
markBoot('pipe-server-ctor-done');

// Plugin host (B-1) and file preview (#2150). Scheme privileges MUST be
// registered before app 'ready'; the plugin loader itself is constructed
// inside the ready handler (it reads ~/.wmux) and the protocol/IPC layers
// read it through this binding.
registerPrivilegedSchemes();
let pluginHostLoader: PluginHostLoader | null = null;
let uiPluginManager: UiPluginManager | null = null;
const mcpRegistrar = new McpRegistrar();
// Shared MCP broker (Option A; on by default on macOS and Linux, see
// shared/mcpBroker.ts). Started on
// ready BEFORE mcpRegistrar.register so the broker pipe is (or is about to
// be) listening when the first shim spawns — the shim retries connect with
// backoff, so start order is a latency nicety, not a correctness gate.
const mcpBrokerSupervisor = new BrokerSupervisor();
// The Settings choice is read now, at start, so a change made in Settings
// later never reaches this run (it applies from the next start).
brokerSettingAtStart();
setBrokerIdentitySource(() => mcpBrokerSupervisor.identity);
setBrokerStampSource((stamp) => mcpBrokerSupervisor.stampMatches(stamp));
setUnownedBrokerSource(() => mcpBrokerSupervisor.standingDown);
const webviewCdpManager = new WebviewCdpManager(0);
webviewCdpManager.setCdpFailureReason(
  cdpEnabled
    ? 'CDP ownership verification pending'
    : cdpOffForUnusableConfig
      ? 'CDP is off because config.json could not be used; fix it and restart wmux'
      : 'CDP disabled by configuration',
);
webviewCdpManager.setCdpDisabled(!cdpEnabled);
// "Agent is driving" marker + Stop / Take over for in-app browser tabs. Activity
// is the surface's automation lease count; Stop and Take over end the leases in
// flight (their holders learn why on the next renew) and stop a navigation.
const botBrowserState = new BotBrowserState(app.getPath('userData'));
const botWaitsForPerson = (surfaceId: string): boolean => botPages.has(surfaceId)
  && browserHelpRequests.listPending().some((r) => r.surfaceId === surfaceId);
const browserAgentControl = new BrowserAgentControl({
  // A bot's tab the owner paused or took over stays so over a restart.
  saved: botBrowserState.holds(),
  // Quitting closes every page, which is not the owner closing the tab.
  onHolds: (holds) => {
    if (isQuitting) return;
    const before = botBrowserState.holds();
    botBrowserState.saveHolds(holds, (id) => webviewCdpManager.botOfTab(id) !== undefined);
    // Only a tab just taken over: another one's change says nothing about it.
    for (const [id, mode] of holds) if (mode === 'user' && before.get(id) !== 'user') noteOwnerActedInTab(id);
    for (const [id, mode] of before) if (mode === 'user' && holds.get(id) !== 'user') noteOwnerLeftTab(id);
  },
  emit: (state) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(BROWSER_AGENT_CONTROL_IPC.changed, state);
    }
  },
  cancelInFlight: (surfaceId, error) => {
    // A bot that asked the person for a step waits, it does not act: ending its
    // call would lose the answer. Whatever else it tries is refused by the hold.
    if (!botWaitsForPerson(surfaceId)) webviewCdpManager.revokeRpcLeases(surfaceId, error);
    webviewCdpManager.stopLoading(surfaceId);
    webviewCdpManager.disarmDialog(surfaceId);
    relayClientTriggers.userHold(surfaceId);
  },
});
/** Browser tasks begun by outside text whose page a person acted in: they go no
 *  further from that moment, before the ledger has it on disk. */
const outsideActed = new Set<string>();
/** The open browser tasks of the bot whose tab it is. */
const browserTasksOfTab = (surfaceId: string): LedgerEntry[] => {
  const botId = webviewCdpManager.botOfTab(surfaceId);
  return botId ? getTaskLedger().list({ openOnly: true }).filter((r) => r.dispatch?.preset === BROWSER_PRESET && r.dispatch.origin.botId === botId) : [];
};
const noteBotSignIn = (surfaceId: string, byPerson: boolean): void => {
  const botId = webviewCdpManager.botOfTab(surfaceId);
  if (!botId) return;
  botBrowserState.setSignedIn(botId, true);
  for (const row of browserTasksOfTab(surfaceId)) {
    if (byPerson && row.dispatch?.browser?.fromOutside) outsideActed.add(row.id);
    void getTaskLedger().recordBrowserSignIn(row.id, byPerson);
  }
};
setBotBrowserState(botBrowserState, {
  person: (surfaceId) => noteBotSignIn(surfaceId, true),
  password: (surfaceId) => noteBotSignIn(surfaceId, false),
  left: (surfaceId) => {
    const ports = getFactoryStopPorts();
    if (ports) for (const row of browserTasksOfTab(surfaceId)) if (outsideActed.has(row.id) || (row.dispatch?.browser?.fromOutside && row.dispatch.browser.personActed)) void endAfterPerson(ports, row);
  },
});
webviewCdpManager.setLeaseObserver((surfaceId, leases) => browserAgentControl.noteLeases(surfaceId, leases));

// Daemon client — initialized on app ready, used if daemon is available
let daemonClient: DaemonClient | null = null;
let disposePhoneBridge: (() => void) | null = null;
let disposeKeepAwakeLink: (() => void) | null = null;

// envelope PR4 C12: 워커 전이는 데몬 A2aTaskService(정본 로그)에 먼저 커밋된다 —
// getter 주입이라 앱-레디 이후 연결되는 daemonClient를 자연 추적한다.
const claudeWorker = new ClaudeWorker(() => mainWindow, () => daemonClient);

// Monotonic token guarding the async tray refresh. Bumped on every refresh
// start and on window 'show', so a slow `daemon.listSessions` from an earlier
// 'hide' can't land its now-stale count after the window is visible again (or
// after a newer refresh superseded it). (codex review P3)
let trayRefreshToken = 0;

/**
 * Query the daemon for its live (attached + detached) session count and push
 * it to the tray's background-session nudge. Dead/suspended tombstones hold no
 * live process, so they're excluded. Best-effort and self-contained: any
 * failure (local-only mode, daemon mid-respawn, RPC timeout) clears the nudge
 * to `null` rather than surfacing an error — the count is a cosmetic hint.
 * The result is only applied if no newer refresh/show has superseded this one.
 */
async function refreshTraySessionCount(): Promise<void> {
  const token = ++trayRefreshToken;
  if (!daemonClient) {
    if (token === trayRefreshToken) updateTraySessionCount(null);
    return;
  }
  try {
    const sessions = (await daemonClient.rpc('daemon.listSessions', {})) as Array<{ state: string }>;
    const live = sessions.filter((s) => s.state === 'attached' || s.state === 'detached').length;
    if (token === trayRefreshToken) updateTraySessionCount(live);
  } catch {
    if (token === trayRefreshToken) updateTraySessionCount(null);
  }
}

// In daemon mode, this router bridges daemon-broadcast events (agent status,
// activity transitions, critical actions) into the same IPC channels
// PTYBridge writes to in local mode. Without it, daemon mode would render
// the notification pipeline 100% inert (Codex 2nd review #1).
let daemonNotificationRouter: DaemonNotificationRouter | null = null;
let remoteInboxBridge: RemoteInboxBridge | null = null;
// Cross-host A2A: hands remote tasks/replies the daemon holds to the renderer.
let remoteA2aBridge: RemoteA2aBridge | null = null;
// Company mode: delivers tasks the daemon released from their blockers; one per connection.
let companyReleaseBridge: CompanyReleaseBridge | null = null;
// The CEO lines told, the deliveries running and the marks not taken yet, kept across daemon reconnects.
const companyCeoLinesTold = new Set<string>();
const companyDeliveriesInFlight = new Set<string>();
const companyPendingMarks = new Map<string, CompanyReleaseMark>();
// The per-PC cap on working company seats: one gate for every send and every
// release bridge, kept across daemon reconnects.
const companySlots = new CompanySlotGate({
  read: () => readCompanyWorkingSeats({
    sendToRenderer: (method, params) => sendToRenderer(() => mainWindow, method, params),
    daemonRpc: (method, params, opts) => (daemonClient ? daemonClient.rpc(method, params, opts) : Promise.reject(new Error('daemon not connected'))),
  }),
  cap: () => getFactorySettings().companyMaxWorking,
});
let remoteSpawnCoordinator: RemoteSpawnCoordinator | null = null;
let continueStarter: ContinueStarter | null = null;
// Scheduled runs: daemon automation events → renderer + OS toasts.
const automationBridge = new AutomationBridge(
  () => mainWindow,
  (text, onClick, opts) => toastManager.showDirect(text, '', undefined, { ...opts, onClick }),
  (hold) => usageReserve.noteHeld(hold.account, hold.untilMs),
);
// X1 — folds daemon context.git/context.ports broadcasts into the sidebar
// metadata channel (and drives the gh PR cache). Same lifecycle as the
// notification router above.
let workspaceContextRouter: WorkspaceContextRouter | null = null;
// Owns the daemon respawn lifecycle: initial bootstrap, disconnect detection,
// exponential-backoff respawn attempts, active health-ping probe, and the
// renderer-facing IPC events (daemon:reconnecting / :reconnected /
// :respawn-exhausted). Lifetime: created on `ready`, disposed on `before-quit`.
let daemonRespawnController: DaemonRespawnController | null = null;

// v2.8.1 hotfix (Bug 3): one-shot decision flag for the daemon-vs-local
// mode. Stays false until app.on('ready') has finished its connect
// attempt; once flipped, every subsequent `daemon:get-ready-state`
// invoke resolves immediately with the CURRENT `daemonClient` state.
// Pending invokes (renderer asked before main decided) are queued and
// flushed by `markDaemonReady`.
let daemonReadyDecided = false;
let daemonReadyPendingResolvers: Array<() => void> = [];

function markDaemonReady(): void {
  if (daemonReadyDecided) return;
  daemonReadyDecided = true;
  const pending = daemonReadyPendingResolvers;
  daemonReadyPendingResolvers = [];
  for (const resolve of pending) {
    try { resolve(); } catch { /* listener cleanup errors are non-fatal */ }
  }
}

// Registered once, OUTSIDE the registerAllHandlers swap cycle, so the
// brief window where pty/* handlers are torn down and re-registered
// can never race a `whenReady` invoke. The handler always reads the
// live `daemonClient` value via closure, which means a renderer that
// reloaded after a mid-session daemon disconnect still gets a truthful
// answer instead of a cached stale one.
// renderer가 agentStatus='running'을 받았는데 그 ptyId의 agentName이 아직
// 비어 있을 때 호출한다(1회성 session:agent emit을 매핑 준비 전에 놓친 경우).
// daemon AgentDetector를 직접 조회한다 — router 캐시(lastAgentNameByPty)는
// session:agent emit 도착에 의존해 같은 race를 타므로 쓰지 않는다. daemon은
// 배너를 직접 feed받아 lastAgent를 설정하므로 전파 race와 무관한 권위 소스다.
ipcMain.handle('detection:resolveAgent', async (_e, ptyId: string) => {
  const id = typeof ptyId === 'string' ? ptyId : '';
  if (!id) return null;
  return (await daemonClient?.getAgentName(id)) ?? null;
});

// The renderer asks once it is mounted, so the marker is claimed only when the
// toast is about to show: a push could land before anyone listens and be lost.
ipcMain.handle(IPC.PORTABLE_DATA_NOTICE_CLAIM, () =>
  claimPortableDataNotice(portableDataForced, path.join(getWmuxHomeDir(), 'portable-notice-shown')),
);

ipcMain.handle('daemon:get-ready-state', async () => {
  if (!daemonReadyDecided) {
    await new Promise<void>((resolve) => {
      daemonReadyPendingResolvers.push(resolve);
    });
  }
  return { connected: daemonClient !== null };
});

// Settings panel (MCP section) + `wmux mcp` CLI parity. Lazy token getter
// because pipeServer.getAuthToken() reads the file written during startup,
// which may not have happened yet when handlers are first registered.
const mcpHandlerOptions = {
  // #2398 — every registerAllHandlers call spreads these, the handler swap to
  // local mode on a daemon disconnect included: the local pty:reconnect needs
  // to know whether that fallback is final.
  daemonMayReturn: (): boolean => daemonRespawnController?.daemonMayReturn ?? false,
  mcpRegistrar,
  mcpBrokerDownReason: () => mcpBrokerSupervisor.downReason(),
  getMcpAuthToken: (): string | null => {
    try {
      return pipeServer.getAuthToken();
    } catch {
      return null;
    }
  },
};

// Register session + scrollback handlers ONCE, outside the registerAllHandlers
// swap cycle. These channels (session:load/save, scrollback:load/dump) only
// depend on the local sessionManager singleton and have no daemon-mode vs
// local-mode variant, so there is no reason to tear them down on daemon
// connect/disconnect. Keeping them in the swap cycle exposed renderer
// scrollback.load to a microsecond "No handler registered" rejection window
// on cold boot, which silently destroyed previous-session scrollback when
// the post-restore 5s autosave dumped the empty/fresh buffer over it.
// Same hardening pattern as the v2.8.1 Bug 3 fix for `daemon:get-ready-state`.
// Phase A — A6. Pass a live getter for the daemon-connected state so the
// scrollback:dump + scrollback:load handlers short-circuit while a daemon
// is healthy. The getter closes over the `daemonClient` let above, so the
// handlers see every connect/disconnect transition that mutates that
// variable (no closure snapshot).
registerSessionHandlers(() => daemonClient?.isConnected === true);

// OAuth consent and terminal gateway leases belong to the app, not a daemon
// connection. Keep them alive across registerAllHandlers teardown/reconnect.
const connectorOAuth = registerConnectorOAuthHandlers(() => mainWindow);
// Bots' workers reach signed-in connections only through main's gateway.
setWorkerGatewayOAuth(connectorOAuth.service);
const cleanupConnectorTerminal = registerConnectorTerminalHandlers(() => mainWindow, connectorOAuth.service, () => daemonClient);
const cleanupConnectorChecks = registerConnectorCheckHandlers(() => mainWindow, connectorOAuth.service);
const cleanupConnectorCatalog = registerConnectorCatalogHandlers(() => mainWindow);

// Daemon security notices stay pending until acknowledged, across daemon
// reconnects, so their handlers live outside the registerAllHandlers swap.
registerSecurityNoticeHandlers();

// Presence reporting for push suppression. Registered once on `app` (not on a
// BrowserWindow) so it survives window recreation; the getter closes over the
// live `daemonClient` for the same reason as above. powerMonitor is wired too:
// a lock screen does not blur the window, so without it the daemon would keep
// holding notifications after the user locked up and left.
attachDesktopPresenceReporter(app, () => daemonClient, {
  powerMonitor,
  isFocused: () => focusedPrimaryWindow() !== null,
});

// Bridge the in-renderer `__wmuxEventsPoll` / `__wmuxChannelsRpc` globals
// (installed in `src/renderer/hooks/useRpcBridge.ts`) into the live pipe
// `RpcRouter`. A request id is synthesized per call because the
// renderer-to-main IPC channel is request/response (no correlation id
// echoed back), and the router only requires id+method+params to dispatch.
// Used by every `registerAllHandlers` call site below; factoring it out
// keeps the three swaps consistent.
const invokeRendererRpc = (method: string, params: Record<string, unknown>): Promise<unknown> =>
  rpcRouter.dispatch(
    {
      id: `renderer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      method: method as RpcMethod,
      params,
    },
    // The renderer IPC bridge is the trusted operator surface — unreachable
    // from the external wire and distinct from the in-process iframe plugin
    // host. The router also derives firstParty:true for existing handlers.
    { operator: true },
  );

let cleanupHandlers = registerAllHandlers(ptyManager, ptyBridge, () => mainWindow, undefined, {
  ...mcpHandlerOptions,
  invokeRendererRpc,
});

// First-run wizard orchestrator (Plan 1.15) — registered once and survives
// crash-recovery handler-reload because it owns its own marker + IPC channels
// distinct from the renderer-facing pty/mcp surfaces.
const firstRunOrchestrator = new FirstRunOrchestrator(
  ptyManager,
  ptyBridge,
  () => daemonClient,
  mcpRegistrar,
  () => {
    try {
      return pipeServer.getAuthToken();
    } catch {
      return null;
    }
  },
  () => mainWindow,
);
const disposeFirstRunHandlers = registerFirstRunHandlers(firstRunOrchestrator, () => mainWindow);

// Module-scope crash tracking so activate-created windows share the same counters
let lastCrashTime = 0;
let crashCount = 0;

function attachWindowRecovery(win: BrowserWindow): void {
  win.webContents.on('render-process-gone', (_event, details) => {
    console.error('[Main] Renderer crashed:', details.reason, details.exitCode);
    // Its last "agents working" verdict has nobody left to withdraw it.
    sleepPrevention?.controller.rendererGone();
    if (details.reason === 'clean-exit') return;
    const now = Date.now();
    if (now - lastCrashTime < 5000) {
      crashCount++;
    } else {
      crashCount = 1;
    }
    lastCrashTime = now;
    if (crashCount >= 3) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires -- Preserve the existing crash-only dialog lookup.
      require('electron').dialog.showErrorBox('wmux', 'Renderer crashed repeatedly. Please restart.');
      app.quit();
      return;
    }
    cleanupHandlers();
    cleanupHandlers = registerAllHandlers(ptyManager, ptyBridge, () => mainWindow, daemonClient ?? undefined, mcpHandlerOptions);
    const activePtys = ptyManager.getActiveInstances();
    console.log(`[Main] ${activePtys.length} PTY(s) still alive — reloading renderer`);
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload();
    }, 1000);
  });

  let unresponsiveTimer: ReturnType<typeof setTimeout> | null = null;
  win.on('unresponsive', () => {
    console.warn('[Main] Renderer is unresponsive');
    if (unresponsiveTimer) return;
    unresponsiveTimer = setTimeout(() => {
      unresponsiveTimer = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        console.warn('[Main] Renderer still unresponsive after 10s — reloading');
        cleanupHandlers();
        cleanupHandlers = registerAllHandlers(ptyManager, ptyBridge, () => mainWindow, daemonClient ?? undefined, mcpHandlerOptions);
        mainWindow.reload();
      }
    }, 10_000);
  });

  win.on('responsive', () => {
    if (unresponsiveTimer) {
      clearTimeout(unresponsiveTimer);
      unresponsiveTimer = null;
      console.log('[Main] Renderer recovered from unresponsive state');
    }
  });
}

// Hook integration backbone — owns hook-signal dedup ledger + latency
// observability. Single instance per process, shared with PTYBridge
// once detector-side wiring lands (see plan Phase 1.5).
const signalLatencyMeter = new SignalLatencyMeter();
hookSignalRouter = new HookSignalRouter({ latencyMeter: signalLatencyMeter });
// The turn latch's backstop. While it is held the byte heuristic writes nothing
// for that pane, so a turn whose end hook never arrives AND whose agent process
// the daemon could not attribute (tracker arm failure, backoff, no slug) would
// keep the pane lit — and `pane_list` / `surface_list` / `a2a_discover` would
// keep reporting it as running. The router releases such a latch 30 minutes
// after the pane's last hook signal; this settles the dot on the same
// METADATA_UPDATE funnel the process-death edge uses.
hookSignalRouter.setTurnExpiryListener((ptyId) => {
  broadcastSettledIdle(ptyId, mainWindow);
});

// Local-mode verdict gate — the same CompletionAlarm the daemon's HookIngest
// runs, mirroring its rules onto the daemon-UNREACHABLE fallback path
// (hooks.rpc) and the detector path (PTYBridge). onConfirmed just resumes
// the stashed fan-out; every reject/hold decision lives in the shared module.
// Unref'd timers, same rule as the daemon's: an open provisional window must
// never hold the process open at quit.
localCompletionAlarm = new CompletionAlarm({
  schedule: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return () => clearTimeout(t);
  },
  onConfirmed: (_pane, _slug, _cls, resume) => resume(),
});

registerWorkspaceRpc(rpcRouter, () => mainWindow, { agentControl: browserAgentControl });
registerSurfaceRpc(rpcRouter, () => mainWindow, browserAgentControl);
registerPaneRpc(rpcRouter, () => mainWindow, { agentControl: browserAgentControl }, () => daemonClient);
const inputRpc = registerInputRpc(
  rpcRouter,
  ptyManager,
  () => mainWindow,
  () => daemonClient,
  makeRoleBindingResolver(() => mainWindow),
  (ptyId, data) => ptyBridge.noteInterruptInput(ptyId, data),
  {
    readTurnStartedAt: (ptyId) => hookSignalRouter?.promptSubmitAtFor(ptyId),
    readSessionStart: (ptyId) => hookSignalRouter?.sessionStartFor(ptyId),
    // The held chips: the whole list each time what is held changes.
    onHeldChange: (counts) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.HELD_DELIVERIES_CHANGED, counts);
    },
  },
);
ipcMain.handle(IPC.HELD_DELIVERIES_LIST, () => inputRpc.heldCounts());
// Non-operator deliveries (A2A, channel mention nudges) are pasted
// and submitted here, behind the same approval guard as `input.send`, checked
// again right before the Enter. Registered once, beside the router, so
// crash-recovery handler reloads do not double-register it.
// `opts.newTask` (#1680): only the a2a new-task branch sets it, so the pane's
// role may get its fresh-context command before the text.
ipcMain.handle(IPC.GATED_SUBMIT, async (_e, ptyId: unknown, text: unknown, agent: unknown, opts: unknown) =>
  typeof ptyId === 'string' && ptyId && typeof text === 'string'
    ? inputRpc.gatedSubmit(ptyId, text, typeof agent === 'string' ? agent : null, {
        newTask: typeof opts === 'object' && opts !== null && (opts as { newTask?: unknown }).newTask === true,
        ...(typeof opts === 'object' && opts !== null && (opts as { keepContext?: unknown }).keepContext === 'open_a2a_task'
          ? { keepContext: 'open_a2a_task' as const }
          : {}),
        ...(typeof opts === 'object' && opts !== null && (opts as { waitQuiet?: unknown }).waitQuiet === true
          ? {
              waitQuiet: true,
              ...(typeof (opts as { expectAgent?: unknown }).expectAgent === 'string'
                ? { expectAgent: ((opts as { expectAgent: string }).expectAgent).slice(0, 80) }
                : {}),
              ...(typeof (opts as { deadlineAt?: unknown }).deadlineAt === 'number' &&
              Number.isFinite((opts as { deadlineAt: number }).deadlineAt)
                ? { deadlineAt: (opts as { deadlineAt: number }).deadlineAt }
                : {}),
              ...(typeof (opts as { guardKey?: unknown }).guardKey === 'string'
                ? { guardKey: ((opts as { guardKey: string }).guardKey).slice(0, 128) }
                : {}),
            }
          : {}),
        ...gatedSubmitTaskContext(opts),
        ...gatedSubmitSenders(opts),
        ...(typeof opts === 'object' && opts !== null && (opts as { submitProof?: unknown }).submitProof === true ? { submitProof: true } : {}),
      })
    : { ok: false, reason: 'write_failed', detail: 'delivery: missing target pty or text' },
);
// The fan-out caller nudge (main/deck/fanoutCallerSubmit.ts): the same
// delivery gate, then a daemon-owned write that waits while a person types.
const fanoutCallerSubmit = createFanoutCallerSubmit({
  deliveryGate: (ptyId) => inputRpc.deliveryGate(ptyId),
  ownerOf: (ptyId) => resolvePtyOwnerWorkspace(() => mainWindow, ptyId),
  taskClosed: (taskId, owner) => {
    // The ledger replays its log when it is made, so a row it does not have is not a task of this owner: refused.
    return fanoutCallerTaskClosed(getTaskLedger().get(taskId), owner);
  },
  prOf: (ptyId) => currentPrOfPty(ptyId),
  agentState: async (ptyId) => (daemonClient?.isConnected ? daemonClient.getAgentState(ptyId) : null),
  deliver: async (args) =>
    daemonClient ? daemonClient.deliverCallerNudge(args) : { result: 'unavailable', pasted: false },
});
// A factory worker's report reminder and a resumed worker's message
// (factory/workerReportNudge.ts): the gated submit, held while someone types.
// A bot's message to a pane the owner handed it (factory/handSend.ts): the
// same gated submit, aimed at the agent session it was handed with.
setHandPaneSubmit((ptyId, text, { guardKey, expectIncarnation }) =>
  inputRpc.gatedSubmit(ptyId, text, null, { waitQuiet: true, deadlineAt: Date.now() + 120_000, guardKey, expectIncarnation }));
setWorkerPaneSubmit(async (ptyId, text, guardKey) =>
  (await inputRpc.gatedSubmit(ptyId, text, null, { waitQuiet: true, deadlineAt: Date.now() + 120_000, ...(guardKey ? { guardKey } : {}) })).ok === true);
// Check the sender like the other main-window handlers: these answer the
// composer in the main window's own top frame, and a submit delivers a prompt
// into an agent pane, so a <webview> guest or subframe must not reach them.
ipcMain.handle(IPC.DECK_FANOUT_CALLER_SESSION, (event, ptyId: unknown) =>
  isTrustedMainFrameSender(event, () => mainWindow) ? fanoutCallerSubmit.session(ptyId) : Promise.resolve(null));
ipcMain.handle(IPC.DECK_FANOUT_CALLER_SUBMIT, (event, payload: unknown) =>
  isTrustedMainFrameSender(event, () => mainWindow) ? fanoutCallerSubmit.submit(payload) : Promise.resolve({ result: 'unavailable' as const, pasted: false }));
registerAgentReportRpc(rpcRouter, { getDaemonClient: () => daemonClient });
registerDeckRpc(rpcRouter, () => mainWindow);
registerNotifyRpc(rpcRouter, () => mainWindow);
registerAppActionRpc(rpcRouter, () => mainWindow);
registerMetaRpc(rpcRouter, () => mainWindow);
registerSystemRpc(rpcRouter);
registerCodexRpc(rpcRouter, () => mainWindow, () => daemonClient);
registerPerfRpc(rpcRouter);
// One tracker: the router counts into it, the summary RPC reads it.
const mcpSessionTracker = new McpSessionTracker();
rpcRouter.setMcpSessionSink(mcpSessionTracker);
registerMcpSessionsRpc(rpcRouter, {
  brokerEnabled: isMcpBrokerEnabled,
  brokerFlag: () => brokerFlag(process.env.WMUX_MCP_BROKER),
  brokerFlagValue: () => brokerFlagValue(process.env.WMUX_MCP_BROKER),
  brokerSetting: () => brokerSettingAtStart().setting,
  brokerStatus: () => mcpBrokerSupervisor.status(),
  tracker: mcpSessionTracker,
  identity: () => identitySummary(),
});
// Desktop computer use. Built on first call, so an install that never opts in
// (Settings › Computer use) never constructs it or spawns a helper. Consent rides
// the approval queue, which is created further down — hence the late binding.
let computerService: ComputerService | null = null;
let computerConsentQueue: ApprovalQueue | null = null;
// Protected browser panes: computer use is refused from a protected pane. The
// check is the browser gate's own, handed over by registerBrowserRpc below;
// until it is, nothing can say a caller is unprotected, so the answer refuses.
let computerCallerProtection: CallerBrowserProtection | null = null;
registerComputerRpc(
  rpcRouter,
  () => {
    computerService ??= createComputerService({
      requestConsent: createComputerConsentRequester({ queue: () => computerConsentQueue }),
    });
    return computerService;
  },
  (ptyId) => resolvePtyOwnerWorkspace(() => mainWindow, ptyId),
  // The consent prompt names the asking session's workspace the way the
  // person named it; the renderer's mirror is the only place main knows it.
  (workspaceId) => getWorkspaceMirror().getEntries()?.find((e) => e.id === workspaceId)?.name,
  (method, ctx) =>
    computerCallerProtection
      ? computerCallerProtection(method, ctx)
      : Promise.resolve("wmux has not finished setting up its browser protection check"),
);
registerComputerUseIpc(() => computerService);
// #517 backend choice: main owns the setting (sync read at boot — an RPC can
// arrive before the renderer has pushed anything, so renderer-push authority
// would race and fail open to builtin).
const browserBackendStore = new BrowserBackendStore(app.getPath('userData'));
// 'chrome' backend: per-profile real-Chrome instances (Phase 2.5). The
// 'default' profile keeps the pre-registry dir so existing logins survive.
const chromeProfileStore = new ChromeProfileStore();
// Protected browser panes: main-owned, fail-closed policy file. Reading never
// creates it, so an install that never protects a pane is unchanged.
const browserPolicyStore = new BrowserPolicyStore();
// Stable chrome surface ids survive both Chrome swapping the target behind a
// tab and an app restart, so an agent's tab handle stays valid across either.
const chromeSurfaceStore = new ChromeSurfaceStore();
const chromeRegistry = new ChromeLauncherRegistry({
  defaultDir: path.join(app.getPath('userData'), 'chrome-agent-profile'),
  profilesDir: path.join(app.getPath('userData'), 'chrome-profiles'),
  store: chromeProfileStore,
  surfaceStore: chromeSurfaceStore,
  // Protected panes: a profile bound to a protected pane launches behind
  // main's filtering proxy (and is restarted when that changes).
  protection: (profile) =>
    browserPolicyStore.protectionPlanFor(profile, { paneBindings: () => chromeProfileStore.getPaneBindings() }),
  // With the target grant flag, a download in a tab no agent holds lands here, as Chrome's own would.
  downloadsDir: () => app.getPath('downloads'),
  // The operator's file setting that lets WMUX_CHROME_TRANSPORT=port apply to a protected profile.
  protectedPortAllowed: () => browserBackendStore.protectedPortTransport(),
});
browserPolicyStore.onChange(() => {
  // #2063: every policy change (an Allow included) starts the recently-blocked
  // lists over; what was refused under the old policy may not be any more.
  chromeRegistry.clearBlockedHosts();
  void chromeRegistry.reconcileProtection();
});
// Relay clients end when what their grant was minted on goes: the policy
// epoch, their workspace, their pane, a user hold, or their pane's claim.
const relayClientTriggers = wireRelayClientTriggers({
  closeClients: closeRelayClients,
  policy: browserPolicyStore,
  paneBindings: () => chromeProfileStore.getPaneBindings(),
  mirror: getWorkspaceMirror(),
  surfaceWorkspace: (surfaceId) =>
    webviewCdpManager.getTarget(surfaceId)?.workspaceId ?? chromeRegistry.ownerOfSurface(surfaceId)?.workspaceId,
  onPaneClaimChange,
});
setRelayAdmission((identity) => relayClientTriggers.admit(identity));
// Phase 2.2 enforcement mode. Production wmux defaults to `enforce`; dev
// (electron-forge / npm start) defaults to `shadow` so a bad delta doesn't lock
// the developer out. Override via `mcp.mode` in `~/.wmux/config.json`.
//
// Resolved HERE, above every handler that reads it, rather than next to
// `rpcRouter.setEnforcementMode` further down. Nothing awaits between the two
// points today, so a later read was safe — but only accidentally: adding one
// `await` in between would turn a browser RPC's mode read into a TDZ
// ReferenceError instead of a mode. Ordering the declaration first removes the
// class rather than relying on the gap staying synchronous.
const isDevEnvironment = !app.isPackaged || process.env.NODE_ENV === 'development';
const enforcementMode = resolveEnforcementMode({ isDev: isDevEnvironment });

// Shared bounded audit sink for permission rejections, legacy milestones, and
// #810's browser caller-scope decisions.
const shadowRejectionLogger = new ShadowRejectionLogger();
const browserHelpRequests = registerBrowserRpc(
  rpcRouter,
  () => mainWindow,
  webviewCdpManager,
  browserBackendStore,
  (entry) => shadowRejectionLogger.appendBrowserScope(entry),
  // Same `mcp.mode` the permission enforcer runs on, so one switch rolls both
  // back. `enforcementMode` is resolved just above; the getter keeps the read
  // lazy so registration does not depend on where the mode is resolved.
  () => enforcementMode,
  chromeRegistry,
  // Per-site memory's on/off switch, judged in the RPC handler because the
  // MCP process cannot read session settings. Targeted read, lazy per call.
  () => sessionManager.readSiteMemoryEnabled(),
  // Site guide pointers' switch (default OFF), judged in the same place.
  () => sessionManager.readSiteGuidesEnabled(),
  // Live Chrome: asking the human to lend the agent one of THEIR tabs. The
  // requester needs the approval queue, which is built further down, so the read
  // is deferred to call time — the same lazy-getter posture the enforcement mode
  // above uses. Fail-closed while it is unset: a borrow nobody can be asked
  // about is a borrow that does not happen.
  (request) => (liveBorrowRequester ? liveBorrowRequester(request) : Promise.resolve('denied')),
  {
    store: browserPolicyStore,
    paneBindings: () => chromeProfileStore.getPaneBindings(),
    exposeCallerProtection: (check) => {
      computerCallerProtection = check;
    },
  },
  browserAgentControl,
);
// browser_request_help — the renderer's Done / Cancel (see browserHelp.handler).
/** A bot told to go on must find its page free: one a person has open is handed back first. */
const handBackPageOf = (requestId: string): void => {
  const surfaceId = browserHelpRequests.listPending().find((r) => r.requestId === requestId)?.surfaceId;
  if (surfaceId) botPageWindow.handBack(surfaceId);
};
registerBrowserHelpIpc(ipcMain, {
  getWindow: () => mainWindow,
  requests: {
    resolveFromRenderer: (requestId, outcome) => {
      handBackPageOf(requestId);
      return browserHelpRequests.resolveFromRenderer(requestId, outcome);
    },
  },
});
// The same requests on the phone (phone/PhoneBrowserHelp.ts): the open table
// goes to the daemon on every change and, once the phone bridge is
// registered, on every daemon connect; a phone's Done / Cancel comes back as
// `workspaces.browserHelpDecide`.
setPhoneBrowserHelpStore({
  resolveFromPhone: async (workspaceId, requestId, outcome) => {
    const surfaceId = browserHelpRequests.listPending().find((r) => r.requestId === requestId)?.surfaceId;
    const result = await browserHelpRequests.resolveFromPhone(workspaceId, requestId, outcome);
    // Only once it is settled: the phone may be refused.
    if (surfaceId && !browserHelpRequests.listPending().some((r) => r.requestId === requestId)) botPageWindow.handBack(surfaceId);
    return result;
  },
});
// The phone preview's dedicated Chrome tabs (phone/PhoneBrowserChrome.ts):
// the workspace's own profile, strict workspace equality, never Live Chrome,
// never a launch; and a profile bound to one of its panes alone, with no
// browser policy on it, every tab included. The help table below reads the
// same records, so its rows are previewable exactly when the preview can
// drive them.
const phoneChromeRegistry: PhoneChromeRegistry = {
  profileFor: (workspaceId) => chromeRegistry.profileFor(workspaceId),
  isPaneBound: (profile) => chromeRegistry.isPaneBound(profile),
  peekLauncher: (profile) => chromeRegistry.peekLauncher(profile),
  paneProfiles: (workspaceId) => phonePaneProfiles(workspaceId, {
    paneBindings: () => chromeProfileStore.getPaneBindings(),
    workspaceBindings: () => chromeProfileStore.getBindings(),
    paneWorkspaces: () => getWorkspaceMirror().getPaneWorkspaces(),
    sessionRestored: () => getWorkspaceMirror().isSessionRestored(),
    isProtected: (profile) =>
      browserPolicyStore.protectionPlanFor(profile, { paneBindings: () => chromeProfileStore.getPaneBindings() }) !== null,
  }),
};
const phoneChromeDeps = createPhoneChromeDeps({
  registry: phoneChromeRegistry,
  validateNavigation: async (url) => {
    const verdict = await validateResolvedNavigationUrl(url, navigationPolicyOptions(browserBackendStore.allowPrivateNetwork()));
    if (!verdict.valid) throw new Error('Navigation refused');
  },
});
// A policy applied to a pane's profile ends the phone's sessions on it at once.
browserPolicyStore.onChange(() => phoneChromeDeps.revalidate?.());
const browserHelpFeed = createBrowserHelpFeed({
  // The phone shows the words as they come.
  pending: () => browserHelpRequests.listPending().map((r) => (r.outside ? { ...r, prompt: `${BROWSER_HELP_OUTSIDE_NOTE} ${r.prompt}` } : r)),
  tabs: {
    backend: () => browserBackendStore.get(),
    builtinUrl: (surfaceId, workspaceId) => {
      const target = webviewCdpManager.getTarget(surfaceId, workspaceId);
      if (!target || target.workspaceId !== workspaceId) return null;
      const wc = phoneWebContents.fromId(target.webContentsId);
      return wc && !wc.isDestroyed() ? wc.getURL() : null;
    },
    // A pane may be bound to Live Chrome (its own profile) while its workspace
    // is not: a tab not found in the workspace's Chrome may then be the user's.
    mayBeLiveChrome: (workspaceId, tabFound) =>
      chromeRegistry.profileFor(workspaceId) === LIVE_CHROME_PROFILE ||
      (!tabFound && chromeRegistry.hasPaneBindings(workspaceId) && chromeRegistry.peekLauncher(LIVE_CHROME_PROFILE) !== undefined),
    // Live Chrome is never listed: that is every tab the user has open.
    chromeTabs: (workspaceId) => phoneChromeHelpTabs(workspaceId, phoneChromeRegistry),
  },
  push: async (rows) => {
    if (!daemonClient?.isConnected) throw new Error('Daemon not connected');
    const result = (await daemonClient.rpc(BROWSER_HELP_SET_METHOD, { requests: rows, closed: browserHelpRequests.listSettled() })) as { ok?: boolean; error?: string } | undefined;
    if (result?.ok !== true) throw new Error(result?.error ?? 'browser help table refused');
    return result;
  },
});
browserHelpRequests.onChange(() => browserHelpFeed.schedule());

/** Set once the ApprovalQueue exists (below). Read lazily by browser.rpc. */
let liveBorrowRequester: BorrowApprovalRequester | null = null;
const a2aRpc = registerA2aRpc(rpcRouter, () => mainWindow, claudeWorker, {
  getDaemonClient: () => daemonClient,
  // Cross-host A2A: a remote pane's alias and rt- tasks go through the daemon's outbox.
  remote: daemonRemoteA2aRpcDeps(() => daemonClient),
  companyRelease: () => companyReleaseBridge,
  companySlots,
  taskSupervisor: {
    grant: () => getTaskSupervisorGrant()?.get() ?? null,
    records: () => getTaskSupervisorRecords(),
    workspaceName: (id) => sessionManager.readWorkspaceName(id) ?? undefined,
  },
});
registerA2aChannelRpc(rpcRouter, () => daemonClient, () => mainWindow);
registerEventsRpc(rpcRouter, () => mainWindow, (clientName) => getPluginTrustStore().get(clientName));
registerUiPluginRpc(rpcRouter, () => mainWindow);
registerMcpPluginRpc(rpcRouter);
// Plugin host IPC (B-1): plugins:list + the iframe bridge forwarder. Same
// RpcRouter instance, so plugin-iframe RPCs hit the identical enforcement
// stack as pipe clients. Registered once, outside the handler swap cycle.
registerPluginHostHandlers(rpcRouter, () => pluginHostLoader, () => approvalQueue, (name) => uiPluginManager?.isManaged(name) === true);
registerPluginManagementHandlers(() => mainWindow, () => uiPluginManager);
// Project config IPC (X5 wmux.json): discovery + trust gate. Renderer-only
// surface — never exposed on the pipe RPC (external clients must not be able
// to read project files or grant trust). Registered once, like plugin host.
registerProjectConfigHandlers();
// "Preparing" cards reach whichever window is open now.
getWorkspacePrepCards().setSink((card) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.WORKSPACE_PREP_EVENT, card);
});
// Renderer-only channel-mutation surface (D5). Lets the in-app channels UI
// (create + composer post) mutate channel state — the pipe-facing a2a.channel
// handler fails a no-senderPtyId mutation closed, and this ipcMain.handle
// channel is unreachable from the pipe. See channelLocal.handler.ts.
registerChannelLocalHandlers(() => daemonClient);
// Remote workspace attach — renderer-only surface (same trust posture as
// channelLocal above). Registered once, outside the daemon-swap cycle: the
// registered hosts/tokens live on disk in main, independent of the local
// daemon connection. See remote.handler.ts for the push-routing contract.
// The PC rail feeds share the same two stores (remoteRegistration.ts).
registerRemoteSurfaces({
  store: new RemoteHostsStore(path.join(getWmuxDir(), 'remote-hosts.json')),
  attachments: new RemoteAttachmentsStore(path.join(getWmuxDir(), 'remote-attachments.json')),
});
// J1 fan-out — 프롬프트 1개 → N 격리 태스크. 렌더러 다이얼로그가 fanout:start를
// invoke하면 main의 FanOutService가 데몬 RPC + 렌더러 spawn을 조립한다(channelLocal과
// 동일 renderer-trusted 신원).
//
// ONE service instance, shared by both entry points: it owns the idempotency
// LRU and the TaskWorktreeManager serial queue that keeps concurrent
// `git worktree add` off the same repo. The renderer IPC path stays ungated
// (the human's click is the authorization); the pipe/MCP path re-derives
// identity + repo server-side and adds its own approval gate — see
// pipe/handlers/fanout.rpc.ts.
const fanOutService = createFanOutService(() => daemonClient, () => mainWindow);
// Fan-out worker temp dirs are only swept once the daemon confirms no live
// session still uses them; no daemon answer means nothing is removed.
getWorkerTempDirSweeper().setLiveTempDirs(async () => {
  if (!daemonClient?.isConnected) return null;
  const sessions = (await daemonClient.rpc('daemon.listSessions', { includeSuspended: true })) as Array<{
    state?: string;
    env?: Record<string, string> | null;
  }>;
  return Array.isArray(sessions) ? liveTempDirsFromSessions(sessions) : null;
});
let quickLaunch: ReturnType<typeof initQuickLaunch> | null = null;
registerFanOutHandler(fanOutService, () => mainWindow);
// The Git page's hand-off (issue / PR → agent pane or new worktree): the
// operator RPC lane for the A2A send (so the task joins its work link) and
// the fan-out service for a new worktree.
registerGitHandoffHandlers({
  invoke: (method, params) => invokeRendererRpc(method, params),
  startFanOut: (req) => startGuiFanOut(fanOutService, req),
});
// To hand out: the list for the renderer, and a pick to an agent pane, a
// company's CEO or a new worktree over the same two lanes.
registerHandOutHandlers({
  getWindow: () => mainWindow,
  invoke: (method, params) => invokeRendererRpc(method, params),
  startFanOut: (req) => startGuiFanOut(fanOutService, req),
});
registerFanOutRpc(rpcRouter, fanOutService, () => mainWindow, { getDaemonClient: () => daemonClient, browserBackend: () => browserBackendStore.get() });
registerRemoteSpawnRpc(rpcRouter, () => mainWindow, { getDaemonClient: () => daemonClient });
registerRemoteAnswerRpc(rpcRouter, () => mainWindow, { getDaemonClient: () => daemonClient });
registerRemoteApprovalRpc(rpcRouter, () => mainWindow, { getDaemonClient: () => daemonClient });
// Named resource leases held by panes (lease tool): the daemon owns the table.
registerLeaseRpc(rpcRouter, () => mainWindow, { getDaemonClient: () => daemonClient });
registerHistoryRpc(rpcRouter, { getDaemonClient: () => daemonClient });
// To hand out for agent panes (MCP hand_out): read the list, add to it.
registerHandOutRpc(rpcRouter, () => mainWindow);
registerLedgerRpc(rpcRouter, () => mainWindow, {
  // A completion on a no-changes skip asks the no-changes check again.
  noChangesCheck: liveNoChangesCheck({
    rpc: () => (daemonClient ? (method, params) => (daemonClient as DaemonClient).rpc(method as RpcMethod, params as Record<string, unknown>) : null),
    wmuxDir: getWmuxDir,
    botRepoKey: (botId) => getBotStore()?.get(botId)?.repo?.repoKey,
    botRepoPath: (botId) => getBotStore()?.get(botId)?.repo?.repoPath,
    botOriginPin: (botId) => getBotStore()?.get(botId)?.repo?.originPin,
    recordOriginPin: (taskId, pin) => getTaskLedger().recordOriginPin(taskId, pin),
  }),
});
registerTaskPushRpc(rpcRouter, {
  getWindow: () => mainWindow,
  daemon: {
    rpc: async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      if (!daemonClient) throw new Error('Daemon not connected');
      return daemonClient.rpc(method as RpcMethod, params);
    },
  },
});
// pr_verdict: a verifier's PASS/FAIL on one PR head, read by the merge lane.
registerVerifyRpc(rpcRouter, {
  resolvePtyWorkspace: (ptyId) => resolvePtyOwnerWorkspace(() => mainWindow, ptyId),
  paneCwd: paneOwnCwdOf,
  ...prVerdictHostPorts(),
});
// Agent factory: every factory RPC method (fail-closed until its module
// registers it), started once the pipe server is up, disposed on quit.
const factoryHost = registerFactoryRpc(rpcRouter, {
  getMainWindow: () => mainWindow,
  getDaemonClient: () => daemonClient,
  fanOutService,
  invokeRendererRpc,
  resolvePtyWorkspace: (ptyId) => resolvePtyOwnerWorkspace(() => mainWindow, ptyId),
  paneCwd: paneOwnCwdOf,
  wmuxDir: () => getWmuxDir(),
  // A bot's quota line: the usage readings held below, never a new request.
  // Called after start, once both services exist.
  claudeUsage: () => ({
    read: (accountId) => (accountId === null
      ? usagePoller.getState().snapshot
      : claudeAccountSnapshot(accountId)),
    onChange: (cb) => {
      const offAccounts = accountUsageService.onChange(() => cb());
      const offDefault = usagePoller.onStateChange(() => cb());
      return () => { offAccounts(); offDefault(); };
    },
  }),
});
// Scheduled runs for agents: draft-only propose + redacted reads, relayed to
// the daemon over main's first-party connection (pipe/handlers/automation.rpc.ts).
registerAutomationRpc(rpcRouter, {
  getClient: () => (daemonClient && daemonClient.isConnected ? new AutomationClient(daemonClient) : null),
});
// J3 태스크 수명주기 — close(remove→close 순서)·1클릭 PR(gh 4중 게이트)·정리 스캔
// (디스크 정본)·미발사 재발사(prompt.md 읽기). 물질화 필드는 데몬 projection에서
// 역참조하므로 렌더러는 taskId만 싣는다(단일 정본). 파이프 미노출(renderer-trusted).
// Integration lane: the SAME close/pr instances also serve the pipe surface
// below. TaskWorktreeManager keeps a per-repo mutex chain, so a second set of
// instances would race the renderer's for git's index.lock.
// Task lifecycle on the pipe (pipe/handlers/worktask.rpc.ts) — the half of
// fan-out that FINISHES a task: run its gate, adopt its diff, open its PR,
// close it, and read its git/gh state. Reached from the commander-only MCP
// tools; local-origin only and owner-scoped in the handler. Registered from
// inside the callback because that is where the shared instances exist; the
// callback runs synchronously, before registerWorktaskHandlers returns.
registerWorktaskHandlers(() => daemonClient, (services: WorktaskServices) => {
  registerWorktaskRpc(rpcRouter, {
    daemon: {
      rpc: async (method: string, params: Record<string, unknown>): Promise<unknown> => {
        if (!daemonClient) throw new Error('Daemon not connected');
        return daemonClient.rpc(method as RpcMethod, params);
      },
    },
    getWindow: () => mainWindow,
    close: services.close,
    pr: services.pr,
    adopt: new TaskAdoptService(),
    gate: (() => {
      const runner = new TaskGateRunner({
        // In-process: the TaskLedger is hosted in main, and `recordGate` is a
        // system-actor write no wire caller may make (see ledgerPort.ts).
        ledger: createHostedLedgerPort(),
        project: { getState: (cwd: string) => getProjectConfigStore().getState(cwd) },
      });
      // The factory's verify preset runs its gates through the same runner.
      setSharedTaskGateRunner(runner);
      return runner;
    })(),
  });
});
// A bot's approval requests waiting on the owner, pushed to the phone by the
// daemon (phone/BotApprovalPushFeed.ts). The whole table on every change, and
// again on each daemon connect.
const botApprovalPushFeed = createBotApprovalPushFeed({
  rows: () => {
    const bots = getBotDirectory();
    return botApprovalPushTable(getApprovalService()?.listForOperator() ?? null, (botId) => bots?.get(botId)?.name);
  },
  push: async (rows) => {
    if (!daemonClient?.isConnected) throw new Error('Daemon not connected');
    return daemonClient.rpc('daemon.botApprovals.set', { requests: rows });
  },
});
setBotApprovalPushFeed(botApprovalPushFeed);
// A bot's open question / login / secret cards, the same way.
const botPromptPushFeed = createBotPromptPushFeed({
  rows: () => openBotPromptRows(getRoomWriter(), getBotDirectory()),
  push: async (rows) => {
    if (!daemonClient?.isConnected) throw new Error('Daemon not connected');
    return daemonClient.rpc('daemon.botPrompts.set', { prompts: rows });
  },
});
setBotPromptPushFeed(botPromptPushFeed);
// The track record (deck/trackRecordFeed.ts): counts from wmux's own task
// data, running only while the agent factory is on — its switch starts and
// stops it.
const trackRecordFeed = createTrackRecordFeed({
  store: getTrackRecordStore(),
  isMoaEnabled: () => getFactorySettings().enabled,
  workLinks: getWorkLinkStore(),
  decisions: { load: () => loadDeckDecisions(), onChanged: onDecisionsChanged },
  ledger: getTaskLedger(),
  listResolvedApprovals: async () => {
    if (!daemonClient?.isConnected) return null;
    const listed = (await daemonClient.rpc('daemon.approvals.list', {})) as
      | { recentlyResolved?: TrackApprovalRecord[] }
      | undefined;
    return listed?.recentlyResolved ?? [];
  },
  agentOf: (ws) => agentSlug(getWorkspaceMirror().getEntries()?.find((e) => e.id === ws)?.metadata?.agentName),
  taskOfWorkspace: (ws) => getTaskLedger().list({}).find((e) => e.taskWorkspaceId === ws) ?? null,
  onRetroChanged: () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.TRACK_RECORD_CHANGED);
  },
});
setTrackRecordFeed(trackRecordFeed);
onFactorySettingsChanged(() => trackRecordFeed.sync());
onAutonomyWritten(() => {
  invalidateAutonomyCache();
  // An owner lowered after a fan-out lowers its open tasks too (taskAutonomy.ts).
  void reconcileOwnerDowngrades(() => getTaskLedger().list({ openOnly: true }));
});

// The deck plumbing that serves human panes (fan-out caller and PR owner
// nudges, the task ledger's reconcile and mission-channel posts, the legacy
// HQ id and the pending-decision list). WMX-06: it sweeps orphaned
// atomic-write temp files in the data dir before the stores are first read.
// Tasks another PC runs (fanout_start with pc): one reconcile pass, run on
// the deck's periodic tick and on the daemon's sent-request events.
const remoteFanoutDeps = () => remoteFanoutDepsOf(() => daemonClient);
const reconcileRemoteTasks = remoteTaskReconciler(remoteFanoutDeps);
let remoteTaskEventsOff: (() => void) | null = null;
/** Stops the task supervisor commit listener of the previous daemon connection. */
let supervisorEventsOff: (() => void) | null = null;
const disposeDeckHandler = registerDeckHandler(() => mainWindow, {
  getDaemonClient: () => daemonClient,
  remoteFanout: { deps: remoteFanoutDeps, reconcile: reconcileRemoteTasks },
});
trackRecordFeed.sync();
// WorkspaceMirror — renderer push (fire-and-forget) keeps a main-process cache
// of the workspace tree + per-pane agent status warm, so routing / hook
// resolution is served locally instead of via the workspace.list renderer
// round-trip (which a large-buffer flush storm starves). Snapshot-only.
const disposeWorkspaceMirrorHandler = registerWorkspaceMirrorHandler();
// Returns an unsubscribe for the signal-health push subscription. Called from
// before-quit so HMR reload / shutdown does not leak the listener.
// ─── M2 — per-account usage service (opt-in) ─────────────────────────────────
// Shares the opt-in USAGE_TOGGLE with the default-account poller below. Probes
// fire on the `agent.stop` hook for the pane's bound claude account (main
// resolves workspace → account here so hooks.rpc stays account-agnostic) and on
// the service's own staggered 15-min refresh of every account.
setUsageClientVersion(app.getVersion());
const accountUsageService = new AccountUsageService();
const disposeAccountUsageListener = accountUsageService.onChange((entry) => {
  const win = mainWindow;
  if (win && !win.isDestroyed()) {
    win.webContents.send(IPC.ACCOUNT_USAGE_UPDATE, entry);
  }
});
const onClaudeTurnEnd = (workspaceId: string): void => {
  // Resolve the workspace's bound claude account; only registered accounts probe
  // (an unbound workspace uses the default credential, covered by usagePoller).
  //
  // KNOWN M2 LIMITATION (Codex review 2026-07-14, accepted — defer to M3 §4c):
  // this follows the workspace's CURRENT claude binding, not the ending pane's
  // spawn-time account. Binding is a per-PTY generation (plan §2): a "bind-only"
  // change leaves running terminals on their spawn-time account. So a pane that
  // outlived a rebind refreshes the NEW binding's card on turn-end, and the
  // account it actually runs on refreshes only on its next spawn or a manual ↻.
  // No wrong NUMBER is ever shown (each probe reads the probed account's real
  // quota) and it self-heals — but the trigger routing is imprecise until M3
  // persists a per-pane resolved accountId (plan §4c) that this can key on via
  // the hook's ptyId instead of the workspace binding.
  const accountId = getAccountStore().getBinding(workspaceId, 'claude');
  if (accountId) void accountUsageService.maybeProbe(accountId);
  // Panes that quota rotation moved to other accounts: refresh those too.
  for (const rotated of getAccountRotationService().launchedAccounts(workspaceId, 'claude')) {
    if (rotated !== accountId) void accountUsageService.maybeProbe(rotated);
  }
  // A fan-out worker the account pool put on an account: that account, under
  // the same per-account probe limit.
  const pooled = poolAccountOfWorkspace(workspaceId);
  if (pooled && pooled !== accountId) void accountUsageService.maybeProbe(pooled);
};
getAccountRotationService().setClaudeUsage(accountUsageService);
const disposeHooksRpc = registerHooksRpc(
  rpcRouter, () => mainWindow, hookSignalRouter, () => daemonClient, onClaudeTurnEnd,
  getWorkspaceMirror, localCompletionAlarm,
  (ptyId, signal) => ptyBridge.noteAcceptedHook(ptyId, signal),
);

// ─── Phase 2 — Anthropic 5h/7d usage meter ──────────────────────────────────
// Opt-in. Stays idle until the renderer sends IPC.USAGE_TOGGLE with `true`.
// Window visibility is hooked below in the BrowserWindow event wire-up.
const usagePoller = new UsagePoller();
const disposeUsagePollerListener = usagePoller.onStateChange((state) => {
  const win = mainWindow;
  if (win && !win.isDestroyed()) {
    win.webContents.send(IPC.USAGE_UPDATE, state);
  }
});
// LanLink PR-2 — renderer requests a full inbox replay on mount (cold start /
// reload). Reset the bridge cursor to 0 and re-pull so the (possibly just-
// reloaded, empty) renderer re-materializes every live record; isNew dedups.
// No-op when no daemon bridge is mounted yet (the bridge's own start() pull
// will deliver once it connects).
ipcMain.on(IPC.LANLINK_RESYNC, () => {
  remoteInboxBridge?.resync();
});

function claudeAccountSnapshot(accountId: string): UsageSnapshot | null {
  return accountUsageService.getAll().find((e) => e.accountId === accountId)?.snapshot ?? null;
}

// Usage history per account, from the live pushes below and the services' own
// results; never a request of its own. A live push is recorded at ingest
// because the default meter stores it silently while it is off.
const usageTrail = new UsageTrailStore(path.join(getWmuxDir(), 'usage-trail.json'));
usagePoller.onStateChange((state) => usageTrail.record('default', state.snapshot));
accountUsageService.onChange((entry) => usageTrail.record(entry.accountId, entry.snapshot));
// A WSL account home's last reading from before this start (wslAccountState.ts).
seedWslAccountState(getWslAccountState(), usageTrail);
// A removed account's history is not served; it ages out of the file.
registerFsRpc(rpcRouter);
registerFsWriteRpc(rpcRouter);
registerUsageTrailRpc(rpcRouter, (account, sinceMs, untilMs) => (
  account === 'default' || getAccountStore().getAccount(account)
    ? usageTrail.read(account, sinceMs, untilMs)
    : []));

// Agent environments compared across paired PCs (read-only).
registerPcEnvRpc(rpcRouter, { wmuxVersion: app.getVersion() });
// Usage reserve: unattended starts wait while an account's 5h usage is in the
// last 15%. Reads the usage held above; the daemon gets the holds for its
// scheduled runs, and fan-outs ask it directly (fanout.rpc.ts).
/** A reserve key's name for the owner: the account's, marked WSL for a WSL home's key. */
function usageReserveAccountName(key: string): string {
  const at = key.indexOf('@wsl:');
  const id = at < 0 ? key : key.slice(0, at);
  const name = getAccountStore().getAccount(id)?.name ?? id;
  return at < 0 ? name : `${name} (WSL)`;
}
const usageReserve = new UsageReserve({
  wmuxDir: getWmuxDir(),
  snapshots: () => [
    ['default', usagePoller.getState().snapshot],
    ...accountUsageService.getAll().map((e): [string, typeof e.snapshot] => [e.accountId, e.snapshot]),
    // A WSL account home's own reading, by its key: a pool worker there is held on it.
    ...getWslAccountState().all().map(([key, e]): [string, typeof e.snapshot] => [key, e.snapshot]),
  ],
  accountOfWorkspace: (workspaceId) => getAccountStore().getBinding(workspaceId, 'claude') ?? 'default',
  push: (holds) => daemonClient?.setUsageReserveHolds(holds) ?? Promise.resolve(false),
  notify: (account, untilMs) => {
    const locale = getAutomationUiLocale();
    const who = account === 'default' ? null : usageReserveAccountName(account);
    const text = usageReserveToastText(locale, who, formatResetClock(untilMs, Date.now(), locale));
    toastManager.showDirect(text, '', undefined, { ignoreToastSetting: false, onClick: () => { mainWindow?.show(); } });
  },
  log: (line) => console.warn(line),
});
setUsageReserve(usageReserve);
// The fan-out account pool reads these only while it is on (fanoutAccountPool.ts).
setFanoutAccountPoolHost({
  daemonConnected: () => daemonClient?.isConnected === true,
  claudeUsage: () => accountUsageService.getAll(),
  defaultSnapshot: () => usagePoller.getState().snapshot,
  hookDriftIds: async (accounts) => accountsWithoutCurrentHooks(accounts, await primaryHookPaths()),
  isUnc: isUncPath,
  probeUsage: (accountId) => { void accountUsageService.maybeProbe(accountId); },
  daemonSessions: async () => (daemonClient?.isConnected ? daemonClient.rpc('daemon.listSessions', {}) : null),
  notifyCallerFallback: () => {
    toastManager.showDirect(poolCallerFallbackToastText(getAutomationUiLocale()), '', undefined, { ignoreToastSetting: false, onClick: () => { mainWindow?.show(); } });
  },
});
usagePoller.onStateChange(() => usageReserve.refresh());
accountUsageService.onChange(() => usageReserve.refresh());
getWslAccountState().onChange(() => usageReserve.refresh());
ipcMain.handle(IPC.USAGE_RESERVE_GET, () => ({ enabled: usageReserve.enabled() }));
ipcMain.handle(IPC.USAGE_RESERVE_SET, async (_event, enabled: unknown) => {
  if (typeof enabled !== 'boolean') return { ok: false };
  try {
    await usageReserve.setEnabled(enabled);
    return { ok: true };
  } catch {
    return { ok: false };
  }
});

// Claude file send: main owns writes; both spawn paths read the file at spawn.
ipcMain.handle(CLAUDE_FILE_SEND_IPC.GET, () => ({ enabled: readClaudeFileSend(getWmuxDir()) }));
ipcMain.handle(CLAUDE_FILE_SEND_IPC.SET, async (_event, enabled: unknown) => {
  if (typeof enabled !== 'boolean') return { ok: false };
  try {
    await atomicWriteJSON(claudeFileSendPath(getWmuxDir()), { enabled });
    return { ok: true };
  } catch {
    return { ok: false };
  }
});

// New-package note on install approvals: main owns writes; the daemon reads
// the file on each gated install command.
ipcMain.handle(NEW_PACKAGE_NOTE_IPC.GET, () => ({ enabled: readNewPackageNote(getWmuxDir()) }));
ipcMain.handle(NEW_PACKAGE_NOTE_IPC.SET, async (_event, enabled: unknown) => {
  if (typeof enabled !== 'boolean') return { ok: false };
  try {
    await atomicWriteJSON(newPackageNotePath(getWmuxDir()), { enabled });
    return { ok: true };
  } catch {
    return { ok: false };
  }
});

// Where a commit made in a pane came from, as the daemon recorded it.
registerCommitOriginRpc(rpcRouter, (sha) => daemonClient?.lookupCommitOrigin(sha) ?? Promise.resolve('unavailable'));

// A WSL pane's distro, user and env for its usage samples, read from the
// daemon and kept briefly: a statusline push has a short budget. A miss is
// never kept, and a sample that no longer matches asks again (`fresh`).
const WSL_USAGE_PANE_TTL_MS = 30_000;
const wslUsagePanes = new Map<string, { atMs: number; pane: WslUsagePane }>();
async function wslUsagePane(ptyId: string, fresh: boolean): Promise<WslUsagePane | null> {
  const hit = wslUsagePanes.get(ptyId);
  if (!fresh && hit && Date.now() - hit.atMs < WSL_USAGE_PANE_TTL_MS) return hit.pane;
  // Local PTY mode: main spawned the pane and kept what decides its home.
  if (!daemonClient) return ptyManager.get(ptyId)?.wslAccount ?? null;
  const sessions = await daemonClient.rpc('daemon.listSessions', {}) as Array<{ id: string; state?: string; wslTarget?: unknown; env?: Record<string, string> }>;
  const now = Date.now();
  for (const [id, entry] of wslUsagePanes) if (now - entry.atMs >= WSL_USAGE_PANE_TTL_MS) wslUsagePanes.delete(id);
  // A live session only: a closed pane's samples are no one's.
  const s = sessions.find((x) => x.id === ptyId && (x.state === 'attached' || x.state === 'detached'));
  if (!s || !validWslTarget(s.wslTarget) || !s.env) {
    wslUsagePanes.delete(ptyId);
    return null;
  }
  const pane = { target: s.wslTarget, env: s.env };
  wslUsagePanes.set(ptyId, { atMs: now, pane });
  return pane;
}

// Live `rate_limits` pushed by the wmux statusline script. The account is the
// one the pane actually runs on (its CLAUDE_CONFIG_DIR), not the workspace's
// current binding, so this path is not subject to the routing limitation noted
// at onClaudeTurnEnd above.
registerUsageRpc(rpcRouter, {
  listClaudeAccounts: () => getAccountStore().listAccounts()
    .filter((a) => a.vendor === 'claude')
    .map((a) => ({ id: a.id, configDir: a.configDir })),
  // A WSL pane's sample names its account home in the distro: resolved against
  // that pane's own env and user, as the daemon holds them.
  isWslPane: async (ptyId, configDir) => {
    const shell = getPtyShell(ptyId);
    if (shell !== undefined) return isWslShell(shell);
    if (process.platform !== 'win32') return false;
    if (configDir?.startsWith('/')) return true;
    // Not registered yet (a pane kept over a restart, before its reattach):
    // the daemon's record says. Unknown, it takes the WSL path, which drops
    // a sample it cannot place rather than read it as the Windows default.
    try { return (await wslUsagePane(ptyId, true)) !== null; } catch { return true; }
  },
  wslPane: (ptyId, fresh) => wslUsagePane(ptyId, fresh),
  noteWslAccountSample: (accountId, place, update) => {
    const snapshot = getWslAccountState().noteSample(accountId, place, update);
    const key = wslStateKey(accountId, place);
    if (snapshot && key) usageTrail.record(key, snapshot);
  },
  defaultConfigDir: () => path.join(os.homedir(), '.claude'),
  // A live push is recorded and read by the reserve at ingest: with the
  // meter off the poller stores it without telling its listeners.
  ingestDefault: (update) => {
    const accepted = usagePoller.ingestLive(update);
    if (accepted) {
      usageTrail.record('default', usagePoller.getState().snapshot);
      usageReserve.refresh();
    }
    return accepted;
  },
  ingestAccount: (accountId, update) => {
    const accepted = accountUsageService.ingestLive(accountId, update);
    if (accepted) {
      usageTrail.record(accountId, claudeAccountSnapshot(accountId));
      usageReserve.refresh();
    }
    return accepted;
  },
  log: (line) => console.warn(line),
});

ipcMain.on(IPC.USAGE_TOGGLE, (_event, enabled: unknown) => {
  if (enabled === true) {
    usagePoller.start();
    accountUsageService.setEnabled(true);
  } else {
    usagePoller.stop();
    accountUsageService.setEnabled(false);
  }
});
ipcMain.on(IPC.USAGE_REFRESH, () => {
  // refreshNow() is fire-and-forget here — the listener above will
  // push the resulting state to the renderer. Wrapping in `void` so
  // the floating promise doesn't trip lint.
  void usagePoller.refreshNow();
});

// M2 — per-account usage IPC. LIST pulls the current cache on Settings mount;
// REFRESH forces a manual probe for one account (explicit user action, bypasses
// the opt-in/cooldown gates in the service). The UPDATE push is wired above.
ipcMain.handle(IPC.ACCOUNT_USAGE_LIST, () => accountUsageService.getAll());
// Each WSL account home's line in Settings › Accounts (wslAccountState.ts).
// After an app-only restart the live panes' homes are read first, once per
// run, so they are listed before a fan-out or their next turn (#3550).
ipcMain.handle(IPC.ACCOUNT_WSL_STATUS, async () => {
  await learnLiveWslHomes();
  return getWslAccountState().statuses();
});
ipcMain.on(IPC.ACCOUNT_USAGE_REFRESH, (_event, accountId: unknown) => {
  if (typeof accountId === 'string' && accountId) {
    void accountUsageService.refreshNow(accountId);
  }
});

// Wire the legacy-contact bookkeeping so envelope-less RPCs land in
// plugin-trust.json as a `legacy` audit entry, per spec §2.2.
// fire-and-forget — the recorder must never affect dispatch latency.
rpcRouter.setLegacyContactRecorder(() => {
  void getPluginTrustStore()
    .upsertLegacyContact()
    .catch(() => {
      /* trust-store writes are best-effort; never block RPC */
    });
});

// Phase 2.2 enforcement substrate (shadow mode). Trust lookups consult the
// existing plugin-trust.json store; would-be rejections are appended to
// `~/.wmux/shadow-rejections.log` for the v3.0 dogfood window before the
// pre-commit-6 flip turns rejections into hard RPC failures.
rpcRouter.setTrustLookup((clientName) =>
  getPluginTrustStore().get(clientName),
);
rpcRouter.setShadowRejectionSink((entry) => {
  shadowRejectionLogger.append(entry);
});

// #922 PR2: hosted-workspace binding decisions that CHANGED a dispatch — a
// refused plugin write, or a plugin read answered about the workspace hosting
// it rather than the one it named. Same bounded file as every other audit
// entry kind, so one rotation policy covers all of them.
rpcRouter.setHostedScopeSink((entry) => {
  shadowRejectionLogger.appendHostedScope(entry);
});

// Per-method legacy traffic counter (Phase 2.2 pre-commit 4). Milestone
// crossings (1st, 10th, 100th, 1000th, 10000th call) emit a summary row to
// the shadow audit log. The trust-DB write above remains process-once and
// independent — this counter is purely audit telemetry.
const legacyTrafficCounter = new LegacyTrafficCounter({
  sink: ({ method, count }) => {
    shadowRejectionLogger.appendLegacyTraffic({ method, count });
  },
});
rpcRouter.setLegacyTrafficCounter(legacyTrafficCounter);
rpcRouter.setFencedWorkerPty((ptyId) => isFencedBotWorkerSession(ptyId));
rpcRouter.setBrowserWorkerCheck((call) => browserWorkerAnswer(call, {
  taskOf: (ptyId) => botWorkerTaskOf(ptyId),
  row: (taskId) => {
    const row = getTaskLedger().get(taskId);
    return row?.dispatch?.browser && outsideActed.has(taskId) ? { ...row, dispatch: { ...row.dispatch, browser: { ...row.dispatch.browser, personActed: true } } } : row;
  },
  bot: (botId) => getBotStore()?.get(botId) ?? null,
}));

// Phase 2.2 pre-commit 6: enforcement mode + approval queue.
// (`isDevEnvironment` / `enforcementMode` are resolved above, before the RPC
// handlers that read them are registered.)
rpcRouter.setEnforcementMode(enforcementMode);

// Issue #636: operator-extensible first-party client names. Read once here —
// the same boot-time-only posture as `mcp.mode` above, so a config edit needs
// an app restart to take effect. Refused entries are logged rather than thrown:
// a bad name must never block boot, but it must not fail silently either, or an
// operator waits for a recognition that will never happen.
{
  const configured = setConfiguredFirstPartyClients(
    readConfiguredFirstPartyClients(),
  );
  if (configured.accepted.length > 0) {
    console.log(
      `[mcp] first-party client names extended from config: ${configured.accepted.join(', ')}`,
    );
  }
  for (const r of configured.rejected) {
    console.warn(
      `[mcp] refused first-party client name "${r.name}": not an identifying name ` +
        `(SDK default or wmux-internal tier). It would grant recognition to every ` +
        `client reporting it. See docs/api/mcp-plugin-spec.md §2.4.`,
    );
  }
}

const approvalQueue = new ApprovalQueue(getPluginTrustStore(), {
  openPrompt: (info) => {
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;
    try {
      win.webContents.send(IPC.PERMISSION_PROMPT_OPEN, info);
    } catch {
      /* renderer might be mid-reload — the next request will surface */
    }
  },
  closePrompt: (promptId) => {
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;
    try {
      win.webContents.send(IPC.PERMISSION_PROMPT_CLOSED, { promptId });
    } catch {
      /* renderer might be mid-reload */
    }
  },
});
rpcRouter.setApprovalQueue(approvalQueue);
computerConsentQueue = approvalQueue;
// Live-Chrome tab borrowing asks through that same queue, so the prompt appears
// in both of its renditions (the modal and the Fleet approvals inbox) with no new
// UI. The workspace NAME comes from the renderer's mirror, which is the only
// place main knows it; an unpopulated mirror falls back to the id, because a
// prompt that says which workspace by id is still answerable.
liveBorrowRequester = createBorrowApprovalRequester({
  queue: approvalQueue,
  workspaceName: (workspaceId) =>
    getWorkspaceMirror().getEntries()?.find((e) => e.id === workspaceId)?.name ?? workspaceId,
});
// Protected browser panes: ask the operator once before a dangerous action
// (page script, download, sensitive-site cookies). Same queue, same dialog.
registerBrowserConsentRpc(rpcRouter, {
  getWindow: () => mainWindow,
  store: browserPolicyStore,
  paneBindings: () => chromeProfileStore.getPaneBindings(),
  chrome: chromeRegistry,
  backend: () => browserBackendStore.get(),
  consent: new DangerousActionConsent({
    store: browserPolicyStore,
    queue: () => approvalQueue,
    canAsk: () => !!mainWindow && !mainWindow.isDestroyed(),
    runOwnership: (ptyId) => automationBridge.runOwnership(ptyId),
    workspaceName: (workspaceId) => getWorkspaceMirror().getEntries()?.find((e) => e.id === workspaceId)?.name,
    log: (line) => console.warn(line),
  }),
});
registerBrowserAgentControlIpc(ipcMain, {
  getWindow: () => mainWindow,
  control: {
    list: () => browserAgentControl.list(),
    apply: (surfaceId, intent) => {
      // A bot's page a person has open is hidden before the bot goes on.
      if (intent !== 'handBack' || !botPageWindow.isOpen(surfaceId)) return browserAgentControl.apply(surfaceId, intent);
      botPageWindow.handBack(surfaceId);
      return { changed: true, state: browserAgentControl.get(surfaceId) };
    },
  },
  live: {
    list: (workspaceId) => chromeRegistry.listLiveBorrows(workspaceId),
    returnTab: (workspaceId, surfaceId) => chromeRegistry.returnLiveBorrow(workspaceId, surfaceId),
  },
});
registerBrowserConsentGrantsIpc(ipcMain, {
  getWindow: () => mainWindow,
  store: browserPolicyStore,
  profileFor: (workspaceId, paneId) => chromeProfileStore.profileFor(workspaceId, paneId),
  paneWorkspace: (paneId) => getWorkspaceMirror().getPaneWorkspaces()?.get(paneId) ?? null,
});

ipcMain.handle(
  IPC.PERMISSION_PROMPT_RESOLVE,
  async (event, payload: { promptId: string; approved: boolean; remember?: boolean }) => {
    if (!isTrustedMainFrameSender(event, () => mainWindow)) return { ok: false, error: UNTRUSTED_SENDER_ERROR };
    if (
      !payload ||
      typeof payload.promptId !== 'string' ||
      typeof payload.approved !== 'boolean' ||
      (payload.remember !== undefined && typeof payload.remember !== 'boolean')
    ) {
      return { ok: false, error: 'invalid permission prompt payload' };
    }
    // `remember` rides only when set: every other prompt resolves exactly as before.
    if (payload.remember === true) {
      await approvalQueue.resolvePrompt(payload.promptId, payload.approved, { remember: true });
    } else {
      await approvalQueue.resolvePrompt(payload.promptId, payload.approved);
    }
    return { ok: true };
  },
);

console.log(
  `[Main] Phase 2.2 enforcement mode: ${enforcementMode} (dev=${isDevEnvironment})`,
);

// The pages of bots' browser tabs, which main makes itself. Only the app's own
// window says which tabs there are.
const botPages: BotPages = new BotPages({
  asleep: (surfaceId, botId, workspaceId) => webviewCdpManager.noteAsleep(surfaceId, botId, workspaceId),
  register: (surfaceId, webContentsId, workspaceId) => webviewCdpManager.register(surfaceId, webContentsId, workspaceId),
  forget: (surfaceId) => webviewCdpManager.forget(surfaceId),
  changed: (state) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(BOT_PAGES_IPC.changed, state);
    if (state.url !== undefined) botPageWindow.update(state.surfaceId);
  },
  seen: (surfaceId, visible) => {
    webviewCdpManager.setVisibility(surfaceId, visible);
    // Its task may have ended while the person had it.
    if (!visible) setImmediate(browserTasksChanged);
  },
  gone: (surfaceId) => botPageWindow.gone(surfaceId),
  // A tab the person took over accepts nothing an agent armed before.
  answer: (surfaceId, type, message) => webviewCdpManager.answerDialog(surfaceId, type, message,
    // Nor on a page whose payment is the person's.
    !!browserAgentControl.refusal(surfaceId, 'browser_dialog') || browserHelpRequests.listPending().some((r) => r.surfaceId === surfaceId && r.kind === 'payment')),
  ask: (surfaceId, type, message, url) => botPageWindow.ask(surfaceId, type, message, url),
  refused: (surfaceId, type, message) => webviewCdpManager.noteRefused(surfaceId, type, message),
});
const botPageWindow: BotPageWindow = new BotPageWindow({
  pages: botPages,
  control: browserAgentControl,
  awake: async (surfaceId) => !!(await webviewCdpManager.ensureAwake(surfaceId)),
  busy: (surfaceId) => webviewCdpManager.isBusy(surfaceId) && !botWaitsForPerson(surfaceId),
  help: (surfaceId) => browserHelpRequests.listPending().find((r) => r.surfaceId === surfaceId),
  answerHelp: (requestId, outcome) => browserHelpRequests.resolveFromRenderer(requestId, outcome),
  outside: (surfaceId) => browserTasksOfTab(surfaceId).some((r) => r.dispatch?.browser?.fromOutside),
});
botPageWindow.registerIpc(ipcMain);
browserHelpRequests.onChange(() => botPageWindow.update());
ipcMain.handle(BOT_PAGES_IPC.open, async (event, surfaceId: unknown, look: unknown) => {
  if (!isTrustedMainFrameSender(event, () => mainWindow)) return { ok: false, error: UNTRUSTED_SENDER_ERROR };
  const read = readBotPageLook(look);
  if (typeof surfaceId !== 'string' || !botPages.has(surfaceId) || !read) return { ok: false, error: 'not a bot tab' };
  return { ok: await botPageWindow.open(surfaceId, read) };
});
ipcMain.handle(BOT_PAGES_IPC.sync, async (event, tabs: unknown) => {
  if (!isTrustedMainFrameSender(event, () => mainWindow)) return { ok: false, error: UNTRUSTED_SENDER_ERROR };
  // A restored tab of a bot that was deleted is closed here, and wakes never.
  await botTabsReady;
  botPages.sync(readBotTabs(tabs).filter((t) => guardBotBrowserPartition(t.partition)));
  return { ok: true };
});
ipcMain.handle(BOT_PAGES_IPC.navigate, (event, surfaceId: unknown, url: unknown) => {
  if (!isTrustedMainFrameSender(event, () => mainWindow)) return { ok: false, error: UNTRUSTED_SENDER_ERROR };
  if (typeof surfaceId === 'string' && typeof url === 'string') botPages.navigate(surfaceId, url);
  return { ok: true };
});

// IPC: webview CDP registration
ipcMain.handle('browser:register-webview', async (_event, surfaceId: string, webContentsId: number, workspaceId?: string) => {
  // Main registers the page of a bot's tab itself.
  if (botPages.has(surfaceId)) return { ok: false };
  await webviewCdpManager.register(surfaceId, webContentsId, typeof workspaceId === 'string' ? workspaceId : undefined);
  return { ok: true };
});

// #517 lightweight mode: the renderer reports each browser surface's effective
// visibility (workspace ∧ window ∧ ¬zoom ∧ selected) and the global setting.
ipcMain.handle('browser:set-visibility', (_event, surfaceId: string, visible: boolean) => {
  if (typeof surfaceId !== 'string' || typeof visible !== 'boolean') return { ok: false };
  webviewCdpManager.setVisibility(surfaceId, visible);
  return { ok: true };
});
ipcMain.handle('browser:set-lightweight', (_event, enabled: boolean) => {
  if (typeof enabled !== 'boolean') return { ok: false };
  webviewCdpManager.setLightweightMode(enabled);
  return { ok: true };
});
// #517 slice C — memory relief: discard long-invisible guests.
ipcMain.handle('browser:set-discard', (_event, enabled: boolean) => {
  if (typeof enabled !== 'boolean') return { ok: false };
  webviewCdpManager.setDiscardMode(enabled);
  return { ok: true };
});
// Inspector hand-off: the picked element's screenshot, saved for the agent.
registerElementShotHandler(() => mainWindow);
// Private browser tabs: the renderer asks once the last one has closed. The
// clear waits for the closed tabs' guests to be destroyed (tracked here).
trackPrivateBrowserContents();
setBotBrowserClearer(async (botId) => {
  await clearBotBrowserData(botId, (partition) => sendToRenderer(() => mainWindow, 'browser.bot.closeTabs', { partition }));
  botBrowserState.setSignedIn(botId, false);
},
  (botId) => getBotStore()?.listRemoved().some((b) => b.id === botId) ?? false);
denyMediaOutsideMainWindow();
// Settings › Spell check, from session.json before the first window: off
// means no session's spellchecker starts (no dictionary download).
installSpellcheckSetting(sessionManager.readSpellcheckEnabled());
// Settings › Show pull request status: a saved "off" holds from boot, before
// the renderer restores and mirrors it.
if (sessionManager.readPrStatusEnabled() === false) setPrStatusEnabled(false);
// Settings › Git safety "Fix cycles before asking you", likewise.
{
  const savedCap = sessionManager.readPrFixCycleCap();
  if (savedCap !== null) setPrFixCycleCap(savedCap);
  const savedHold = sessionManager.readReviewNudgeHoldMinutes();
  if (savedHold !== null) setReviewNudgeHoldMinutes(savedHold);
}
/** Settled once the bot list is read and what deleted bots left is gone. */
let settleBotTabs: () => void = () => undefined;
const botTabsReady = new Promise<void>((resolve) => { settleBotTabs = resolve; });
// A bot's page goes with the task it was for.
onBrowserTasksChanged(() => botPages.keepOnly(openBrowserTaskWorkspaces(getTaskLedger().list({ openOnly: true }))));
getTaskLedger().onTransition((t) => { if (t.entry.dispatch?.preset === BROWSER_PRESET) browserTasksChanged(); });
ipcMain.handle('browser:clear-bot-data', async (event, botId: unknown): Promise<{ ok: true } | { ok: false; error: string }> => {
  if (!isTrustedMainFrameSender(event, () => mainWindow)) return { ok: false, error: UNTRUSTED_SENDER_ERROR };
  if (typeof botId !== 'string' || !getBotStore()?.get(botId)) return { ok: false, error: 'no such bot' };
  try {
    await getBotBrowserClearer()?.(botId);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});
ipcMain.handle('browser:clear-private-session', async () => {
  await clearPrivateBrowserSession();
  return { ok: true };
});
// #517 backend choice — renderer Settings UI reads/writes the main-owned value.
ipcMain.handle('browser:get-backend', (event) =>
  isTrustedMainFrameSender(event, () => mainWindow) ? browserBackendStore.get() : 'builtin');
// Synchronous boot read: the renderer initializes its mirror from this BEFORE
// its first render, so no browser-open path (user click or session-restored
// browser leaf) can spawn an embedded webview during the async-hydration window
// while the persisted value is 'external' (#517, CodeRabbit).
ipcMain.on('browser:get-backend-sync', (event) => {
  // Always set returnValue: a sync sender blocks until it is answered.
  event.returnValue = isTrustedMainFrameSender(event, () => mainWindow) ? browserBackendStore.get() : 'builtin';
});
ipcMain.handle('browser:set-backend', (event, value: unknown) => {
  if (!isTrustedMainFrameSender(event, () => mainWindow)) return { ok: false, error: UNTRUSTED_SENDER_ERROR };
  if (!isBrowserBackend(value)) return { ok: false };
  browserBackendStore.set(value);
  void browserPolicyStore.bumpEpoch().catch((err) => console.warn('[browser-policy] epoch bump failed:', err));
  return { ok: true };
});
// Settings → Browser → Allow private network addresses (main-owned).
registerBrowserPrivateNetworkIpc(ipcMain, { getWindow: () => mainWindow, store: browserBackendStore });
// Phase 2.5 — chrome-backend profiles + workspace bindings (workspace card
// menu). Validation lives in the store; IPC only shapes the payloads.
ipcMain.handle('browser:chrome-profiles:list', (event) => isTrustedMainFrameSender(event, () => mainWindow) ? ({
  profiles: chromeProfileStore.listProfiles(),
  bindings: chromeProfileStore.getBindings(),
  paneBindings: chromeProfileStore.getPaneBindings(),
  lastUsed: chromeProfileStore.suggestedProfile(),
}) : { profiles: [], bindings: {}, paneBindings: {} });
// A browser call that used the shared default profile because nothing was
// bound: the run says so, and the workspace is told once with the last-used
// profile offered. Nothing is bound on its own.
setChromeProfileUseListener(createChromeProfileUseHandler({
  store: chromeProfileStore,
  noteRun: (ptyId) => noteRunBrowserProfileUnbound(ptyId),
  tellWorkspace: (workspaceId, suggested) => {
    const win = mainWindow;
    if (win && !win.isDestroyed()) win.webContents.send(IPC.CHROME_PROFILE_FALLBACK, { workspaceId, ...(suggested ? { suggested } : {}) });
  },
}));
ipcMain.handle('browser:chrome-profiles:create', async (event, name: unknown) => {
  if (!isTrustedMainFrameSender(event, () => mainWindow)) return { ok: false, error: UNTRUSTED_SENDER_ERROR };
  if (typeof name !== 'string') return { ok: false, error: 'invalid name' };
  try {
    await chromeProfileStore.create(name.trim());
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});
ipcMain.handle(
  'browser:chrome-profiles:bind',
  async (event, payload: { workspaceId?: unknown; profileName?: unknown } | undefined) => {
    if (!isTrustedMainFrameSender(event, () => mainWindow)) return { ok: false, error: UNTRUSTED_SENDER_ERROR };
    const workspaceId = typeof payload?.workspaceId === 'string' ? payload.workspaceId : '';
    const profileName =
      payload?.profileName === null
        ? null
        : typeof payload?.profileName === 'string'
          ? payload.profileName
          : undefined;
    if (!workspaceId || profileName === undefined) return { ok: false, error: 'invalid payload' };
    try {
      await chromeProfileStore.setBinding(workspaceId, profileName);
      // Any binding change ends the consent that lent this workspace tabs in the
      // user's own Chrome — including a re-bind to live, which is a new decision
      // and not a resumption of the old one.
      chromeRegistry.clearLiveBorrows(workspaceId);
      void browserPolicyStore.bumpEpoch().catch((err) => console.warn('[browser-policy] epoch bump failed:', err));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
);
// Per-pane Chrome profiles (pane menu). Same shape as the workspace bind:
// validation and the exclusivity rule live in the store.
ipcMain.handle(
  CHROME_PANE_IPC.bind,
  async (event, payload: { paneId?: unknown; workspaceId?: unknown; profileName?: unknown } | undefined) => {
    if (!isTrustedMainFrameSender(event, () => mainWindow)) return { ok: false, error: UNTRUSTED_SENDER_ERROR };
    const paneId = typeof payload?.paneId === 'string' ? payload.paneId : '';
    const workspaceId = typeof payload?.workspaceId === 'string' ? payload.workspaceId : '';
    const profileName =
      payload?.profileName === null
        ? null
        : typeof payload?.profileName === 'string'
          ? payload.profileName
          : undefined;
    if (!paneId || !workspaceId || profileName === undefined) return { ok: false, error: 'invalid payload' };
    try {
      await chromeProfileStore.setPaneBinding(paneId, workspaceId, profileName);
      try {
        // A protected pane rebound to another profile (or unbound) stays
        // protected and refuses every host until the user confirms it again.
        await browserPolicyStore.onPaneRebind(paneId);
      } finally {
        // The binding changed even when the policy step failed.
        phoneChromeDeps.revalidate?.();
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
);
ipcMain.handle(
  CHROME_PANE_IPC.reveal,
  async (event, payload: { paneId?: unknown; workspaceId?: unknown } | undefined) => {
    if (!isTrustedMainFrameSender(event, () => mainWindow)) return { ok: false, error: UNTRUSTED_SENDER_ERROR };
    const paneId = typeof payload?.paneId === 'string' ? payload.paneId : '';
    const workspaceId = typeof payload?.workspaceId === 'string' ? payload.workspaceId : '';
    if (!paneId || !workspaceId) return { ok: false, error: 'invalid payload' };
    try {
      return await chromeRegistry.revealNewest(chromeProfileStore.profileFor(workspaceId, paneId), workspaceId);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
);
// Pane bindings follow the layout: a vanished pane's binding is dropped and a
// moved pane's is re-homed, against a restored session's complete pane list.
// Fire-and-forget: a failure retries on the next push and must never cost the
// mirror listener anything.
getWorkspaceMirror().onSnapshot(() => {
  reconcilePaneBindingsFromMirror(chromeProfileStore, getWorkspaceMirror()).catch((err) => {
    console.warn('[chrome-profiles] pane-binding reconcile failed:', err);
  });
  reconcileBrowserPoliciesFromMirror(browserPolicyStore, getWorkspaceMirror()).catch((err) => {
    console.warn('[browser-policy] reconcile failed:', err);
  });
  // A pane that moved or closed takes its profile off the old workspace's phone view.
  phoneChromeDeps.revalidate?.();
});
// Protected browser panes: the operator's policy editor (A-ui). Agents have no
// path to these channels; the handler accepts the main window's top frame only.
registerBrowserPolicyIpc(ipcMain, {
  getWindow: () => mainWindow,
  store: browserPolicyStore,
  profileFor: (workspaceId, paneId) => chromeProfileStore.profileFor(workspaceId, paneId),
  paneBindings: () => chromeProfileStore.getPaneBindings(),
  paneWorkspace: (paneId) => getWorkspaceMirror().getPaneWorkspaces()?.get(paneId) ?? null,
  blockedHostsFor: (profile) => chromeRegistry.blockedHostsFor(profile),
});
// Discard/wake signals travel main → renderer: the renderer owns the <webview>
// element, so main can only ask it to unmount (discard) or remount (wake).
webviewCdpManager.setDiscardHooks({
  onDiscard: (surfaceId) => {
    if (botPages.has(surfaceId)) { botPages.sleep(surfaceId); return; }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('browser:discarded', surfaceId);
    }
  },
  onWake: (surfaceId) => {
    if (botPages.has(surfaceId)) {
      if (!botPages.wake(surfaceId)) throw new Error('this bot tab gets no page');
      return;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('browser:wake', surfaceId);
    }
  },
});

console.log('[DEBUG] registering app.on(ready)');
app.on('ready', async () => {
  markBoot('ready-fired');
  // Persistent log sink — must come first so every subsequent stderr write
  // and explicit logLine() call lands on disk for postmortem analysis.
  // Path: %APPDATA%\wmux\logs\main-YYYY-MM-DD.log (Windows default).
  initLogSink();
  logLine('info', 'main', 'app.on(ready) fired');
  console.log('[Main] App ready, creating window...');

  // Keep the computer awake (Settings › General). Before any window exists, so
  // the renderer's first mode and working-verdict sends have a listener.
  sleepPrevention = installSleepPrevention(() => mainWindow);

  // #818: own the accelerator table before any window can exist. Skipping this
  // left Electron's default menu in charge, and on macOS its NSMenu key
  // equivalents fire before the renderer — Cmd+Shift+R force-reloaded (wiping
  // every attached remote workspace) instead of renaming, and Cmd+W closed the
  // window instead of the surface.
  //
  // Must stay BEFORE this callback's first `await` (Codex review on #854).
  // `app.on('activate')` is registered at module scope, so once `ready` has
  // fired macOS can dispatch an activate while this callback is parked on a
  // pending promise; that handler sees zero windows and calls createWindow()
  // itself. A window built during that gap would be governed by the default
  // menu — the exact startup path this change exists to close. App-global and
  // idempotent, so this one call covers those windows too.
  // "Quit and Stop Sessions" stops the daemon before quitting (so a failed
  // stop can keep the app open), then takes the tray's full-shutdown path.
  // The respawn loop goes first, or it would bring the daemon straight back.
  installApplicationMenu({
    onShutdownAll: () => { fullShutdownRequested = true; },
    getDaemonClient: () => daemonClient,
    isQuitting: () => isQuitting,
    prepareStop: () => {
      startStopExitReport();
      daemonRespawnController?.dispose();
      daemonRespawnController = null;
    },
  });

  // P3 — macOS CLI shim: DMG/ZIP 설치엔 Squirrel 훅이 없으므로 첫 실행 시 1회만
  // `/usr/local/bin/wmux`(폴백 `~/.local/bin/wmux`) 심링크 설치를 시도한다.
  // 마커 파일로 1회 게이트하되, 마커가 있어도 "우리 소유 심링크가 현재 번들을
  // 안 가리키면"(DMG/ZIP 임시 경로에서 첫 설치 후 볼륨 제거·앱 이동으로 죽은
  // 링크가 됨, issue #505) 복구를 위해 재실행한다. 부팅 경로를 막지 않게 지연
  // 실행, 전체 best-effort.
  // No isolated instance (portable copy, test run) may repoint the installed
  // app's shim at itself: see mayInstallDarwinCliShim.
  if (process.platform === 'darwin' && app.isPackaged && mayInstallDarwinCliShim(process.env)) {
    const shimTimer = setTimeout(() => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires -- Preserve deferred CLI-shim module loading.
        const fs = require('fs') as typeof import('fs');
        const markerPath = `${getWmuxHomeDir()}/cli-shim-darwin-attempted`;
        if (fs.existsSync(markerPath) && !cliShim.darwinShimNeedsRepair(process.execPath)) return;
        const result = cliShim.installCliShimDarwin(process.execPath);
        logLine('info', 'main', `darwin CLI shim: ${result.status}${result.linkPath ? ` (${result.linkPath})` : ''}`);
        if (result.guidance) {
          console.log(`[cliShim] ${result.guidance}`);
          logLine('info', 'main', `darwin CLI shim guidance: ${result.guidance}`);
        }
        // foreign(다른 설치가 제공 중)·성공·실패 모두 재시도하지 않는다 — 1회 시도.
        fs.mkdirSync(getWmuxHomeDir(), { recursive: true });
        fs.writeFileSync(markerPath, new Date().toISOString(), 'utf8');
      } catch (err) {
        console.warn('[cliShim] darwin shim install failed (non-fatal):', err);
      }
    }, 3000);
    shimTimer.unref();
  }

  // Windows: redo whatever a cancelled Squirrel install hook left undone (CLI
  // shim, autostart, shortcuts), and repair pinned shortcuts once per version
  // (#3263). See postInstallReconcile.ts. `freshInstall`
  // must be read here, before this boot's first session save creates the file
  // and before the profile marker below is written. It is the install hook's
  // own question (installProfile.ts), so both give the same answer.
  if (process.platform === 'win32' && app.isPackaged) {
    const firstRun = process.argv.includes('--squirrel-firstrun');
    const freshInstall = !isExistingProfile(app.getPath('userData'));
    // The marker the next install hook reads to tell an update from a first
    // install. userData survives Setup.exe's wipe of the install root.
    markProfileActive(app.getPath('userData'));
    // getPath throws when the shell folder cannot be resolved; unknown means
    // "do not create a Desktop shortcut", never "stop booting".
    let desktopDir: string | undefined;
    try { desktopDir = app.getPath('desktop'); } catch { desktopDir = undefined; }
    const reconcileTimer = setTimeout(() => {
      void runPostInstallReconcile({
        execPath: process.execPath,
        firstRun,
        freshInstall,
        desktopDir,
        userData: app.getPath('userData'),
        version: app.getVersion(),
      });
    }, 5000);
    reconcileTimer.unref();
  }

  // ~/.wmux/hooks/의 설치본 스크립트(statusline·hook bridge)를 번들 버전에 맞춘다.
  // Squirrel은 app-x.y.z를 통째로 갈아치우지만 이 스크립트들은 (업데이트에서
  // 살아남으라고) 그 바깥에 복사돼 있어서, 지금까지는 `wmux setup-statusline` /
  // `wmux setup-hooks`를 손으로 다시 돌리기 전까지 옛 파일이 계속 돌았다. 낡은
  // 스크립트는 에러 없이 조용히 옛 동작을 유지한다 — statusline은 틀린 줄을
  // 그리고, bridge는 로그 로테이션·훅 스로틀 같은 스케일 픽스를 못 받는다.
  // 이미 wmux가 소유한 설치에만, 내용이 실제로 다를 때만 손대고 settings.json은
  // 절대 건드리지 않으므로 "부팅 시 자동 설치 금지" 제약(2026-07-17)과 충돌하지
  // 않는다 — 그 규칙은 사용자를 새로 가입시키지 말라는 것이지, 이미 켠 파일을
  // 낡은 채로 두라는 게 아니다. bridge refresh는 플러그인 캐시본(마켓플레이스가
  // 버전 디렉터리로 따로 관리)은 건드리지 않고 오직 plugin-LESS 복사본만 담당한다.
  // 부팅 경로를 막지 않게 지연 실행, 전체 best-effort.
  // Not from any isolated instance (#2104): these scripts live at suffix-blind
  // ~/.wmux paths, so the *AtBoot wrappers skip whenever WMUX_DATA_SUFFIX is set.
  if (app.isPackaged) {
    const refreshTimer = setTimeout(() => {
      try {
        const sl = refreshStatuslineScriptAtBoot(defaultStatuslinePaths());
        // 정상 무동작(up-to-date/not-installed)은 로그 소음이라 남기지 않는다.
        // refreshed는 info, failed(실제 IO 실패)·no-source(설치 레이아웃 이상)는
        // 정상과 섞이지 않게 warn으로 올린다.
        if (sl === 'refreshed' || sl === 'isolated') logLine('info', 'main', `statusline script refresh: ${sl}`);
        else if (sl === 'failed' || sl === 'no-source') logLine('warn', 'main', `statusline script refresh: ${sl}`);
      } catch (err) {
        console.warn('[statusline] script refresh failed (non-fatal):', err);
      }
      // One bridge file serves every Claude folder; it is refreshed when any
      // of them references it: ~/.claude and the accounts now, the
      // CLAUDE_CONFIG_DIR folder once the login-shell probe has answered.
      // Then the one wmux-claude-hook copy, after the bridge (a new copy pins
      // the new bridge), judged against whichever folder's entries name it:
      // at once for ~/.claude and the accounts, and again once the probe has
      // answered only when none of them named it (the env folder may). Neither
      // writes settings.
      const logBridge = (br: ReturnType<typeof refreshHookBridgeAtBoot>) => {
        if (br === 'refreshed' || br === 'isolated') logLine('info', 'main', `hook bridge refresh: ${br}`);
        else if (br === 'failed' || br === 'no-source') logLine('warn', 'main', `hook bridge refresh: ${br}`);
      };
      try {
        const base = defaultHooksPaths();
        const initial = hookTargets({ action: 'install', env: undefined, wmuxDir: getWmuxDir(), base }).targets;
        const br = refreshHookBridgeAtBootFor(initial);
        logBridge(br);
        const logCopy = (nr: Awaited<ReturnType<typeof refreshClaudeNativeAtBootFor>>) => {
          if (nr === 'refreshed' || nr === 'restored') logLine('info', 'main', `claude hook copy refresh: ${nr}`);
          else if (nr === 'missing') logLine('warn', 'main', 'claude hook copy refresh: missing; the Claude hook entries name a copy that is gone and could not be put back, so they fail until the hooks are updated in Settings or `wmux setup-hooks` runs');
          else if (nr === 'kept' || nr === 'stale-bridge') logLine('warn', 'main', `claude hook copy refresh: ${nr}`);
        };
        const copyNow = refreshClaudeNativeAtBootFor(initial, br).then((nr) => {
          logCopy(nr);
          return nr;
        });
        // Asked once per boot, in the background (macOS/Linux; Windows reads
        // its own env): the in-app install awaits the same answer.
        void Promise.all([claudeConfigDirEnv(), copyNow]).then(async ([env, copied]) => {
          if (!env) return;
          const targets = hookTargets({ action: 'install', env, wmuxDir: getWmuxDir(), base }).targets;
          let bridge = br;
          if (br === 'not-installed') {
            bridge = refreshHookBridgeAtBootFor(targets.filter((t) => t.kind === 'env'));
            logBridge(bridge);
          }
          if (copied === 'not-in-use' || copied === 'not-installed') logCopy(await refreshClaudeNativeAtBootFor(targets, bridge));
        }).catch((err: unknown) => console.warn('[hooks] bridge or claude hook copy refresh failed (non-fatal):', err));
      } catch (err) {
        console.warn('[hooks] bridge refresh failed (non-fatal):', err);
      }
    }, 3000);
    refreshTimer.unref();
  }

  // The global WSL hook (`wmux setup-hooks --wsl`, shared/wslGlobalHook.ts)
  // runs this runtime and bridge, which an update moves: record them at every
  // start, and bring an installed hook script up to this build. getWmuxDir()
  // is suffix-scoped, so an isolated instance writes only into its own data
  // dir; an unsuffixed dev run writes nothing. Deferred like the refreshes
  // above: the bridge lookup walks the filesystem, off the ready path.
  if (process.platform === 'win32') {
    const wslHookTimer = setTimeout(() => {
      try {
        const out = refreshWslHookAtBoot({
          platform: process.platform,
          isPackaged: app.isPackaged,
          suffix: dataSuffix(),
          hooksDir: path.join(getWmuxDir(), 'hooks'),
          runtimePath: process.execPath,
          bridgePath: findWslClaudeBridge(__dirname),
        });
        if (out.pointer === 'no-bridge') logLine('warn', 'main', 'wsl hook runtime pointer: no-bridge');
        else if (out.pointer === 'written' || out.script === 'refreshed') logLine('info', 'main', `wsl hook: pointer ${out.pointer}, script ${out.script}`);
      } catch (err) {
        console.warn('[hooks] wsl hook refresh failed (non-fatal):', err);
      }
    }, 3000);
    wslHookTimer.unref();
  }

  // #898 — the OTHER copy of the bridge. `refreshHookBridge` above owns
  // `~/.wmux/hooks/`; a Claude Code plugin install is a snapshot in a version
  // directory that Claude Code owns, and no wmux release touches it. A user who
  // installed the plugin can therefore keep being prompted for every tool call
  // long after the fix shipped, with `WMUX_GATE=0` powerless to stop it.
  //
  // Read-only on purpose (see stalePluginGate): repairing another tool's cache
  // would put content in a directory whose name promises a different version,
  // and could downgrade a bridge newer than this app's. So: detect, and tell
  // the user the one command that fixes it. Runs unpackaged too — it writes
  // nothing, and dogfooding the notice needs it. Deferred so a probe spawn
  // never sits on the boot path.
  const staleGateTimer = setTimeout(() => {
    void detectStalePluginGates()
      .then((found) => {
        if (found.length === 0) return;
        logLine('warn', 'main', `stale plugin permission gate: ${found.map((f) => `${f.pluginKey}@${f.version}`).join(', ')}`);
        const wc = mainWindow?.webContents;
        if (!wc || wc.isDestroyed()) return;
        // A slow first paint would otherwise swallow the notice: a send before
        // the renderer subscribes goes nowhere.
        if (wc.isLoading()) wc.once('did-finish-load', () => wc.send(IPC.PLUGIN_GATE_STALE, found));
        else wc.send(IPC.PLUGIN_GATE_STALE, found);
      })
      .catch(() => {
        // detectStalePluginGates already swallows; belt and braces.
      });
  }, 5000);
  staleGateTimer.unref();

  // Dev Dock 아이콘: dev에선 패키징 안 된 제네릭 Electron 바이너리로 실행돼
  // macOS Dock에 기본 원자 아이콘이 뜬다. 패키지 빌드는 packagerConfig.icon으로
  // 실제 아이콘이 박히지만 dev는 그게 없으므로, 개발 편의상 실제 아이콘으로 교체.
  // packaged 빌드는 이미 올바른 아이콘이라 건드리지 않는다(!app.isPackaged 가드).
  if (!app.isPackaged && process.platform === 'darwin') {
    try {
      app.dock?.setIcon(path.join(app.getAppPath(), 'assets', 'icon.png'));
    } catch (err) {
      console.warn('[Main] dev Dock 아이콘 설정 실패(무시):', err);
    }
  }

  // Populate the native About panel (macOS shows this automatically in
  // the app menu; Windows/Linux render it when `app.showAboutPanel()`
  // is called from the tray). Including copyright + website here is
  // best-practice for downstream redistribution and complements the
  // bundled LICENSE / THIRD_PARTY_NOTICES files.
  app.setAboutPanelOptions({
    applicationName: 'wmux',
    applicationVersion: app.getVersion(),
    version: app.getVersion(),
    copyright: 'MIT License — see LICENSE in the install folder.',
    website: 'https://github.com/openwong2kim/wmux',
    iconPath: app.isPackaged
      ? path.join(process.resourcesPath, 'icon.png')
      : path.join(__dirname, '..', '..', 'assets', 'icon.png'),
  });

  // Create the BrowserWindow but DEFER renderer navigation until the
  // explicit loadMainRenderer() call below — after the console-message
  // relay, recovery hooks, and tray wiring are attached, and after the
  // daemon bootstrap has been KICKED (S-A Step 1 runs the renderer load in
  // parallel with the bootstrap; see the comment at the loadMainRenderer
  // call site for why the dda4c0c LOCAL-id-into-DAEMON-handler race that
  // originally motivated full serialization is now closed by the
  // get-ready-state resolver queue + paneGate instead of by ordering).
  // Plugin host (B-1): discover UI plugin bundles and serve them over
  // wmux-plugin:// to sandboxed iframes. Registered before the window
  // loads so panel iframes never race the protocol handler. Best-effort:
  // a broken plugins dir must never block app boot.
  try {
    const loader = new PluginHostLoader(getPluginTrustStore());
    const manager = new UiPluginManager({
      loader, trust: getPluginTrustStore(), approval: () => approvalQueue,
      pluginsDir: path.join(getWmuxHomeDir(), 'plugins'),
      statePath: path.join(getWmuxHomeDir(), 'ui-plugins.json'),
      catalogDir: app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'examples', 'plugins'),
      changed: (name) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(PLUGIN_MANAGEMENT_IPC.changed, name); },
    });
    await manager.initialize();
    uiPluginManager = manager;
    pluginHostLoader = loader;
    const failures = loader.listFailures();
    logLine('info', 'main', `plugin host: ${loader.list().length} plugin(s) loaded, ${failures.length} failed`);
    for (const f of failures) {
      logLine('warn', 'main', `plugin host: skipped "${f.name}": ${f.errors.join('; ')}`);
    }
  } catch (err) {
    logLine('warn', 'main', `plugin host load failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  registerPluginProtocolHandler(() => pluginHostLoader);
  // Before the renderer loads: a restored session opens its preview tabs at once.
  registerPreviewProtocol();
  registerHtmlPreview();
  markBoot('plugins-loaded');

  mainWindow = createWindow({ deferLoad: true, windowGlass: sessionManager.readWindowGlass(), windowGlassEffective: sessionManager.readWindowGlassEffective(), windowAppearance: sessionManager.readWindowAppearance(), themeMode: sessionManager.readThemeMode(), locale: sessionManager.readLocale() });
  // Global quick launch: needs `ready` for globalShortcut, and registers from
  // its own settings file so the chord works before the renderer has loaded.
  quickLaunch = initQuickLaunch({
    getMainWindow: () => mainWindow,
    fanOutService,
    isQuitting: () => isQuitting,
    otherGlobalShortcuts: [COMPUTER_ABORT_ACCELERATOR],
  });
  if (cdpEnabled) {
    const localContents = mainWindow.webContents;
    let retryDelayMs = 2_000;
    let reportedPending = false;
    const verifyOwnership = async (): Promise<void> => {
      if (localContents.isDestroyed()) return;
      const localDebugger = localContents.debugger;
      let attachedByUs = false;
      const detached = (): void => { attachedByUs = false; };
      localDebugger.on('detach', detached);
      let retry = true;
      try {
        if (!localDebugger.isAttached()) {
          localDebugger.attach('1.3');
          attachedByUs = true;
        }
        const { targetInfo } = await localDebugger.sendCommand('Target.getTargetInfo');
        const probe = await probeCdpEndpointWithRetry(cdpPort, targetInfo?.targetId ?? '');
        if (probe.ok) {
          webviewCdpManager.setCdpPort(cdpPort);
          console.log(`[WinMux] CDP listening on port ${cdpPort} (${probe.browser})`);
          retry = false;
        } else {
          webviewCdpManager.setCdpFailureReason(`CDP ownership unverified: ${probe.reason}; retrying`);
          if (!reportedPending) {
            console.warn(`[WinMux] CDP port ${cdpPort} is unverified; remote automation remains unavailable while ownership verification retries.`);
            reportedPending = true;
          }
        }
      } catch (err) {
        webviewCdpManager.setCdpFailureReason(`CDP verification pending: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        localDebugger.removeListener('detach', detached);
        if (attachedByUs && localDebugger.isAttached()) {
          try { localDebugger.detach(); } catch { /* Contents may close during verification. */ }
        }
      }
      // A slow boot or timeout is pending, not a permanent policy disable.
      if (retry && !localContents.isDestroyed()) {
        const timer = setTimeout(() => { void verifyOwnership(); }, retryDelayMs);
        retryDelayMs = Math.min(retryDelayMs * 2, 30_000);
        timer.unref();
      }
    };
    void verifyOwnership();
  }
  markBoot('window-created');
  console.log(`[Main] Window created (renderer load deferred): ${!!mainWindow}`);
  logLine('info', 'main', `window created (deferred): present=${!!mainWindow}`);

  // Relay renderer console messages (warn + error) into the persistent log
  // file so renderer-side instrumentation (e.g. useTerminal scrollback
  // .catch) survives the postmortem cycle. level enum: 0=verbose, 1=info,
  // 2=warning, 3=error. We capture 2 and 3 only — verbose/info from
  // renderer would otherwise drown the signal we care about.
  const glyphRepaintLog = createGlyphRepaintLogSummary((summary) => logLine('info', 'renderer', summary));
  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    // Forward all renderer console messages to the main log file for
    // postmortem analysis. The previous `if (level < 2) return` filter
    // dropped every console.log (level 1), which hid renderer-side
    // diagnostics (AppLayout reconcile path, useTerminal mount events,
    // pty.reconnect outcomes) — exactly the lines needed to root-cause
    // IPC race conditions like the scrollback-restore PTY_DATA loss.
    // Per-level routing preserved so warn/error keep their own bucket.
    const lvl: 'info' | 'warn' | 'error' = level === 3 ? 'error' : level === 2 ? 'warn' : 'info';
    const where = sourceId ? `${sourceId}:${line}` : 'renderer';
    // P0-5c: feed the reveal-stats aggregator (`wmux doctor --performance`).
    // Cheap prefix check inside — non-`[wmux:reveal]` lines return immediately.
    revealStatsAggregator.ingest(message);
    // #3005: a streaming pane's per-repaint lines become one info line a minute.
    if (glyphRepaintLog.consume(message)) return;
    logLine(lvl, 'renderer', `${where} — ${message}`);
  });

  adoptMainWindow(mainWindow);

  // Phase 2 — UsagePoller hidden-window cost control. We treat tray-hide
  // as "user not looking" so the poller's 30-min skip threshold kicks in
  // and we don't burn Anthropic quota for a UI nobody sees. Show always
  // unpauses immediately and forces a catch-up fetch.
  // System tray — lets the app stay alive when window is closed.
  // Phase A — A3/A5 fix (codex review P1, session 019e2af8): the callback
  // used to set isQuitting=true before tray.ts then called app.quit(). The
  // resulting before-quit handler hit `if (isQuitting) return` on its first
  // pass and skipped the entire daemon.shutdown race added in A3. Now the
  // callback is a no-op; before-quit's first pass sets isQuitting itself.
  createTray(mainWindow, {
    // Default Quit: detach only. before-quit's persistence path keeps the
    // daemon + every live session running; isQuitting is set by before-quit's
    // own first pass (not here), so the daemon.shutdown race is never skipped.
    onQuit: () => { /* no-op — before-quit handles isQuitting + detach */ },
    // Explicit full teardown: flip the flag BEFORE app.quit() so before-quit
    // takes the daemon.shutdown branch instead of the detach branch.
    onShutdownAll: () => { fullShutdownRequested = true; },
  });

  // #2263 — the daemon dropped our event subscription and the health probe
  // subscribed again; correct the panes from a fresh read of their state.
  // main's cwd cache doubles as its record of which sessions it still
  // tracks: pty create and reattach seed it, and session:died /
  // session:destroyed drop it (WorkspaceContextRouter).
  const resyncSerial = serialResync(async (client: DaemonClient) => {
    await resyncAfterResubscribe({
      listSessions: async () => (await client.rpc('daemon.listSessions', {})) as DaemonSessionRow[],
      trackedCwd: (id) => getCwd(id),
      readState: (id) => client.getAgentState(id),
      emitDied: (id, exitCode, signal) => {
        client.emit('session:died', { sessionId: id, exitCode, ...(signal !== undefined ? { signal } : {}) });
      },
      emitCwd: (id, cwd) => { client.emit('session:cwd', { sessionId: id, cwd }); },
      onLiveEvent: (listener) => {
        const onCwd = (payload: { sessionId: string }) => { listener('cwd', payload.sessionId); };
        const onLifecycle = (payload: { sessionId: string }) => { listener('lifecycle', payload.sessionId); };
        const lifecycle = ['session:died', 'session:destroyed', 'session:restarted'] as const;
        client.on('session:cwd', onCwd);
        for (const e of lifecycle) client.on(e, onLifecycle);
        return () => {
          client.off('session:cwd', onCwd);
          for (const e of lifecycle) client.off(e, onLifecycle);
        };
      },
      emitTitle: (id, title) => { client.emit('session:title', { sessionId: id, title }); },
      hookRouter: hookSignalRouter,
      win: mainWindow && !mainWindow.isDestroyed() ? mainWindow : null,
    }).then((r) => {
      logLine('info', 'daemon-respawn', `resync after resubscribe: ${r.panes} panes, ${r.statusesCorrected} statuses corrected, ${r.titles} titles, ${r.deaths} deaths, ${r.cwds} cwds`);
    }, (err: unknown) => {
      logLine('warn', 'daemon-respawn', `resync after resubscribe failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  });

  // Auto-start daemon and connect.
  //
  // Previously a one-shot `ensureDaemon()` call with a degrade-only
  // `disconnected` handler — once the daemon died, the app silently
  // ran in local-only mode for the rest of the session (no persistence,
  // no MCP notifications, no memory watchdog). Issue #54.
  //
  // `DaemonRespawnController` owns the full lifecycle now: initial
  // launch, exponential-backoff respawn (5 attempts, 1s→30s, reset
  // after 5 min healthy uptime), active health-ping probe to catch
  // daemon-hang cases the socket-close path misses, and renderer
  // signaling via `daemon:reconnecting` / `daemon:reconnected` /
  // `daemon:respawn-exhausted` so UX can show a toast/badge.
  //
  // The task supervisor grant: read from disk once, here, before any daemon
  // connection, so the first identify sends what boot decided.
  const taskSupervisorNotices: string[] = [];
  const showTaskSupervisorNotice = (): void => {
    if (!isRendererNotificationListenerReady()) return;
    for (const body of taskSupervisorNotices.splice(0)) {
      sendNotification(mainWindow, null, { title: 'Task supervisor', body, type: 'info' });
    }
  };
  onRendererNotificationListenerReady(showTaskSupervisorNotice);
  // One Inbox record per supervisor call, held by main (a2a/taskSupervisorInbox.ts);
  // the window is told so it lists them again, and lists them on every load.
  const supervisorInbox = new TaskSupervisorInbox((record) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.A2A_TASK_SUPERVISOR_RECORD_ADDED, record);
  });
  registerTaskSupervisorInboxHandlers(supervisorInbox, () => mainWindow);
  const supervisorRecords = initTaskSupervisorRecords({
    deliver: (record) => { supervisorInbox.add(record); },
    workspaceName: (id) => sessionManager.readWorkspaceName(id) ?? undefined,
    log: (message) => logLine('warn', 'a2a', message),
  });
  onRendererNotificationListenerReady(() => { void supervisorRecords.drain(); });
  // Custom agents start only once the person allowed each definition in this
  // dialog (worktask/customAgentApprovals.ts); its answer is read here only.
  initCustomAgentApprovals({
    dir: getWmuxDir(),
    crypto: electronSecretCrypto(),
    ask: async (prompt) => {
      const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
      const opts: Electron.MessageBoxOptions = {
        type: 'warning',
        buttons: ['Allow', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: 'Custom agent',
        message: `Allow wmux to start the custom agent "${prompt.name}"?`,
        detail: [
          'wmux will type this line into a pane to start it:',
          '',
          prompt.line,
          ...(prompt.resumeLine ? ['', 'and this one to resume it:', '', prompt.resumeLine] : []),
          '',
          'It may also add:',
          `  the prompt after: ${prompt.promptFlag ?? '(no flag; the prompt is positional)'}`,
          `  a model after: ${prompt.modelFlag ?? '(no model flag)'}`,
          `  when a preset runs it unattended: ${prompt.unattendedFlags ?? '(never unattended)'}`,
          '',
          `Panes running ${prompt.processNames.join(', ')} are labelled as this agent.`,
          ...(prompt.titleSpinner ? ['Its window title spinner is read as its working state.'] : []),
          ...(prompt.showInPickers ? ['It is offered in the agent pickers.'] : []),
          '',
          'Only allow it if you added this agent yourself. If any of this changes, wmux asks again.',
        ].join('\n'),
      };
      const { response } = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
      return response === 0;
    },
    log: (message) => logLine('warn', 'main', message),
  });
  initTaskSupervisorGrant({
    dir: getWmuxDir(),
    crypto: electronSecretCrypto(),
    send: async (grant) => {
      const client = daemonClient;
      if (!client) throw new Error('Daemon not connected');
      const result = (await client.rpc(A2A_SUPERVISOR_RPC.set, { grant })) as A2aSupervisorSetResult | null;
      if (result?.ok !== true) throw new Error(result?.error ?? 'the daemon refused the task supervisor setting');
    },
    notify: (text) => { taskSupervisorNotices.push(text); showTaskSupervisorNotice(); },
    workspaceName: (id) => sessionManager.readWorkspaceName(id) ?? undefined,
    log: (message) => logLine('warn', 'a2a', message),
  });
  daemonRespawnController = new DaemonRespawnController({
    ensureDaemon,
    // A daemon that stops answering but still uses CPU is slow (a system short
    // of memory), not hung: it is not respawned, which would end every PTY it holds.
    sampleDaemon: sampleDaemonProcess,
    createClient: (pipeName, token) => new DaemonClient(pipeName, token),
    onInstall: async (client) => {
      daemonClient = client;
      // A pane's agent process ended: what main stored to type into it is dropped.
      client.on('session:agentProcessExit', ({ sessionId }: { sessionId: string }) => {
        inputRpc.agentEnded(sessionId);
        // The agent a pane was handed with is gone: that pane's grant ends.
        getHandGrants().endPaneAgent(sessionId);
      });
      // A closed pane leaves its hand grant and the desktop windows its agent used.
      client.on('session:died', ({ sessionId }: { sessionId: string }) => { getHandGrants().endPane(sessionId, 'pane_closed'); computerService?.endPane(sessionId); });
      client.on('session:destroyed', ({ sessionId }: { sessionId: string }) => { getHandGrants().endPane(sessionId, 'pane_closed'); computerService?.endPane(sessionId); });
      // A supervised restart keeps the pane session's incarnation but starts a
      // new agent: what main held for that pane is dropped.
      client.on('session:restarted', ({ sessionId }: { sessionId: string }) => { inputRpc.agentEnded(sessionId); });
      console.log('[Main] Connected to wmux-daemon (auth verified)');
      // Each pane's last refused tool call (agents/toolRefusals.ts), as this client holds it.
      setToolRefusalSource((ptyId) => client.toolRefusalOf(ptyId));
      // DaemonClient has already sent subscribe -> identify, followed by a
      // post-identify subscribe when the daemon enforces the gate. Repeat the
      // idempotent identity RPC here so the presence report
      // is chained to an acknowledged classification even if the event
      // handshake's first identify attempt was transiently rejected. The
      // daemon refuses `daemon.presence.desktop` from a client it cannot place
      // — a report that withholds a notification must not be sendable by the
      // MCP server, the CLI, or an agent talked into it. Both are best-effort:
      // an old daemon without either method simply never learns the user is
      // present and keeps sending pushes.
      //
      // The presence report is a one-shot because a fresh daemon has never
      // heard a focus transition, and the user may have been sitting in a
      // focused window the whole time. Without it the app looks absent until
      // the next alt-tab. A new connection is a new pipe client id, so the
      // daemon starts from empty presence and this is the only thing that
      // fills it in.
      void client
        .rpc('daemon.client.identify', { role: 'main' })
        .then(() => {
          // A daemon that starts holds no task supervisor, and one that outlived the app may hold an old one.
          void getTaskSupervisorGrant()?.resend();
          reportDesktopPresence(() => client, focusedPrimaryWindow() !== null);
          // After identify: the daemon takes the host window from the app only.
          reportHostWindow(() => client, mainWindow);
          disposePhoneBridge?.();
          // The phone's live browser stream (phone/PhoneBrowserStream.ts), per
          // daemon connection; on unless WMUX_PHONE_BROWSER_STREAM=0.
          const phoneStreams = phoneBrowserStreamEnabled() ? createPhoneBrowserStreams({
            push: (params) => client.rpc('daemon.phone.browserStream', params, { timeoutMs: 3_000 }),
            backend: () => browserBackendStore.get(),
            chrome: phoneChromeDeps,
            builtin: {
              targets: () => webviewCdpManager.listTargets(),
              contents: id => { const wc = phoneWebContents.fromId(id); return wc && !wc.isDestroyed() ? wc : null; },
              visible: surfaceId => webviewCdpManager.isVisible(surfaceId),
              onVisibility: listener => webviewCdpManager.onVisibility(listener),
              nativeBounds: wc => phoneBrowserNativeBounds(wc),
              // viewport=mobile on a pane: the phone's own viewport action.
              viewport: async (surfaceId, workspaceId, mode, refit) => {
                const reply = await handlePhoneBrowser('browser.viewport', { workspaceId, surfaceId, mode, fill: true, refit: refit === true }, phoneBrowserDeps) as { applied?: unknown } | null;
                if (reply?.applied !== true) throw new Error('Browser viewport unavailable');
              },
              preset: wc => activeDevicePreset(wc),
              // As the `desktop` viewport action resets, without its page and agent-control checks.
              reset: async wc => {
                await resetDevicePreset(wc);
                await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
              },
            },
          }) : null;
          const phoneBrowserDeps: Parameters<typeof handlePhoneBrowser>[2] = {
            backend: () => browserBackendStore.get(),
            clearViewport: async id => {
              const wc = phoneWebContents.fromId(id);
              if (!wc || wc.isDestroyed()) throw new Error('Browser unavailable');
              await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
            },
            nativeBounds: async id => {
              const wc = phoneWebContents.fromId(id);
              if (!wc || wc.isDestroyed()) throw new Error('Browser unavailable');
              return phoneBrowserNativeBounds(wc);
            },
            ...(phoneStreams ? { layoutMetrics: async (id: number) => {
              const wc = phoneWebContents.fromId(id);
              if (!wc || wc.isDestroyed()) throw new Error('Browser unavailable');
              return wc.debugger.sendCommand('Page.getLayoutMetrics');
            } } : {}),
            scroll: async (id,event) => {
              const wc = phoneWebContents.fromId(id);
              if (!wc || wc.isDestroyed()) throw new Error('Browser unavailable');
              await dispatchPhoneBrowserScroll(wc,event);
            },
            viewScale: id => {
              const wc = phoneWebContents.fromId(id);
              return presetViewScale(wc && !wc.isDestroyed() ? activeDevicePreset(wc) : undefined);
            },
            targets: () => webviewCdpManager.listTargets(),
            focusBuiltin: (surfaceId, workspaceId) =>
              focusBuiltinTab((method, params) => sendToRenderer(() => mainWindow, method, params), surfaceId, workspaceId),
            historyEntry: (id, offset) => {
              const wc = phoneWebContents.fromId(id);
              if (!wc || wc.isDestroyed()) throw new Error('Browser unavailable');
              return phoneBrowserHistoryEntry(wc, offset);
            },
            // The same desktop navigation policy the Chrome tabs are held to.
            validateNavigation: phoneChromeDeps.validateNavigation,
            chrome: phoneChromeDeps,
            ...(phoneStreams ? { streams: phoneStreams } : {}),
            input: (id, operation, options) => {
              const wc = phoneWebContents.fromId(id);
              if (!wc || wc.isDestroyed()) return Promise.reject(new Error('Browser unavailable'));
              return withPhoneBrowserInputFocus(wc,operation,options);
            },
            readFocus: async id => {
              const wc = phoneWebContents.fromId(id);
              return wc && !wc.isDestroyed() ? readFocus((method, params) => wc.debugger.sendCommand(method, params)) : undefined;
            },
            page: id => { const wc = phoneWebContents.fromId(id); return wc && !wc.isDestroyed() ? {title:wc.getTitle(),url:wc.getURL()} : null; },
            invoke: (method,params) => rpcRouter.dispatch({id: `phone-browser-${phoneBrowserRequestId()}`,method:method as RpcMethod,params},{operator:true,person:true}),
          };
          disposePhoneBridge = installPhoneBridge(client,(command,payload) => command === AGENT_ENV_COMMAND
            // A paired PC comparing agent environments: names, versions and hashes.
            ? cachedAgentEnvSummary({ wmuxVersion: app.getVersion() })
            : command === MOA_WAKE_COMMAND
            // A failure main learns after the accept goes back on the receipt.
            ? Promise.resolve(handlePhoneMoaWake(payload))
            : command.startsWith('browser.') ? handlePhoneBrowser(command,payload,phoneBrowserDeps) : command.startsWith('workspaces.') ? handlePhoneWorkspaces(command,payload,() => mainWindow) : command.startsWith('prompts.') ? handlePhoneQuickCommands(command,payload) : handlePhoneAccounts(command,payload,{
            store:getAccountStore(),usage:accountUsageService,
          }), phoneStreams);
          // Keep the computer awake while a paired phone is attached. Installed in
          // the same tick as the register above, before the daemon's answer to it.
          disposeKeepAwakeLink?.();
          disposeKeepAwakeLink = sleepPrevention ? installKeepAwakeLink(client, sleepPrevention.controller) : null;
          // The daemon takes the browser help table only from the registered
          // phone bridge, so it is sent after the register above, on the same pipe.
          browserHelpFeed.publishNow();
        })
        .catch(() => {
          // The supervisor RPC identifies again on its own if this one bounced.
          void getTaskSupervisorGrant()?.resend();
          // Old daemon: no identify, therefore no presence, therefore pushes.
        });
      // The autonomy file may have been edited by a previous run of this
      // process, so read it fresh.
      invalidateAutonomyCache();
      // A restarted daemon reads pane-close.json itself; sent again so it holds
      // the latest choice whatever its file read saw.
      void pushPaneCloseSetting(client);
      // A restarted daemon holds no bot approval table. Sent only once the
      // approval store has an answer; its start publishes otherwise.
      botApprovalPushFeed.publishNow();
      botPromptPushFeed.publishNow();
      client.on('approvals:changed', () => { void trackRecordFeed.onApprovalsChanged(); });
      // Handler swap to daemon-routed mode. The microsecond window where
      // pty/* handlers are torn down and re-registered is the same
      // surface the original code used; the swap is logged for the
      // race-investigation breadcrumb trail kept by previous fixes.
      logLine('info', 'main', 'handler swap (daemon connect): cleanup begin');
      cleanupHandlers();
      logLine('info', 'main', 'handler swap (daemon connect): cleanup done, register begin');
      cleanupHandlers = registerAllHandlers(ptyManager, ptyBridge, () => mainWindow, daemonClient, {
        ...mcpHandlerOptions,
        invokeRendererRpc,
      });
      logLine('info', 'main', 'handler swap (daemon connect): register done');
      // Clear pid-map files that no longer name a daemon session's current
      // shell. A daemon restart gives every recovered session a new shell PID,
      // and an old PID left on disk can be reused by another process that then
      // resolves to the old pane's identity. The daemon answers only after its
      // recovery, so this list is complete.
      void pruneDaemonPidMapAtConnect(() => client.rpc('daemon.listSessions', { includeSuspended: true }))
        .then((removed) => {
          if (removed > 0) logLine('info', 'main', `pid-map: removed ${removed} stale daemon entr${removed === 1 ? 'y' : 'ies'}`);
        }, (err: unknown) => {
          logLine('warn', 'main', `pid-map prune failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      // #3049 — start the restored user shells the daemon holds for main, with
      // their credentials (pty/userShellRecord.ts); whatever is still held at
      // the daemon's fallback starts without them. Never rejects: the
      // daemon:connected below waits on it.
      const heldStart = startHeldUserShells(client, getUserShellRecord(app.getPath('userData')), {
        timeoutMs: WSL_RPC_TIMEOUT_MS,
        log: (line) => logLine('info', 'main', line),
        // A person's fenced panes: a session the daemon no longer has keeps no record.
        onLive: (live) => { prunePaneFenceSessions(live); },
      }).then((held) => {
        if (held > 0) logLine('info', 'main', `[env] started ${held} restored user shell(s) held for the app`);
      }, (err: unknown) => {
        logLine('warn', 'main', `[env] restored user shells not started: ${err instanceof Error ? err.message : String(err)}`);
      });
      // Mount the notification router now that we have a live daemon
      // client. PTY data flows through daemon → DaemonClient events,
      // and this router translates them into the same renderer-facing
      // IPC signals PTYBridge produces in local mode.
      daemonNotificationRouter?.stop();
      // M1: onClaudeTurnEnd rides along because a hook signal may now reach the
      // daemon without ever passing through registerHooksRpc — the router is the
      // only place left that sees the turn end. (`now` / `getMirror` keep their
      // defaults.)
      daemonNotificationRouter = new DaemonNotificationRouter(
        client,
        () => mainWindow,
        () => hookSignalRouter,
        undefined,
        undefined,
        onClaudeTurnEnd,
      );
      daemonNotificationRouter.start();
      void resyncShellPromptsAtConnect(
        () => client.listShellPrompts(),
        (ptyId, shellPrompt) => broadcastMetadataUpdate(mainWindow, { ptyId, shellPrompt }),
      ).catch((err: unknown) => {
        logLine('warn', 'main', `shell prompt resync failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      // LanLink PR-2 — mount the remote-inbox cursor-pull bridge. On every
      // (re)connect it pulls the daemon's durable inbox from its retained cursor
      // and materializes read-only remote items to the renderer over a dedicated
      // IPC channel (never the PTY paste / a2a execute path). Re-created per
      // install like the notification router; the cursor lives in module scope.
      remoteInboxBridge?.stop();
      remoteInboxBridge = new RemoteInboxBridge(() => mainWindow);
      remoteInboxBridge.start(client);
      // Cross-host A2A — remote tasks/replies the daemon holds, pulled on the
      // daemon's nudge, on every (re)connect (start pulls at once) and on a
      // backstop; never through the router, so the approval gate applies.
      const rendererReady = rendererReadyProbe((method, params, opts) => sendToRenderer(() => mainWindow, method, params, opts));
      // Deliveries held for a busy pane: the first connect since the app
      // started takes back what the daemon kept of them; a reconnect
      // reconciles what each side still keeps.
      void inputRpc.restoreHeldDeliveries().catch((err: unknown) => {
        logLine('warn', 'main', `held deliveries restore failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      remoteA2aBridge?.stop();
      remoteA2aBridge = new RemoteA2aBridge({
        daemonRpc: (method, params) => client.rpc(method, params),
        sendToRenderer: (method, params, opts) => sendToRenderer(() => mainWindow, method, params, opts),
        rendererReady,
        onDaemonEvent: (listener) => {
          client.on('event', listener);
          return () => { client.off('event', listener); };
        },
        log: (level, msg) => logLine(level, 'a2a-remote', msg),
        // An open fan-out row moves to failed and nudges its pane itself (a reported one stands, so not then).
        endToldElsewhere: (taskId) => getTaskLedger().list({}).some((e) => e.remote?.a2aTaskId === taskId && (e.status === 'working' || e.status === 'input_required')),
        // Work sent to another PC: its links follow the daemon's copy of each task.
        afterPull: () => reconcileRemoteLinks((params) => client.rpc('a2a.task.query', params)),
      });
      remoteA2aBridge.start();
      setA2aRemoteBridge(remoteA2aBridge);
      // Company tasks released from their blockers, pulled on every (re)connect,
      // after each task ends (a2a.rpc) and on a backstop.
      companyReleaseBridge?.stop();
      companyReleaseBridge = new CompanyReleaseBridge({
        daemon: client,
        sendToRenderer: (method, params, opts) => sendToRenderer(() => mainWindow, method, params, opts),
        rendererReady,
        told: companyCeoLinesTold,
        inFlight: companyDeliveriesInFlight,
        pendingMarks: companyPendingMarks,
        slots: companySlots,
        log: (level, msg) => logLine(level, 'a2a-company', msg),
      });
      companyReleaseBridge.start();
      // Remote spawn (this PC starts an agent another PC asked for): cards and starts.
      remoteSpawnCoordinator?.stop();
      const spawnBridge = remoteA2aBridge;
      remoteSpawnCoordinator = new RemoteSpawnCoordinator({
        daemonRpc: (method, params) => client.rpc(method, params),
        sendToRenderer: (method, params, opts) => sendToRenderer(() => mainWindow, method, params, opts),
        onDaemonEvent: (listener) => {
          client.on('event', listener);
          return () => { client.off('event', listener); };
        },
        consent: approvalQueue,
        retryHeld: (taskId) => spawnBridge.retryHeld(taskId),
        log: (level, msg) => logLine(level, 'a2a-remote', msg),
      });
      remoteSpawnCoordinator.start();
      // A request a fan-out sent moved: its task row follows now (a start for a withdrawn row is ended at once).
      remoteTaskEventsOff?.();
      const onSentRequest = (event: { type?: string } | null): void => {
        if (event?.type === A2A_SPAWN_OUTGOING_EVENT) void reconcileRemoteTasks();
      };
      client.on('event', onSentRequest);
      remoteTaskEventsOff = () => { client.off('event', onSentRequest); };
      // Task supervisor commits, counted into one Inbox record per call.
      supervisorEventsOff?.();
      const onSupervisorCommit = (event: { type?: unknown; data?: unknown } | null): void => {
        getTaskSupervisorRecords()?.noteEvent(event);
        a2aRpc.onSupervisorEvent(event);
      };
      client.on('event', onSupervisorCommit);
      supervisorEventsOff = () => { client.off('event', onSupervisorCommit); };
      void reconcileRemoteTasks();
      // Continue on another PC (this PC starts a conversation another PC handed over): worktree, files, pane.
      continueStarter?.stop();
      continueStarter = new ContinueStarter({
        // The client of the moment: a start that spans a reconnect takes back
        // what it placed through the new connection, not the one that dropped.
        daemonRpc: (method, params, opts) => (daemonClient ?? client).rpc(method, params, opts),
        sendToRenderer: (method, params, opts) => sendToRenderer(() => mainWindow, method, params, opts),
        onDaemonEvent: (listener) => {
          client.on('event', listener);
          return () => { client.off('event', listener); };
        },
        rendererReady,
        log: (level, msg) => logLine(level, 'a2a-remote', msg),
      });
      continueStarter.start();
      automationBridge.start(client);
      usageReserve.pushNow();
      // X1 — context fold (git branch / worktree / ports / PR badge).
      workspaceContextRouter?.stop();
      workspaceContextRouter = new WorkspaceContextRouter(client, () => mainWindow);
      workspaceContextRouter.start();
      if (mainWindow && !mainWindow.isDestroyed()) {
        // RCA A3/A8 — every install (initial AND every reconnect/respawn) emits
        // daemon:connected, which drives the renderer's late reconcile. Logging
        // the emit makes the "reconnect → re-reconcile" cadence visible in the
        // main log file so it can be correlated with any renderer ptyId-clear.
        // The preceding handler-swap lines + any 'daemon hang detected' /
        // 'respawn attempt' lines above distinguish initial from reconnect.
        logLine('info', 'main', 'emitting daemon:connected → renderer will re-reconcile PTYs');
      }
      // Main tells a new daemon (fresh resume offers) from a reconnect: it sees
      // every connection, including the first, which comes before the renderer
      // subscribes.
      // The pid that answered the connect ping; the pid file only when it has none.
      const daemonPid = daemonRespawnController?.connectedDaemonPid ?? readDaemonPid(getWmuxDir());
      const replaced = lastConnectedDaemonPid !== null && daemonPid !== null && daemonPid !== lastConnectedDaemonPid;
      if (daemonPid !== null) lastConnectedDaemonPid = daemonPid;
      // #3049 — the renderer reads resume offers on daemon:connected, and a
      // held shell gets its offer only once started: wait for that start, but
      // never long. A disconnect meanwhile ends this install (onUninstall ran).
      await Promise.race([heldStart, new Promise<void>((resolve) => { setTimeout(resolve, HELD_START_CONNECTED_WAIT_MS).unref?.(); })]);
      if (daemonClient !== client) return;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('daemon:connected', { replaced });
      }
      // #3275 — what each chat holds, from the daemon (a restart included): metadata only.
      void daemonNotificationRouter?.replayChatPaneStates();
      // Phase A — A7. Run the one-time legacy scrollback migration on
      // the first daemon-healthy transition. Idempotent — subsequent
      // calls (e.g. after respawn) return status=already-migrated and
      // are no-ops; safe to invoke on every install.
      try {
        const result = migrateScrollbackOnce(app.getPath('userData'), app.getVersion());
        if (result.status === 'migrated') {
          console.log(`[Main] A7 scrollback legacy migration → ${result.legacyDir}`);
        } else if (result.status === 'retry-needed') {
          console.warn(`[Main] A7 scrollback migration retry-needed: ${result.error}`);
        }
      } catch (err) {
        console.warn('[Main] A7 scrollback migration threw:', err);
      }
    },
    onUninstall: () => {
      console.warn('[Main] Daemon disconnected, falling back to local PTY');
      // The daemon's "phone attached" goes with it.
      disposeKeepAwakeLink?.();
      disposeKeepAwakeLink = null;
      daemonNotificationRouter?.stop();
      daemonNotificationRouter = null;
      remoteInboxBridge?.stop();
      remoteInboxBridge = null;
      remoteA2aBridge?.stop();
      remoteA2aBridge = null;
      companyReleaseBridge?.stop();
      companyReleaseBridge = null;
      remoteSpawnCoordinator?.stop();
      remoteSpawnCoordinator = null;
      continueStarter?.stop();
      continueStarter = null;
      setA2aRemoteBridge(null);
      automationBridge.stop();
      workspaceContextRouter?.stop();
      workspaceContextRouter = null;
      daemonClient = null;
      // Phase A — A6. Notify the renderer so the daemon-mode .txt
      // write/load gates open again (local mode preserves the
      // pre-existing scrollback path). Without this, the renderer
      // would still treat itself as daemon-connected and skip the
      // .txt autosave even though no daemon is replaying PTY data.
      logLine('warn', 'main', 'handler swap (daemon disconnect): cleanup begin');
      cleanupHandlers();
      // After the cleanup, which flushes the old pipes' buffered output: that
      // output reaching the renderer after this would mark the panes ready
      // again, and an automatic resume would type before the new pipe (#3028).
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('daemon:disconnected');
      }
      logLine('warn', 'main', 'handler swap (daemon disconnect): cleanup done, register begin');
      cleanupHandlers = registerAllHandlers(ptyManager, ptyBridge, () => mainWindow, undefined, {
        ...mcpHandlerOptions,
        invokeRendererRpc,
      });
      logLine('warn', 'main', 'handler swap (daemon disconnect): register done');
    },
    emit: (event) => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (event.type === 'reconnecting') {
        mainWindow.webContents.send('daemon:reconnecting', {
          attempt: event.attempt,
          backoffMs: event.backoffMs,
        });
      } else if (event.type === 'reconnected') {
        mainWindow.webContents.send('daemon:reconnected');
      } else if (event.type === 'replacing') {
        // B′: renderer shows an "updating daemon…" toast so the pane freeze
        // + recovery replay reads as intentional.
        mainWindow.webContents.send('daemon:replacing');
      } else if (event.type === 'respawn-exhausted') {
        // Forward to renderer (channel exists since v2.7.x — preload.ts
        // and daemonMode.ts both subscribe). The renderer doesn't yet
        // render a toast for this signal, but a future UX iteration
        // will hook the lastError payload directly.
        mainWindow.webContents.send('daemon:respawn-exhausted', { lastError: event.lastError });
        // Native OS dialog gives the user a visible, persistent breadcrumb
        // even when wmux is sitting in the tray. showErrorBox blocks the
        // main thread until dismissed; that's harmless here because the
        // daemon-respawn budget exhausted means there is no daemon for the
        // main thread to talk to anyway. Suppress for automated runs.
        // A refused start followed a recovery dialog the user declined.
        if (process.env.WMUX_NO_DIALOG !== '1' && !event.refused) {
          const hint = event.lastError && event.lastError.length > 0
            ? event.lastError
            : 'wmux could not bring the daemon back up after 5 retries.';
          dialog.showErrorBox(
            'wmux daemon unavailable',
            `${hint}\n\nwmux will keep running in local-only mode. To recover:\n  1. Quit wmux from the tray.\n  2. In an elevated PowerShell, run:  Get-Process | Where-Object { $_.Path -like '*wmux*' }\n  3. taskkill /F /PID <pid>  for any leftover daemon process.\n  4. Delete ~/.wmux/daemon.pid if it exists.\n  5. Re-launch wmux.`,
          );
        }
      }
    },
    // #2263 — correct the panes once the daemon ACCEPTED the resubscribe,
    // one pass at a time (resyncSerial above).
    // #3275 — a chat that changed while the subscription was gone: its state again, after the terminals'.
    onEventsResubscribed: (client) => { void resyncSerial(client).catch(() => undefined).then(() => daemonNotificationRouter?.replayChatPaneStates()); },
    logger: {
      info: (msg) => { logLine('info', 'daemon-respawn', msg); },
      warn: (msg) => { logLine('warn', 'daemon-respawn', msg); },
      error: (msg) => { logLine('error', 'daemon-respawn', msg); },
    },
    // The daemon's exit code when it goes, native faults included.
    watchDaemonExit: (pid, spawned) => createDaemonExitWatch(pid, spawned, {
      log: (level, msg) => { logLine(level, 'daemon-exit', msg); },
    }),
    // B′ stale-daemon auto-replacement (plans/daemon-auto-replace-plan-
    // 2026-07-05.md). Fires only when a REUSED daemon is positively older
    // than this app; the whole destructive path rides the daemon's own
    // daemon.shutdown suspend loop + the launcher's verified-kill guards.
    replacement: {
      appVersion: app.getVersion(),
      channelsEpoch: CHANNELS_EPOCH,
      raceShutdown: async (client, timeoutMs) => {
        const r = await raceDaemonShutdown(client, timeoutMs);
        return { acked: r.ok, stateSaved: r.stateSaved };
      },
      checkLiveness: checkProcessLiveness,
      killVerifiedPid: (pid) => killVerifiedDaemonPid(pid, { definitiveOnly: true }),
      // #545 — tasklist-independent confirmation that the old daemon finished
      // shutting down, so an AV-blocked process probe can't turn a clean
      // shutdown into a 5 s burn plus dead-end.
      isPipeGone: () => isDaemonPipeGone(),
      // dispose() fires on every quit; only a tray "Shut down completely"
      // may kill a freshly spawned replacement daemon (detach Quit wants
      // it left alive with the recovered sessions).
      isFullShutdown: () => fullShutdownRequested,
    },
  });
  markBoot('daemon-bootstrap-start');
  // S-A Step 1 — kick the bootstrap WITHOUT awaiting so the renderer load
  // below runs in parallel with the daemon spawn/connect (boot-trace showed
  // renderer ~625 ms vs bootstrap ~464 ms serialized back-to-back; the
  // shorter leg now hides behind the longer one). The .catch preserves the
  // v2.8.1 invariant: a bootstrap failure must still fall through to
  // markDaemonReady() so the renderer unblocks into local-PTY mode.
  const daemonBootstrapP = daemonRespawnController.bootstrap().catch((err) => {
    console.warn('[Main] Daemon auto-start failed, using local PTY:', err);
  });

  // S-A Step 1 — load the renderer NOW, in parallel with the daemon
  // bootstrap above. This deliberately reopens the dda4c0c window (renderer
  // mounting while the LOCAL→DAEMON handler swap happens mid-flight), which
  // is safe today because two defenses that did not exist back then both
  // gate the race:
  //   (a) the renderer's first `daemon.whenReady()` invoke parks in the
  //       `daemon:get-ready-state` pending-resolver queue until
  //       markDaemonReady() flushes it after the bootstrap settles, and
  //   (b) paneGate keeps every renderer `pty.create` path closed until the
  //       startup reconcile (which itself awaits whenReady) flips it to
  //       'ready' — so no pty id can be minted against a mid-swap handler
  //       topology.
  // Companion changes gate the renderer paths that became reachable under
  // the new timing: AppLayout's late-reconcile listener plus the three
  // event-driven pty.create entry points (Ctrl+T, Ctrl+` floating pane,
  // palette new-surface) whose handlers live outside the paneGate
  // placeholder subtree.
  //
  // Load-failure recovery (adversarial review P2): these listeners used to
  // be registered later in the ready handler with no intervening await, so
  // they could not miss the first load failure. Now that an `await
  // daemonBootstrapP` sits between the load and the rest of the handler,
  // they must be attached BEFORE loadMainRenderer() or a did-fail-load
  // fired during the bootstrap await (dev server not up yet, corrupt
  // packaged assets) would escape the auto-reload backoff entirely.
  //
  // dev에서 Vite dev server가 아직 준비 전이거나(포트 점유로 5174 지연) 죽었을 때
  // did-fail-load가 발생한다. 기존엔 2초 고정 간격으로 무한 reload해 콘솔을
  // ERR_CONNECTION_REFUSED로 도배했다. 지수 백오프 + 재시도 상한으로 교체한다.
  // Codex review catch: dispatchNotification's "window alive → send IPC"
  // path silently loses notifications whenever the window exists but its
  // content is mid-reload (crash recovery, did-fail-load retry, dev HMR) —
  // a live BrowserWindow does not imply a live useNotificationListener
  // subscription. did-start-loading fires on every navigation regardless of
  // cause, so this correctly re-arms for the full reload→remount window;
  // the renderer flips it back via IPC.NOTIFICATION_LISTENER_READY once
  // useNotificationListener's effect actually resubscribes.
  if (mainWindow && !mainWindow.isDestroyed()) {
    loadMainRenderer(mainWindow);
    markBoot('renderer-load-triggered');
    logLine('info', 'main', 'renderer load triggered in parallel with daemon bootstrap');
  }

  await daemonBootstrapP;
  markBoot('daemon-bootstrap-end');

  // v2.8.1 hotfix (Bug 3): unblock any renderer that already invoked
  // `daemon:get-ready-state`. From this point on the handler answers
  // synchronously with the current `daemonClient` value, which means
  // mainWindow.reload() recovery paths (renderer crash, unresponsive,
  // did-fail-load) still get a truthful answer instead of deadlocking
  // on a one-shot event the previous preload instance consumed.
  // With the parallel renderer load above, the FIRST whenReady() invoke
  // typically arrives before the bootstrap settles — it parks in the
  // pending-resolver queue and this call flushes it with the now-final
  // `daemonClient` value. Order still matters: mark ready only AFTER the
  // bootstrap promise settles so the flushed answer reflects the decided
  // daemon-vs-local topology.
  markDaemonReady();

  // Handle system sleep/wake — verify PTY processes survived.
  //
  // The previous implementation relied on `process.kill(pid, 0)`, which is
  // documented as unreliable on Windows (always returns success even for
  // stale PIDs). That made the post-wake health check a no-op on the very
  // platform we ship most. We now use ProcessMonitor.isAlive (`tasklist`)
  // which is reliable on Windows and consistent with the daemon's own
  // liveness checks.
  //
  // Defense-in-depth: if the FIRST tasklist call after wake reports every
  // PTY dead at once, that's almost always the OS still settling rather
  // than actual mass death. Wait briefly and re-verify each PID before
  // sending pty:exit so the renderer can never be told "all your terminals
  // exploded" because the OS hadn't finished waking up.
  powerMonitor.on('resume', async () => {
    console.log('[Main] System resumed from sleep — checking PTY health');
    // Sleep can invalidate GPU texture memory without any context-loss event
    // firing; tell the renderer so it can rebuild the shared glyph atlas
    // (terminal/atlasWakeRecovery.ts). Sent before the PTY health check —
    // the visual repair must not wait on tasklist round-trips.
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC.SYSTEM_RESUMED);
    }
    const active = ptyManager.getActiveInstances();
    if (active.length === 0) return;

    const checks: Array<{ id: string; pid: number }> = [];
    for (const { id } of active) {
      const instance = ptyManager.get(id);
      if (!instance) continue;
      checks.push({ id, pid: instance.process.pid });
    }
    if (checks.length === 0) return;

    const apparentlyDead: Array<{ id: string; pid: number }> = [];
    for (const c of checks) {
      let alive = true;
      try {
        alive = await ProcessMonitor.isAlive(c.pid);
      } catch {
        alive = true; // on error, assume alive — defer to next signal
      }
      if (!alive) apparentlyDead.push(c);
    }
    if (apparentlyDead.length === 0) return;

    const massDeath = apparentlyDead.length === checks.length && checks.length >= 2;
    if (massDeath) {
      // Suspicious — wait for the OS to settle, then re-verify each PID.
      // Mass-dead-on-wake is a known false-positive class on Windows.
      await new Promise((r) => setTimeout(r, 1000));
    }

    for (const { id, pid } of apparentlyDead) {
      // Skip if already cleaned up by another path
      if (!ptyManager.get(id)) continue;

      let confirmedDead = !massDeath;
      if (massDeath) {
        try {
          confirmedDead = !(await ProcessMonitor.isAlive(pid));
        } catch {
          confirmedDead = false;
        }
      }
      if (!confirmedDead) continue;
      if (!ptyManager.get(id)) continue;

      console.warn(`[Main] PTY ${id} (pid ${pid}) died during sleep`);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('pty:exit', id, -1);
      }
      ptyBridge.cleanupInstance(id);
    }
  });

  // M0-e — hydrate MetadataStore from disk, then wire the persist callback
  // so subsequent `metadataStore.set/clear/onPaneDeleted` flush to disk
  // BEFORE the `pane.metadata.changed` event publishes (race spec #1).
  //
  // Hydrate first, then wire — otherwise the hydrate path itself would
  // re-trigger a persist write of state we just read from disk.
  //
  // M0-f follow-up (codex P2): v2.8.x → v2.9.0 migration. When
  // `metadata.json` does not exist yet (first boot after upgrade),
  // `loadMetadata()` returns null. `session.json` still carries every
  // user-set label/role/status/custom on `PaneLeaf.metadata`. Without the
  // lift below, `pane.list` would still render correctly (it falls back
  // to the renderer's PaneLeaf.metadata — M0-c P2 fix) but
  // `pane.getMetadata` would return `{}/version 0`, and the next
  // merge-mode write would silently drop the legacy fields. We migrate
  // them into the store and persist immediately so the second boot uses
  // metadata.json as the source of truth and skips this branch.
  try {
    const persistedMetadata = sessionManager.loadMetadata();
    if (persistedMetadata) {
      metadataStore.hydrate(persistedMetadata);
    } else {
      const session = sessionManager.load();
      if (session) {
        const migrated = collectLegacyMetadata(session);
        if (migrated.length > 0) {
          // Hydrate directly, then persist synchronously. The persist
          // callback is wired AFTER this block so hydrate() does not
          // recursively trigger saveMetadataSync; we drive the initial
          // write here explicitly so the next boot reads metadata.json.
          metadataStore.hydrate({ schema_version: 1, entries: migrated });
          try {
            sessionManager.saveMetadataSync(metadataStore.serialize());
            console.log(
              `[boot] migrated ${migrated.length} legacy PaneLeaf.metadata entries to MetadataStore`,
            );
          } catch (persistErr) {
            // Non-fatal: hydrate succeeded and the in-memory store has the
            // legacy data, so this boot is correct. The next mutation goes
            // through the persist callback below and will retry the write.
            console.error('[Main] legacy metadata persist failed:', persistErr);
          }
        }
      }
    }
  } catch (err) {
    console.error('[Main] metadata hydrate failed; starting clean:', err);
  }
  metadataStore.setPersist((shape) => {
    sessionManager.saveMetadataSync(shape);
  });

  // P2 — push hydrated pane labels to the renderer. In daemon mode this hydrate
  // lands AFTER the renderer has mounted (its mount-time `metadata.snapshot`
  // pull therefore sees an empty store), so re-broadcast each persisted label
  // through the existing METADATA_UPDATE relay — the renderer's onUpdate handler
  // seeds its volatile paneLabel mirror, re-displaying renames after restart.
  // The renderer is already loaded + listening by now (boot order verified); a
  // did-finish-load fallback re-pushes for the rare hydrate-before-mount boot.
  const pushHydratedPaneLabels = (): void => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    for (const entry of metadataStore.snapshot().entries) {
      const label = entry.metadata.label;
      const role = readOrchRole(entry.metadata.custom);
      // Re-push a pane on boot if it carries EITHER a label or a role, so both
      // volatile mirrors re-seed after restart. Send '' for the absent one so
      // the corresponding mirror entry is dropped rather than left stale.
      if ((typeof label === 'string' && label.length > 0) || role) {
        broadcastMetadataUpdate(mainWindow, {
          paneId: entry.paneId,
          paneLabel: typeof label === 'string' ? label : '',
          paneRole: role ?? '',
        });
      }
    }
  };
  pushHydratedPaneLabels();
  // #3275 — a (re)loaded renderer starts with empty pane maps: the chats' states again, once its
  // metadata listener is live (it confirms in the same effect that subscribes).
  onRendererNotificationListenerReady(() => { void daemonNotificationRouter?.replayChatPaneStates(); });
  mainWindow.webContents.once('did-finish-load', pushHydratedPaneLabels);

  // Final-review follow-up (P0-1): wire pane lifecycle into MetadataStore.
  //
  // Without this subscriber, `MetadataStore.onPaneDeleted()` had no
  // production caller — only unit tests exercised it. Two consequences:
  //   1. `metadata.json` grew monotonically as panes were created/closed;
  //      every closed pane left a tombstone slot in the in-memory map and,
  //      worse, kept its label/role/status durably on disk.
  //   2. After daemon restart, `hydrate()` re-seeded every closed-pane
  //      entry, so `pane.list` and `pane.getMetadata` would surface
  //      metadata for paneIds that no longer existed in the renderer's
  //      pane tree — ghost panes resurrected on every boot.
  //
  // The renderer publishes `pane.closed` through preload IPC (see
  // `registerHandlers.ts` `onEventsPublish`), which lands as an
  // `eventBus.emit(...)` call. We subscribe to the main-side EventBus so
  // any future producer of `pane.closed` (PTYBridge, daemon broadcast)
  // gets the same tombstone treatment without duplicating the wiring.
  eventBus.subscribe((event) => {
    if (event.type !== 'pane.closed') return;
    try {
      metadataStore.onPaneDeleted(event.paneId);
    } catch (err) {
      // onPaneDeleted swallows persist failures internally; this catch
      // is a belt-and-suspenders guard against a future refactor that
      // throws synchronously (e.g. a validate step). The pane-close
      // signal must never propagate an error back to the emitter.
      console.error('[Main] metadataStore.onPaneDeleted failed:', err);
    }
  });

  // P2 — pane label relay. MetadataStore emits `pane.metadata.changed` only on
  // the in-process EventBus; tee it onto the existing METADATA_UPDATE IPC as a
  // paneId-only payload so the renderer's volatile paneLabel mirror tracks
  // renames/clears. An empty/absent label (rename-to-empty, clear, or the
  // onPaneDeleted tombstone) sends '' so the mirror entry is dropped.
  eventBus.subscribe((event) => {
    if (event.type !== 'pane.metadata.changed') return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    broadcastMetadataUpdate(mainWindow, {
      paneId: event.paneId,
      paneLabel: event.metadata.label ?? '',
      paneRole: readOrchRole(event.metadata.custom) ?? '',
    });
  });

  // Write auth token BEFORE starting pipe server — prevents race where
  // MCP client reads old token while new pipe is already listening
  const authToken = pipeServer.getAuthToken();
  // A dev build waits for the broker to pick the node shim (W1); a packaged
  // build does not wait (src/main/mcp/brokerBoot.ts).
  markBoot('mcp-register-start');
  await startBrokerAndRegister({
    brokerEnabled: isMcpBrokerEnabled(),
    packaged: app.isPackaged,
    supervisor: mcpBrokerSupervisor,
    register: (opts) => mcpRegistrar.register(authToken, opts),
  });
  markBoot('mcp-register-end');
  pipeServer.start();
  void selfCheckPeerPid().then((verdict) => {
    notePeerReadCheck(verdict);
    if (verdict) console.log(`[peer-pid] main: ${verdict}`);
  });
  void factoryHost.start()
    .then(() => clearDeletedBotBrowsers(app.getPath('userData'), getBotStore()?.listRemoved() ?? []))
    .catch((err) => console.warn(`[bot-browser] deleted bots' browser data not checked: ${String(err)}`))
    .finally(settleBotTabs);
  autoUpdater.start();
  markBoot('ready-end');
  // Log sink is up by now, so the summary line (unlike the early per-mark
  // stderr lines) is durably teed into the daily log file for postmortems.
  emitBootSummary();
});

// Browser-pane popup policy (X3). The BrowserPanel webview sets allowpopups
// (without it the guest-view manager rejects window.open before any handler
// runs), and this handler is the actual gate: never create a new window;
// load http(s) popups (target=_blank links) in the SAME webview instead so
// in-pane browsing keeps working. Applies to every <webview> guest — the
// only browser webview in the app is BrowserPanel. Known limitation:
// window.open-based OAuth flows that postMessage back to their opener cannot
// work with the same-view replacement. The HTML preview's guests are not
// browser panes and keep their own policy (main/preview/previewHtml.ts).
app.on('web-contents-created', (_event, contents) => {
  if (contents.getType() !== 'webview' || isHtmlPreviewContents(contents)) return;
  applyGuestRules(contents);
});

app.on('window-all-closed', () => {
  // Don't quit — stay alive in system tray.
  // Actual quit is triggered from the tray "Quit" menu item.
});

// Alt+F4: ask before quitting. A normal Quit only detaches from the daemon, so
// live sessions keep running and reattach on the next launch.
let quitConfirmOpen = false;
async function confirmQuit(win: BrowserWindow): Promise<void> {
  if (quitConfirmOpen) return;
  quitConfirmOpen = true;
  try {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      title: 'Quit wmux',
      message: 'Quit wmux?',
      detail: 'Your terminal sessions keep running in the background and reattach the next time you open wmux.',
      buttons: ['Quit', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (response === 0) app.quit();
  } finally {
    quitConfirmOpen = false;
  }
}

// quitAndInstall() closes every window and only installs once the window list
// empties. With isQuitting still false the hide-to-tray close intercept above
// cancels that close, so the window list never empties, the install never runs,
// and ShipIt waits forever on a process that will not exit. Flipping the flag
// here is what lets the windows close through.
//
// This used to hang off `app.on('before-quit-for-update')`. That listener never
// fired: the event belongs to Electron's `autoUpdater`, not to `app`, and the
// `as unknown as NodeJS.EventEmitter` cast that was added to "work around the
// missing type" silenced the very error that said so. The updater now calls
// this directly, so there is no event name left to get wrong.
//
// The full before-quit teardown is skipped on this path, so anything it
// guarantees has to be done here: the broker is stopped explicitly, and the
// session state is flushed the same way the darwin before-quit pass flushes it
// (the renderer-side save already ran in AutoUpdater.performInstall, but that
// does not cover the main process's pending debounced write).
// Wiring every main window needs, wherever it was created. Boot, the Dock
// 'activate' path and the aborted-install recovery all built windows their own
// way, and only boot attached the hide-to-tray close intercept — a window from
// either of the other two destroyed itself on close instead of hiding.
function adoptMainWindow(win: BrowserWindow): void {
  attachWindowRecovery(win);
  resetPollCacheOnRendererLoad(win);

  // This window owns every pane's console window from now on, so a sign-in
  // picker a terminal command opens stacks above it (Windows).
  ptyManager.setHostWindow(hostWindowHandle(win));
  reportHostWindow(() => daemonClient, win);
  // Windows taskbar overlay + progress follow every adopted window, including
  // one rebuilt after a failed install (no-op elsewhere).
  bindTaskbarWindow(win);

  // Windows logoff/shutdown/restart. WM_ENDSESSION is a per-window message:
  // Electron emits 'session-end' on the BrowserWindow that received it and
  // never on `app`, so this has to be wired on every main window.
  if (process.platform === 'win32') {
    win.on('session-end', (event) => {
      void onWindowsSessionEnd(event);
    });
  }

  win.on('closed', () => {
    // Guarded: a recovery window may be adopted while the old reference is
    // still being torn down, and only the current one may clear the binding.
    if (mainWindow !== win) return;
    mainWindow = null;
    // Its HWND is gone: stop handing it to panes spawned from now on.
    ptyManager.setHostWindow(null);
    clearHostWindow(() => daemonClient);
  });

  // Intercept window close — hide to tray instead of destroying, except for
  // Alt+F4, which asks to quit. The OS delivers Alt+F4 and the title-bar X as the
  // same close request (and the key may never reach the page), so the key state
  // is read from the OS when the request arrives; the input event is a second hint.
  let altF4At = 0;
  win.webContents.on('before-input-event', (event, input) => {
    // F11 toggles fullscreen. A focused terminal cancels the key (xterm sends
    // it to the shell), so the View menu's accelerator never fires and the
    // window stays stuck in fullscreen. Take the key here, as for Alt+F4.
    if (process.platform !== 'darwin' && input.type === 'keyDown' && input.key === 'F11' && !input.isAutoRepeat
      && !input.control && !input.alt && !input.shift && !input.meta) {
      event.preventDefault();
      win.setFullScreen(!win.isFullScreen());
      return;
    }
    if (!isAltF4KeyDown(input)) return;
    altF4At = Date.now();
    // A focused terminal cancels Alt+F4 (xterm sends it to the shell), so no
    // close request ever follows. On Windows, take the key here and ask.
    if (process.platform === 'win32' && !isQuitting) {
      event.preventDefault();
      void confirmQuit(win);
    }
  });
  win.on('close', (e) => {
    if (isQuitting) return;
    e.preventDefault();
    if (isAltF4Held() || Date.now() - altF4At < 1000) {
      altF4At = 0;
      void confirmQuit(win);
    } else {
      win.hide();
    }
  });

  // Phase 2 — UsagePoller hidden-window cost control. We treat tray-hide
  // as "user not looking" so the poller's 30-min skip threshold kicks in
  // and we don't burn Anthropic quota for a UI nobody sees. Show always
  // unpauses immediately and forces a catch-up fetch.
  win.on('hide', () => {
    usagePoller.setWindowVisible(false);
    accountUsageService.setWindowVisible(false);
    // Quit-to-tray is the accumulation blind spot: the daemon keeps every
    // live session (and any agent inside it) running with no visible UI.
    // Refresh the tray's session-count nudge so the user can see how much is
    // still alive in the background. Best-effort — a tray hint must never
    // block window hide, and listSessions may reject mid daemon-respawn.
    void refreshTraySessionCount();
  });
  win.on('show', () => {
    usagePoller.setWindowVisible(true);
    accountUsageService.setWindowVisible(true);
    // Window is visible again — the panes speak for themselves, so clear the
    // background-session nudge back to the plain "wmux" tooltip/menu. Bump the
    // refresh token first so a slow in-flight hide refresh can't overwrite this
    // clear with a stale count after it resolves. (codex review P3)
    trayRefreshToken++;
    updateTraySessionCount(null);
  });

  // A reload/remount means the renderer's notification listener is gone until
  // it resubscribes; re-arm so a stale "ready" cannot outlive the old renderer.
  // The renderer flips it back via IPC.NOTIFICATION_LISTENER_READY.
  win.webContents.on('did-start-loading', () => {
    markRendererNotificationListenerNotReady();
  });

  // Reload backoff. Attached here rather than at the boot site so every window
  // gets it — the update-recovery window in particular exists only to render a
  // failure message, and a blank window that never retries would reproduce the
  // silence it was created to break.
  let didFailLoadCount = 0;
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    // ERR_ABORTED(-3): 새 내비게이션이 이전 로드를 정상 취소한 경우 — 재시도 불필요.
    if (errorCode === -3) return;
    console.error('[Main] Page failed to load:', errorCode, errorDescription);
    didFailLoadCount += 1;
    if (didFailLoadCount > 10) {
      console.error('[Main] did-fail-load 10회 초과 — 자동 reload 중단. dev server(npm start)나 빌드 자산을 확인하세요.');
      return;
    }
    const delay = Math.min(500 * 2 ** (didFailLoadCount - 1), 30_000);
    setTimeout(() => {
      if (!win.isDestroyed()) win.reload();
    }, delay);
  });
  win.webContents.on('did-finish-load', () => {
    didFailLoadCount = 0; // 로드 성공 — 백오프 카운터 리셋
    console.log('[Main] Page loaded successfully');
  });
}

async function prepareInstallQuit(): Promise<void> {
  isQuitting = true;
  botPages.closeAll();
  mcpBrokerSupervisor.stop();
  // The full before-quit teardown is skipped on this path — the agent Chrome
  // must not outlive the app across an update install. It quits through
  // Browser.close like an ordinary quit (disposeAll bounds it at QUIT_GRACE_MS,
  // then signals what is left); the updater installs once this resolves.
  // The flushes below run because disposeAll settles within QUIT_GRACE_MS,
  // under the updater's INSTALL_PREPARE_CAP_MS (ChromeLauncher.os.test.ts).
  try {
    await chromeRegistry.disposeAll();
  } catch (err) {
    console.error('[Main] install-quit chromeRegistry.disposeAll failed:', err);
  }
  // The full before-quit is skipped here too: the pairing link comes off now.
  await clearEphemeralClipboard();
  try {
    chromeSurfaceStore.flushSync();
    getActionCacheStore().flushSync();
  } catch (err) {
    console.error('[Main] install-quit store flush failed:', err);
  }
  try {
    usageTrail.flushSync();
  } catch (err) {
    console.error('[Main] install-quit usage trail flush failed:', err);
  }
  try {
    sessionManager.flushSync();
  } catch (err) {
    console.error('[Main] install-quit flushSync failed:', err);
  }
}

// The handoff above is one-way unless it can be undone. If Squirrel never
// terminates us, the windows are already gone and `isQuitting` makes
// 'second-instance' and 'activate' early-return — a live process with no window
// and no way back, recoverable only with kill -9 (observed 2026-07-12). The
// updater's watchdog calls this to put the app back within reach before it
// reports the failure.
async function abortInstallQuit(): Promise<void> {
  isQuitting = false;
  // prepareInstallQuit stopped every agent Chrome and closed the registry.
  chromeRegistry.reopen();
  botPages.reopen();
  // stop() latches, so start() alone would be a no-op — without resume() one
  // aborted install leaves MCP down for the rest of the session, silently.
  mcpBrokerSupervisor.resume();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    return;
  }
  // quitAndInstall already destroyed the window (isQuitting was true, so the
  // hide-to-tray intercept let the close through). Build a new one and wait for
  // its renderer, or the caller's error IPC lands before any listener exists.
  // deferLoad so the reload backoff and console wiring are attached before the
  // navigation starts — this window's whole job is to render the failure.
  const win = createWindow({ deferLoad: true, windowGlass: sessionManager.readWindowGlass(), windowGlassEffective: sessionManager.readWindowGlassEffective(), windowAppearance: sessionManager.readWindowAppearance(), themeMode: sessionManager.readThemeMode(), locale: sessionManager.readLocale() });
  mainWindow = win;
  adoptMainWindow(win);
  loadMainRenderer(win);
  await new Promise<void>((resolve) => {
    if (win.isDestroyed()) { resolve(); return; }
    if (!win.webContents.isLoading()) { resolve(); return; }
    const done = () => { clearTimeout(cap); resolve(); };
    // Never block the failure report on a renderer that will not finish.
    const cap = setTimeout(done, 10_000);
    win.webContents.once('did-finish-load', done);
    win.once('closed', done);
  });
}

/**
 * #980 — outer bound on the whole before-quit teardown.
 *
 * Generous on purpose: daemon.shutdown alone is budgeted 8 s and the renderer
 * save adds ~0.5 s, so a healthy quit never comes close. This is not a
 * performance knob — it is the guarantee that a quit ALWAYS ends in an exit.
 */
const QUIT_HARD_DEADLINE_MS = 20_000;

/** How long the agent factory's modules get to dispose on quit. */
const FACTORY_DISPOSE_TIMEOUT_MS = 3_000;
/** How long Hermes bots get on quit to let a cancelled turn settle and to
 *  stop the Hermes gateway wmux started (hermesHost.ts shutdown). */
const HERMES_SHUTDOWN_TIMEOUT_MS = 8_000;

app.on('before-quit', async (e) => {
  if (isQuitting) return; // second pass — let quit proceed
  e.preventDefault();
  isQuitting = true;
  botPages.closeAll();

  // #980 — everything below is a sequence of awaits, and the force-exit
  // fallback at the BOTTOM is only armed once they have all resolved. Anything
  // that never settles therefore leaves a process that has preventDefault'ed
  // its own quit, latched `isQuitting`, and armed no timer: alive indefinitely,
  // with 'second-instance' and 'activate' both early-returning on that latch.
  //
  // Not hypothetical. On the install path the updater force-killed our own
  // renderer and then quit, so the session-save await below was addressing a
  // process that no longer existed — and the main process stayed up for a day
  // holding the install root the installer was waiting to see released. The
  // renderer kill is fixed at its source (AutoUpdater), but a quit that can
  // wedge AT ALL is the more expensive defect: it strands the user with a live
  // process no click can reach, and on the update path it silently blocks every
  // future release. So the deadline is armed FIRST, before anything can hang.
  //
  // Deliberately never cleared: a normal quit exits long before it fires, and
  // clearing it anywhere would reintroduce a window in which nothing is armed.
  const quitDeadline = setTimeout(() => {
    console.error(`[Main] before-quit did not finish within ${QUIT_HARD_DEADLINE_MS}ms — forcing app.exit(0)`);
    logLine('error', 'main', `before-quit hard deadline (${QUIT_HARD_DEADLINE_MS}ms) fired — forcing exit`);
    app.exit(0);
  }, QUIT_HARD_DEADLINE_MS);
  quitDeadline.unref();

  // Broker dies with the app: shims exit and hosts mark the server down,
  // same visible behavior as the old per-agent child dying with wmux.
  mcpBrokerSupervisor.stop();

  // Let the computer sleep again once wmux is gone.
  sleepPrevention?.dispose();

  // Quick launch: give the global chord back and drop the composer window.
  try {
    quickLaunch?.dispose();
  } catch (err) {
    console.error('[Main] before-quit quick-launch dispose failed:', err);
  }

  // Computer use: stop the helper, take down consent prompts, release the
  // global stop key. Synchronous, before anything below can stall.
  try {
    disposeComputerUse(computerService);
  } catch (err) {
    console.error('[Main] before-quit computer-use dispose failed:', err);
  }

  // The agent Chrome quits through Browser.close so a quit keeps the sign-ins
  // Chrome holds only for the session. Started here and awaited just before
  // app.quit(): its wait (one QUIT_GRACE_MS deadline shared by every profile,
  // then the signal) runs alongside the session save and the daemon teardown
  // below, so nothing waits behind a Chrome and it adds no time of its own.
  const chromeStopped = chromeRegistry.disposeAll().catch((err) => {
    console.error('[Main] before-quit step "chromeRegistry.disposeAll" threw — continuing:', err);
  });
  // A pairing link still on the clipboard comes off before the app exits
  // (clipboard reads are asynchronous); awaited with the Chrome above.
  const clipboardCleared = clearEphemeralClipboard();

  // Pending usage-history samples, before anything below can stall.
  usageTrail.flushSync();

  // macOS 로그아웃/재시작/종료 대응(P4): win32의 'session-end' flushSync와 동등한
  // 동기 세션 flush. macOS는 WM_ENDSESSION 대신 Apple Event로 quit을 보내고
  // 이 async 핸들러가 끝까지 못 돌 수 있으므로, 어떤 await보다도 먼저 pending
  // debounced write를 동기로 밀어 넣는다(디스크는 이벤트 기반 sync save로 이미
  // 최신 — 이 flush는 session-end 경로와 동일한 안전망). 이중 실행 가드는 위의
  // `isQuitting` 게이트가 담당한다: 두 번째 pass는 이 지점에 도달하지 않는다.
  if (process.platform === 'darwin') {
    try {
      sessionManager.flushSync();
    } catch (err) {
      console.error('[Main] before-quit flushSync failed:', err);
    }
  }

  // Attempt session save from renderer.
  //
  // #980 — bounded. `isCrashed()` only reports a renderer Electron has already
  // noticed is gone; between an external kill and that notification the guard
  // passes and this call goes to a process that will never answer. The periodic
  // save is the fallback the catch below already relies on, so waiting longer
  // than the save itself needs buys nothing and risks everything.
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isCrashed()) {
    try {
      await requestRendererSessionSave(mainWindow.webContents);
      await new Promise(resolve => setTimeout(resolve, 500));
    } catch {
      // Renderer unavailable, or too slow to answer — rely on last periodic save
    }
  }

  // Agent factory: its modules persist and release what they hold, while
  // Hermes bots cancel their turns and the Hermes gateway wmux started stops.
  // Each bounded like the renderer save above; neither throws.
  await Promise.all([
    Promise.race([
      factoryHost.dispose(),
      new Promise((resolve) => setTimeout(resolve, FACTORY_DISPOSE_TIMEOUT_MS)),
    ]),
    Promise.race([
      getHermesHost().shutdown().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, HERMES_SHUTDOWN_TIMEOUT_MS)),
    ]),
    // My Hermes: its turns are cancelled; the owner's gateway is not stopped.
    Promise.race([
      shutdownOwnHermesHosts().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, HERMES_SHUTDOWN_TIMEOUT_MS)),
    ]),
  ]);

  // Every teardown step below is ISOLATED in its own try/catch. Two guarantees
  // ride on this:
  //
  //  1. app.quit() below and the 1.5s force-exit fallback timer must ALWAYS be
  //     reached. If this async handler's promise rejected mid-sequence while
  //     `isQuitting` is already `true`, the app wedges forever: the
  //     'second-instance' and 'activate' handlers both early-return on
  //     `if (isQuitting) return`, so a Dock click, relaunch, or taskbar click
  //     silently no-ops against a process that is alive but has zero windows
  //     and no way back — only `kill -9` recovers. Observed 2026-07-12 (macOS):
  //     0 windows, unresponsive to `app.on('activate')`.
  //
  //  2. A single earlier disposer failure must NOT skip the daemon-shutdown /
  //     pid-kill branch (Codex P1). An earlier version wrapped the whole
  //     sequence in ONE try, so a throw from e.g. cleanupHandlers() jumped
  //     straight to the catch and skipped daemon shutdown — an explicit
  //     "Shut down wmux (close all sessions)" would then let the app exit with
  //     the daemon + PTYs still running. Per-step isolation keeps the daemon
  //     branch reachable no matter what the best-effort disposers do.
  const safeStep = (label: string, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      console.error(`[Main] before-quit step "${label}" threw — continuing:`, err);
      logLine('error', 'main', `before-quit step ${label} threw: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    }
  };

  safeStep('cleanupConnectorChecks', () => cleanupConnectorChecks());
  safeStep('cleanupConnectorTerminal', () => cleanupConnectorTerminal());
  safeStep('connectorOAuth.cleanup', () => connectorOAuth.cleanup());
  safeStep('cleanupConnectorCatalog', () => cleanupConnectorCatalog());
  safeStep('cleanupHandlers', () => cleanupHandlers());
  safeStep('disposeFirstRunHandlers', () => disposeFirstRunHandlers());
  safeStep('disposeDeckHandler', () => disposeDeckHandler());
  safeStep('disposeWorkspaceMirrorHandler', () => disposeWorkspaceMirrorHandler());
  safeStep('disposeHooksRpc', () => disposeHooksRpc());
  safeStep('disposeUsagePollerListener', () => disposeUsagePollerListener());
  safeStep('usagePoller.dispose', () => usagePoller.dispose());
  safeStep('disposePhoneBridge', () => { disposePhoneBridge?.(); disposePhoneBridge = null; });
  safeStep('disposeKeepAwakeLink', () => { disposeKeepAwakeLink?.(); disposeKeepAwakeLink = null; });
  safeStep('disposeAccountUsageListener', () => disposeAccountUsageListener());
  safeStep('accountUsageService.dispose', () => accountUsageService.dispose());
  safeStep('cleanupAccountUsageIpc', () => {
    ipcMain.removeHandler(IPC.ACCOUNT_USAGE_LIST);
    ipcMain.removeHandler(IPC.ACCOUNT_WSL_STATUS);
    ipcMain.removeAllListeners(IPC.ACCOUNT_USAGE_REFRESH);
  });
  // Tear down the respawn controller BEFORE the daemon-shutdown race so
  // a daemon close during the race window can't trigger a respawn attempt
  // while the rest of the app is exiting. `dispose()` only stops timers
  // and detaches listeners — it does NOT call `onUninstall()`, so the
  // shutdown-race path below remains the single authority for taking the
  // client offline cleanly.
  // A full shutdown keeps watching the daemon's exit past dispose(). A detach
  // Quit leaves the daemon alive on purpose: nothing to watch.
  if (fullShutdownRequested) startStopExitReport();
  safeStep('daemonRespawnController.dispose', () => {
    daemonRespawnController?.dispose();
    daemonRespawnController = null;
  });

  // tmux-style persistence (the entire reason the daemon exists): a normal
  // Quit must NOT kill the daemon. We DETACH — close our control socket and
  // leave every live PTY session running inside the daemon. Watchdog keeps the
  // daemon alive while sessions>0 (idle-shutdown only fires once the last pane
  // is closed AND no client is attached — Watchdog.ts:159), and the next
  // launch reconnects via ensureDaemon (ping → spawned:false) and
  // AppLayout.reconcilePtys() reattaches each pane to its still-live session,
  // running processes and all.
  //
  // Only an explicit "Shut down wmux (close all sessions)" from the tray flips
  // fullShutdownRequested → the teardown branch: ask the daemon to shut down
  // gracefully (it dumps RingBuffers + saves state), and if that RPC doesn't
  // land in time, attempt a verified pid-kill. Unavailable script identity
  // refuses that backstop and can leave the daemon running for recovery.
  //
  // `clientAtQuit` captures the reference BEFORE any await: the daemon may
  // close its socket mid-teardown, firing the module-level 'disconnected'
  // handler that nulls `daemonClient`. Without a local capture the later
  // `disconnect()` would deref null and the unhandled rejection could stall
  // app.quit().
  const clientAtQuit = daemonClient;
  try {
    if (clientAtQuit?.isConnected) {
      if (fullShutdownRequested) {
        // Daemon-side hard timeout guard is 10 s; 8 s keeps us safely under it
        // while giving large-session daemons room to flush RingBuffers.
        const FULL_SHUTDOWN_TIMEOUT_MS = 8_000;
        console.log(
          `[Main] Full shutdown — racing daemon.shutdown (${FULL_SHUTDOWN_TIMEOUT_MS}ms budget)`,
        );
        logLine('info', 'main', 'full-shutdown: racing daemon.shutdown');
        const shutdownStart = Date.now();
        const race = await raceDaemonShutdown(clientAtQuit, FULL_SHUTDOWN_TIMEOUT_MS);
        const elapsed = Date.now() - shutdownStart;
        if (race.ok) {
          console.log(`[Main] daemon.shutdown ack received (elapsed=${elapsed}ms)`);
        } else {
          console.warn(
            `[Main] daemon.shutdown did not complete (elapsed=${elapsed}ms): ${race.error} — pid-kill backstop`,
          );
          logLine('warn', 'main', `full-shutdown: daemon.shutdown timed out (${race.error}); invoking pid-kill backstop`);
          const outcome = killDaemonByPidFile();
          logLine('warn', 'main', `full-shutdown: pid-kill backstop ${describeDaemonKillOutcome(outcome)}`);
        }
      } else {
        console.log('[Main] Quit — detaching from daemon; live sessions stay alive (tmux-style persistence)');
        logLine('info', 'main', 'quit: detaching from daemon, sessions remain live (persistence)');
      }
      // Detach our half of the control pipe in BOTH branches. In full-shutdown
      // the daemon is already gone (RPC ack), killed (backstop), or, when its
      // script identity could not be verified, left running; either way this
      // just cleans up our socket. In the detach branch it is the whole operation.
      // Best-effort — if the 'disconnected' handler already tore the socket
      // down, disconnect() may throw; swallow it so the quit sequence proceeds.
      try {
        await clientAtQuit.disconnect();
      } catch (err) {
        console.warn('[Main] daemon disconnect threw (likely already torn down):', err);
      }
      daemonClient = null;
    } else {
      // Local mode (daemon never connected): PTYs are children of main and die
      // with us regardless — dispose explicitly for a clean exit. There is no
      // persistence in local mode; that is the cost of running without a daemon.
      ptyManager.disposeAll();
      // Codex P2: an explicit "Shut down wmux (close all sessions)" must still
      // tear down a daemon that is alive on disk even when main has NO live
      // client to it — the daemon dropped/respawn-exhausted into local mode while
      // daemon.pid still points at a live daemon. Without this the user's
      // close-all request silently leaves that daemon and its PTYs running. The
      // pid-kill requires script identity; an unavailable probe refuses rather
      // than guessing from the persisted PID. A normal Quit still leaves
      // any such daemon alone — that is the persistence promise.
      if (fullShutdownRequested) {
        const outcome = killDaemonByPidFile();
        logLine('warn', 'main', `full-shutdown (no live client): pid-kill backstop ${describeDaemonKillOutcome(outcome)}`);
      }
    }
  } catch (err) {
    console.error('[Main] before-quit daemon teardown threw — continuing to quit:', err);
    logLine('error', 'main', `before-quit daemon teardown threw: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    // Try the verified pid-kill even if the graceful path threw. Missing
    // script identity refuses the backstop and can leave the daemon + PTYs
    // running; a normal Quit skips this entirely.
    if (fullShutdownRequested) {
      safeStep('full-shutdown pid-kill (post-throw backstop)', () => {
        const outcome = killDaemonByPidFile();
        logLine('warn', 'main', `full-shutdown: post-throw pid-kill backstop ${describeDaemonKillOutcome(outcome)}`);
      });
    }
  }

  // The daemon goes after its ack, not with it: wait for its exit line.
  if (fullShutdownRequested && stopExitReport) {
    let waitTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      stopExitReport,
      new Promise<void>((resolve) => { waitTimer = setTimeout(resolve, STOP_EXIT_REPORT_WAIT_MS); }),
    ]);
    clearTimeout(waitTimer);
  }

  safeStep('claudeWorker.stop', () => claudeWorker.stop());
  safeStep('webviewCdpManager.disposeAll', () => webviewCdpManager.disposeAll());
  // Started at the top of this handler; long settled on a slow teardown.
  await chromeStopped;
  await clipboardCleared;
  safeStep('chromeSurfaceStore.flushSync', () => chromeSurfaceStore.flushSync());
  // Recorded browser flows are written on a debounce, so a quit inside that
  // window would drop the save the agent just made — the one it is most likely
  // to want on the next launch.
  safeStep('actionCacheStore.flushSync', () => getActionCacheStore().flushSync());
  // Again here: a usage push can land while the teardown above runs.
  safeStep('usageTrail.flushSync', () => usageTrail.flushSync());
  safeStep('pipeServer.stop', () => pipeServer.stop());
  safeStep('mcpRegistrar.unregister', () => mcpRegistrar.unregister());
  safeStep('autoUpdater.stop', () => autoUpdater.stop());
  safeStep('destroyTray', () => destroyTray());

  app.quit(); // re-trigger quit — isQuitting flag skips preventDefault

  // Hard-exit guarantee against helper-orphan zombies. If `app.quit()` does
  // not finalize within 1.5s — pipeServer.stop() hanging on a stuck pipe,
  // a detached webview blocking will-quit, ConPTY/OSC 7 finalization
  // stalling, or any future cleanup path that races a daemon disconnect —
  // force the process down so no Electron helper survives as an orphan.
  //
  // The graceful path (will-quit → quit → exit) almost always completes
  // well under 1.5s; this timer only fires when something hangs. unref()
  // makes the timer non-blocking so a normal quit isn't held open by it.
  //
  // Without this, dev (`npm start`) Ctrl+C and prod tray-Quit both leak
  // helper processes (renderer / GPU / utility) — observed locally as
  // 16-helper orphans dating back days and reproducible by repeated start
  // + quit cycles. See user dogfood 2026-05-22 zombie cleanup audit.
  const forceExitTimer = setTimeout(() => {
    console.warn('[Main] app.quit() did not finalize in 1.5s — forcing app.exit(0)');
    logLine('warn', 'main', 'before-quit force-exit fallback fired (1.5s)');
    app.exit(0);
  }, 1500);
  forceExitTimer.unref();
});

// Windows-specific: handle OS shutdown/logoff/restart.
// Electron fires 'session-end' on WM_ENDSESSION, which is the last reliable
// signal before Windows force-kills the process. The 'before-quit' async
// handler may not complete in time, so we do a synchronous emergency save here.
//
// WM_ENDSESSION is delivered per window, and Electron emits 'session-end' only
// on BaseWindow/BrowserWindow (electron_api_base_window.cc), never on `app`.
// The listener therefore lives in adoptMainWindow(); an earlier listener on
// `app`, cast through `as any` because the type had no such event, never ran,
// so a logoff skipped this save entirely.
//
// Only the synchronous part before the first `await` is guaranteed to run:
// Windows may end the process as soon as the window returns from
// WM_ENDSESSION, so the daemon race below is best effort.
//
// A Restart Manager close (lParam ENDSESSION_CLOSEAPP, reasons ['close-app'])
// is ignored. It asks the app to close, for example so an installer can
// replace a file, and does not end the session or terminate wmux. Running the
// handler would shut the daemon down and leave wmux running with no daemon
// until it is restarted. The once-flag is left untouched so a later real
// logoff or shutdown still runs the handler. Empty or unknown reasons run it.
async function onWindowsSessionEnd(event?: Electron.WindowSessionEndEvent): Promise<void> {
  let reasons: readonly string[] = [];
  try {
    reasons = Array.isArray(event?.reasons) ? event.reasons : [];
  } catch {
    // Never let reading the event cost the emergency save below.
  }
  if (reasons.length > 0 && reasons.every((r) => r === 'close-app')) {
    console.log('[Main] session-end close-app (Restart Manager) ignored');
    return;
  }
  if (sessionEndHandled) return;
  sessionEndHandled = true;
  console.log('[Main] session-end received — flush pending session write + daemon race');
  // Windows ends the process after this returns, with no exit handlers, and
  // Fast Startup keeps the uptime, so the next boot could not tell the claim
  // is stale.
  releaseCdpClaim();
  try {
    // v2 RCA fix (reboot-reattach): the previous block built a FRESH
    // `new SessionManager()`, `load()`ed the on-disk snapshot, and `save()`d
    // it back. That did NOT capture the renderer's latest layout — it merely
    // re-confirmed whatever stale (possibly `.bak`-fallback fossil) snapshot
    // was already on disk, overwriting nothing useful and resurrecting fossils.
    // The renderer now persists ptyId changes the instant they happen
    // (event-driven session.save → synchronous main-side write), so disk
    // already holds the latest layout here. Flush the LIVE singleton's
    // pending debounced write as a safety net — a no-op today (saveDebounced
    // has no production callers; SESSION_SAVE goes through sync save()), but
    // it keeps this path correct if a debounced producer ever appears. Never
    // reload-and-resave stale state.
    //
    // Use the module-level `sessionManager` (imported at top) directly — the
    // former `require('./ipc/handlers/session.handler')` here was left literal
    // in the bundle and threw MODULE_NOT_FOUND at runtime (same bundling bug
    // as #463), silently failing this flush on every shutdown.
    sessionManager.flushSync();
  } catch (err) {
    console.error('[Main] session-end flushSync failed:', err);
  }
  try {
    usageTrail.flushSync();
  } catch (err) {
    console.error('[Main] session-end usage trail flush failed:', err);
  }

  if (daemonClient?.isConnected) {
    // Phase A — A5. Race daemon.shutdown against the WM_ENDSESSION budget
    // (~5 s before Windows SIGKILLs us) so the daemon can complete its
    // atomic RingBuffer dumps before we tear down the pipe. Leave a 1 s
    // safety margin for disconnectSync + Electron's own teardown.
    //
    // 4 s is the documented floor pending the T5 dynamic test
    // measurement (Task #15). The harness exists at
    // scripts/daemon-shutdown-dynamic.mjs; rerun on the target box and
    // adjust if measured p99 latency calls for a smaller value.
    const A5_TIMEOUT_MS = 4_000;
    const race = await raceDaemonShutdown(daemonClient, A5_TIMEOUT_MS);
    if (!race.ok) {
      console.warn(
        `[Main] session-end daemon.shutdown race failed (${A5_TIMEOUT_MS} ms): ${race.error}`,
      );
    }
    try {
      daemonClient.disconnectSync();
    } catch {
      // best effort — process is about to die
    }
  }
}

app.on('activate', () => {
  if (isQuitting) return;
  // The main window itself, not "any window": the quick-launch composer is a
  // hidden window too, and must neither count as the app window nor be the
  // one a Dock click brings back.
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow({ windowGlass: sessionManager.readWindowGlass(), windowGlassEffective: sessionManager.readWindowGlassEffective(), windowAppearance: sessionManager.readWindowAppearance(), themeMode: sessionManager.readThemeMode(), locale: sessionManager.readLocale() });
    adoptMainWindow(mainWindow);
    return;
  }
  // macOS: 창을 닫아도 hide()만 하고 파괴하지 않으므로(위 close 인터셉트)
  // getAllWindows()는 계속 0보다 크다 — Dock 아이콘 재클릭으로 숨겨진 창을
  // 복귀시키는 mac 표준 관례가 이 분기 없이는 무반응이었다(owner-reported
  // 2026-07-19). Windows/Linux는 트레이 컨텍스트 메뉴가 이미 이 경로를
  // 담당하므로 이 핸들러는 mac에서만 의미 있지만, 숨겨진 창이 있으면
  // 어느 OS에서든 보여주는 편이 안전하다.
  if (!mainWindow.isVisible()) mainWindow.show();
});

} // end appInit()
