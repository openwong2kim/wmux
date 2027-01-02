// Must stay the first import: turns off working-directory executable lookup (Windows) before any module runs.
import '../shared/exeSearchGuard';
import { isInternalForkPayload } from '../shared/hooks/internalFork';
import { PANE_HANDOVER_FILE, releaseDaemonFiles, replaceFileOrWrite, unlinkIfContent } from '../shared/daemon/daemonFiles';
import { terminalCoreLoadError, terminalCoreRuntime, terminalCoreSelection } from '../shared/terminalCoreSettings';
import { labsSettingsAtStartup } from '../shared/labsSettings';
import { collectDaemonMemoryDiagnostics } from './memoryDiagnostics';
import { createStartupRecovery } from './startupRecovery';
import { procComm } from './procfs';
import { loadChatSkills } from './transcript/chatSkills';
import { TerminalChatService } from './transcript/TerminalChatService';
import { HermesChatService, routeTerminalChat } from './transcript/HermesChatService';
import { agentLaunchAt, type AgentProcessStart } from './agentLaunchAt';
import { OpenCodeIdleSettler } from './transcript/openCodeIdleSettle';
import { dangerousLaunchNotice, type ChatBridge, type ChatLaunchRequest } from './chat/chatBridge';
import { ChatSendReceiptStore } from './chat/ChatSendReceiptStore';
import { ChatCancelReceiptStore } from './chat/ChatCancelReceiptStore';
import { ChatQueueStore } from './chat/ChatQueue';
import { createChatBridge, type NativeChatBridge } from './chat/nativeChatBridge';
import {captureCodexRelayResume, codexRelayResumeCommand} from './web/codexRelayResume';
import { customResumeOffer, forgetCustomAgentOnRegistryStart, type CustomResumeOffer } from './customAgentResume';
import { persistCodexThreadOwner, invalidateCodexThreadOwner, trackCodexPaneOwnerCleanup } from './web/codexThreadOwner';
import { codexCdOperand, recoverCodexPane, withCodexRemote } from './web/recoverCodexPane';
import { CodexRelayUnavailableError } from './web/codexTuiRelay';
import { paneCodexSettings } from './web/paneCodexSettings';
import { createPaneJob } from './paneJob';
import { createNativePaneStop } from './nativePaneStop';
import { keptShellPids, leavePanes, paneHolding, parseNextDaemon, standByForCrash, takePanes, type NextDaemon, type PanesToTake } from './paneHandover';
import { adoptTerminalPty } from '../shared/terminalPty';
import { loadNativeTerminalCore } from '../shared/nativeTerminalCore';
import { CodexPaneRelays, paneCodexHome } from './web/codexPaneRelays';
import { createCodexAccountStatusReader } from './web/codexAccountStatus';
import { buildAgentLaunch, installedAgentLaunchOptions, webPaneSpawn } from './web/agentLaunch';
import { agentExecEnv } from '../shared/execEnv';
import { workspaceAccountEnv } from './phone/workspaceAccountEnv';
import { applyPaneAccount, assertPaneAccountUsable } from './phone/paneAccount';
import type { PaneAccountVendor, StoredHandoffFrom } from '../shared/phonePaneAccount';
import { DesktopPhoneBridge, keepAwakeRpc } from './phone/DesktopPhoneBridge';
import { BrowserHelpTable } from './phone/BrowserHelpTable';
import { BROWSER_HELP_SET_METHOD, PHONE_BROWSER_HELP_DECIDE_COMMAND, type BrowserHelpTableRow } from '../shared/phoneBrowserHelp';
import { RunHistoryStore } from './history/RunHistoryStore';
import { AutomationEngine } from './automation/AutomationEngine';
import { assertExternalSessionId, registerAutomationRpc } from './automation/rpc';
import { isTransientTurnFailure, shouldPushTurnFailure } from './automation/transientFailure';
import { killProcessTree } from './automation/treeKill';
import { captureProcessTree, recordedRootMatcher, recordedStartOf, treeKillRefusal, type CapturedTree } from './automation/verifiedTreeKill';
import { kernelStartOf } from '../shared/processStartTime';
import { pendingRemovalRefusalAt } from '../main/worktask/pendingWorktreeRemovals';
import { recordedRunPtyIds } from './automation/store';
import { AUTOMATION_EVENT } from '../shared/automation';
import { InputReceiptStore } from './web/InputReceiptStore';
import { parseTrustedProxyConfig } from './web/trustedProxy';
import { PhoneWorktreeService } from './web/phoneWorktree';
import { ProjectConfigStore } from '../main/project/ProjectConfigStore';
import { phonePrepSummary, prepareNewWorktree } from '../main/worktask/workspacePrep';
import { PhoneGitWriteGate } from './web/phoneGitWriteGate';
import { startPushRecovery } from './web/phoneGitPush';
import { AnswerReceiptStore } from './approvals/AnswerReceiptStore';
import { MoaWakeService } from './phone/MoaWakeService';
import { isMoaWakeFailure } from '../shared/moaWake';
import { MOA_PROMPTS_FILE, parseNotedPrompts, type NotedPrompt } from '../shared/moaTranscriptRows';
import { coercePhoneDecisions } from './approvals/decisionConfig';
import { createOpenCodeDecisions } from './approvals/openCodeDecisions';
import { isNativeDecision } from './approvals/types';
import { SCROLLBACK_ROWS, joinWrappedRows, SearchAdmission, SearchSlots } from './web/hostSearch';
import { resolveTurnSource } from './web/hostSearchSources';
import { createHistoryRefCodec, createHistorySearch } from './history/historySearch';
import { DestroyedSessions, transcriptEnv } from './history/destroyedSessions';
import { closePaneWithStop, createDestroyGate, createPaneCloseStopper, paneCloseParams } from './paneCloseStop';
import { DAEMON_HISTORY_SEARCH } from '../shared/historySearch';
import { recoveryCwd, isWslShell, isWslCwdMissingError, type WslTarget } from '../shared/wsl';
import { isUncOrDevicePath } from '../shared/cwdShape';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  loadConfig,
  saveConfig,
  saveConfigOrThrow,
  getWmuxDir,
  readNotifySinks,
  readPushPresenceSuppression,
  readLeaseLimits,
  DAEMON_SUPERVISED_ENV,
} from './config';
import { tightenWmuxDirMode } from './wmuxDirMode';
import { createDaemonLogWriter } from './logWriter';
import { DaemonSessionManager, type ManagedSession } from './DaemonSessionManager';
import { PaneSupervisor } from './PaneSupervisor';
import { DaemonPipeServer } from './DaemonPipeServer';
import { APP_ATTACHED_FILE, applyAppHostAtBoot, registerClientIdentify, takeAppSpawnedMarker } from './appHostMarker';
import { SessionPipe, SESSION_PIPE_RESYNC_ASK_LOG_EVERY } from './SessionPipe';
import { WebTerminalServer } from './web/WebTerminalServer';
import { SessionAuthorizationExpiredError } from './web/WebTerminalServer';
import type { WebTerminalInfo, WebSessionLifecycle } from './web/WebTerminalServer';
import {
  loadWebStateWithDiagnostics,
  saveWebState,
  clearWebState,
  getWebStatePath,
  coerceWebTlsConfig,
} from './web/webStateStore';
import { stopWebServerDurably } from './web/webStop';
import { decideWebStartPolicy, plaintextNetworkInputRefusal, resolveWebAllowPlaintextInput, resolveWebGitWriteLogin, resolveWebInlineImages, resolveWebStartGrants } from './web/webStartPolicy';
import { loadWebPrefs, saveWebPrefs } from './web/webPrefsStore';
import { scheduleTokenFileReHarden } from '../shared/security';
import { applyTaskQueryView } from '../shared/a2aTaskQueryView';
import { normalizeLivePaneIds } from '../shared/a2aOrphanedTask';
import { WEB_DEFAULT_PORT, webHostIsLoopback, type WebTlsConfig } from '../shared/web';
import { warmRustSnapshot } from './RustSnapshot';
import { generateSnapshotUnqueued, enqueueSnapshotJob, generateTextSnapshot, generateTextSnapshotUnqueued, runSmallSnapshotJob, capTextRowsToFrameBudget, MAX_SCROLLBACK } from './HeadlessSnapshot';
import { queuedComposerRows, queuedScreenTail, queuedScreenText, queuedTextSnapshot, queuedTextTail } from './queuedSessionText';
import { usageLimitMenuOnScreen, usageLimitWaitOnScreen } from './usageLimit/limitMenu';
import { FolderTrustRefusedError, folderTrustRefusal, folderTrustState, readFolderTrust, registerFolderTrustRpc, renderSeenPaneScreen, setFolderTrustTimingLog } from './folderTrustState';
import { FOLDER_TRUST_DELIVERY_BUDGET_MS } from '../shared/folderTrustWording';
import { HOST_WINDOW_RPC, createHostWindowRpc } from './hostWindowRpc';
import { isTerminalCoreMissing, TERMINAL_CORE_MISSING, type TerminalPty } from '../shared/terminalPty';
import { serializeSession } from './sessionSerialize';
import { AwaitingScreenVerifier, AWAITING_NARROW_DIALOG_COLS, questionInFlight, renderPaneScreen, renderPaneTail } from './AwaitingScreenVerifier';
import { screenBlocksChatSend, screenShowsAgentDialog, screenShowsActiveDialog, screenShowsPermissionDialog, screenShowsRunningTurn, titleShowsRunningTurn } from './transcript/chatScreenGate';
import { claudeComposerEmpty, claudeComposerUnseen, claudeComposerVisible } from './transcript/deliverChatPrompt';
import { CHATV2_LAUNCH_ALLOWED_RPC } from '../shared/chatv2/ipc';
import { CHATV2_PANE_STATES_RPC } from '../shared/chatv2/paneState';
import { isPaneMoving } from './chat/v2/paneClaims';
import { ApprovalPushRouter } from './push/approvalPushRouter';
import { BotApprovalPushRouter } from './push/botApprovalPush';
import { BotPromptPushRouter } from './push/botPromptPush';
import { BROWSER_HELP_PUSH_CAPABILITY, BrowserHelpPushRouter, browserHelpPushAudience, type BrowserHelpResolution } from './push/browserHelpPush';
import type { PushTableRouterDeps } from './push/pushTableRouter';
import { parseBotApprovalPushRows, type BotApprovalPushRow } from '../shared/botApprovalPush';
import { parseBotPromptPushRows, type BotPromptPushRow } from '../shared/botPromptPush';
import { readPendingToolUse } from './transcript/pendingToolUse';
import { AgentToolUsesReader } from './transcript/agentToolUses';
import { processStartedAt } from './transcript/agentProcessStart';
import { lookTall, paneIsCalm, TALL_ROWS } from './tallLook';
import { STALL_AGENT, StallWatch, lastHumanPrompt, readTranscriptTail, spinnerTokenCount, stopAndPrefill } from './transcript/stallWatch';
import { isClaudeFamilyAgent } from './approvals/terminalPrompt';
import { StateWriter, scrubPersistedCredentials, detachedExpired } from './StateWriter';
import { sanitizeCredentialEnv, stripCredentialValues } from '../shared/envFilter';
import { LanLinkInbox } from './lanlink/inbox';
import { LanLinkController } from './lanlink/controller';
import { LanLinkServer } from './lanlink/server';
import { QUERY_TIMEOUT_MS } from './lanlink/netCategory';
import { PeerStore } from './lanlink/peers';
import { coerceLanLinkPatch } from '../shared/lanlink';
import { A2aRemoteController, a2aRemoteBindHost } from './a2aRemote/controller';
import { A2aServer, rankedExternalIpv4s } from './a2aRemote/server';
import { registerNetRpc } from './net/rpc';
import { FirewallRecordStore } from './net/firewallRecord';
import type { ProbeTarget } from './net/inboundProbe';
import { isLoopbackHost } from './net/inboundSeen';
import { FIREWALL_GROUP, currentRuleUser } from '../shared/netFirewallScripts';
import { isIpv4, type FirewallListener } from '../shared/netFirewall';
import { forgetHostCascade, registerA2aRemoteRpc } from './a2aRemote/rpc';
import type { DiscoverClient } from './a2aRemote/discoverClient';
import { PeerStore as A2aPeerStore } from './a2aRemote/peerStore';
import { RemoteHostStore } from './a2aRemote/remoteHostStore';
import { LinkStore } from './a2aRemote/linkStore';
import { ExposureStore } from './a2aRemote/exposureStore';
import { ExposedPaneCache } from './a2aRemote/exposedPanes';
import { createA2aRoutes } from './a2aRemote/routes';
import { registerA2aLinkRpc } from './a2aRemote/linkRpc';
import { A2aOffers } from './a2aRemote/offers';
import { OfferStore } from './a2aRemote/offerStore';
import { A2aRemoteDelivery, shareOfferFeatures } from './a2aRemote/delivery';
import { A2aSpawnReceiver, registerSpawnRpc } from './a2aRemote/spawnReceiver';
import { SpawnRootKeys } from './a2aRemote/spawnRootHash';
import { SpawnPolicyStore } from './a2aRemote/spawnPolicyStore';
import { SpawnRequestStore } from './a2aRemote/spawnRequestStore';
import { SpawnLinkStore } from './a2aRemote/spawnLinkStore';
import { A2aSpawnStarter, registerSpawnStartRpc } from './a2aRemote/spawnStarter';
import { A2aSpawnRequester, registerSpawnAskRpc } from './a2aRemote/spawnRequester';
import { SpawnOutgoingStore } from './a2aRemote/spawnOutgoingStore';
import { A2aContinueReceiver, paneHoldsSession } from './a2aRemote/continueReceiver';
import { ContinueBundle } from './a2aRemote/continueBundle';
import { BundleIntake } from './a2aRemote/bundleIntake';
import { bundleBytesMax } from '../shared/a2aBundle';
import { BundleAsker, registerBundleAskRpc } from './a2aRemote/bundleAsker';
import { BundleBox } from './a2aRemote/bundleBox';
import { BundleOutbox } from './a2aRemote/bundleOutbox';
import { ContinuePolicyStore } from './a2aRemote/continuePolicyStore';
import { ContinueRequestStore } from './a2aRemote/continueRequestStore';
import { ContinuePlacer } from './a2aRemote/continuePlacer';
import { registerContinueRpc } from './a2aRemote/continueRpc';
import { rootIsRepoTop, rootOriginKey } from './a2aRemote/continueRootGit';
import { createSpawnWorktree, gitRunner, removeSpawnWorktree } from '../main/a2aRemote/spawnWorktree';
import { HeadlessMode, headlessReleases } from './a2aRemote/headlessMode';
import { HeadlessStartStore } from './a2aRemote/headlessStartStore';
import { A2aHeadlessStarter, HEADLESS_PROGRESS_GIT_TIMEOUT_MS, worktreeProgress, worktreeUnchanged, type HeadlessSessionPort } from './a2aRemote/headlessStarter';
import { HeadlessPruneScheduler, mergedChecks } from './a2aRemote/headlessPruneScheduler';
import { pruneHeadless } from '../cli/commands/headlessPrune';
import { createHeadlessSessions } from './a2aRemote/headlessSessions';
import { endHeadlessOnStop, HeadlessDelivery, type HeadlessDeliveryDeps } from './a2aRemote/headlessDelivery';
import { LinkedTaskTurns } from './a2aRemote/linkedTaskTurns';
import { ApprovalSwitchStore, pairingOf as approvalPairingOf, setApprovals } from './a2aRemote/approvalSwitchStore';
import { noteRemoteApproval } from './a2aRemote/approvalNotice';
import { openApprovalReceipts, RemoteApprovals } from './a2aRemote/remoteApproval';
import { HeadlessStatusReporter } from './a2aRemote/headlessStatus';
import { answerPicker, screenPicker } from './a2aRemote/headlessAnswer';
import { AnswersStore } from './a2aRemote/answersStore';
import { StatusLabelsStore } from './a2aRemote/statusLabelsStore';
import { QUESTION_RECORD_KIND, screenQuestionOf } from './approvals/screenQuestion';
import { A2A_REMOTE_RPC, type A2aRemoteTaskState } from '../shared/a2aRemoteDelivery';
import { linkAlias } from './a2aRemote/outbound';
import { A2A_SPAWN_EVENT, type A2aSpawnEvent } from '../shared/a2aSpawn';
import { A2A_CONTINUE_EVENT, isContinueAgent, type A2aContinueEvent } from '../shared/a2aContinue';
import { A2A_ANSWER_RPC, A2A_APPROVALS_RPC, A2A_FEATURE_ANSWER, A2A_FEATURE_APPROVAL, isA2aAnswersSetting, A2A_FEATURE_BUNDLE, A2A_FEATURE_BUNDLE_IMPORTED, A2A_FEATURE_HELD_NOTICE, A2A_FEATURE_IMAGES, A2A_FEATURE_LINK_OFFER, A2A_FEATURE_SPAWN, A2A_FEATURE_SPAWN_BASE, A2A_FEATURE_SPAWN_ROOT_HASH, A2A_FEATURE_SPAWN_SIGNED_OUT, A2A_FEATURE_STATUS, A2A_FEATURE_STREAM_PING, A2A_STATUS_LABELS_RPC, isA2aStatusLabels, isHostId, isRemoteTaskId, isTailnetIpv4 } from '../shared/a2aRemote';
import type { A2aRemoteLinkEvent } from '../shared/rpc';
import { ChannelService, ChannelStateWriter, ChannelWakeWorker, wakeAgentSlug, wrapChannelMessageEnvelope, wrapChannelCatalogEnvelope, stampChannelCaller, type CallerFieldSpec, type ChannelServiceEventLog } from './channels';
import { AppendOnlyLog } from './eventlog/AppendOnlyLog';
import { SnapshotStore, SNAPSHOT_DIRNAME } from './eventlog/SnapshotStore';
import { manifestFileExists, pingFormatVersionField } from './eventlog/EventLogManifest';
import { runMigration, evaluateWatermark, performReseed, stampWatermark } from './eventlog/migrateToEventLog';
import { PrincipalService, PrincipalStateWriter, resolvePanePin } from './principals';
import { isPrincipalUpsertInput } from '../shared/principals';
import { DEFAULT_COMPANY_ID, CHANNELS_EPOCH } from '../shared/channels';
import { DAEMON_PROTOCOL, takeOwnRuntimeFlag } from '../shared/daemon/daemonCompat';
// envelope PR4 (§5 D11): A2A 태스크 정본을 렌더러 인메모리에서 데몬 이벤트 로그로.
// (로그·machineId는 채널 부트 게이트 산출물 공유 — 별도 개방 금지.)
import { A2aTaskService, statusMessageFromWire } from './a2a/A2aTaskService';
import { A2A_TASK_RETENTION_FILE, A2A_TASK_RETENTION_SWEEP_MS, parseRetentionFile, retentionMs } from '../shared/a2aTaskCleanup';
import { parsePublicCreateTask } from './a2a/publicCreateParams';
import { registerCompanyHoldRpc } from './a2a/companyHoldRpc';
import { registerHeldDeliveryRpc } from './a2a/heldDeliveryRpc';
import { HELD_NAME_MAX } from '../shared/heldDelivery';
import { HeldDeliveryStore, type HeldAgentStamp, type HeldSessionStart, type HeldTaskPins } from './a2a/heldDeliveryStore';
import { DaemonSupervisorGrant, registerSupervisorGrantRpc } from './a2a/supervisorGrant';
import { isSupervisorCall, supervisorCancel, supervisorQuery } from './a2a/supervisorTaskRpc';
import { WorkTaskService } from './worktask/WorkTaskService';
import { listMissionsBatch } from './worktask/missionListBatch';
import { viewerVisibilityUpdates } from '../shared/viewerVisibilityBatch';
import { isTaskState, TERMINAL_STATES, type AgentStatus, type Message, type Task } from '../shared/types';
import { ProcessMonitor } from './ProcessMonitor';
import { processHoldsForeground } from './agentForeground';
import { PASTE_ID_MAX, SHOWN_TEXT_MAX, shownOf, type DeliveryCheck, type DeliveryPresence, type ShownPaste } from '../shared/deliveryPresence';
import { deliveryPresence, holdsInputMidTurn, promptGrant, type DeliveryPresenceDeps, type PromptAuthor } from './deliveryPresence';
import { deliveryFrameOf } from './deliveryComposer';
import { noteScreenRepairNudge, onUnseenScreenCheckpoint, pauseScreenCheckpoints, releaseScreenRepairLineage, takeScreenCheckpoint } from './screenCheckpoint';
import { startLoopSaturationMonitor } from './loopSaturation';
import { followScreenRules } from '../shared/screenRules/signedUpdate';
import { repairUnseenScreen } from './screenCheckpointRepair';
import { AgentProcessTracker, agentProcessExitEvent, type LiveCheck } from './AgentProcessTracker';
import { CustomAgentNames } from './customAgentNames';
import { conversationFolder, liveRecoveryHint, markCwdMissing, namedAgentAlive, recordedTurnStillOpen, recordWasMidTurn, screenShowsLiveAgent, sightedRecoveredAgent } from './recoveryHint';
import { GoneFolders } from './goneFolders';
import { checkWslAgentRunning, reportedAgentForPane, stopWslAgent, windowsPidAlive, WslPidWatcher } from './wslAgentProcess';
import { GateFlagFile } from './gateFlagFile';
import { shouldArmGate } from './approvals/gateArming';
import { ensureWslAccountScript, WSL_GATE_FLAG_FILE } from '../shared/wslIntegration';
import { accountFolderShares, wslAccountHomeKey } from '../shared/wslAccountHome';
import { runWslAccountCopy } from './wslAccountCopy';
import { CommandStartAgentProbe } from './commandStartAgentProbe';
import { resolveCanonicalAgentIdentity, detectorSuppressedBy, reportedAgentName, provesLiveAgent, type CanonicalAgentIdentity, recordPaneIdentity } from './canonicalAgent';
import { inspectLaunchPresence } from './launchPresence';
import { promptLineState } from '../shared/promptLineState';
import { parseWriteExpectation, writeIfUnchanged } from './writeIfUnchanged';
import { Watchdog } from './Watchdog';
import { heldForCredentials, recoversInBackground, selectRecoverableSessions, startLeftoverShellReaps } from './recoverySelector';
import { readUserShellHolds, USER_SHELL_HOLDS_FILE } from '../shared/userShellHolds';
import { createHeldStartFallback, HELD_START_FALLBACK_MS, promoteNeedsFirstParty, type HeldStartFallback } from './heldUserShellStart';
import { isShutdownKillExit, SHUTDOWN_KILL_RECLASSIFY_MS } from './shutdownKill';
import {
  classifyReapIdentity,
  comparableBootId,
  getProcessStartTime,
  getWin32BootId,
  getWin32BootIdSync,
  isPidAlive,
  isSameBootProven,
  leftoverReapEligible,
  mayReap,
  parseDarwinBootId,
  readPosixStartTime,
  readWin32ReapIdentity,
  setNativeProcessReadWarn,
  shouldReconcileTombstone,
} from './phantomExit';
import { createSnapshotRunner } from './snapshotRunner';
import { createBufferHibernation } from './BufferHibernation';
import { RingBuffer } from './RingBuffer';
import { readBufferDump, removeBufferDump } from './bufferDumpFile';
import { GitContextWatcher, type Probe, type ProbeAnswer } from '../main/pty/gitContextWatch';
import { CommitOriginCapture } from './commitOrigin/CommitOriginCapture';
import { CommitOriginStore } from './commitOrigin/CommitOriginStore';
import { SHA_RE } from '../shared/commitOrigin';
import { PortWatcher } from '../main/pty/portWatch';
import { fakeReadingPath, isSystemDaemonHog } from '../main/health/machineHealth';
import { loadMachineHealthAutoPause } from '../main/health/spawnGate';
import { formatMemoryBytes } from '../shared/machineHealth';
import { AUTO_PAUSE_MIN_BYTES, INITIAL_AUTO_PAUSE_STATE, confirmCandidate, evaluateAutoPause, markPaused } from './health/autoPausePolicy';
import { memoryPressureLevel } from '../shared/daemon/daemonProgress';
import { compareWithMachine, fakePressure, PaneTreeHealth, paneTreeHealthSupported, procUid, readTreeTable } from './health/paneTreeHealth';
import { fileStore as pausedTreeFileStore, PaneTreePauses, type PaneTreeActionResult } from './health/paneTreePauses';
import { processState } from './health/processState';
import { PANE_TREE_RPC, type PaneTreePausedEvent, type PaneTreeUsageSnapshot } from '../shared/paneTreeUsage';
import type { PaneTree } from './health/paneTreeUsage';
import { initDaemonLogSink, isBrokenPipeError, stderrFlagForNextDaemon, stdioErrorsConsumed } from './util/logSink';
import { installExitEvidence, noteExitReason } from './exitEvidence';
import { startHangWatchdog } from './hangWatchdog';
import { newerTimestamp } from './util/idleAnchor';
import type { DaemonSession, DaemonState, SavedUsageLimit, WslReportedAgent } from './types';
import { retireAdopted, withDiskOnlySessions } from './diskOnlySessions';
import { applyLayoutHold, storeCapSkipped, releaseCoreHold, stampHeld } from './heldSessions';
import { suspendedListEntry } from './suspendedListEntry';
import { createPromoteOnce, type PromoteResult } from './promoteOnce';
import type { DaemonEvent, DaemonCreateSessionParams, DaemonDestroySessionParams, DaemonDestroySessionTree, DaemonSessionIdParams, DaemonResizeParams, DaemonSetResumeBindingParams } from '../shared/rpc';
import { isWslDistroSpawnArgs } from '../shared/wslDistro';
import { gitDirMapperFor, gitWatchCwdFor } from './gitWatchCwd';
import { randomBytes, randomUUID } from 'node:crypto';
import { monitorEventLoopDelay, performance as nodePerformance } from 'node:perf_hooks';
import { DAEMON_EXIT_ALREADY_RUNNING, ENV_KEYS, dataSuffix, getWmuxHomeDir, isBrainPty } from '../shared/constants';
import { toResumeCommand, resumeGrammarFor, resumeOfferForRecovered, mergeResumeBinding, isProvisionalCapture, hasAuthoritativeTranscript, transcriptRelocated, normalizeResumeCwd, isUsableResumeBinding, isPlausibleResumeSessionId } from '../shared/agentResume';
import type { ResumeBinding } from '../shared/agentResume';
import { alignResumeCwd } from './alignResumeCwd';
import { agentDisplayToSlug, agentRow, AGENT_SLUG_SET, isAgentSlug } from '../shared/agentIdentity';
import { DETECT_EXPLAIN_CAPACITY, DETECT_EXPLAIN_RPC, type DetectExplainResponse } from '../shared/detectExplain';
import { DAEMON_AGENT_REPORT_METHOD, SelfReportGate } from '../shared/agentSelfReport';
import type { AgentEventStatus } from '../main/pty/AgentDetector';
import { DIALOG_RECHECK_MS, HookIngest, identifiedAgentPid, shellAtPrompt, type HookArbitration } from './hooks/HookIngest';
import { ExternalSessionRegistry } from './externalSessions/ExternalSessionRegistry';
import { EXTERNAL_SESSIONS_CHANGED_EVENT, EXTERNAL_SESSIONS_RPC } from '../shared/externalSessions';
import { DetectionAgreementLog } from './diagnostics/detectionAgreementLog';
import { deriveAgentLiveness } from './hooks/agentLiveness';
import { classifyClaudeStopFailure, classifyCodexTurnCompleted, type TurnFailure } from '../shared/phoneTurnFailure';
import { authConfigDir, isAuthLostAgent, authLostKey, continuesAfterSignIn, parseAuthAccount, parseContinueAfterSignIn, type AgentAuthLost, type AuthLostAgent, type AuthLostOrigin } from '../shared/agentAuthLost';
import { AgentLoginGate } from './agentLoginGate';
import { SignedOutPanes } from './signedOutPanes';
import { AuthResumeRegistry } from './authResume/AuthResumeRegistry';
import { refuseSignedOutAgent, SESSION_LOGIN_WAIT_MS } from './web/agentSignedOut';
import { AgentSetupDetector } from '../main/firstRun/AgentSetupDetector';
import { serveTurnFailure } from './turnFailure/serveTurnFailure';
import { buildTurnFailedPushPayload, turnFailedPushCollapseId } from './push/turnFailedPushPayload';
import { sendUnusedWarning } from './push/unusedPushWarning';
import { agentSlugToDisplay, isAgentSignal, isFreshSessionSource, isModelAnswerSignal, type AgentSignal } from '../shared/hooks/signal-types';
import { checkNativeTranscriptPath } from './transcript/providers';
import { keepOwnWslTranscriptPath, proveWslTranscriptPath, wslTranscriptSharePath } from './hooks/transcriptPathGuard';
import { TranscriptProjector } from './transcript/TranscriptProjector';
import { statTranscript } from './transcript/readTail';
import { TranscriptActivityWatcher } from './transcript/TranscriptActivityWatcher';
import { WorkerStepReader } from './transcript/workerSteps';
import { ToolRefusalTracker } from './transcript/toolRefusals';
import { ShellPromptWatcher } from './shellPrompt/ShellPromptWatcher';
import { foregroundTtyWait } from './shellPrompt/foregroundTtyWait';
import { lastLineOfOutput } from './shellPrompt/shellPromptShape';
import { ApiErrorTurnEnds, stopFailureSignal } from './transcript/apiErrorTurnEnd';
import { TeammateWakes, turnEndAt } from './transcript/teammateWake';
import { TranscriptDiscovery, DISCOVERABLE_AGENT } from './transcript/TranscriptDiscovery';
import { admitCodexCapture, gateCodexStop } from './transcript/codexCapture';
import { TURN_TEXT_READERS, turnIdOf } from './transcript/codexTurnText';
import { CodexCwdBinder, codexLiveFor, describeCodexPane, readProcessStartMs, type CodexPaneFacts } from './transcript/codexRolloutByCwd';
import { claudeLaunchedInBypass, commandLineBinding, paneRunsBypassClaude, settleStoppedBinding, withCaptureTsNotAhead, type AgentLaunchFact } from './transcript/agentCommandLineBinding';
import { PushRelayState } from './push/PushRelayState';
import { PushSender } from './push/PushSender';
import { RelayTransport } from './push/RelayTransport';
import { RelaySettings } from './push/RelaySettings';
import { registerPushRelayRpc } from './push/pushRelayRpc';
import { LiveActivityPusher, type LiveActivityCounts } from './push/LiveActivityPusher';
import {
  approvalPushCollapseId,
  buildApprovalPushPayload,
  buildApprovalRetractionPayload,
} from './push/approvalPushPayload';
import { WebhookSink } from './push/WebhookSink';
import { buildApprovalNotifyPayload, buildAttentionNotifyPayload } from './push/notifyPayload';
import {
  DeferredPushQueue,
  DesktopPresenceTracker,
  createPresenceRpcHandler,
  isDesktopPresent,
  shouldSuppressPush,
  type PushPresenceSuppressionConfig,
} from './push/presence';
import { ApprovalRegistry, type PromptScreenMark } from './approvals/ApprovalRegistry';
import { MoaPaneRpc, resolveMoaPane } from './web/moaPane';
import { MoaPromptSync } from './web/moaPrompt';
import { parsePlanAnswerRequest, planDetailOnly } from './approvals/resolveRequest';
import { GateBroker } from './approvals/GateBroker';
import type { DeskAnswer, DeskAnswerKey } from './approvals/deskAnswer';
import { coerceGate } from './approvals/gateConfig';
import { DeviceStore, type DeviceBatchRevocationCause } from './web/DeviceStore';
import { GuestBotStore, GuestStoreError } from './web/GuestBotStore';
import { GUEST_BOT_RPC } from '../shared/guestBots';
import { revokeDeviceAndDisconnect } from './web/deviceRevoke';
import { withActivity, withViewingSessions } from './web/deviceActivity';
import { buildWebPaneEnv } from './web/webPaneEnv';
import { readClaudeFileSend } from './claudeFileSendSetting';
import { readNewPackageNote } from './newPackageNoteSetting';
import { newPackagesForCommand } from './approvals/installPackageLookup';
import { makeChannelPhoneApi, type ChannelPhoneApi } from './web/channelsApi';
import type { ApprovalDecision, DecisionFormKind, NativeDecisionOutcome, NativeDecisionRef, NativeDecisionReply } from './approvals/types';
import type { AgentSlug } from '../shared/events';
import { LANLINK_SENTINEL_SESSION_ID } from '../shared/lanlink';
import { classifyTasklistOutput, classifyKillOutcome, lockOwnerIsReclaimable, type ProcessLiveness } from '../shared/processLiveness';
import { handleLiveness } from '../shared/processHandleLiveness';
import { deliverScheduledPrompt, deliveryInputFence, type ScheduledPromptDeliveryDeps, type ScreenBlock } from './sessionPromptDelivery';
import { deliverCallerNudge } from './callerNudgeDelivery';
import { LeaseService, leaseClosedSince, leaseTurnClosed, type LeaseNudgeOutcome } from './leases/LeaseService';
import { LEASE_RPC, buildLeasePausedNudge, isLeaseNudge } from '../shared/leases';
import { draftScreenCheck, type DraftCheck } from './draftScreen';
import { paneTurnClosed, stopAgentTree } from './agentStop';
import { continueOnAccount, paneShellDeps, wslAccountEnv } from './continueOnAccount';
import { wslAuthEvidencePlace } from './wslAuthEvidence';
import { paneFree } from './paneFree';
import { createOrphanSweep } from './winProcessSweep';
import { classifyShell } from './shell-integration';
import { loadUsageReserveHolds, takeUsageReserveHolds, usageReserveHoldAt } from './usageReserveHolds';
import { UsageLimitRegistry } from './usageLimit/UsageLimitRegistry';
import type { SessionPromptScheduleResult } from '../shared/sessionPromptSchedule';
import { claudeUsageLimitFromStopFailure, USAGE_LIMIT_CONTINUE_PROMPT, type PaneUsageLimitPatch, type ScreenUsageLimitProvider } from '../shared/usageLimit';
import type { ProviderWait } from '../shared/providerWait';
import { chatAgentStatus, confirmedStopAt, transcriptTurnEnd, transcriptTurnState } from './transcript/chatAgentStatus';
import { chatDriverAgentState } from './chat/v2/agentState';
import { DaemonPTYBridge } from './DaemonPTYBridge';
import { shellChildAgent } from './shellChildAgent';
import { createCodexSharedRuntime, runCodexDaemon } from './transcript/codexSharedRuntime';
import { validChatAttachments } from '../shared/transcript/chatAttachments';
import { agentStatesFor } from '../shared/agentStateBatch';
import { parseCompanySeat } from '../shared/company';
import { ChatSessionService } from './chat/ChatSessionService';
import { createChatV2Host } from './chat/v2/host';
import { registerChatV2Rpc } from './chat/v2/rpc';
import type { ChatV2Host } from './chat/v2/types';
import { CHATV2_DISPOSE_TIMEOUT_MS } from '../shared/chatv2/limits';
import { chatProviders } from './chat/providers';
import { AcpPaneStatus } from './chat/acpPaneStatus';
import { record as chatRecord } from './chat/adapter';
import type { ChatInteractionAnswer } from '../shared/transcript/chatSession';
import { selfCheckPeerPid } from '../shared/peerPid';
import { PANE_INPUT_HIGH_WATER, PANE_LOCK_DAEMON_WAIT_MS, PANE_LOCK_MAX_WAIT_MS, PaneDeliveryLocks, admitPaneInput, writeUnderLock } from './paneDeliveryLock';
import { UnsentPasteHolds, deliverUnderHold } from './unsentPasteHold';
import { UnsentBoxWatch } from './unsentBoxWatch';
import { paneFenceOnInRecord } from './web/paneFenceRecord';
import { socketSendBufferDiagnostics } from './socketSendBuffer';
import { bindViewerHold } from './viewerHold';

// A delivery asks whether the agent the tracker attributes still runs there,
// not where its binary lives: the image rule (isAgentImage) would refuse a live
// agent installed under another HOME or in a layout it does not know.
const BY_ATTRIBUTION: LiveCheck = { byImage: false };

// wmux web — read-only-by-default browser terminal. Instantiated lazily in
// registerRpcHandlers; nothing listens until a `daemon.web.start` RPC arrives
// OR restoreWebServer() replays an operator's earlier "yes, serve this" (#596).
// Module-scoped so the shutdown() path can tear it down too.
let webTerminalServer: WebTerminalServer | null = null;

// M1 — hook ingest. Owns the ONE HookSignalRouter ledger in this process, so
// both the hook RPC (registerRpcHandlers) and the detector broadcast site
// (wireEvents) arbitrate against the same dedup state. Module-scoped because
// those two live in separate functions; registerRpcHandlers runs first and
// constructs it.
let desktopPhoneBridge: DesktopPhoneBridge | null = null;
let runHistory: RunHistoryStore | null = null;
let inputReceipts: InputReceiptStore | null = null;
function getInputReceipts(): InputReceiptStore {
  return inputReceipts ??= new InputReceiptStore(getWmuxDir());
}
let phoneWorktrees: PhoneWorktreeService | null = null;
// Phone worktree creation (contract item 5). Its receipt store loads here, once;
// an unreadable store leaves the service unavailable (fail closed).
function getPhoneWorktrees(sessionManager: DaemonSessionManager): PhoneWorktreeService {
  return phoneWorktrees ??= new PhoneWorktreeService({
    wmuxDir: getWmuxDir(),
    liveCwds: () => sessionManager.listSessions().flatMap((s) => [s.cwd, s.spawnCwd].filter((c): c is string => typeof c === 'string' && c.length > 0)),
    audit: (deviceId, reason) => getDeviceStore().recordGitWorktree(deviceId, reason),
    log: (level, msg) => log(level, msg),
    // A person asked for this worktree from the phone: it is prepared like one
    // opened on the desktop. A fresh store per job, so trust the desktop has
    // just granted (or revoked) is read from disk, not from a stale cache.
    prepare: async (sourceCwd, worktreeDir) => {
      const store = new ProjectConfigStore();
      const result = await prepareNewWorktree({ sourceCwd, worktreePath: worktreeDir, origin: 'human' }, { getState: (cwd) => store.getState(cwd) });
      return phonePrepSummary(result);
    },
  });
}
// Phone git write actions: one gate for the daemon's lifetime, shared by every
// web server it starts, so receipts and confirm tokens outlive a web restart.
let phoneGitWriteGate: PhoneGitWriteGate | null = null;
let stopPushRecovery: (() => void) | null = null;
function getPhoneGitWriteGate(): PhoneGitWriteGate {
  if (phoneGitWriteGate) return phoneGitWriteGate;
  const gate = phoneGitWriteGate = new PhoneGitWriteGate({ wmuxDir: getWmuxDir() });
  // Settles the push receipts a previous daemon left `uncertain`; never pushes again.
  if (gate.available) stopPushRecovery = startPushRecovery(gate.receipts, { identity: (login) => gate.identity(login) });
  return gate;
}
let answerReceipts: AnswerReceiptStore | null = null;
function getAnswerReceipts(): AnswerReceiptStore {
  return answerReceipts ??= new AnswerReceiptStore(getWmuxDir());
}
// The phone's first message to Moa when no Moa pane exists yet (`moa.wake`).
// Its own receipt file, so a wake id never meets an approval answer's.
let moaWakeReceipts: AnswerReceiptStore | null = null;
// Agent self-report (experimental, `daemon.agent.report`): its checks and
// counters, built with the process tracker in main(); daemon.ping reads the counters.
let selfReportGate: SelfReportGate | null = null;
let moaWake: MoaWakeService | null = null;
function getMoaWake(): MoaWakeService {
  return moaWake ??= new MoaWakeService({
    receipts: () => moaWakeReceipts ??= new AnswerReceiptStore(getWmuxDir(), Date.now, undefined, 'phone-moa-wake-receipts.json'),
    desktop: () => desktopPhoneBridge,
  });
}
/**
 * The `decision-v2` forms this daemon answers: the plan dialog and Claude's
 * AskUserQuestion (`questions`) while the `stepwise` channel is on,
 * agent-native permissions and questions (OpenCode) while the `native`
 * channel is.
 */
function phoneDecisionForms(): DecisionFormKind[] {
  const channels = coercePhoneDecisions(loadConfig().phoneDecisions);
  return [
    ...(channels.stepwise ? ['plan' as const] : []),
    ...(channels.native ? ['permission' as const] : []),
    ...(channels.native || channels.stepwise ? ['questions' as const] : []),
  ];
}
function getRunHistory(): RunHistoryStore {
  return runHistory ??= new RunHistoryStore(getWmuxDir());
}
// One count of running searches for the web route and the MCP history search.
const searchSlots = new SearchSlots();
// Panes closed while this daemon runs, for wmux_search_history (in memory only).
const destroyedSessions = new DestroyedSessions();
/** "Keep background processes when a pane closes": read from pane-close.json at start, then the app's pushes. */
const paneCloseStopper = createPaneCloseStopper({ log: (level, message) => log(level, message) });
/** #3768: on Windows the terminal core runs a pane's stop; it gets the same setting and the clean-exit disarm. */
const nativePaneStop = createNativePaneStop({ log: (level, message) => log(level, message) });
let destroyedTranscripts: TranscriptProjector | null = null;
// The transcript binding a pane closing over RPC had before its Codex relay
// was retired (the relay's selection is gone by the time the session is).
const closingBindings = new Map<string, ResumeBinding>();
let currentTranscriptBinding: ((id: string) => ResumeBinding | undefined) | null = null;
function recordHistory(work: (store: RunHistoryStore) => void): void {
  try { work(getRunHistory()); }
  catch (error) { log('warn', 'Phone run history could not be saved:', error); }
}
let hookIngest: HookIngest | null = null;
/** External sessions: hooks from agents outside wmux that reach no pane. Module-level like `hookIngest`. */
let externalSessions: ExternalSessionRegistry | null = null;
/**
 * Opt-in detector-vs-hook agreement log (`diagnostics.detectionAgreement`).
 * Module-level like `hookIngest`: its hook side lives in registerRpcHandlers
 * and its detector side in wireEvents. Null when off.
 */
let detectionAgreementLog: DetectionAgreementLog | null = null;
/** Panes held at a provider usage limit (shared/usageLimit). Built once delivery exists. */
let usageLimits: UsageLimitRegistry | null = null;
/** Holds of panes the last daemon left running, until the registry is built. */
const usageLimitsTakenOver = new Map<string, SavedUsageLimit>();
/** The panes the last daemon left running, with the agent of a WSL one, until the process tracker looked at them. */
const panesTakenOver = new Map<string, WslReportedAgent | undefined>();
/** The process tracker's WSL agents, for the session records. */
let wslAgentFor: ((sessionId: string) => WslReportedAgent | undefined) | null = null;
/** Codex panes waiting on their provider, by session (shared/providerWait). */
const providerWaits = new Map<string, ProviderWait & { since: number; updatedAt: number }>();
/** Waits seen before the pane's Codex process was verified, checked again until it is. */
const pendingProviderWaits = new Map<string, ProviderWait>();
let pendingProviderWaitTimer: ReturnType<typeof setInterval> | null = null;
/** Named resource leases held by panes (shared/leases). Built in registerRpcHandlers; main() feeds it the agent edges. */
let leaseService: LeaseService | null = null;
/** Set in main(): the paused pane trees (health/paneTreePauses.ts). */
let paneTreePausesRef: PaneTreePauses | null = null;
/** Whether the pane's process tree is paused: every writer leaves the pane alone. */
function treePaused(id: string): boolean {
  return paneTreePausesRef?.isPaused(id) === true;
}

/** What a pasted text looks like (shownOf), as an RPC's params carry it; absent fields were not sent or not valid. */
function shownFieldsOf(params: Record<string, unknown>): Partial<ShownPaste> {
  const count = (v: unknown): number | undefined => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : undefined);
  const shownProbe = typeof params['shownProbe'] === 'string' ? params['shownProbe'].slice(0, 64) : undefined;
  const shownLines = count(params['shownLines']);
  const shownChars = count(params['shownChars']);
  const shownText = typeof params['shownText'] === 'string' && params['shownText'].length <= SHOWN_TEXT_MAX ? params['shownText'] : undefined;
  return {
    ...(shownProbe ? { shownProbe } : {}), ...(shownLines !== undefined ? { shownLines } : {}),
    ...(shownChars !== undefined ? { shownChars } : {}), ...(shownText !== undefined ? { shownText } : {}),
  };
}

function shownPasteOf(params: Record<string, unknown>): ShownPaste | undefined {
  const { shownProbe, shownLines, shownChars, shownText } = shownFieldsOf(params);
  if (!shownProbe || shownLines === undefined || shownChars === undefined) return undefined;
  return { shownProbe, shownLines, shownChars, ...(shownText !== undefined ? { shownText } : {}) };
}
/** Main's id for the paste (UnsentPaste.pasteId); an older main sends none. */
function pasteIdOf(params: Record<string, unknown>): string | undefined {
  const id = params['pasteId'];
  return typeof id === 'string' && id && id.length <= PASTE_ID_MAX ? id : undefined;
}
/** Set where the leases are built: the lease names a pane holds, and the
 *  nudge that tells a resumed pane one of them lapsed while it was paused. */
let leasePauseHooks: { held: (ptyId: string) => string[]; tellLapsed: (ptyId: string, name: string) => void } | null = null;
/** A lapsed-lease note to a resumed pane that is not ready is asked again this often, this many times. */
const LAPSED_NUDGE_RETRY_MS = 30_000;
const LAPSED_NUDGE_ATTEMPTS = 20;
/** The usage reserve's holds pushed by main: account key → 5h reset (ms).
 *  Read from disk at start, so a restart before main reconnects keeps them. */
let usageReserveHolds = new Map<string, number>();
/** Scheduled runs. Built in registerRpcHandlers once the session RPCs exist. */
let automationEngine: AutomationEngine | null = null;
// Outbound webhook/ntfy notifications. Module-scoped for the same reason
// `webTerminalServer` is: the hook-event site that fires attention pings is
// registered before the boot path that constructs this, so both sides read the
// handle at fire time and a null is simply "not configured yet".
let webhookSink: WebhookSink | null = null;
let transcriptProjector: TranscriptProjector | null = null;
// Fleet's now-doing line for panes with no per-tool hook (setup-hooks installs,
// Codex): tails the agent's own transcript. Guarded like the projector.
let transcriptActivity: TranscriptActivityWatcher | null = null;
/** The last refused tool call per pane, read from its Claude transcript. Set where the watcher is. */
let toolRefusals: ToolRefusalTracker | null = null;
let stallWatch: StallWatch | null = null;
let shellPrompts: ShellPromptWatcher | null = null;
let apiErrorTurnEnds: ApiErrorTurnEnds | null = null;
let teammateWakes: TeammateWakes | null = null;
// Phone native chat bridge (contract v0.3.1). Built in registerRpcHandlers next
// to the services it wraps; the web server reads it lazily per request.
let chatBridge: ChatBridge | null = null;
// The same bridge with its daemon-only hooks (queue kicks, pane close).
let nativeChatBridge: NativeChatBridge | null = null;
// One writer per daemon, even if registerRpcHandlers runs twice. `undefined` = not loaded yet.
let chatSendReceipts: ChatSendReceiptStore | null | undefined;
let chatCancelReceipts: ChatCancelReceiptStore | null | undefined;
let chatQueue: ChatQueueStore | null | undefined;
let chatSessions: ChatSessionService | null = null;
// Chat v2: daemon-owned agent drivers bound to an anchor pane (src/shared/chatv2/ipc.ts).
let chatV2Host: ChatV2Host | null = null;

/** What a chat pane's toast says after its agent's name, by status. */
const CHAT_PANE_MESSAGE: Partial<Record<AgentStatus, string>> = {
  running: 'Working',
  awaiting_input: 'Waiting for your answer',
  complete: 'Turn finished',
  error: 'The turn failed',
  idle: 'Ready',
};
/** Pane → whether the capture that started its pending transcript search was pane-exact (#2730). */
const discoveryPaneExact = new Map<string, boolean>();
let terminalChat: TerminalChatService | null = null;
/** Hermes Agent panes' conversation, read from Hermes' own database (built with terminalChat). */
let hermesChat: HermesChatService | null = null;
/** OpenCode permissions/questions as native records (built with terminalChat). */
let openCodeDecisions: ReturnType<typeof createOpenCodeDecisions> | null = null;
/** Last list-time reconcile per pane: a phone polling `/api/approvals` must not cost a plugin round trip each time. */
const openCodeListReconciledAt = new Map<string, number>();
const OPENCODE_LIST_RECONCILE_MS = 3_000;
const chatSubscribers = new Map<string, Set<string>>();
const chatPushTimers = new Map<string, ReturnType<typeof setTimeout>>();
const chatPushSeq = new Map<string, number>();
let transcriptDiscovery: TranscriptDiscovery | null = null;
// Binds a fresh Codex pane to its rollout by cwd on the launch edge (codexRolloutByCwd.ts).
let codexCwdBinder: CodexCwdBinder | null = null;
// Start time of each pane's current Codex process, read on its launch edge.
const codexProcessStart = new Map<string, number>();
// Binds a pane to the conversation its agent's command line names, on the
// launch edge (agentCommandLineBinding.ts). Set by registerRpcHandlers.
let bindFromAgentCommandLine: ((sessionId: string, slug: string, pid: number) => void) | null = null;
// The agent process (`pid@start`) whose command line each pane last read; cleared on its death edge.
const agentCommandLineRead = new Map<string, string>();
// Each pane's agent process as its command line read it: its pid, start time
// and whether it is a Claude launched in bypass. Fan-out inherits bypass from a
// calling pane only on this process truth (paneRunsBypassClaude); cleared on its death edge.
const agentLaunchFacts = new Map<string, AgentLaunchFact>();
// The start of each pane's agent process whose command line names no
// conversation (no resume grammar, so its line is never read above), for its
// launch time when the shell reports no command start; cleared on its death edge.
const agentProcessStart = new Map<string, AgentProcessStart>();
// The agent process each pane's held deliveries were stamped with
// (a2a/heldDeliveryStore.ts): taken once per process, so the same process
// reads the same each time; cleared on its death or relaunch edge.
const heldAgentStamps = new Map<string, HeldAgentStamp>();
// Each pane's conversation starts (session-start hooks, a compaction aside),
// counted, for the held deliveries' stamp: a copy stamped before a `/clear` or
// `/resume` is not typed after an app restart. Cleared with the pane.
const heldSessionStarts = new Map<string, HeldSessionStart>();
// This daemon run, for the held deliveries' stamp: a copy from another run is never typed.
const heldDeliveryRunId = randomUUID();
// N4 — the agent pid each pane's sign-in was last checked for (once per agent process).
const loginCheckedProcess = new Map<string, number>();
// #1163 — registerRpcHandlers' canonical agent-state reader (readDaemonAgentState),
// read by BOTH WebTerminalServer construction sites for /api/workspaces (and
// /api/sessions' `agentAlive`). Module-
// scoped because the boot-restore site has no agent tracker in scope; a request
// that arrives before registration simply reports no agent fields.
let readAgentStateForWeb: ((id: string) => { agentName: string | null; agentStatus: AgentStatus; agentVerified: boolean }) | undefined;
// #1342 — registerRpcHandlers' resume-state reader, read by BOTH
// WebTerminalServer construction sites for /api/workspaces. Module-scoped for
// the same reason readAgentStateForWeb is: the boot-restore site has neither
// the session manager's prompt logs nor the agent process tracker in scope, and
// a request that arrives before registration simply reports no resume block.
let readResumeStateForWeb:
  | ((id: string) => { binding?: ResumeBinding; commandRunning?: boolean; agentProcessAlive?: boolean; resumeAgent?: string } | undefined)
  | undefined;

// M3 — per-device credentials for `wmux web`. Module-scoped for the same reason
// as the servers above: both WebTerminalServer construction paths inject it, and
// the daemon.web.device* RPCs operate on the same roster. Built lazily by
// getDeviceStore() rather than at import time, because the constructor reads
// devices.json off disk and module init must stay free of IO.
let deviceStore: DeviceStore | null = null;
// Whether pushes are sent, for DeviceStore: a device that gets them is warned
// before it ends unused. True until main() has built the sender, so nothing
// ends unwarned in the time before.
let pushSenderEnabled: () => boolean = () => true;
// Warns a phone that ends soon; set with the sender, like the one above.
let warnUnusedPhone: (deviceId: string, unusedDays: number) => void = () => undefined;

// Pane spawn/close for `wmux web`. Module-scoped for the same reason as the
// servers above: it is built inside registerRpcHandlers (where the two RPC
// handlers it wraps are defined) but injected at BOTH WebTerminalServer
// construction sites, one of which is a module-level function. Null until
// registerRpcHandlers runs, which is before either site.
let sessionLifecycle: WebSessionLifecycle | null = null;
// Headless remote spawn (a2aRemote/headlessStarter.ts): the starter is built with
// the a2a stores in main(), the session port in registerRpcHandlers (where the
// session RPCs it wraps live), and each side reaches the other through these.
let headlessSessionsRef: HeadlessSessionPort | null = null;
let headlessStarterRef: A2aHeadlessStarter | null = null;
let headlessPruneRef: HeadlessPruneScheduler | null = null;
// Headless mode in effect: the idle timeout does not stop a host other PCs are meant to reach.
let idleHoldForRemoteStarts: () => boolean = () => false;
// What types a remote task into a headless agent's session (a2aRemote/headlessDelivery.ts).
let headlessDeliverRef: HeadlessDeliveryDeps['deliver'] | null = null;
/** daemon.deliveryPresence, for the channel wake worker built in another scope. */
let deliveryPresenceRef: ((id: string, check: DeliveryCheck) => Promise<DeliveryPresence>) | null = null;
/** One delivery at a time into a pane, across main and the daemon (paneDeliveryLock.ts). */
const paneLocks = new PaneDeliveryLocks({ log: (line) => log('info', line) });
/** #3393 — panes holding a delivery's paste left unsubmitted (unsentPasteHold.ts); built in registerRpcHandlers. */
let unsentPasteHolds: UnsentPasteHolds | null = null;
/** The panes whose input box shows such a paste now, for their chips (unsentBoxWatch.ts). */
let unsentBoxWatch: UnsentBoxWatch | null = null;
/** A writer that types its own text (a chat send, the channel wake nudge) left it in the box: no later delivery erases it, as its hold does not say what it was; the pane's chip does. */
const recordUnsent = (id: string, writer: string, text?: string): void => {
  unsentPasteHolds?.record(id, writer);
  if (text) unsentBoxWatch?.start(id, shownOf(text));
};
/** Whether a pane holds a draft, the screen consulted (draftScreen.ts). */
let draftOnScreen: DraftCheck | undefined;
let headlessDeliveryRef: HeadlessDelivery | null = null;
/** The turn each remote task started in a linked pane (a2aRemote/linkedTaskTurns.ts); read by the remote approvals. */
let linkedTaskTurnsRef: LinkedTaskTurns | null = null;
/** Prompts in linked panes answered by the PC that sent the task (a2aRemote/remoteApproval.ts). */
let remoteApprovalsRef: RemoteApprovals | null = null;
/** When the last "answer dropped: no headless agents" line was logged (once a minute at most). */
let answersDroppedLoggedAt = 0;
let persistCodexRelayState: ((id:string,owner:ManagedSession)=>void) | undefined;
let noteCodexServerLost: ((id:string)=>void) | undefined;
/** Contract v-next item 1: a Codex turn on a daemon-owned relay failed (set at boot). */
let noteCodexTurnFailed: ((id:string, threadId:string, turn:unknown)=>void) | undefined;
/** The `turn_failed` push (contract §7), set at boot once the push sender exists. */
let pushTurnFailed: ((sessionId:string, failure:TurnFailure)=>void) | undefined;
/** Main's table of waiting bot approvals (`daemon.botApprovals.set`), set at boot once the push sender exists. */
let pushBotApprovals: ((rows: BotApprovalPushRow[]) => void) | undefined;
/** Main's table of open bot prompts (`daemon.botPrompts.set`), set at boot once the push sender exists. */
let pushBotPrompts: ((rows: BotPromptPushRow[]) => void) | undefined;
/** The pipe clients that last published the bot approval and prompt tables (main). */
let botApprovalsPublisher: string | null = null;
let botPromptsPublisher: string | null = null;
/** Main's open browser help requests (`daemon.browserHelp.set`), built once the pipe server exists. */
let browserHelpTable: BrowserHelpTable | null = null;
/** The browser help table, as phone pushes; set at boot once the push sender exists. */
let pushBrowserHelp: ((rows: readonly BrowserHelpTableRow[], closed: ReadonlyMap<string, BrowserHelpResolution>) => void) | undefined;
/** The pipe client that last published the browser help table (main). */
let browserHelpPublisher: string | null = null;
/** N4 — an agent's sign-in was lost (shared/agentAuthLost); set at boot once the pipe server exists. */
let noteAuthLost: ((sessionId: string, agent: AuthLostAgent, env: Record<string, string> | undefined, origin: AuthLostOrigin, providerCode?: string, wsl?: WslTarget) => void) | undefined;
/** N4 — an agent and account was seen to work (a confirmed turn end, or its status said signed in). */
let noteAuthWorks: ((agent: AuthLostAgent, env: Record<string, string> | undefined, wsl?: WslTarget) => void) | undefined;
/** N4 — the panes whose own agent was seen signed out: a caller nudge waits for them. */
const signedOutPanes = new SignedOutPanes();
/** Panes stopped by an expired sign-in, continued once their account works; built with the RPC handlers. */
let authResume: AuthResumeRegistry | null = null;
/** Whether a pane runs an agent another PC started: a sign-in error already failed its task there. */
let isHeadlessPane: (sessionId: string) => boolean = () => false;
/** The account key of a pane's agent (shared/agentAuthLost). */
const paneAuthKey = (agent: AuthLostAgent, env: Record<string, string> | undefined): string => authLostKey(agent, authConfigDir(agent, env));
/** N4 — one status probe per agent and account a minute, before a scheduled run and as an agent starts. */
const agentLoginGate = new AgentLoginGate((agent, env) => new AgentSetupDetector().loginState(agent, env));
/** The check a box runs before it starts an agent for another PC (offlineEnv
 *  only). Nothing cached: the claim right before a start must not take the
 *  answer read when its card was shown; a probe in flight is still shared. */
const boxLoginGate = new AgentLoginGate((agent, env) => new AgentSetupDetector().loginState(agent, env), { ttlMs: 0 });
/** Re-run a pane's awaiting verification (#1901), set by wireEvents. */
let reverifyAwaiting: ((sessionId: string) => void) | undefined;
/**
 * Is a dialog on the pane's screen now (null: grid unreadable or too narrow to
 * judge)? Set by wireEvents; HookIngest's second layer asks it for a Claude
 * PermissionRequest that got no permission_prompt Notification.
 */
let dialogOnScreen: ((sessionId: string) => Promise<boolean | null>) | undefined;
/** Retire a lapsed tentative PermissionRequest's phone record (set by wireEvents). */
let tentativeDialogLapsed: ((sessionId: string) => void) | undefined;
// Late-bound: the pipe server that carries notices exists only after boot.
let notifyCodexIdentityRefused: ((id:string,reason:string)=>void) | undefined;
const codexRefusalNoticedAt = new Map<string,number>();
let broadcastCodexNotice: ((paneId:string|undefined,title:string,body:string)=>void) | undefined;
// Every wmux Codex launch goes through a pane relay; before each, the shared
// account server is started with no WMUX_* variable (never stopped/restarted).
const codexSharedRuntime = createCodexSharedRuntime({
  runDaemon: runCodexDaemon,
  stateDir: path.join(os.homedir(), '.wmux-codex-runtime'),
  notice: (paneId, title, body) => broadcastCodexNotice?.(paneId, title, body),
  log: (level, message) => log(level, message),
});
// #2398: one kill-on-close job for every pane shell this daemon spawns.
const paneJob = createPaneJob({ log: (level, message) => log(level, message) });
const codexPaneRelays = new CodexPaneRelays(undefined,()=>log('warn','[phone] Codex relay cleanup failed'),
  (id,owner)=>persistCodexRelayState?.(id,owner),
  {
    ensureRuntime: async (id,codeHome)=>{ await codexSharedRuntime.ensureStarted(id,{...process.env,...(codeHome ? {CODEX_HOME:codeHome} : {})}); },
    serverProven: (codeHome)=>codexSharedRuntime.state(codeHome)?.kind === 'clean',
    retiring: (owner,codeHome)=>invalidateCodexThreadOwner(owner.meta,codeHome),
    refused: (id,reason)=>{
      log('warn',`[codex-relay] refused a Codex request in ${id}: ${reason}`);
      // One notice per pane per minute: a TUI can retry a refused request in a loop.
      const now = Date.now();
      if ((codexRefusalNoticedAt.get(id) ?? 0) + 60_000 > now) return;
      if (codexRefusalNoticedAt.size > 1024) codexRefusalNoticedAt.clear();
      codexRefusalNoticedAt.set(id,now);
      notifyCodexIdentityRefused?.(id,reason);
    },
    unmatchedResponse: (id,count)=>{
      log('debug',`[codex-relay] did not forward a client response with no pending server request in ${id} (${count} on this connection)`);
    },
    // A Codex approval a phone may answer (native-rpc, answered through the relay).
    decisionPending: (id,owner,ref,request)=>{
      if (!approvalRegistry || isBrainPty({ id, env: owner.meta.env })) return;
      const workspaceId = owner.meta.env?.[ENV_KEYS.WORKSPACE_ID];
      void approvalRegistry.noteNativeDecision({
        sessionId: id,
        agent: 'codex',
        ...(workspaceId ? { workspaceId } : {}),
        native: { adapter: 'codex', ...ref },
        // No is Codex's `cancel`, which interrupts the whole turn: the label says so.
        form: { v: 1, kind: 'permission', actions: [{ id: 'approve', label: 'Yes' }, { id: 'deny', label: 'No, stop the turn' }] },
        question: request.question,
        toolName: request.toolName,
        ...(request.summary ? { summary: request.summary } : {}),
      }).catch(()=>log('warn',`[codex-relay] could not record a Codex approval in ${id}`));
    },
    decisionSettled: (id,ref,reason)=>{
      void approvalRegistry?.expireNative(id,{ adapter: 'codex', ...ref },reason).catch(()=>undefined);
    },
    serverLost: (id)=>{
      log('info',`[codex-relay] the Codex account server under ${id} is gone; its running turn is over`);
      noteCodexServerLost?.(id);
    },
    turnFailed: (id,owner,threadId,turn)=>{
      if (isBrainPty({ id, env: owner.meta.env })) return;
      noteCodexTurnFailed?.(id,threadId,turn);
    },
  });
// Contract v-next item 2: account status read from a pane's live relay account.
const codexAccountStatusReader = createCodexAccountStatusReader();

/**
 * #919 — canonical pane-agent identity for one pane, right now. Folds the
 * three signals (hook self-report, attributed process, screen chrome) through
 * the tier rule in src/daemon/canonicalAgent.ts. EVERY raw emission/feed site
 * routes through here — any site left reading the screen name directly
 * re-asserts the mislabel this exists to fix (#916: a Grok pane labelled
 * Claude by its own output text).
 *
 * Module-level like `hookIngest` because its two callers (registerRpcHandlers'
 * detector re-emission, wireEvents' session handlers) live in separate
 * functions; both also receive the tracker as a parameter. Both identity maps
 * are boot-local (tracker state, hook authority), so nothing persisted can
 * leak into this answer across a reboot.
 */
function canonicalIdentityFor(
  agentProcessTracker: AgentProcessTracker,
  sessionId: string,
  screenSlug?: AgentSlug,
): CanonicalAgentIdentity | undefined {
  const proc = agentProcessTracker.identityFor(sessionId);
  const auth = hookIngest?.authorityAgentFor(sessionId);
  return resolveCanonicalAgentIdentity({
    ...(proc ? { proc } : {}),
    ...(auth ? { auth } : {}),
    ...(screenSlug ? { screenSlug } : {}),
  });
}

/* detectorSuppressedBy lives in canonicalAgent.ts beside the tier rule it
   guards — it is pure, and that module is where the rule is unit tested. */

/**
 * The one device roster in this process. A second instance would be a second
 * in-memory view of the same file: a revoke applied to one would leave the
 * other still authenticating that device until the next restart.
 */
let guestBotStore: GuestBotStore | null = null;
/** The owner's guest bots (shared/guestBots.ts), next to the device roster. */
function getGuestBotStore(): GuestBotStore {
  if (!guestBotStore) {
    guestBotStore = new GuestBotStore({ dir: wmuxDir, log: (level, msg) => log(level, msg) });
  }
  return guestBotStore;
}

function getDeviceStore(): DeviceStore {
  if (!deviceStore) {
    deviceStore = new DeviceStore({ wmuxDir, log: (level, msg) => log(level, msg), pushEnabled: () => pushSenderEnabled(), warnUnused: (deviceId, days) => warnUnusedPhone(deviceId, days) });
  }
  return deviceStore;
}

/** Revoke the durable roster and cut every live capability for those devices. */
function revokeAllWebDevices(
  server: WebTerminalServer,
  cause: DeviceBatchRevocationCause,
): boolean {
  const revocation = getDeviceStore().revokeAll(cause);
  for (const deviceId of revocation.revoked) server.disconnectDevice(deviceId);
  return revocation.ok;
}

// M2 — approval registry. Module-scoped for the same reason as the two above:
// the hook ingest creates requests, the daemon.approvals.* RPCs read and
// resolve them, and the web server (started either by registerRpcHandlers or by
// the boot restore) subscribes to its events — three call sites in three
// functions, one registry. Constructed in main() BEFORE any of them, because
// both webTerminalServer construction paths need it available.
let approvalRegistry: ApprovalRegistry | null = null;

// The Live Activity pusher, module-scoped for the same reason the registry is —
// but with an extra twist: both web servers are constructed BEFORE main() builds
// the pusher, so `/api/config` cannot capture a reference. It captures a closure
// over this binding instead and resolves whatever is here per request, which is
// null (→ the key is omitted) until the pusher exists.
let liveActivityPusher: LiveActivityPusher | null = null;

// Phone channel Inbox (contract §9) — the phone projection of the channel
// service. Same module-scoped lazy ref as approvalRegistry: both web server
// construction sites (registerRpcHandlers and the boot restore) read it.
// main() fills it right after building channelService, so in production both
// sites are always wired (only test/legacy construction paths lack it → 503).
let channelPhoneApi: ChannelPhoneApi | null = null;


// The Moa (HQ brain) pane main pushes down (see web/moaPane.ts). Module-scoped
// like the fact table: the RPC handler writes it, the web server and the
// transcript projector read it, and the client-close sweep drops it. Built in
// registerRpcHandlers, which holds the session manager it checks against.
let moaPaneRpc: MoaPaneRpc<ManagedSession> | null = null;
const currentMoaPane = () => moaPaneRpc?.current() ?? null;
// The prompts main sent to the HQ brain, as main keeps them on disk (see
// main/deck/moaTranscript.ts). The phone's `/turns` shows Moa's pasted turns as these.
const readMoaPrompts = (): NotedPrompt[] => {
  try {
    return parseNotedPrompts(JSON.parse(fs.readFileSync(path.join(getWmuxDir(), MOA_PROMPTS_FILE), 'utf8')));
  } catch {
    return [];
  }
};
// #1772 — the Moa pane's own permission dialog as a `terminal_prompt` record
// (see web/moaPrompt.ts). Built with moaPaneRpc, whose pushes drive it.
let moaPrompt: MoaPromptSync | null = null;

// #783 — the gate broker holds bridge RPC responses open until a phone answers.
// Module-scoped for the same reason as the registry: the RPC handler creates
// waiters, the web route resolves them, and shutdown/session-died cancels them.
let gateBroker: GateBroker | null = null;
// #783 — runtime escape hatch set by POST /api/gate/off. Resets on daemon
// restart (the operator can re-arm by restarting). The RPC handler checks this
// before gating; HookIngest.emitToolStarted still fires for liveness.
let gateRuntimeOff = false;
/** #1730 — the gate-armed hint a WSL hook tests before spawning the bridge. */
let gateFlag: GateFlagFile | null = null;
/** #783 — a gate raised right now could actually be answered. One predicate
 *  for both the gate decision and the WSL flag (#1730), so they cannot drift. */
function gateAnswerable(): boolean {
  return !gateRuntimeOff && webTerminalServer?.canResolveGates === true;
}
/** #1730 — the web server's start/stop changes gateAnswerable(); mirror it at
 *  once instead of on the next poll, however the handler returns. */
function syncGateAfter<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return async (...args) => {
    try {
      return await fn(...args);
    } finally {
      gateFlag?.sync();
    }
  };
}

/**
 * The phone's scrollback search (`GET /api/search`) reads a pane through the
 * same headless parse `daemon.readSessionText` runs, on the same shared
 * concurrency-1 queue, keeping as many rows as that RPC does by default. The
 * web server caches the extracted text per pane, so a pane nobody wrote to
 * since the last search is not parsed again.
 */
/**
 * The decision-v2 piece of the web server, for BOTH construction sites: the
 * list-time OpenCode reconcile — a request answered or raised
 * while no signal arrived (a daemon restart included) shows up on the next
 * `/api/approvals`. Throttled per pane and never awaited by the list.
 */
function webDecisionDeps(sessionManager: DaemonSessionManager) {
  return {
    reconcileDecisions: (): void => {
      if (!openCodeDecisions) return;
      const now = Date.now();
      const live = new Set<string>();
      for (const session of sessionManager.listLiveSessions()) {
        live.add(session.id);
        if (isBrainPty({ id: session.id, env: session.env })) continue;
        if (agentDisplayToSlug(readAgentStateForWeb?.(session.id)?.agentName ?? '') !== 'opencode') continue;
        if (now - (openCodeListReconciledAt.get(session.id) ?? 0) < OPENCODE_LIST_RECONCILE_MS) continue;
        openCodeListReconciledAt.set(session.id, now);
        void openCodeDecisions.reconcile(session.id);
      }
      for (const id of openCodeListReconciledAt.keys()) if (!live.has(id)) openCodeListReconciledAt.delete(id);
    },
  };
}

function sessionTextReader(sessionManager: DaemonSessionManager) {
  return async (sessionId: string) => {
    const outcome = await queuedTextSnapshot(sessionManager, sessionId, SCROLLBACK_ROWS);
    return outcome?.ok ? outcome.rows : null;
  };
}

/**
 * A pane's visible grid at its live geometry, and the pane's state (output
 * bytes, key-carrying input, incarnation) at the instant the ring was read.
 * renderPaneScreen reads the ring synchronously before its first await, so
 * the revision and incarnation below are the same instant. Shared by the
 * approval registry's `terminal_prompt` and a headless answer.
 */
async function readPromptScreenOf(
  sessionManager: DaemonSessionManager,
  sessionId: string,
): Promise<{ rows: readonly string[]; mark: PromptScreenMark; cols?: number; unknown?: readonly string[] } | null> {
  const managed = sessionManager.getSession(sessionId);
  if (!managed) return null;
  const keyInputRevision = managed.bridge.getKeyInputRevision();
  const incarnation = managed.meta.incarnationId ?? null;
  const cols = managed.ptyProcess.cols ?? managed.meta.cols;
  const geometry = managed.ringBuffer.geometryGeneration;
  const frame = await renderSeenPaneScreen(() => sessionManager.getSession(sessionId), generateTextSnapshot, { reuse: true });
  if (!frame) return null;
  return {
    rows: frame.rows,
    mark: { bytes: frame.mark, geometry, keyInputRevision, incarnation },
    ...(typeof cols === 'number' ? { cols } : {}),
    ...(frame.unknown ? { unknown: frame.unknown } : {}),
  };
}

/**
 * What Claude draws in this pane on a screen tall enough for the whole dialog
 * (tallLook.ts). Of no other program is the size ever touched: the process wmux
 * knows as the pane's Claude must hold the terminal's foreground.
 */
async function readTallPromptOf(
  sessionManager: DaemonSessionManager,
  sessionId: string,
): Promise<{ rows: readonly string[]; cols: number; bytes: number } | 'busy' | null> {
  const pid = claudePid?.(sessionId);
  if (pid === undefined) return 'busy';
  const read = await lookTall({
    pane: () => {
      const managed = sessionManager.getSession(sessionId);
      return managed && (managed.meta.state === 'attached' || managed.meta.state === 'detached') ? managed : undefined;
    },
    allowed: (managed) => claudePid?.(sessionId) === pid && managed.bridge.outputModes?.altScreen === true && mayLookTall(),
    inFront: async () => (await processHoldsForeground(pid)) === true,
  });
  if (read === 'busy' || read === null) return read;
  // Right as the size is back: whatever comes later is another drawing.
  const bytes = sessionManager.getSession(sessionId)?.ringBuffer.totalBytesWritten ?? -1;
  const outcome = await generateTextSnapshot({
    cols: read.cols, rows: TALL_ROWS, scrollback: 0, initial: Buffer.from(`\x1b[?1049h${read.output}`),
  });
  return outcome.ok ? { rows: outcome.rows.map((row) => row.text), cols: read.cols, bytes } : null;
}

/** The panes are on their way to the next daemon (daemon.handOver): each leaves with its own size. */
let panesLeaving = false;

const mayLookTall = (): boolean => !panesLeaving && !shuttingDown;

/** A pane's state right now, read synchronously just before a driver's write. */
function promptScreenMarkOf(sessionManager: DaemonSessionManager, sessionId: string): PromptScreenMark | null {
  const managed = sessionManager.getSession(sessionId);
  if (!managed) return null;
  return {
    bytes: managed.ringBuffer.totalBytesWritten,
    geometry: managed.ringBuffer.geometryGeneration,
    keyInputRevision: managed.bridge.getKeyInputRevision(),
    incarnation: managed.meta.incarnationId ?? null,
  };
}

/** A driver's own key: the pane's new key revision, in the same synchronous block as the write, or null. */
function writeStepKeyOf(sessionManager: DaemonSessionManager, sessionId: string, data: string): number | null {
  const managed = sessionManager.getSession(sessionId);
  if (!managed) return null;
  managed.ptyProcess.write(data);
  const revision = managed.bridge.noteInput(data, { selfWrite: true });
  passedOverByDialogKey(sessionId, revision, 'a dialog key');
  return revision;
}

/**
 * #3393 — a key the daemon typed into a dialog drawn over the input box (an approval, a picker, the usage-limit
 * menu: each typed only after its screen was read as that dialog). Claude Code hides the box while one is up, so the
 * key cannot submit or change a paste waiting there: it does not clear an unsent-paste hold either.
 */
function passedOverByDialogKey(sessionId: string, revision: number | undefined, writer: string): void {
  if (revision !== undefined) unsentPasteHolds?.passedOver(sessionId, revision, writer);
}

/** The pid of the Claude a pane runs now, once its process is known. */
let claudePid: ((sessionId: string) => number | undefined) | null = null;

/**
 * Build the registry. Split out of main() only so the two dependencies that
 * need a live sessionManager can be closures over it.
 *
 * `readScreenTail` runs the SAME headless-terminal parse `daemon.readSessionText`
 * uses, with `scrollback: 0` so it returns the VISIBLE grid and nothing else.
 * The raw ring is PTY bytes and a TUI redraws in place, so ANSI-stripping the
 * ring would describe a screen that never existed — the parse is the only
 * honest answer to "what is on screen right now", and this is the check that
 * stands between a phone tap and a keystroke in someone's terminal. It is
 * human-frequency (one per approval) and shares the concurrency-1 snapshot
 * queue, so the cost is bounded; a parse that fails or times out returns null,
 * which the registry treats as no evidence and refuses.
 */
function createApprovalRegistry(sessionManager: DaemonSessionManager): ApprovalRegistry {
  const agentToolUsesReader = new AgentToolUsesReader();
  return new ApprovalRegistry({
    wmuxDir,
    // The `phoneDecisions` kill switch, read on every use like `gate`.
    phoneDecisions: () => coercePhoneDecisions(loadConfig().phoneDecisions),
    // One entry per native adapter; an adapter with no entry cannot be answered from here.
    answerNative: async (native, reply, sessionId) => {
      const adapters: Partial<Record<NativeDecisionRef['adapter'], (n: NativeDecisionRef, r: NativeDecisionReply) => Promise<NativeDecisionOutcome>>> = {
        codex: (n, r) => codexPaneRelays.answer(n, r.decision),
        // OpenCode answers go back through the pane's own TUI plugin.
        ...(openCodeDecisions ? { opencode: (n: NativeDecisionRef, r: NativeDecisionReply) => openCodeDecisions!.answer(n, r, sessionId) } : {}),
      };
      // A chat-v2 driver's request goes to the host whatever its agent (a Codex one is not the relay's).
      if (native.via === 'chat-v2') return chatV2Host?.answerNative(native, reply, sessionId) ?? 'unavailable';
      return adapters[native.adapter]?.(native, reply) ?? 'unavailable';
    },
    readScreenTail: async (sessionId) => {
      const outcome = await queuedScreenText(sessionManager, sessionId);
      if (!outcome?.ok) return null;
      return outcome.rows.map((r) => r.text);
    },
    writeToSession: (sessionId, data) => {
      const managed = sessionManager.getSession(sessionId);
      if (!managed) return false;
      managed.ptyProcess.write(data);
      managed.bridge.noteInput(data, true);
      // An approval's answer, into its dialog over the input box.
      passedOverByDialogKey(sessionId, managed.bridge.getKeyInputRevision(), 'an approval answer');
      return true;
    },
    // Every pane on a Windows daemon is a ConPTY, and ConPTY puts its own
    // input side into win32-input-mode (`?9001h`) at the start of every
    // session (#1363), whatever runs in it. So the host, not the pane's
    // output, says how an answer's Esc must be written (#1915).
    win32Input: () => process.platform === 'win32',
    // The stepwise driver's own keys: the new key revision comes back in the
    // same synchronous block as the write (see DaemonPTYBridge.noteInput).
    writeStepKey: (sessionId, data) => writeStepKeyOf(sessionManager, sessionId, data),
    noteSubmitted: (sessionId) => {
      sessionManager.getSession(sessionId)?.bridge.noteSubmitted();
    },
    // terminal_prompt — the visible grid at the live geometry, and the pane's
    // state (output bytes, key-carrying input, incarnation) at the instant the
    // ring was read. renderPaneScreen reads the ring synchronously before its
    // first await, so the revision and incarnation below are the same instant.
    readPromptScreen: (sessionId) => readPromptScreenOf(sessionManager, sessionId),
    // Not on Windows: ConPTY draws on a resize by itself, which is not measured.
    ...(process.platform === 'win32' ? {} : { 
      readTallPrompt: (sessionId: string) => readTallPromptOf(sessionManager, sessionId),
      tallPromptState: (sessionId: string) => {
        const managed = sessionManager.getSession(sessionId);
        // In the main buffer a resize makes Claude print its whole conversation anew, into the pane's history.
        if (!managed || claudePid?.(sessionId) === undefined || managed.bridge.outputModes?.altScreen !== true) return 'never' as const;
        return paneIsCalm(managed) && mayLookTall() ? 'ready' as const : 'busy' as const;
      },
    }),
    // The pane's own Claude transcript (the projector's containment-checked
    // path): its latest tool call still waiting for a result.
    pendingToolUse: (sessionId) => {
      const transcriptPath = transcriptProjector?.transcriptPath(sessionId) ?? null;
      return transcriptPath ? readPendingToolUse(transcriptPath) : null;
    },
    sessionToolUses: async (sessionId, asking) => {
      const transcriptPath = transcriptProjector?.transcriptPath(sessionId) ?? null;
      const pid = claudePid?.(sessionId);
      return transcriptPath ? agentToolUsesReader.read(transcriptPath, { asking, ...(pid === undefined ? {} : { startedAt: processStartedAt(pid) }) }) : null;
    },
    // The pane's own Claude session: its bound transcript's basename.
    agentSessionId: (sessionId) => {
      const transcriptPath = transcriptProjector?.transcriptPath(sessionId) ?? null;
      const base = transcriptPath ? path.basename(transcriptPath) : '';
      return base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : null;
    },
    promptScreenMark: (sessionId) => promptScreenMarkOf(sessionManager, sessionId),
    // #783 — wake the GateBroker waiter when a gate record is resolved by the
    // phone. The broker holds the bridge RPC open; this call closes it.
    notifyGateResolved: (gateId, decision) => {
      gateBroker?.notifyResolved(gateId, decision);
    },
    // #783 — cancel the waiter when a gate record is expired or superseded
    // (turn ended, session died, newer gate). The bridge defers to the local
    // permission flow instead of hanging until its own timeout.
    notifyGateDropped: (gateId) => {
      gateBroker?.cancel(gateId, 'record-expired');
    },
    log: (level, message) => log(level, message),
  });
}

/**
 * In-flight boot restore (#596). Every operator-driven web RPC waits on it, so
 * a `daemon.web.start` that lands during boot can never interleave with the
 * restore's own bind — the last writer would otherwise be whichever finished
 * last, and the operator's fresh options could lose to the persisted ones.
 * Never rejects (restoreWebServer swallows), so awaiting it is always safe.
 */
let webRestore: Promise<void> | null = null;
/** How long a shutdown waits for the web server to stop. */
const WEB_STOP_TIMEOUT_MS = 3_000;

/**
 * The web server's stop in a shutdown. With a limit of its own: the hard
 * shutdown timeout is not armed yet then, and an app that waits for the panes to
 * move counts on an end.
 */
async function stopWebServer(server: WebTerminalServer): Promise<void> {
  const stop = async (): Promise<void> => {
    // Let an in-flight boot restore (#596) finish first. Stopping mid-bind
    // would find `server === null`, no-op, and then the restore would bring a
    // listener up that nothing owns. Never rejects, and the bind is local.
    if (webRestore) await webRestore;
    // A shutdown: queued phone chat messages read `daemon-restart`, not revoked.
    await server.stop({ shutdown: true });
  };
  await Promise.race([
    stop().catch(() => { /* never block shutdown on the optional web server */ }),
    new Promise<void>((resolve) => setTimeout(resolve, WEB_STOP_TIMEOUT_MS).unref()),
  ]);
}

/**
 * Record the running server's exact shape so the next daemon can reproduce it
 * (#596). Best-effort by default: an ordinary operator start already
 * succeeded, so a write failure is logged rather than surfaced as a failed
 * start. Callers that rotate credentials use the boolean result to require
 * durability instead. The store neutralises best-effort, but an older locked
 * record can remain when the filesystem refuses every write and delete.
 */
function persistWebState(
  info: WebTerminalInfo,
  allowedHosts: string[],
  tailscale: boolean,
  tls?: WebTlsConfig,
): boolean {
  if (!info.running || !info.token) return false;
  return saveWebState(
    wmuxDir,
    {
      version: 1,
      enabled: true,
      port: info.port ?? 7681,
      host: info.host ?? '127.0.0.1',
      allowInput: info.allowInput === true,
      allowUpload: info.allowUpload === true,
      allowTranscript: info.allowTranscript === true,
      ...(info.allowDangerousLaunch === true ? { allowDangerousLaunch: true } : {}),
      ...(info.allowGitWrite === true ? { allowGitWrite: true } : {}),
      ...(info.allowPlaintextInput === true ? { allowPlaintextInput: true } : {}),
      ...(info.gitWriteLogin ? { gitWriteLogin: info.gitWriteLogin } : {}),
      ...(info.tls === true && tls ? { tls } : {}),
      allowedHosts,
      tailscale,
      token: info.token,
    },
    (error) =>
      log(
        'warn',
        '[web] could not safely persist the requested web state — this exact server may not restore, and an older locked record may remain',
        error,
      ),
  );
}

/** Validate the same-user control-pipe payload without ever downgrading it. */
function parseWebTlsConfig(value: unknown): WebTlsConfig | false | undefined {
  if (value === undefined) return undefined;
  if (value === false) return false;
  const tls = coerceWebTlsConfig(value);
  if (!tls) {
    throw new Error('native TLS requires absolute certPath and keyPath values');
  }
  return tls;
}

/**
 * Replay the operator's explicit "serve this" across a daemon restart (#596).
 *
 * Sessions already survive a restart; before this the server that serves them
 * did not, so a crash / reboot / updater restart killed phone access silently
 * and only a human at the desktop could revive it. With no state file nothing
 * happens — the lazy-init default is untouched.
 *
 * Runs AFTER the control pipe is listening so a slow or failing bind can never
 * delay the daemon's primary job, and never throws for the same reason.
 */
async function restoreWebServer(sessionManager: DaemonSessionManager): Promise<void> {
  const loaded = loadWebStateWithDiagnostics(wmuxDir);
  const state = loaded.state;
  if (loaded.transportInvalid) {
    log(
      'warn',
      '[web] persisted transport configuration is invalid; automatic restore remains disabled',
    );
  }
  if (!state.enabled) return;

  // This is an existing credential whose prior exposure window was already
  // unbounded. Re-harden it asynchronously: the synchronous Windows primitive
  // shells out for seconds and would freeze the just-opened control pipe.
  // Every NEW token-bearing write remains synchronously harden-before-populate.
  scheduleTokenFileReHarden(getWebStatePath(wmuxDir));

  try {
    if (!webTerminalServer) {
      webTerminalServer = new WebTerminalServer({
        sessionManager,
        assetsDir: resolveWebAssetsDir(),
        log: (level, msg) => log(level, msg),
        // #1163 — canonical agent state for /api/workspaces, resolved per
        // request (registerRpcHandlers registers the reader).
        agentState: (id) => readAgentStateForWeb?.(id),
        // #1342 — resume state for the same route, same lazy indirection.
        resumeState: (id) => readResumeStateForWeb?.(id),
        beforeResumeStates: () => askConversationFolders(sessionManager.listSessions()),
        // The scrollback scope of GET /api/search.
        sessionText: sessionTextReader(sessionManager),
        // M3 — without this, /pair refuses (503) and nothing can be paired
        // with an individually revocable credential. Injected at BOTH
        // construction sites: a restored server serves paired phones on their
        // own credentials, exactly like one the operator just started.
        devices: getDeviceStore(),
        // Guest bots: injected at both construction sites, like the roster.
        guests: getGuestBotStore(),
        runHistory: getRunHistory,
        searchSlots,
        turnFailure: (id) => sessionManager.getSession(id)?.bridge.getLastFailure(),
        inputReceipts: getInputReceipts,
        phoneWorktrees: () => getPhoneWorktrees(sessionManager),
        phoneGitWrite: getPhoneGitWriteGate,
        answerReceipts: getAnswerReceipts,
        decisionForms: phoneDecisionForms,
        ...webDecisionDeps(sessionManager),
        desktop: () => desktopPhoneBridge,
        agentLaunchOptions: installedAgentLaunchOptions,
        agentSettings: (id,authorized,choice)=>paneCodexSettings({
          session: paneId=>sessionManager.getSession(paneId),
          agentName: paneId=>readAgentStateForWeb?.(paneId)?.agentName,
          selection: paneId=>codexPaneRelays.selection(paneId,sessionManager.getSession(paneId)),
        },id,authorized,choice),
        codexAccountStatus: {
          accountHome: (id) => codexPaneRelays.accountHome(id, sessionManager.getSession(id)),
          liveIds: () => codexPaneRelays.liveIds(),
          read: (codeHome) => codexAccountStatusReader.read(codeHome),
        },
        // Pane spawn/close for POST/DELETE /api/sessions. Both routes answer
        // 503 without it, and both are additionally gated on --allow-input.
        ...(sessionLifecycle ? { lifecycle: sessionLifecycle } : {}),
        // M2 — /api/approvals answers 503 without this. Safe at both
        // construction sites: main() builds the registry before it registers
        // RPC handlers and before it kicks off this restore.
        ...(approvalRegistry ? { approvals: approvalRegistry } : {}),
        // Phone channel Inbox (§9) — the four /api/channels* routes answer 503
        // without this. main() fills it right after building channelService, so
        // it always exists by restore time (the guard mirrors test/legacy paths).
        ...(channelPhoneApi ? { channels: channelPhoneApi } : {}),
        // Where POST /api/upload writes photos. Under ~/.wmux/uploads, which
        // the Playwright sandbox already allowlists, so an uploaded photo is
        // reachable by browser_file_upload without a second policy.
        uploadsDir: path.join(wmuxDir, 'uploads', 'phone'),
        roomAttachmentsDir: path.join(wmuxDir, 'factory', 'room-attachments'),
        roomFilesDir: path.join(wmuxDir, 'factory', 'room-files'),
        paneFenceOn: (id: string) => paneFenceOnInRecord(wmuxDir, id),
        // Each file served because an agent sent it with SendUserFile.
        auditSentFile: (entry) => getDeviceStore().recordSentFile(entry),
        // The Moa (HQ brain) pane main last vouched for, read per request so a
        // withdrawal closes the next check. See web/moaPane.ts.
        moaPane: currentMoaPane,
        // Main's open browser help requests (phone/BrowserHelpTable.ts).
        browserHelp: () => browserHelpTable,
        moaPrompts: readMoaPrompts,
        moaWake: getMoaWake,
        auditMoaSend: (entry) => getDeviceStore().recordMoaSend(entry),
        // #1772 — a refused answer to the Moa prompt looks at the screen once.
        moaPromptRefused: (sessionId) => moaPrompt?.noteRefusedPress(sessionId),
        // #782 — the phone turn view. Lazy: the projector is built after the
        // first resume binding, so a getter resolves the live instance per
        // request rather than capturing a null at construction.
        projector: () => transcriptProjector,
        chat: () => chatBridge,
        chatV2: () => chatV2Host,
        // #783 — expose the gated-tools list and the runtime escape hatch at
        // BOTH construction sites (restore + operator start).
        gateConfig: () => coerceGate(loadConfig().gate),
        // Read side of the same flag, so `/api/config` can answer "is the gate
        // armed?" instead of leaving a client's toggle to guess.
        gateEnabled: () => !gateRuntimeOff,
        // Whether a Live Activity push can actually leave this machine. Lazy:
        // the pusher is built later in main(), so this reads the module binding
        // per request rather than capturing a null forever.
        liveActivityPush: () => liveActivityPusher?.enabled === true,
        // A token that lands after the numbers moved must catch the lock screen
        // up now, not at the next approval event.
        liveActivityRegistered: () => liveActivityPusher?.onApprovalsChanged(),
        setGateEnabled: (enabled) => {
          gateRuntimeOff = !enabled;
          gateFlag?.sync();
          log('info', `[gate] runtime escape: gate ${enabled ? 'on' : 'off'}`);
          // Turning it off must also free whatever is blocked right now —
          // otherwise the agent the operator is trying to unstick keeps
          // waiting out its deadline (review: Codex).
          if (!enabled) gateBroker?.cancelAll('gate-disabled');
        },
      });
    }
    // A record written before input over plain HTTP on a network bind was
    // refused (or one whose opt-in was never given) comes back read-only
    // rather than not at all: paired phones can still watch, and the record
    // is rewritten below so the next boot agrees.
    const plaintextRefusal = plaintextNetworkInputRefusal({
      host: state.host,
      tls: state.tls,
      allowInput: state.allowInput,
      allowPlaintextInput: state.allowPlaintextInput === true,
    });
    if (plaintextRefusal) {
      log('warn', `[web] restoring read-only: ${plaintextRefusal}`);
    }
    const info = await webTerminalServer.start({
      port: state.port,
      host: state.host,
      allowInput: state.allowInput && !plaintextRefusal,
      allowUpload: state.allowUpload,
      allowTranscript: state.allowTranscript,
      allowDangerousLaunch: state.allowDangerousLaunch === true,
      allowGitWrite: state.allowGitWrite === true,
      ...(state.allowPlaintextInput === true ? { allowPlaintextInput: true } : {}),
      ...(state.gitWriteLogin ? { gitWriteLogin: state.gitWriteLogin } : {}),
      inlineImages: loadWebPrefs(wmuxDir).inlineImages,
      ...(state.tls ? { tls: state.tls } : {}),
      allowedHosts: state.allowedHosts,
      // Replayed, not re-established: the serve registration lives with the
      // main process and tailscaled keeps it across reboots on its own. All
      // this does is let the restored server say which transport it is on, so
      // the popover checkbox comes back matching reality. Whether the front is
      // STILL there is a separate question the status path has to ask.
      tailscale: state.tailscale,
      // The whole point: the phone's stored token keeps working, so a browser
      // left open reconnects on its own (EventSource retries) with no human.
      token: state.token,
    });
    // A normal restore reproduces these values exactly. Rewriting that no-op
    // state now costs a synchronous Windows ACL shell-out, so only pay it if a
    // future start implementation genuinely lets the bind diverge.
    if (
      info.port !== state.port ||
      info.host !== state.host ||
      info.allowInput !== state.allowInput ||
      info.tls !== (state.tls !== undefined) ||
      info.token !== state.token
    ) {
      persistWebState(info, state.allowedHosts, state.tailscale, state.tls);
    }
    // A restore that puts a WRITABLE terminal back on every network interface
    // happens with nobody at the desktop, so it is logged at warn: the operator
    // asked for exactly this, but "it came back on its own" should be findable
    // in the log without knowing to look for it.
    const exposed = info.host === '0.0.0.0' || info.host === '::';
    log(
      exposed && info.allowInput ? 'warn' : 'info',
      `[web] restored ${info.tls ? 'HTTPS' : 'HTTP'} on ${info.host}:${info.port} (input ${info.allowInput ? 'ENABLED' : 'read-only'}, ${exposed ? 'ALL interfaces' : 'loopback'}) — replaying the operator's earlier \`wmux web\`. Turn it off with \`wmux web --stop\`.`,
    );
  } catch (err) {
    // EADDRINUSE (a stale holder of the port), a missing assets dir, anything:
    // log loudly and leave it down. The operator can retry with `wmux web`.
    log(
      'error',
      `[web] could not restore the web server on ${state.host}:${state.port} — phone access stays down until you run \`wmux web\` again:`,
      err,
    );
  }
}

/**
 * Resolve the built frontend assets dir (dist/daemon-web) for BOTH dev and
 * packaged layouts. The daemon bundle runs from `dist/daemon-bundle/index.js`
 * (dev) or `resources/daemon-bundle/index.js` (packaged), so `dist/daemon-web`
 * sits as its sibling (`../daemon-web`). Falls back to a cwd-relative dev path,
 * then to the first candidate (WebTerminalServer surfaces a missing-asset warn).
 */
function resolveWebAssetsDir(): string {
  const candidates = [
    path.join(__dirname, '..', 'daemon-web'),
    path.join(__dirname, 'daemon-web'),
    path.join(process.cwd(), 'dist', 'daemon-web'),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(path.join(c, 'terminal.html'))) return c;
    } catch {
      /* ignore — try the next candidate */
    }
  }
  return candidates[0];
}

// X6 Feature ②: sessions RECOVERED this daemon boot that were running an
// INTERACTIVE agent (non-exec, non-supervised) → ptyId → the agent slug to
// resume. The only sessions that get a one-click resume pill. Transient
// (per-boot, never persisted): populated in recoverSessions FROM THE PERSISTED
// session (the recovered LIVE meta is a fresh shell with no lastDetectedAgent,
// so the slug MUST be captured here, not read back off the live session).
// Cleared when the agent is re-detected (it relaunched) or the session ends.
// A LIVE reconnect never enters this map, so the pill can't paste
// `claude --continue` into a still-running agent (Codex eng review EC4).
const recoveredAgentShellIds = new Map<string, AgentSlug>();

// X6 ③: parallel to recoveredAgentShellIds — the captured resume binding for a
// pane recovered this boot, read FROM THE PERSISTED session at recovery (the
// live recovered meta has none yet). Surfaced on listSessions so the resume
// pill can build `--resume <id>` for the EXACT conversation; cleared when the
// agent relaunches (live again → no pill).
const recoveredResumeBindings = new Map<string, ResumeBinding>();

/** Which of the folders the panes' conversations ran in are gone. */
const goneFolders = new GoneFolders();
const folderKnown = (dir: string): boolean => !goneFolders.has(dir);
/** How long a list of the panes waits for answers it does not have yet. */
const FOLDER_LIST_WAIT_MS = 300;
/** Asks about those folders again, for markCwdMissing; what a list has to wait for, or null. */
const askConversationFolders = (sessions: readonly DaemonSession[]): Promise<unknown> | null => goneFolders.ask(
  sessions.flatMap((s) => [recoveredResumeBindings.get(s.id), s.resumeBinding].flatMap((binding) => (binding && conversationFolder(binding, s)) ?? [])),
  FOLDER_LIST_WAIT_MS,
);

// Parallel to recoveredAgentShellIds: panes recovered this boot whose agent was
// mid-turn when the previous daemon died, read FROM THE PERSISTED session
// (`turnRunningSince`). Surfaced on listSessions as `resumeWasRunning`, so the
// automatic resume continues the interrupted turn instead of leaving the agent
// idle. One-shot: cleared with the offer, and by the first submit into the
// pane (the automatic resume line itself, or anything typed before it).
const recoveredWasRunning = new Set<string>();
// #3443 — a recovered plain pane's folder that was gone, so it started in home.
// Listed as `lostCwd`; the renderer tells the pane once.
const recoveredLostCwd = new Map<string, string>();
// Panes recovered this boot whose last agent was one of the operator's custom
// agents (customAgentResume.ts): listed as `resumeCustomAgent` until that agent
// starts again or the session ends. A registry agent's offer wins when it is newer.
const recoveredCustomAgents = new Map<string, CustomResumeOffer>();

/**
 * Spends a recovered pane's owed continue, in memory and on its record
 * (`resumeContinuePending`), and saves when the record changed: a daemon that
 * dies before the next snapshot must not bring a spent continue back.
 */
function spendContinue(sessionManager: DaemonSessionManager, stateWriter: StateWriter, id: string): void {
  recoveredWasRunning.delete(id);
  const meta = sessionManager.getSession(id)?.meta;
  if (!meta?.resumeContinuePending) return;
  delete meta.resumeContinuePending;
  void stateWriter.saveAsap(buildState(sessionManager));
}

// X6 ③: closed set of resumable agent slugs, used to validate a hook-supplied
// binding agent before it is written to `lastDetectedAgent` (an AgentSlug).
// Derived from the shared identity table, so it cannot drift.
const KNOWN_AGENT_SLUGS: ReadonlySet<string> = AGENT_SLUG_SET;

// === Constants ===
const wmuxDir = getWmuxDir();

// Boot-phase trace (S-A). The launcher spawns this process with
// `stdio: 'ignore'`, so unlike the main process we cannot stream marks over
// stderr — instead marks accumulate here and are exposed two ways:
//  - `daemon.ping` response carries `bootTrace` (additive field; the bench
//    reads it, the launcher/respawn-controller only read status/pid)
//  - one `[boot-trace] summary=` log line at the end of main() lands in
//    ~/.wmux/logs/daemon-YYYY-MM-DD.log for postmortems.
// Marks are absolute Date.now() epochs so the bench can place them on the
// same timeline as the main-process marks (same machine, same clock).
const DAEMON_BOOT: { jsStartEpochMs: number; marks: Record<string, number> } = {
  jsStartEpochMs: Date.now(),
  marks: {},
};
function markDaemonBoot(name: string): void {
  if (name in DAEMON_BOOT.marks) return; // first-occurrence-wins
  DAEMON_BOOT.marks[name] = Date.now();
}

// RCA A4 — event-loop lag monitor. Enabled once at module load; daemon.ping
// reports the mean lag (ms) since the previous ping so the main-side health
// probe (DaemonRespawnController) can tell a busy-but-responsive daemon from a
// hung one and skip a false-positive respawn under CPU load.
const eventLoopMonitor = monitorEventLoopDelay({ resolution: 20 });
eventLoopMonitor.enable();
// The PTY bridges analyse output inline while the loop runs late (loopSaturation.ts).
startLoopSaturationMonitor();

// Install the file log sink before any log() / console.* call below. The
// launcher spawns this process with `stdio: 'ignore'`, so without this
// every diagnostic line (recovery, shutdown.phase, PTY retry) is dropped
// at the OS pipe layer and never reaches disk. After this call the same
// lines land in ~/.wmux/logs/daemon-YYYY-MM-DD.log.
initDaemonLogSink(wmuxDir);
// Screen rules newer than this build's, when their signer is known (none is yet: screenRules/remote.ts).
followScreenRules({ dir: wmuxDir, log });

// B′ daemon auto-replace: the app version that spawned this process, captured
// once at load from the env the launcher injects unconditionally. The sentinel
// 'unknown' is load-bearing: a B′-era daemon ALWAYS echoes SOMETHING in
// daemon.ping, so a ping response with no `spawnedByVersion` field at all is a
// positive confirmation of pre-B′ daemon code (replace-safe), while 'unknown'
// means "B′ code but spawn path unclear" (information absence — never treated
// as older; the gate falls back to the stale banner instead of destruction).
const SPAWNED_BY_VERSION: string =
  process.env[ENV_KEYS.SPAWNED_BY_VERSION] || 'unknown';

// Whether the desktop app's launcher started this daemon. Read once and taken
// out of the environment, so nothing this daemon starts carries it on.
const APP_SPAWNED: boolean = takeAppSpawnedMarker(process.env);

// Whether this daemon runs from its own copy of the app, which an update does
// not touch. Read once and taken out of the environment, as above.
const OWN_RUNTIME: boolean = takeOwnRuntimeFlag(process.env);

// The release this daemon's own code belongs to, for `wmux daemon status
// --json`. The bundle sits at `<root>/daemon-bundle/index.js` in a dev checkout
// and at `<ver>/resources/daemon-bundle/index.js` in the server runtime, so
// `../../package.json` is the release's in both. Omitted when there is none
// (the desktop app's resources carry no package.json): absent, never a guess.
const DAEMON_VERSION: string | undefined = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf-8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : undefined;
  } catch {
    return undefined;
  }
})();

// Recovery soft-cap ceiling. The hard PTY ceiling is now configurable
// (config.session.maxSessions, default 200); recovery derives its own cap
// as min(maxSessions, 40) in main(). This 40 is the startup-headroom
// heuristic: even with a large maxSessions, recover at most 40 so a state
// file inflated by past v2.8.0 accumulation can't consume every slot before
// the user creates their first new pane. Deriving from maxSessions also
// guarantees maxRecover ≤ maxSessions, so recovery can never trip the
// createSession cap and dead-mark the overflow (codex #4). Sessions beyond
// the cap stay suspended and become recoverable on a later launch, or get
// reaped by the suspended TTL.
const MAX_RECOVER_SESSIONS = 40;

/** Get a unique identifier for the current OS boot session (async).
 *  Changes after every reboot, enabling stale PID detection. */
async function getBootId(): Promise<string> {
  try {
    if (process.platform === 'win32') {
      // #1493: CIM LastBootUpTime, not wmic.exe (gone on current Windows 11).
      return await getWin32BootId();
    } else if (process.platform === 'darwin') {
      // macOS: a UUID minted per boot (see parseDarwinBootId).
      // eslint-disable-next-line @typescript-eslint/no-var-requires -- keep this optional dependency lazy
      const { execFile } = require('child_process');
      // eslint-disable-next-line @typescript-eslint/no-var-requires -- keep this optional dependency lazy
      const { promisify } = require('util');
      const execFileAsync = promisify(execFile);
      const { stdout } = await execFileAsync(
        'sysctl',
        ['-n', 'kern.bootsessionuuid'],
        { encoding: 'utf-8', timeout: 5000 },
      );
      return parseDarwinBootId(stdout as string) ?? `fallback-${os.uptime()}`;
    } else {
      // Linux: /proc/sys/kernel/random/boot_id
      return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim();
    }
  } catch {
    // Fallback: use uptime (less precise but better than nothing)
    return `uptime-${Math.floor(os.uptime())}`;
  }
}

/** Synchronous getBootId for use in process 'exit' handler where async is not possible. */
function getBootIdSync(): string {
  try {
    if (process.platform === 'win32') {
      return getWin32BootIdSync();
    } else if (process.platform === 'darwin') {
      // eslint-disable-next-line @typescript-eslint/no-var-requires -- keep this optional dependency lazy
      const { execFileSync } = require('child_process');
      const result = execFileSync(
        'sysctl',
        ['-n', 'kern.bootsessionuuid'],
        { encoding: 'utf-8', timeout: 5000 },
      );
      return parseDarwinBootId(result as string) ?? `fallback-${os.uptime()}`;
    } else {
      return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim();
    }
  } catch {
    return `uptime-${Math.floor(os.uptime())}`;
  }
}
const PID_FILE = path.join(wmuxDir, 'daemon.pid');
const LOCK_FILE = path.join(wmuxDir, 'daemon.lock');
/** Panes left for the next daemon (paneHandover.ts); there only between two daemons. */
const HANDOVER_FILE = path.join(wmuxDir, PANE_HANDOVER_FILE);
// Issue #546 — "I am booting, do not kill me" marker. Lives only for the span
// between lock acquisition and the pipe file being written. See acquireLock().
const BOOT_MARKER_FILE = path.join(wmuxDir, 'daemon-booting');

// === Logging (console + durable file) ===
// The daemon is spawned with stdio:'ignore' (see src/main/daemon/launcher.ts),
// so console output is discarded on EVERY platform — there is no way to see
// what a running daemon did after the fact. Mirror every line to a rotating
// file so post-hoc debugging is possible; the recovery decisions taken right
// after an OS reboot are the case this exists for. Best-effort: a logging
// failure must never crash the daemon.
const DAEMON_LOG_PATH = path.join(wmuxDir, 'daemon.log');
const DAEMON_LOG_MAX_BYTES = 5 * 1024 * 1024; // rotate at 5 MB, keep one .1 backup
// Buffered file writer (logWriter.ts): info/debug lines coalesce for up to
// 250ms / 64KB instead of paying one sync append (+ EDR scan on Windows) per
// line; warn/error still write through synchronously after draining the
// buffer, so ordering and crash durability are preserved. The 'exit' hook
// below drains the tail on any clean exit; a hard kill can lose at most the
// last 250ms of info lines (accepted — the error record is already durable).
const daemonLogWriter = createDaemonLogWriter({
  path: DAEMON_LOG_PATH,
  maxBytes: DAEMON_LOG_MAX_BYTES,
  flushMs: 250,
  bufferMaxBytes: 64 * 1024,
});
process.once('exit', () => daemonLogWriter.flush());
// Whole-ring trust parses log their timing to the daemon log file, not stdout only.
setFolderTrustTimingLog((message) => log('info', message));
/** recoveryCwd, plus a warning when a WSL pane's stored cwd could not be
 *  entered and recovery starts it in home instead (#1729). */
function recoveryCwdLogged(session: { id?: string; cmd: string; cwd: string }): string {
  const cwd = recoveryCwd(session);
  if (isWslShell(session.cmd) && cwd !== session.cwd) {
    log('warn', `[recovery] ${session.id ?? 'session'}: stored WSL cwd ${JSON.stringify(session.cwd)} cannot be entered; starting in ${cwd}`);
  } else if (session.cwd && cwd !== session.cwd && !isUncOrDevicePath(session.cwd) && folderIsGone(session.cwd)) {
    // #3443 — a plain pane whose folder is gone: listed with `lostCwd` so
    // its pane can say once where it was.
    log('warn', `[recovery] ${session.id ?? 'session'}: stored cwd ${JSON.stringify(session.cwd)} no longer exists; starting in ${cwd}`);
    if (session.id) recoveredLostCwd.set(session.id, session.cwd);
  }
  return cwd;
}

/** Gone, not merely unreadable: a permission error is not a missing folder. */
function folderIsGone(dir: string): boolean {
  try {
    fs.statSync(dir);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

function log(level: string, msg: string, ...args: unknown[]): void {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [daemon/${level}] ${msg}`, ...args);
  try {
    const extra = args.length
      ? ' ' + args
          .map((a) => {
            if (a instanceof Error) return a.stack ?? a.message;
            if (typeof a === 'object' && a !== null) {
              try { return JSON.stringify(a); } catch { return String(a); }
            }
            return String(a);
          })
          .join(' ')
      : '';
    const line = `[${ts}] [daemon/${level}] ${msg}${extra}\n`;
    daemonLogWriter.write(level, line);
  } catch {
    // Logging must never crash the daemon.
  }
}

// Every exit JS can see leaves one line saying why; registered before the
// exit listeners that save state, so the line lands even if one of them hangs.
installExitEvidence(process, {
  log,
  ignoreError: (err) => !stdioErrorsConsumed() && isBrokenPipeError(err),
  reportDir: path.join(wmuxDir, 'crash-reports'),
});

// A main thread that stops turning leaves a file saying what it was doing, for
// the respawn that follows. Bundle line numbers mean nothing without the version.
startHangWatchdog({ logsDir: path.join(wmuxDir, 'logs'), log, version: DAEMON_VERSION ?? SPAWNED_BY_VERSION });

// === X6 resume on replay ===
// Compute the NON-persisted launch command for a supervised exec session being
// REPLAYED (recovery or supervisor restart). Returns the resume-rewritten
// command only when:
//   - the session is an exec unit (has `exec`), AND
//   - its ORIGINAL cwd still exists — resume is cwd-scoped, so a homedir
//     fallback would resume an unrelated/empty session (run fresh instead), AND
//   - the launch command is a known agent launcher (toResumeCommand rewrites it).
// Otherwise returns undefined → createSession spawns the original command.
// The persisted meta.exec.command is never affected; first launch is never
// touched (brand-new createSession callers don't call this).
//
// X6 ③: with a captured resumeBinding whose cwd still matches, the rewrite
// targets the EXACT session (`claude --resume <id>`); otherwise the agent starts
// fresh — never `--continue` / `resume --last`, which would reopen the newest
// conversation in the folder in every pane sharing it. Permission-mode restore (re-applying the
// captured `--dangerously-skip-permissions` etc.) is OPT-IN via the persisted
// `supervision.restorePermissionMode` bit (U-PERM): main sets it at CREATION
// only when the leaf declared `unattended` AND the user gave explicit unattended
// consent for the project (ProjectTrustRecord.unattended). The daemon honors
// that bit verbatim here — no trust file is read at replay (Minimal design-lock
// 2026-07-01: trust is gated at creation, consistent with how every other
// supervised replay is unconditional post-creation). Absent/false → D6 fail-safe
// (plain --resume, NO bypass flag). The pill path (explicit user
// Enter) still opts in via permissionFlagFor separately.
// X6 ③ (D5): a binding is usable for an EXACT-session resume only when its
// origin transcript still exists. A purged id turns `--resume` into a silent
// "No conversation found." (F8 — exit 0, so no exit-code fallback). We probe the
// exact stored path (slug-rule-free). Bindings with no transcriptPath (older
// captures) are treated as usable — we can't prove them dead, and `--resume`
// degrades gracefully if so.
function bindingTranscriptLives(binding: ResumeBinding | undefined): boolean {
  if (!binding) return false;
  if (!binding.transcriptPath) return true;
  return fs.existsSync(binding.transcriptPath);
}

// Every replayed agent has stopped (recovery, promotion, a supervised restart),
// so a binding still waiting for its transcript (a pinned `--session-id` that
// never got a turn) is settled before anything replays it: it gains the
// transcript its id names, or it is dropped, and the pane gets a fresh launch or
// the session picker instead of a `--resume` that finds nothing. A WSL pane's
// transcripts live in the distro, which this process does not scan.
function settledForReplay(
  id: string,
  binding: ResumeBinding | undefined,
  pane: { env?: Record<string, string>; cmd?: string; wslTarget?: unknown },
): ResumeBinding | undefined {
  if (!binding || pane.wslTarget || isWslShell(pane.cmd)) return binding;
  // A record without its environment is respawned with the daemon's: say so
  // (undefined), rather than an empty environment that names no account.
  const settled = settleStoppedBinding(binding, pane.env);
  if (settled !== binding) {
    log('info', `[resume] ${id}: ${binding.agent} conversation ${binding.sessionId} ${settled ? 'has its transcript now' : 'was never written; not resuming it'}`);
  }
  return settled ?? undefined;
}

// Settle a stored binding in place (see settledForReplay).
function settleStoredBinding(session: { id: string; resumeBinding?: ResumeBinding; env?: Record<string, string>; cmd?: string; wslTarget?: unknown }): void {
  const settled = settledForReplay(session.id, session.resumeBinding, session);
  if (settled) session.resumeBinding = settled;
  else delete session.resumeBinding;
}

function resumeLaunchCommand(
  session: {
    id: string;
    exec?: { command: string };
    cmd?: string;
    wslTarget?: DaemonState['sessions'][number]['wslTarget'];
    cwd: string;
    resumeBinding?: ResumeBinding;
    env?: Record<string,string>;
    codexRelayResume?: DaemonState['sessions'][number]['codexRelayResume'];
    supervision?: { restorePermissionMode?: boolean };
  },
  spoolBinding?: ResumeBinding,
): string | undefined {
  if (!session.exec) return undefined;
  const phoneResume = codexRelayResumeCommand({...session,env:session.env ?? {}});
  if (phoneResume !== undefined) return phoneResume;
  if (!isWslShell(session.cmd) && !fs.existsSync(session.cwd)) { // cwd gone → fresh, not wrong-target resume
    log('info', `[resume] ${session.id}: folder ${session.cwd} no longer exists; starting fresh, not resuming${session.resumeBinding ? ` ${session.resumeBinding.agent} conversation ${session.resumeBinding.sessionId}` : ''}`);
    return undefined;
  }
  // Prefer the persisted binding; fall back to a spool-captured one (the live
  // capture RPC failed, so the exact id only survived in the spool) so an exec
  // agent pane replays as `--resume <id>` instead of an ambiguous `--continue`.
  // The spool ingest runs AFTER this replay, so without consulting it here the
  // exec pane would launch with --continue before the binding lands (CodeRabbit).
  // Pick the fresher of the two by ts; toResumeCommand still applies the F7
  // cwd-match guard, and bindingTranscriptLives is the D5 probe.
  let binding = session.resumeBinding;
  if (spoolBinding && (!binding || (spoolBinding.ts ?? 0) > (binding.ts ?? 0))) {
    binding = spoolBinding;
  }
  // The agent being replayed has stopped: a binding with no transcript yet is settled first.
  binding = settledForReplay(session.id, binding, session);
  // A symlinked project: the hook's real path and the pane's logical one name
  // the same folder, so toResumeCommand's cwd match must not miss it.
  if (binding) binding = alignResumeCwd(binding, session);
  // D5: start fresh when the exact transcript is gone (pass no binding).
  const usableBinding = bindingTranscriptLives(binding) ? binding : undefined;
  // U-PERM: honor the persisted, consent-gated restore bit (set by main at
  // creation). When ON, toResumeCommand appends the captured permission flag
  // (e.g. --dangerously-skip-permissions) — but ONLY inside its binding+cwd-match
  // branch, so a purged transcript (usableBinding undefined) still yields a
  // fresh launch with no bypass (fail-safe). No trust file is read here.
  const restorePermissionMode = session.supervision?.restorePermissionMode === true;
  const rewritten = toResumeCommand(
    session.exec.command,
    usableBinding,
    session.cwd,
    restorePermissionMode ? { restorePermissionMode: true } : undefined,
  );
  if (rewritten === session.exec.command) return undefined; // not a known agent launcher / already resuming / no exact binding
  log(
    'info',
    // Differs from the no-binding form only when the exact branch was taken.
    rewritten !== toResumeCommand(session.exec.command)
      ? `X6 resume: replaying session ${session.id} as its exact conversation in ${session.cwd}` +
        (restorePermissionMode ? ' (unattended permission-mode restore ON)' : '')
      : `X6 resume: replaying session ${session.id} fresh without its pinned --session-id`,
  );
  return rewritten;
}

// === X6 ③ resume-binding spool ingest (Rung 3) ===
// Drain the durable spool the Claude hook bridge writes (~/.wmux/resume-spool/)
// when its capture RPC to wmux fails (main pipe absent during boot/restart,
// no-workspace-match, timeout). Each record is self-describing and keyed by the
// EXACT pane — WMUX_PTY_ID, the daemon session id — so we attribute it to a live
// session by id with NO cwd guessing (the per-pane correctness the live hook
// path also relies on). Applied through the same merge + F7 cwd guard + D5
// existence probe as the live capture, and ONLY when at least as fresh as any
// binding already on the session, so a stale spool can never clobber a newer
// live capture. Consumed / dead / aged records are deleted. Best-effort: never
// throws (a corrupt spool file must not fail the recovery path). Returns the
// number of bindings applied so the caller can skip the save when nothing changed.
const RESUME_SPOOL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // prune orphans after 7d

// #557: when an authed client socket vanishes without a detach RPC (GUI crash /
// Task-Manager kill), the session is stuck 'attached' — exempt from every TTL
// reaper and holding the daemon alive (the Watchdog counts live sessions). After
// this grace window with no client, demote it to 'detached' so the 8 h detached
// TTL can age it out. The grace absorbs renderer reloads / transient pipe flaps;
// a real client crash never reconnects, so it always fires.
const ATTACHED_ORPHAN_GRACE_MS = 60_000;
const KNOWN_PERMISSION_MODES: ReadonlySet<string> = new Set([
  'bypassPermissions', 'acceptEdits', 'plan', 'auto', 'default',
]);

// Validate one spool record into a {ptyId, binding} pair, or null when it is
// malformed or names an unknown agent (a hostile / stale spool file). Shared by
// the recovery-replay pre-read (readResumeSpoolMap) and the durable ingest.
function spoolRecordToBinding(rec: Record<string, unknown>): { ptyId: string; binding: ResumeBinding } | null {
  const ptyId = typeof rec.ptyId === 'string' ? rec.ptyId : null;
  const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : null;
  const cwd = typeof rec.cwd === 'string' ? rec.cwd : null;
  const agent = typeof rec.agent === 'string' ? rec.agent : 'claude';
  if (!ptyId || !sessionId || !cwd || !KNOWN_AGENT_SLUGS.has(agent)) return null;
  // #1823: a spooled rollout stem under agent 'claude' would re-poison at boot.
  if (!isPlausibleResumeSessionId(agent, sessionId)) return null;
  const permissionMode = typeof rec.permissionMode === 'string' && KNOWN_PERMISSION_MODES.has(rec.permissionMode)
    ? (rec.permissionMode as ResumeBinding['permissionMode'])
    : undefined;
  return {
    ptyId,
    binding: withCaptureTsNotAhead({
      agent,
      sessionId,
      cwd,
      ...(permissionMode ? { permissionMode } : {}),
      ...(typeof rec.transcriptPath === 'string' ? { transcriptPath: rec.transcriptPath } : {}),
      ts: typeof rec.ts === 'number' && Number.isFinite(rec.ts) ? rec.ts : 0,
    }, Date.now()),
  };
}

// Read the spool into a ptyId→binding map WITHOUT consuming it (the post-recovery
// ingestResumeSpool does the durable apply + delete). Used to feed an exec /
// supervised pane's replay launch (resumeLaunchCommand) BEFORE ingest runs, so a
// spool-only binding still produces `--resume <id>` instead of an ambiguous
// `--continue` (CodeRabbit). cwd-match + D5 are applied by resumeLaunchCommand.
function readResumeSpoolMap(): Map<string, ResumeBinding> {
  const out = new Map<string, ResumeBinding>();
  const dir = path.join(wmuxDir, 'resume-spool');
  let names: string[];
  try {
    if (!fs.existsSync(dir)) return out;
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue; // skips *.json.tmp (ends with .tmp)
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf-8')) as Record<string, unknown>;
      const parsed = spoolRecordToBinding(rec);
      if (parsed) out.set(parsed.ptyId, parsed.binding);
    } catch { /* skip corrupt — ingestResumeSpool drops it on its pass */ }
  }
  return out;
}

function ingestResumeSpool(
  sessionManager: DaemonSessionManager,
  stateWriter: StateWriter,
): number {
  const dir = path.join(wmuxDir, 'resume-spool');
  let names: string[];
  try {
    if (!fs.existsSync(dir)) return 0;
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let applied = 0;
  for (const name of names) {
    // Prune an abandoned temp from a crashed bridge write. The bridge now uses a
    // UNIQUE temp name (pid+uuid) so a crash leaks one orphan that nothing
    // overwrites; spool writes are atomic and instant, so anything older than a
    // minute is dead (CodeRabbit).
    if (name.endsWith('.json.tmp')) {
      try {
        const tmpPath = path.join(dir, name);
        if (Date.now() - fs.statSync(tmpPath).mtimeMs > 60_000) fs.unlinkSync(tmpPath);
      } catch { /* ignore */ }
      continue;
    }
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const drop = (): void => { try { fs.unlinkSync(file); } catch { /* ignore */ } };
    let rec: Record<string, unknown>;
    let mtimeMs = 0;
    try {
      rec = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
      try { mtimeMs = fs.statSync(file).mtimeMs; } catch { /* ignore */ }
    } catch {
      drop(); // corrupt / partial write — never let it wedge the drain
      continue;
    }
    // Validate + bound unknown agents (codex P2): a malformed / hostile record
    // never becomes a durable binding.
    const parsed = spoolRecordToBinding(rec);
    if (!parsed) { drop(); continue; }
    const { ptyId } = parsed;
    let { binding } = parsed;

    const managed = sessionManager.getSession(ptyId);
    if (!managed) {
      // No live session owns this ptyId yet — a cap-skipped / not-yet-recovered
      // pane. Keep the record until it ages out so a later launch can use it.
      if (Date.now() - mtimeMs > RESUME_SPOOL_MAX_AGE_MS) drop();
      continue;
    }
    // F7: `--resume` is cwd-scoped, so the capture's origin cwd must match the
    // recovered pane's cwd; a mismatch would dead-end (offer --continue instead).
    // Normalized compare so a drive-case / trailing-slash diff isn't a false miss.
    binding = alignResumeCwd(binding, managed.meta);
    if (normalizeResumeCwd(binding.cwd) !== normalizeResumeCwd(managed.meta.cwd)) { drop(); continue; }
    const prev = managed.meta.resumeBinding;
    // Never clobber: for a DIFFERENT conversation, only a strictly-newer spool
    // wins (ts tiebreak). For the SAME conversation the spool is redundant — its
    // durable fields can only be staler than the live one (mergeResumeBinding
    // keeps permissionMode sticky), and setResumeBinding's durable-change check
    // omits ts, so the persisted ts can lag a same-session live update; skipping
    // by sessionId avoids an older spool overwriting it (codex P2).
    // ...and never let a provisional (no-transcript) spool replace an existing
    // transcript-derived binding for a different session (codex P2, mirrors the
    // live setResumeBinding guard).
    if (prev && (prev.sessionId === binding.sessionId || prev.ts >= binding.ts
        || (hasAuthoritativeTranscript(prev) && !hasAuthoritativeTranscript(binding)))) { drop(); continue; }

    // D5: a purged origin transcript makes `--resume` a silent "No conversation
    // found." — drop the record (the pill can still degrade to --continue).
    if (!bindingTranscriptLives(binding)) { drop(); continue; }
    // A Codex record binds only with its rollout, like a live notify: a spooled
    // title-thread id would otherwise bind path-less at boot.
    let admitted = binding;
    if (binding.agent === 'codex') {
      const decision = admitCodexCapture(ptyId, prev, binding, managed.meta.env, null);
      if (!decision.apply) { drop(); continue; }
      admitted = decision.binding;
    }

    managed.meta.resumeBinding = mergeResumeBinding(prev, admitted);
    // Rung 1 parity: a spooled capture also proves the pane ran claude, so it
    // arms the pill gate even if no live banner was ever detected. (binding.agent
    // is already a KNOWN_AGENT_SLUG — validated in spoolRecordToBinding.)
    if (!managed.meta.lastDetectedAgent) {
      managed.meta.lastDetectedAgent = binding.agent as AgentSlug;
    }
    drop();
    applied++;
    log('info', `X6 resume-spool: ingested binding for ${ptyId} (session ${binding.sessionId.slice(0, 8)})`);
  }
  if (applied > 0) stateWriter.saveImmediate(buildState(sessionManager));
  return applied;
}

// === PID / Lock helpers ===

/**
 * Three-state liveness probe for the daemon lock (Defect-1 of the split-brain
 * chain). A probe FAILURE — `tasklist` stalling under Defender/CPU/WMI load, or
 * an exec error — is `unknown`, NEVER `dead`. The prior boolean form read that
 * flaky failure as "process absent" (catch → false), letting a second daemon
 * treat a LIVE daemon's lock as stale and stomp it (duplicate-daemon →
 * session-pipe EADDRINUSE → terminal reset). Only positive confirmation of death
 * authorizes reclaiming the lock (see lockOwnerIsReclaimable). Mirrors the
 * launcher-side checkProcessLiveness so both processes share one contract
 * (src/shared/processLiveness).
 */
async function processLiveness(pid: number): Promise<ProcessLiveness> {
  if (process.platform === 'win32') {
    // The process handle first, as the launcher asks it (#2774): a terminated
    // process can stay listed by tasklist while its last handles close.
    const fromHandle = handleLiveness(pid);
    if (fromHandle !== 'unknown') return fromHandle;
    // process.kill(pid, 0) is unreliable on Windows — it succeeds for stale PIDs
    // — so probe with tasklist. A thrown probe leaves stdout null → unknown.
    let stdout: string | null = null;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires -- keep this optional dependency lazy
      const { execFile } = require('child_process');
      // eslint-disable-next-line @typescript-eslint/no-var-requires -- keep this optional dependency lazy
      const { promisify } = require('util');
      const execFileAsync = promisify(execFile);
      const systemRoot = process.env.SystemRoot || 'C:\\Windows';
      const tasklist = path.join(systemRoot, 'System32', 'tasklist.exe');
      const res = await execFileAsync(
        tasklist,
        ['/fi', `PID eq ${pid}`, '/fo', 'csv', '/nh'],
        { encoding: 'utf-8', timeout: 3000, windowsHide: true },
      );
      stdout = res.stdout as string;
    } catch {
      stdout = null; // timeout / exec failure → unknown (NOT dead)
    }
    return classifyTasklistOutput(pid, stdout);
  }
  try {
    process.kill(pid, 0);
    return classifyKillOutcome(undefined);
  } catch (err: unknown) {
    return classifyKillOutcome((err as NodeJS.ErrnoException | undefined)?.code);
  }
}

/**
 * Kill a shell process and everything under it (#646).
 *
 * Used whenever we discover a shell that wmux has already stopped accounting
 * for — a phantom PTY exit, or a persisted tombstone whose pid still answers.
 * The whole TREE has to go, not just the shell: the thing actually burning RAM
 * and API quota is the agent running inside it, and killing the shell alone
 * would reparent that child and leave the orphan behind.
 *
 * Best-effort by construction. Failure is logged and swallowed: the caller is
 * on its way to marking the session dead either way, and throwing here would
 * cost the other sessions (the daemon's uncaughtException handler treats three
 * repeats as fatal).
 */
async function reapProcessTree(pid: number, reason: string): Promise<void> {
  try {
    if (process.platform === 'win32') {
      // eslint-disable-next-line @typescript-eslint/no-var-requires -- keep this optional dependency lazy
      const { execFile } = require('child_process');
      // eslint-disable-next-line @typescript-eslint/no-var-requires -- keep this optional dependency lazy
      const { promisify } = require('util');
      const execFileAsync = promisify(execFile);
      const systemRoot = process.env.SystemRoot || 'C:\\Windows';
      const taskkill = path.join(systemRoot, 'System32', 'taskkill.exe');
      await execFileAsync(taskkill, ['/pid', String(pid), '/T', '/F'], {
        encoding: 'utf-8',
        timeout: 5000,
        windowsHide: true,
      });
    } else {
      // The PTY child leads its own process group, so the negative pid takes
      // its descendants with it. If it somehow isn't a group leader (ESRCH /
      // EPERM), fall back to the process alone rather than giving up.
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        process.kill(pid, 'SIGKILL');
      }
    }
    log('info', `[reap] killed process tree for pid ${pid} (${reason})`);
  } catch (err) {
    log('warn', `[reap] failed to kill process tree for pid ${pid} (${reason}):`, err);
  }
}

/**
 * Confirm the pid really is the shell we spawned, then reap it (#646).
 *
 * Every reaping path goes through here, because a pid is not an identity: an
 * exited shell's pid can be handed to an unrelated process, and both reaping
 * paths kill an entire process TREE. Killing the wrong one takes out a user's
 * own shell and everything running in it.
 *
 * Strongest available evidence wins, and a recorded creation time is
 * authoritative when present — the executable-name check must never override
 * a mismatch, since a recycled pid running `powershell.exe` would sail through
 * it. When nothing confirms the pid, the kill is SKIPPED and logged; the
 * caller still completes whatever bookkeeping it was doing.
 *
 * Returns whether the reap was authorized.
 */
async function reapIfIdentityConfirmed(opts: {
  pid: number;
  cmd: string;
  storedCreatedAtFt?: string;
  storedStartTime?: string;
  storedStartKernel?: string;
  reason: string;
}): Promise<boolean> {
  // Windows reads the FILETIME and the executable natively, in one read
  // (#2398); posix keeps `ps -o lstart=` and `ps -o comm=`.
  const win32 = process.platform === 'win32';
  let now: { currentCreatedAtFt: bigint | null; currentStartTime: string | null; currentStartKernel?: string | null; currentGone: boolean; looksLikeOurShell: boolean };
  if (win32) {
    now = { ...readWin32ReapIdentity(opts.pid, opts.cmd), currentStartTime: null };
  } else {
    // Read before and after the start-time read, and kept only when both agree: one process.
    const kernelBefore = kernelStartOf(opts.pid);
    const [startRead, looksLikeOurShell] = await Promise.all([
      readPosixStartTime(opts.pid),
      // Only consulted when no creation time was recorded, but probing both in
      // parallel keeps the slow path off the critical path of the common case.
      isOurShellProcess(opts.pid, opts.cmd),
    ]);
    const currentStartKernel = kernelBefore !== null && kernelBefore === kernelStartOf(opts.pid) ? kernelBefore : null;
    now = { currentCreatedAtFt: null, currentStartTime: startRead.value, currentStartKernel, currentGone: startRead.gone, looksLikeOurShell };
  }
  const { currentCreatedAtFt, currentStartTime, looksLikeOurShell } = now;
  const identity = classifyReapIdentity({
    storedCreatedAtFt: opts.storedCreatedAtFt,
    storedStartTime: opts.storedStartTime,
    storedStartKernel: opts.storedStartKernel,
    ...now,
  });
  if (identity === 'gone') {
    // Nothing to kill, and not a refusal: counting these as unconfirmed
    // identities is what made the refusal counts unreadable.
    log('info', `[reap] pid ${opts.pid} already exited (${opts.reason})`);
    return false;
  }
  if (!mayReap(identity)) {
    const current = win32 ? currentCreatedAtFt?.toString() : currentStartTime;
    log(
      'warn',
      `[reap] refusing to kill pid ${opts.pid} (${opts.reason}): identity unconfirmed ` +
        `(storedCreatedAtFt=${opts.storedCreatedAtFt ?? 'none'} storedStartTime=${opts.storedStartTime ?? 'none'} ` +
        `currentStartTime=${current ?? 'unknown'} ` +
        (win32 ? '' : `storedStartKernel=${opts.storedStartKernel ?? 'none'} currentStartKernel=${now.currentStartKernel ?? 'unknown'} `) +
        `looksLikeOurShell=${looksLikeOurShell} cmd=${opts.cmd}) — the pid may belong to another process now`,
    );
    return false;
  }
  // Say which evidence authorized the kill: 'start-time' is proof,
  // 'heuristic' is the weaker executable-name match we accept only for
  // records written before creation times were recorded.
  log('info', `[reap] identity=${identity} authorized killing pid ${opts.pid} (${opts.reason})`);
  await reapProcessTree(opts.pid, opts.reason);
  return true;
}

/** Check if a PID belongs to the shell process we originally spawned (posix;
 *  Windows reads it with the creation time in readWin32ReapIdentity).
 *  Prevents killing unrelated processes after PID recycling (e.g. reboot). */
async function isOurShellProcess(pid: number, expectedCmd: string): Promise<boolean> {
  try {
    // Linux: /proc/<pid>/comm, the name `ps -o comm=` prints; `ps` when it cannot be read.
    const proc = procComm(pid);
    if (proc && proc.value === null) return false;
    let actualCmd = proc?.value?.trim();
    if (actualCmd === undefined) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires -- keep this optional dependency lazy
      const { execFile } = require('child_process');
      // eslint-disable-next-line @typescript-eslint/no-var-requires -- keep this optional dependency lazy
      const { promisify } = require('util');
      const execFileAsync = promisify(execFile);
      const { stdout } = await execFileAsync('ps', ['-o', 'comm=', '-p', String(pid)], {
        encoding: 'utf-8', timeout: 3000,
      });
      actualCmd = (stdout as string).trim();
    }
    const expectedBase = path.basename(expectedCmd);
    return actualCmd === expectedBase || actualCmd.includes(expectedBase);
  } catch {
    // If we can't determine, err on the side of caution — don't kill
    return false;
  }
}

/** Set when acquireLock() refused because a daemon confirmed ALIVE holds the lock. */
let lockHeldByLiveDaemon = false;

async function acquireLock(): Promise<boolean> {
  const dir = getWmuxDir();
  if (!fs.existsSync(dir)) {
    // Note: mode is no-op on Windows; use icacls for NTFS ACLs
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // The directory may predate this daemon (created by the CLI or the desktop
  // app under a looser umask); keep it private either way.
  const dirMode = tightenWmuxDirMode(dir);
  if (dirMode === 'tightened' || dirMode === 'failed' || dirMode === 'foreign-owner') {
    log(dirMode === 'tightened' ? 'info' : 'warn', `[security] wmux data directory permissions: ${dirMode}`);
  }

  // Attempt exclusive lock file creation to prevent race conditions
  try {
    const fd = fs.openSync(LOCK_FILE, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      // Lock file exists — check if the owning process is still alive
      let ours = false;
      try {
        const existingPid = parseInt(fs.readFileSync(LOCK_FILE, 'utf-8').trim(), 10);
        // Our own pid: this process was the last daemon and is now the next
        // one (paneHandover.ts), or a dead daemon had the pid before us. The
        // file stays: without it for a moment, another start could take it.
        ours = existingPid === process.pid;
        if (!isNaN(existingPid) && !ours) {
          // 3-state liveness (Defect-1 fix): a probe FAILURE is `unknown`, never
          // `dead`. The lock is reclaimable ONLY on positive confirmation of
          // death — `alive` OR `unknown` (a flaky tasklist) means "assume a live
          // daemon holds it, do not stomp its lock and spawn a second daemon."
          const liveness = await processLiveness(existingPid);
          if (!lockOwnerIsReclaimable(liveness)) {
            log('error', `Another daemon holds the lock (PID ${existingPid}, liveness=${liveness})`);
            lockHeldByLiveDaemon = liveness === 'alive';
            return false;
          }
          // tasklist says not running — but could be a tasklist failure.
          // Use bootId comparison as a fallback: if bootId matches the saved state,
          // the lock is truly stale (same boot, process gone).
          // If bootId differs, it's definitely stale (reboot happened).
          //
          // This one-shot StateWriter intentionally omits the suspended-TTL
          // config — acquireLock() runs before loadConfig(), so it isn't
          // available yet. Safe: we only read savedState.bootId here and
          // discard the pruned session list; the authoritative, config-driven
          // prune runs on the main StateWriter during recovery (codex #3 —
          // both startup paths handled).
          const stateWriter = new StateWriter(wmuxDir);
          const savedState = stateWriter.load();
          const currentBoot = await getBootId();
          if (savedState.bootId && savedState.bootId !== currentBoot) {
            log('info', `Boot ID changed — lock is stale (reboot detected)`);
          }
        }
        // Stale lock — owning process is dead, remove and retry
        if (!ours) {
          log('warn', `Removing stale lock file (PID ${existingPid})`);
          fs.unlinkSync(LOCK_FILE);
        }
      } catch {
        // Corrupted lock file — remove and retry
        try { fs.unlinkSync(LOCK_FILE); } catch { /* ignore */ }
      }
      // Retry exclusive create after removing stale lock
      try {
        if (!ours) {
          const fd = fs.openSync(LOCK_FILE, 'wx');
          fs.writeSync(fd, String(process.pid));
          fs.closeSync(fd);
        }
      } catch {
        log('error', 'Failed to acquire lock after cleanup');
        return false;
      }
    } else {
      log('error', 'Failed to create lock file:', err);
      return false;
    }
  }

  // Write PID file (separate from lock for backward compat). Renamed into place:
  // the launcher already wrote one (claimSpawnedDaemonFiles) that other
  // starters may be reading, and a truncating write would show them it empty.
  // Fatal, as the plain write it replaced was, once the in-place fallback
  // fails too: we hold the lock, but daemon.pid may name another starter's child.
  if (!replaceFileOrWrite(PID_FILE, String(process.pid), (msg) => log('warn', msg))) {
    throw new Error(`Failed to write ${PID_FILE}`);
  }
  // Issue #546 — boot-progress marker. The window between this line and
  // `daemon-pipe` being written is the whole problem: we are alive and own the
  // lock, but we cannot answer a ping (no pipe yet), and cold recovery of a
  // large session set runs ~19-23 s. The launcher's reuse path used to read
  // that silence as "wedged" and SIGKILL us after ~1.9 s. This marker is the
  // reuse-path equivalent of the spawn path's `isChildAlive` (#537 / #543).
  //
  //   acquireLock()            recoverSessions()          "Daemon ready"
  //        │                    (~19-23 s, no pipe)             │
  //        ├── daemon.pid ──────────────────────────────────────┤
  //        ├── daemon-booting ──────────────────────────────────┤ (unlinked)
  //        │                                                    ├── daemon-pipe
  //        └───────────── launcher must NOT kill in here ───────┘
  //
  // The launcher normally wrote daemon.pid and this marker with our PID right
  // after spawn (claimSpawnedDaemonFiles), so the time before this line is
  // covered too. Holding the lock, we overwrite both: when two starters raced,
  // the files may name the other starter's child, which lost the lock.
  //
  // Written once, never re-touched: the launcher trusts it on existence + PID
  // liveness, not freshness. A freshness gate would re-create the very bug —
  // recovery is a long await chain, so a busy event loop can delay a periodic
  // touch and a healthy daemon would read as stale. Elapsed time is bounded on
  // the launcher side by DAEMON_READY_HARD_CEILING_MS instead. A marker
  // orphaned by a hard crash is self-invalidating: its PID is dead.
  // Renamed into place, like the pid file: a launcher waiting on the marker
  // reads an empty one as "boot finished". Non-fatal (a failure is logged):
  // without the marker the launcher just falls back to the old
  // escalated-reping-then-kill behavior. Never block boot on it.
  replaceFileOrWrite(BOOT_MARKER_FILE, String(process.pid), (msg) => log('warn', msg));
  return true;
}

/** Issue #546 — drop the boot-progress marker once we can answer pings, and on
 *  every teardown path. Only our own marker. Idempotent; never throws. */
function clearBootMarker(): void {
  unlinkIfContent(BOOT_MARKER_FILE, String(process.pid));
}

/** The pipe name this daemon wrote to `daemon-pipe`, once it has. */
let writtenPipeName: string | null = null;

/** Remove the files this daemon wrote, and only those (releaseDaemonFiles). */
function releaseLock(): void {
  releaseDaemonFiles(wmuxDir, process.pid, writtenPipeName);
}

/** The children of the daemon that turned into this one (macOS, Linux). Taken out of the environment, which every pane gets. */
const LEFT_CHILDREN_ENV = 'WMUX_DAEMON_LEFT_CHILDREN';
const leftChildren = (process.env[LEFT_CHILDREN_ENV] ?? '').split(',').map(Number).filter((pid) => Number.isInteger(pid) && pid > 1);
delete process.env[LEFT_CHILDREN_ENV];

/** Until the next daemon is up, nobody may take the silence for a dead one and start another. */
function keepLockForNext(): void {
  try { fs.writeFileSync(BOOT_MARKER_FILE, String(process.pid)); } catch { /* the lock still holds */ }
}

/** How long a daemon that leaves its panes may take to save them. Below the app's wait for its answer (HANDOVER_BUDGET_MS). */
const HANDOVER_SHUTDOWN_LIMIT_MS = 20_000;
/** Beside it: how long the next daemon's paused panes may take to be on disk. */
const PAUSES_SAVE_LIMIT_MS = 2_000;

/** Turn into the next daemon, panes and all (paneHandover.ts). Never returns: Node ends the process when it cannot. */
function becomeNextDaemon(next: NextDaemon): void {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...process.env, ...stderrFlagForNextDaemon(), ...next.env })) if (value !== undefined) env[key] = value;
  // Helpers of this daemon that still run or were not collected yet: the next one does it.
  try { env[LEFT_CHILDREN_ENV] = loadNativeTerminalCore('pane-handover-v1').ownChildren?.().join(',') ?? ''; } catch { /* they stay until that daemon ends */ }
  log('info', `[handover] this process goes on as the next daemon: ${next.file}`);
  paneTreePausesRef?.saveForNext();
  // An exec runs no exit hook, and the lines still held in memory go with this image.
  daemonLogWriter.flush();
  process.execve!(next.file, [next.file, ...next.args], env);
}

/** Why this process could not turn into `next`, or null. Asked first: a failed exec ends it. */
function cannotBecome(next: NextDaemon | null): string | null {
  if (!next || typeof process.execve !== 'function') return 'no next daemon to become';
  try {
    fs.accessSync(next.file, fs.constants.X_OK);
    for (const arg of next.args) if (path.isAbsolute(arg)) fs.accessSync(arg, fs.constants.R_OK);
    return null;
  } catch (err) {
    return `the next daemon cannot run: ${err instanceof Error ? err.message : String(err)}`;
  }
}

// === Session recovery ===

/**
 * The end of boot recovery for one pane it respawned, after the spool ingest
 * (#3049: also the promote of a held user shell, so that shell comes back with
 * the resume offer boot would have given it). Settles the binding the ingest
 * may have landed, flags an agent pane for the resume pill with its guarded
 * exact binding, and keeps the in-flight turn mark only while the agent's
 * transcript still shows that turn open.
 */
function finishRecoveredPane(sessionManager: DaemonSessionManager, recoveredId: string): void {
  const managed = sessionManager.getSession(recoveredId);
  if (!managed) return;
  const m = managed.meta;
  // Again after the spool ingest, which can land a binding still waiting for
  // its transcript: the pill must offer the picker, not a dead `--resume`.
  const settledBinding = settledForReplay(recoveredId, m.resumeBinding, m);
  if (settledBinding) m.resumeBinding = settledBinding;
  else delete m.resumeBinding;
  // Its last agent was a custom one: that one's session picker is offered
  // (nothing typed, nothing continued), not an older registry agent's resume.
  const custom = customResumeOffer(m);
  if (custom) {
    recoveredCustomAgents.set(recoveredId, custom);
    delete m.resumeContinuePending;
    return;
  }
  const offer = resumeOfferForRecovered(m);
  if (!offer) {
    delete m.resumeContinuePending;
    return;
  }
  recoveredAgentShellIds.set(recoveredId, offer as AgentSlug);
  // Surface the EXACT-session binding ONLY when its captured cwd still matches
  // the recovered session's cwd (F7 — `--resume` is cwd-scoped) AND its origin
  // transcript still exists (D5 — a purged id is a dead-end). Either miss drops
  // the pill to the agent's session picker (#1946).
  if (isUsableResumeBinding(m.resumeBinding) && normalizeResumeCwd(m.resumeBinding.cwd) === normalizeResumeCwd(m.cwd) && bindingTranscriptLives(m.resumeBinding)) {
    recoveredResumeBindings.set(recoveredId, m.resumeBinding);
  }
  // Set from the OLD record in the carry-forward, and kept only while the
  // agent's own transcript still shows that turn open: a turn the user
  // interrupted, or one that finished, is not continued.
  if (m.resumeContinuePending && recordedTurnStillOpen(recoveredResumeBindings.get(recoveredId) ?? m.resumeBinding, m.env)) {
    recoveredWasRunning.add(recoveredId);
  } else delete m.resumeContinuePending;
}

// ConPTY error-87 retries for a recovered session's spawn (see the loop in
// recoverSessions); a held user shell's promote gets the same budget (#3049).
const RECOVERY_PTY_RETRIES = 8;
/** This daemon went on with panes a crashed one left (paneHandover.ts). */
let tookFromCrash = false;

/**
 * Goes on with the panes the daemon before this one left (paneHandover.ts).
 * Returns the ids of those it took. The rest of `sessions` is recovered as
 * after any restart; a left pane that cannot be taken has its shell stopped
 * first, so two never run side by side.
 */
async function adoptPanes(
  left: PanesToTake,
  sessions: DaemonSession[],
  sessionManager: DaemonSessionManager,
  processMonitor: ProcessMonitor,
  stateWriter: StateWriter,
): Promise<Set<string>> {
  const adopted = new Set<string>();
  const tried = new Set<string>();
  for (const session of sessions) {
    const handed = left.of(session);
    if (!handed || session.state === 'dead') continue;
    tried.add(session.id);
    try {
      if (handed.pid !== session.pid) throw new Error(`it holds pid ${handed.pid}, not ${session.pid}`);
      let scrollbackData: Buffer | undefined;
      // The last daemon may not have finished saving this pane's text: then the last snapshot's is still there.
      // Read or not, the pane goes on.
      const dump = session.bufferDumpPath ?? stateWriter.getBufferDumpPath(session.id);
      try { if (fs.existsSync(dump)) scrollbackData = readBufferDump(dump); } catch (err) { log('warn', `[handover] pane ${session.id} goes on without its text:`, err); }
      const pane = sessionManager.adoptSession({
        id: session.id,
        cmd: session.cmd,
        wslTarget: session.wslTarget,
        ...(session.args ? { args: session.args } : {}),
        cwd: session.cwd,
        spawnCwd: session.spawnCwd,
        env: session.env,
        cols: session.cols,
        rows: session.rows,
        agent: session.agent,
        incarnationId: session.incarnationId,
        createdAt: session.createdAt,
        lastActivity: session.lastActivity,
        deadTtlHours: session.deadTtlHours,
        exec: session.exec,
        supervision: session.supervision,
        scrollbackData,
        modesBefore: session.runsOn?.modes,
        commandRuns: session.runsOn?.commandRuns,
        signInEnv: session.signInEnv,
      }, ({ command, cols, rows }) => adoptTerminalPty(left.holder, handed.pane, command, { cols, rows }));
      processMonitor.watch(pane.id, pane.pid, () => {
        const managed = sessionManager.getSession(pane.id);
        if (managed && managed.meta.state !== 'dead' && managed.meta.state !== 'suspended') {
          managed.meta.state = 'dead';
          sessionManager.emit('session:died', { id: pane.id, exitCode: null, reason: 'recovery' });
        }
      });
      // After a crash it stays until the next periodic dump: it is all there is.
      if (session.bufferDumpPath && !left.crashed) removeBufferDump(session.bufferDumpPath);
      adopted.add(session.id);
      panesTakenOver.set(session.id, session.runsOn?.wslAgent);
      // Not after a crash: the save may be older than a continue already sent, or switched off.
      if (session.runsOn?.usageLimit && !left.crashed) usageLimitsTakenOver.set(session.id, session.runsOn.usageLimit);
    } catch (err) {
      log('warn', `[handover] pane ${session.id} could not be taken over; restoring it instead:`, err);
      await reapIfIdentityConfirmed({ pid: session.pid, cmd: session.cmd, storedCreatedAtFt: session.pidCreatedAtFt,
        storedStartTime: session.pidStartTime, storedStartKernel: session.pidStartKernel, reason: `failed handover of ${session.id}` });
    }
  }
  // Before anything else opens a file: these are named by their descriptors.
  if (!left.crashed) for (const [id, { pane }] of left.panes) if (!tried.has(String(id))) left.holder.giveUp?.(pane);
  if (!left.done()) log('warn', '[handover] the pane reaper could not be told; it ends the panes nobody took by itself');
  log('info', `[handover] took over ${adopted.size} of ${left.panes.size} pane(s)${left.crashed ? ' of a crashed daemon' : ''}, still running`);
  return adopted;
}

async function recoverSessions(
  stateWriter: StateWriter,
  sessionManager: DaemonSessionManager,
  processMonitor: ProcessMonitor,
  maxRecover: number,
): Promise<void> {
  const { status: stateLoadStatus, state } = stateWriter.loadWithStatus();
  let changed = false;
  const recoveredIds = new Set<string>();
  // No Rust terminal module: nothing can start on this boot (there is no other
  // engine). Every session is held below with its scrollback, and recovered
  // on the next boot that has the module.
  const terminalCoreMissing = terminalCoreLoadError();
  if (terminalCoreMissing !== null) {
    log('warn', `[recovery] the terminal core did not load (${terminalCoreMissing}); holding every session until it does`);
  }
  // X6 ③ (CodeRabbit): pre-read the spool (no consume) so an exec/supervised agent
  // pane whose exact binding only exists in the spool replays as `--resume <id>`,
  // not `--continue`. The post-recovery ingestResumeSpool still does the durable
  // apply + cleanup; this just makes the binding available at replay-launch time.
  const spoolBindings = readResumeSpoolMap();
  // Read before the automation engine starts and rewrites interrupted runs.
  const automationRunPtyIds = recordedRunPtyIds(wmuxDir);
  // #3049 — the user shells main listed (shared/userShellHolds.ts).
  const holds = readUserShellHolds(path.join(wmuxDir, USER_SHELL_HOLDS_FILE));
  let heldCount = 0;

  // Detect reboot: if bootId changed, all old PIDs are stale — skip kill attempts
  const currentBootId = await getBootId();
  const storedBootId = comparableBootId(state.bootId);
  const liveBootId = comparableBootId(currentBootId);
  const rebooted = storedBootId != null && liveBootId != null && storedBootId !== liveBootId;
  // #646: `rebooted` is "we can prove a reboot happened", so a state file with
  // no bootId at all (written by a pre-bootId build, or lost) reads as false —
  // fine for the kill-stale-pid paths it was written for, fatal for tombstone
  // reconciliation, which would then taskkill a recycled pid after a real
  // reboot. Reconciliation needs the opposite claim: proof that we are on the
  // SAME boot, which requires the bootId to exist AND match.
  const sameBootProven = isSameBootProven(storedBootId, liveBootId);
  if (rebooted) {
    log('info', `Boot ID changed (${state.bootId} → ${currentBootId}) — reboot detected, skipping PID kills`);
  }

  // Recovery summary up front so the daemon log makes the outcome legible after
  // an OS reboot: how many sessions the state file carried and their states.
  // "loaded 0 session(s)" here means the state file was empty/lost (persistence
  // failure) — distinct from sessions loading but failing to spawn below.
  {
    const byState: Record<string, number> = {};
    for (const s of state.sessions) byState[s.state] = (byState[s.state] ?? 0) + 1;
    log(
      'info',
      `[recovery] loaded ${state.sessions.length} session(s) from state ` +
        `(${JSON.stringify(byState)}), rebooted=${rebooted}, bootId=${currentBootId}`,
    );
  }

  // Pick the MAX_RECOVER_SESSIONS most recently active sessions and skip
  // the rest. Skipped sessions stay in state.sessions verbatim and can be
  // recovered on a later launch once the live count drops, or get reaped
  // by SUSPENDED_TTL_HOURS in StateWriter.load if they keep idling.
  // Cap is independent of MAX_SESSIONS so the user always has headroom
  // to create new panes after a heavy session.
  const { recoverableIds, cappedCount } = selectRecoverableSessions(
    state.sessions,
    maxRecover,
  );
  if (cappedCount > 0) {
    log(
      'warn',
      `Recovery cap: ${recoverableIds.size + cappedCount} eligible sessions, recovering ${recoverableIds.size} most recent. ${cappedCount} kept suspended for next launch (or pruned by 7-day TTL).`,
    );
  }

  // Panes the last daemon left running for this one (paneHandover.ts).
  const taken = terminalCoreMissing === null
    ? takePanes({
      file: HANDOVER_FILE,
      log,
      open: (pid, created) => new (loadNativeTerminalCore('pane-handover-v1').PaneHolder!)(pid, created),
      sessions: state.sessions,
      createdAt: (pid) => readWin32ReapIdentity(pid, '').currentCreatedAtFt?.toString() ?? null,
    })
    : null;

  // A crash asks nobody first (handoverBlocker): what depended on the dead
  // daemon is recovered as after any crash, its old shell stopped below. A
  // Codex pane runs through a relay in the daemon.
  const left = taken && taken.crashed ? {
    ...taken,
    of: (s: { id: string }) => {
      const session = state.sessions.find((x) => x.id === s.id);
      const lost = automationRunPtyIds.has(s.id) || session?.codexRelayResume !== undefined || agentRow(session?.lastDetectedAgent)?.daemonRelay === true;
      return lost ? undefined : taken.of(s);
    },
  } : taken;
  tookFromCrash = left?.crashed === true;
  const keptPids = keptShellPids(left, state.sessions);

  // Stop each live session's previous shell if it is still running and is
  // ours. Each check costs a tasklist call, plus a process probe when the pid
  // is alive: 0.6-1.2 s per session on Windows. Asked one at a time inside the
  // loop below, a 25-pane recovery kept the daemon from answering for 25 s
  // ("Restoring panes..." the whole time). Run them up front, a few at a time;
  // each one confirms the identity and kills right after that check, and the
  // loop waits for a session's entry before recreating it. WSL and
  // scheduled-run sessions keep their own paths below.
  // The sessions the cap skipped come last: only their promote waits for them.
  const leftoverShells = rebooted
    ? new Map<string, Promise<void>>()
    : startLeftoverShellReaps(
      state.sessions.filter((s) =>
        s.state !== 'dead' && s.state !== 'suspended'
        && !automationRunPtyIds.has(s.id) && !isWslShell(s.cmd) && !keptPids.has(s.pid)
        && leftoverReapEligible(s, sameBootProven))
        .sort((a, b) => Number(recoverableIds.has(b.id)) - Number(recoverableIds.has(a.id))),
      {
        limit: 6,
        isAlive: (pid) => ProcessMonitor.isAlive(pid),
        reap: (s) => reapIfIdentityConfirmed({
          pid: s.pid,
          cmd: s.cmd,
          storedCreatedAtFt: s.pidCreatedAtFt,
          storedStartTime: s.pidStartTime,
          storedStartKernel: s.pidStartKernel,
          reason: `recovery of ${s.id}`,
        }),
      },
    );
  leftoverShellStops = leftoverShells;
  // A WSL shell the previous daemon left running on this same boot: stopped,
  // identity-checked, before its record becomes a placeholder (the reaps above
  // leave WSL out). Whether the placeholder is then held or promoted later,
  // nothing may start a second shell beside the first.
  const reapWslSurvivor = async (session: DaemonSession): Promise<void> => {
    if (rebooted || session.state === 'suspended' || !leftoverReapEligible(session, sameBootProven)) return;
    if (keptPids.has(session.pid)) return;
    await reapIfIdentityConfirmed({ pid: session.pid, cmd: session.cmd,
      storedCreatedAtFt: session.pidCreatedAtFt, storedStartTime: session.pidStartTime, storedStartKernel: session.pidStartKernel,
      reason: `WSL recovery of ${session.id}` });
  };

  // Before anything below starts a shell.
  const adoptedIds = left ? await adoptPanes(left, state.sessions, sessionManager, processMonitor, stateWriter) : new Set<string>();
  for (const id of adoptedIds) recoveredIds.add(id);
  if (leftChildren.length > 0) {
    const shells = new Set([...adoptedIds].map((id) => sessionManager.getSession(id)?.meta.pid));
    try { loadNativeTerminalCore('pane-handover-v1').collectChildren?.(leftChildren.filter((pid) => !shells.has(pid))); } catch { /* they stay until this daemon ends */ }
  }
  if (adoptedIds.size > 0) changed = true;

  for (const session of state.sessions) {
    if (adoptedIds.has(session.id)) continue;
    if (session.state === 'dead') {
      // #646: a tombstone is supposed to mean "the process is gone". Before
      // this fix a phantom PTY exit could write one while the shell kept
      // running, and because recovery skips dead records the orphan was
      // invisible to every census — reporters found shells outliving their
      // daemon by 11–12 days. Reconcile here: PROVEN same boot (so the pid
      // cannot have been recycled), pid still alive, and it really is our
      // shell → it is an orphan of that bug, so reap it.
      if (!keptPids.has(session.pid) && shouldReconcileTombstone(session, { sameBootProven, alive: isPidAlive })) {
        const pid = session.pid;
        const reaped = await reapIfIdentityConfirmed({
          pid,
          cmd: session.cmd,
          storedCreatedAtFt: session.pidCreatedAtFt,
          storedStartTime: session.pidStartTime,
          storedStartKernel: session.pidStartKernel,
          reason: `tombstone reconciliation of session ${session.id}`,
        });
        if (reaped) {
          log('info', `[recovery] reconciled tombstone ${session.id}: pid ${pid} was still alive`);
        }
      }
      continue;
    }
    // Scheduled runs are never replayed: a relaunch would paste nothing and a
    // resumed agent would run unattended outside its run record (the engine
    // marks that run unknown). Reap a same-boot survivor, then tombstone it.
    // Ownership comes from the runs file, not the id prefix.
    if (automationRunPtyIds.has(session.id)) {
      // Same proof the tombstone reconciliation uses: only a proven same boot
      // plus a confirmed process identity may kill; otherwise just tombstone.
      if (sameBootProven && !keptPids.has(session.pid) && await ProcessMonitor.isAlive(session.pid)) {
        await reapIfIdentityConfirmed({
          pid: session.pid,
          cmd: session.cmd,
          storedCreatedAtFt: session.pidCreatedAtFt,
          storedStartTime: session.pidStartTime,
          storedStartKernel: session.pidStartKernel,
          reason: `scheduled-run session ${session.id} left by a previous daemon`,
        });
      }
      session.state = 'dead';
      session.exitCode = null;
      changed = true;
      log('info', `[recovery] scheduled-run session ${session.id} not recovered`);
      continue;
    }
    // Before anything is recreated: the exec relaunch below reads this binding.
    settleStoredBinding(session);
    // Held, not attempted: no recoveryError, so no retention clock, and the
    // holdReason keeps every TTL off it (StateWriter). Its ring dump stays (the
    // orphan-buffer sweep below keeps every non-dead session's). A pane that
    // asks for it gets TERMINAL_CORE_MISSING from promote, and the reason.
    if (terminalCoreMissing !== null) {
      // A same-boot shell the old daemon left is stopped first, as the paths
      // below do: a later promote must not start a second one beside it.
      if (isWslShell(session.cmd)) await reapWslSurvivor(session);
      else await leftoverShells.get(session.id);
      session.state = 'suspended';
      session.bufferDumpPath ??= stateWriter.getBufferDumpPath(session.id);
      sessionManager.holdPendingRecovery(session);
      changed = true;
      continue;
    }
    // A boot with the module: an earlier hold is over, recover as usual. Its
    // clocks start now (releaseCoreHold), so the outage costs no retention.
    if (releaseCoreHold(session, Date.now())) changed = true;
    // Publish every WSL placeholder, including cap-skipped panes. Boot must
    // publish RPC/panes without
    // waiting for a cold distro, and one unavailable target must not lose its
    // identity, binding or snapshot. Attach/promote retries asynchronously.
    if (isWslShell(session.cmd)) {
      await reapWslSurvivor(session);
      session.state = 'suspended';
      session.bufferDumpPath ??= stateWriter.getBufferDumpPath(session.id);
      // Waiting (including recovery-cap skips) is not a failure: only a real
      // promotion error should exempt the saved pane from suspended expiry.
      sessionManager.keepPendingRecovery(session, session.recoveryError);
      changed = true;
      continue;
    }

    // Cap-skipped: it stays on disk as a stored session, which its pane
    // starts when it is shown. Its leftover shell is stopped meanwhile;
    // promoteSession waits for that.
    if (!recoverableIds.has(session.id)) {
      if (storeCapSkipped(session, Date.now())) {
        session.bufferDumpPath ??= stateWriter.getBufferDumpPath(session.id);
        changed = true;
      }
      continue;
    }

    // #3049 — a plain user shell main listed waits, like a WSL placeholder,
    // for main to start it with its credentials (sessions.json holds none).
    // Both a suspended record and one a crash left live land here. Its
    // previous shell is stopped first, and its scrollback is read when it
    // starts (promoteSession).
    if (heldForCredentials(session, holds)) {
      await leftoverShells.get(session.id);
      session.bufferDumpPath ??= stateWriter.getBufferDumpPath(session.id);
      session.state = 'suspended';
      sessionManager.holdForStart(session);
      heldCount++;
      changed = true;
      continue;
    }

    if (session.state === 'suspended' && session.bufferDumpPath) {
      // Attempt to recover suspended session
      try {
        let scrollbackData: Buffer | undefined;
        if (fs.existsSync(session.bufferDumpPath)) {
          scrollbackData = readBufferDump(session.bufferDumpPath);
        }
        // Instrumentation for #35 (scrollback-empty-after-restart). The
        // matching `Suspended session X (buffer: N bytes)` line on the
        // shutdown side already proves what we dumped; this line proves
        // what we found on the next boot. If they match, the dump/restore
        // file path is intact and a downstream layer (RingBuffer write,
        // SessionPipe flush, renderer) is at fault. If the bytes drop
        // here, the dump file itself was empty or missing.
        log(
          'info',
          `[recovery] session ${session.id} dump=${session.bufferDumpPath} exists=${scrollbackData !== undefined} bytes=${scrollbackData?.length ?? 0}`,
        );

        // Verify cwd still exists; fall back to homedir
        const cwd = recoveryCwdLogged(session);

        // ConPTY on Windows occasionally rejects the first spawn after a
        // daemon restart with ERROR_INVALID_PARAMETER (87) — a known
        // transient race in the PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE init.
        // Without retry, a single transient failure permanently dead-marks
        // the session and the user loses their scrollback for good. The
        // RPC-level retry in scripts/instrumentation-verify.mjs (Flow 1)
        // is the same pattern; mirror it here for recovery.
        // Other errors (e.g. ENOENT cwd, MAX_SESSIONS) are not transient
        // and fall through to the outer catch immediately.
        // Retry budget sized to absorb the worst observed ConPTY ERROR 87
        // burst (4 consecutive failures in dynamic verify on a busy box).
        // 8 attempts × (200 + i*100) ms backoff = up to ~4.4 s waiting
        // before giving up. Recovery runs once per daemon boot, so the
        // worst-case latency hit is only paid by users actually hitting
        // the burst — the happy path still resolves on attempt 1.
        let recovered: ReturnType<typeof sessionManager.createSession> | undefined;
        let lastSpawnErr: unknown;
        for (let attempt = 1; attempt <= RECOVERY_PTY_RETRIES; attempt++) {
          try {
            recovered = await recoverCodexPane(sessionManager, codexPaneRelays, {
              id: session.id,
            cmd: session.cmd,
            wslTarget: session.wslTarget,
          ...(session.args ? { args: session.args } : {}),
            cwd,
            // Replay the ORIGINAL spawn directory. `cwd` above is the LIVE one
            // (OSC 7-tracked), and letting it re-seed spawnCwd would hand the
            // diff route a root the pane's own process chose. See createSession.
            spawnCwd: session.spawnCwd,
            env: session.env,
            cols: session.cols,
            rows: session.rows,
            agent: session.agent,
            incarnationId: session.incarnationId,
            createdAt: session.createdAt,
            lastActivity: session.lastActivity,
            deadTtlHours: session.deadTtlHours,
            // X8: replay the exec unit + supervision policy — for an exec
            // session this relaunches the supervised command itself (the
            // reboot-survival story), not an empty shell.
            exec: session.exec,
              // X6: if the exec unit is an agent, resume its conversation
              // (non-persisted launch command; meta.exec.command stays original).
              execLaunchCommand: resumeLaunchCommand(session, spoolBindings.get(session.id)),
              supervision: session.supervision,
              scrollbackData,
              // v2.8.1: stay muted until the renderer's first resize so PTY
              // output produced at the saved geometry can't interleave with
              // the renderer paint at its current geometry (Bug 2).
              deferOutput: true,
            });
            break;
          } catch (err) {
            lastSpawnErr = err;
            const msg = err instanceof Error ? err.message : String(err);
            const transient = msg.includes('error code: 87');
            if (!transient) break;
            log(
              'warn',
              `Recovery PTY spawn attempt ${attempt}/${RECOVERY_PTY_RETRIES} failed for ${session.id}: ${msg}`,
            );
            if (attempt < RECOVERY_PTY_RETRIES) {
              await new Promise((resolve) =>
                setTimeout(resolve, 200 + attempt * 100),
              );
            }
          }
        }
        if (!recovered) {
          throw lastSpawnErr ?? new Error('PTY spawn failed (no error captured)');
        }

        // Start process monitoring for the new PTY
        processMonitor.watch(recovered.id, recovered.pid, () => {
          const managed = sessionManager.getSession(recovered.id);
          if (managed && managed.meta.state !== 'dead' && managed.meta.state !== 'suspended') {
            managed.meta.state = 'dead';
            sessionManager.emit('session:died', { id: recovered.id, exitCode: null, reason: 'recovery' });
          }
        });

        // Clean up dump file
        removeBufferDump(session.bufferDumpPath);

        recoveredIds.add(session.id);
        changed = true;
        log('info', `Recovered session ${session.id} in ${cwd}`);
      } catch (err) {
        log('error', `Failed to recover session ${session.id}:`, err);
        session.state = 'dead';
        session.exitCode = null;
        changed = true;
      }
    } else {
      // Non-suspended live session — check for periodic snapshot buf file
      // (written every 30s, survives forced kills / power loss)
      // The previous shell was stopped above (only after its identity was
      // confirmed); wait for that before recreating the session.
      await leftoverShells.get(session.id);

      const snapshotPath = stateWriter.getBufferDumpPath(session.id);
      if (fs.existsSync(snapshotPath)) {
        try {
          const scrollbackData = readBufferDump(snapshotPath);
          const cwd = recoveryCwdLogged(session);

          const recovered = await recoverCodexPane(sessionManager, codexPaneRelays, {
            id: session.id,
            cmd: session.cmd,
            wslTarget: session.wslTarget,
          ...(session.args ? { args: session.args } : {}),
            cwd,
            // Replay the ORIGINAL spawn directory. `cwd` above is the LIVE one
            // (OSC 7-tracked), and letting it re-seed spawnCwd would hand the
            // diff route a root the pane's own process chose. See createSession.
            spawnCwd: session.spawnCwd,
            env: session.env,
            cols: session.cols,
            rows: session.rows,
            agent: session.agent,
            incarnationId: session.incarnationId,
            createdAt: session.createdAt,
            lastActivity: session.lastActivity,
            deadTtlHours: session.deadTtlHours,
            // X8: replay exec unit + supervision (see suspended path above).
            exec: session.exec,
            // X6: resume the agent conversation on replay (see suspended path).
            execLaunchCommand: resumeLaunchCommand(session, spoolBindings.get(session.id)),
            supervision: session.supervision,
            scrollbackData,
            // v2.8.1: see deferOutput rationale above (Bug 2).
            deferOutput: true,
          });

          processMonitor.watch(recovered.id, recovered.pid, () => {
            const managed = sessionManager.getSession(recovered.id);
            if (managed && managed.meta.state !== 'dead' && managed.meta.state !== 'suspended') {
              managed.meta.state = 'dead';
              sessionManager.emit('session:died', { id: recovered.id, exitCode: null, reason: 'recovery' });
            }
          });

          removeBufferDump(snapshotPath);
          recoveredIds.add(session.id);
          changed = true;
          log('info', `Recovered session ${session.id} from snapshot in ${cwd}`);
          continue;
        } catch (err) {
          log('error', `Failed to recover session ${session.id} from snapshot:`, err);
        }
      }

      // No snapshot file found — still try to recover the session
      // with an empty scrollback rather than marking it dead.
      // This handles cases where the daemon was killed before
      // the 30s snapshot interval fired (e.g. immediate reboot).
      try {
        const cwd = recoveryCwdLogged(session);
        const recovered = await recoverCodexPane(sessionManager, codexPaneRelays, {
          id: session.id,
          cmd: session.cmd,
          wslTarget: session.wslTarget,
          ...(session.args ? { args: session.args } : {}),
          cwd,
          // Replay the ORIGINAL spawn directory. `cwd` above is the LIVE one
          // (OSC 7-tracked), and letting it re-seed spawnCwd would hand the
          // diff route a root the pane's own process chose. See createSession.
          spawnCwd: session.spawnCwd,
          env: session.env,
          cols: session.cols,
          rows: session.rows,
          agent: session.agent,
          incarnationId: session.incarnationId,
          createdAt: session.createdAt,
          lastActivity: session.lastActivity,
          deadTtlHours: session.deadTtlHours,
          // X8: replay exec unit + supervision (see suspended path above).
          exec: session.exec,
          // X6: resume the agent conversation on replay (see suspended path).
          execLaunchCommand: resumeLaunchCommand(session, spoolBindings.get(session.id)),
          supervision: session.supervision,
          // v2.8.1: see deferOutput rationale above (Bug 2).
          deferOutput: true,
        });

        processMonitor.watch(recovered.id, recovered.pid, () => {
          const managed = sessionManager.getSession(recovered.id);
          if (managed && managed.meta.state !== 'dead' && managed.meta.state !== 'suspended') {
            managed.meta.state = 'dead';
            sessionManager.emit('session:died', { id: recovered.id, exitCode: null, reason: 'recovery' });
          }
        });

        recoveredIds.add(session.id);
        changed = true;
        log('info', `Recovered session ${session.id} without scrollback in ${cwd}`);
      } catch (err) {
        log('error', `Failed to recover session ${session.id}:`, err);
        session.state = 'dead';
        session.exitCode = null;
        changed = true;
      }
    }
  }

  if (changed) {
    // X6 ②/③ (codex review 2026-06-14): createSession does NOT replay the
    // persisted resume markers (lastDetectedAgent / resumeBinding) into the
    // fresh recovered meta — so the recovery save below would DROP them, and a
    // SECOND reboot before the agent re-runs (and re-emits them) would lose the
    // resume offer / exact-session binding. Carry them forward onto the live
    // meta first so buildState persists them durably across consecutive reboots.
    for (const persisted of state.sessions) {
      if (!recoveredIds.has(persisted.id)) continue;
      const managed = sessionManager.getSession(persisted.id);
      if (!managed) continue;
      if (persisted.lastDetectedAgent && !managed.meta.lastDetectedAgent) {
        managed.meta.lastDetectedAgent = persisted.lastDetectedAgent;
        if (persisted.lastDetectedAgentEvidence) managed.meta.lastDetectedAgentEvidence = persisted.lastDetectedAgentEvidence;
      }
      if (persisted.lastCustomAgent && !managed.meta.lastCustomAgent) managed.meta.lastCustomAgent = persisted.lastCustomAgent;
      if (persisted.resumeBinding && !managed.meta.resumeBinding) {
        managed.meta.resumeBinding = alignResumeCwd(persisted.resumeBinding, managed.meta);
      }
      // Same reason, for the owned-Codex hint: the saved value is read only to
      // build the resume command. When recovery runs without a relay — no
      // account server, so no live capture to rewrite it — the save below would
      // erase the hint the recovered pane is still sitting on.
      if (persisted.codexRelayResume && !managed.meta.codexRelayResume) {
        managed.meta.codexRelayResume = persisted.codexRelayResume;
      }
      if (persisted.handoffFrom && !managed.meta.handoffFrom) managed.meta.handoffFrom = persisted.handoffFrom;
      if (persisted.paneAccount && !managed.meta.paneAccount) managed.meta.paneAccount = persisted.paneAccount;
      if (persisted.remoteDurable) managed.meta.remoteDurable = true;
      if (persisted.heldAt) managed.meta.heldAt = persisted.heldAt;
      // The dead daemon's last word on the turn, read off the OLD record (its
      // raw mid-turn mark is never carried), or a continue an earlier recovery
      // still owed. On the meta, so every save keeps it until spent.
      // A pane that never stopped is owed nothing: its turn runs on.
      // Its shell may still wait for the agent of an earlier restart, though.
      if (adoptedIds.has(persisted.id) && !persisted.resumeOffered) {
        if (persisted.turnRunningSince !== undefined) managed.meta.turnRunningSince = persisted.turnRunningSince;
      } else if (recordWasMidTurn(persisted, Date.now())) managed.meta.resumeContinuePending = true;
    }
  }
  // Everything recovery left untouched (originally-dead within TTL, plus any
  // session the recovery cap excluded — which stays suspended) stays on disk
  // through every later save, not only this one (#2493).
  const managedIds = new Set(sessionManager.listSessions().map((s) => s.id));
  diskOnlySessions = state.sessions.filter((s) => !managedIds.has(s.id));
  if (changed) {
    // Build combined state: recovered (live) sessions + the disk-only ones.
    stateWriter.saveImmediate(buildState(sessionManager));
  }

  // X6 ③ (Rung 3): reconcile the durable hook spool onto the recovered sessions
  // BEFORE surfacing the pill, so a binding lost to a failed live RPC (main pipe
  // down at capture time — the dominant ENOENT case in the bug report) still
  // drives an EXACT-session resume. Keyed by WMUX_PTY_ID, so attribution is
  // per-pane with no cwd guessing. Writes the binding + (Rung 1) lastDetectedAgent
  // onto the live meta and persists, so the loop below surfaces it like any other.
  ingestResumeSpool(sessionManager, stateWriter);

  // X6 Feature ②/③: flag recovered INTERACTIVE agent panes for the resume pill.
  // Read off the LIVE recovered meta (not the persisted record): the carry-forward
  // above, the spool ingest, and the Rung-1 hook-sourced gate ALL write their
  // markers onto managed.meta, so the live meta is the single source that reflects
  // every capture path. Exec/supervised panes are excluded — they already
  // auto-resume via execLaunchCommand (Feature ①).
  // A pane that was taken over runs on; only an offer it still held is made again.
  const offeredIds = new Set(state.sessions.filter((s) => s.resumeOffered).map((s) => s.id));
  for (const recoveredId of recoveredIds) {
    if (!adoptedIds.has(recoveredId) || offeredIds.has(recoveredId)) finishRecoveredPane(sessionManager, recoveredId);
  }

  // Clean up orphaned buffer files. Preserve buffers for both the
  // recovered sessions and the cap-skipped suspended ones — the latter
  // need their .buf files intact to survive until the next launch.
  const preservedBufferIds = new Set(recoveredIds);
  for (const session of state.sessions) {
    if (session.state !== 'dead' && !recoveredIds.has(session.id)) {
      preservedBufferIds.add(session.id);
    }
  }
  // #3247: an unreadable sessions.json reads as zero sessions, which would make
  // every .buf an orphan. Keep them until a boot that can read the file.
  if (stateLoadStatus === 'unreadable') {
    log('warn', `[recovery] ${stateWriter.getFilePath()} and its backups could not be read — keeping every scrollback buffer, skipping the orphan cleanup`);
  } else {
    stateWriter.cleanOrphanedBuffers(preservedBufferIds);
  }

  if (heldCount > 0) {
    log('info', `[recovery] holding ${heldCount} restored user shell(s) for the app to start with their credentials`);
  }

  // Completion summary — pairs with the "[recovery] loaded N" line above so the
  // daemon log tells the whole story: N loaded → M respawned. M=0 while N>0 means
  // every spawn failed (see the per-session error lines); the daemon has the
  // sessions but the renderer will show nothing.
  log(
    'info',
    `[recovery] complete: recovered ${recoveredIds.size} of ${state.sessions.length} ` +
      `loaded; ${recoveredAgentShellIds.size} agent pane(s) flagged for resume pill`,
  );
}

// === X8 supervised restart ===

/**
 * Re-create the SAME session id with a fresh PTY — the PaneSupervisor's
 * restart primitive. Mirrors the recovery path (createSession replay of the
 * persisted meta incl. the exec unit + processMonitor re-watch + persist),
 * with two deliberate differences:
 *  - tombstone removal is SILENT (removeTombstone, never destroySession) so
 *    the restart can't masquerade as a user close to main or the supervisor;
 *  - no scrollbackData / deferOutput — the renderer's xterm survives the
 *    death and keeps visual continuity itself; replaying the old buffer
 *    through the fresh ring would duplicate it on the PTY_RECONNECT flush.
 * The renderer is told via the 'session.restarted' broadcast (supervisor
 * emits it after this returns) and re-attaches through the existing
 * PTY_RECONNECT machinery.
 *
 * Throws on spawn failure — the supervisor counts that as a failed start
 * and backs off. On failure the dead tombstone is re-inserted so the
 * session keeps existing for sessions.json, the badge, and rearm.
 */
async function restartSupervisedSession(
  id: string,
  sessionManager: DaemonSessionManager,
  stateWriter: StateWriter,
  processMonitor: ProcessMonitor,
): Promise<void> {
  const managed = sessionManager.getSession(id);
  if (!managed) throw new Error(`restart: session '${id}' not found`);
  if (managed.meta.state !== 'dead') {
    throw new Error(`restart: session '${id}' is '${managed.meta.state}', not dead`);
  }

  const meta = managed.meta;
  const replay = {
    id: meta.id,
    cmd: meta.cmd,
    wslTarget: meta.wslTarget,
    args: meta.args,
    cwd: recoveryCwdLogged(meta),
    // Replay the ORIGINAL spawn directory; `cwd` above is the live, OSC
    // 7-tracked one. See createSession's `spawnCwd`.
    spawnCwd: meta.spawnCwd,
    env: meta.env,
    cols: meta.cols,
    rows: meta.rows,
    agent: meta.agent,
    incarnationId: meta.incarnationId,
    createdAt: meta.createdAt,
    deadTtlHours: meta.deadTtlHours,
    exec: meta.exec,
    // X6: a supervised agent that crashed resumes its conversation on restart
    // (non-persisted launch command; meta.exec.command stays original).
    execLaunchCommand: resumeLaunchCommand(meta),
    supervision: meta.supervision,
  };

  sessionManager.removeTombstone(id);
  let recovered;
  try {
    recovered = await sessionManager.createSessionAsync(replay);
  } catch (err) {
    if (!shuttingDown && !(err instanceof Error && err.message === 'Session creation cancelled')) sessionManager.reinsertSession(managed);
    else sessionManager.releaseTombstone(managed);
    throw err;
  }
  // The replacement holds the id now; the dead record is gone for good.
  sessionManager.releaseTombstone(managed);

  // Carry the resume markers onto the recreated session meta. createSession builds
  // FRESH metadata, so without this the saveImmediate below drops the exact binding
  // (and the pill gate), and a second crash/reboot before another hook lands falls
  // back to ambiguous --continue (codex P2). Mirrors the recovery carry-forward.
  const fresh = sessionManager.getSession(recovered.id);
  if (fresh) {
    if (meta.resumeBinding && !fresh.meta.resumeBinding) fresh.meta.resumeBinding = meta.resumeBinding;
    if (meta.lastDetectedAgent && !fresh.meta.lastDetectedAgent) {
      fresh.meta.lastDetectedAgent = meta.lastDetectedAgent;
      if (meta.lastDetectedAgentEvidence) fresh.meta.lastDetectedAgentEvidence = meta.lastDetectedAgentEvidence;
    }
    if (meta.codexRelayResume && !fresh.meta.codexRelayResume) fresh.meta.codexRelayResume = meta.codexRelayResume;
    if (meta.lastCustomAgent && !fresh.meta.lastCustomAgent) fresh.meta.lastCustomAgent = meta.lastCustomAgent;
    if (meta.handoffFrom && !fresh.meta.handoffFrom) fresh.meta.handoffFrom = meta.handoffFrom;
    if (meta.paneAccount && !fresh.meta.paneAccount) fresh.meta.paneAccount = meta.paneAccount;
    if (meta.remoteDurable) fresh.meta.remoteDurable = true;
    if (meta.heldAt) fresh.meta.heldAt = meta.heldAt;
  }

  // Same external-death safety net as the create/recovery paths.
  processMonitor.watch(recovered.id, recovered.pid, () => {
    const current = sessionManager.getSession(recovered.id);
    if (current && current.meta.state !== 'dead' && current.meta.state !== 'suspended') {
      current.meta.state = 'dead';
      sessionManager.emit('session:died', { id: recovered.id, exitCode: null, reason: 'process-monitor' });
    }
  });

  stateWriter.saveImmediate(buildState(sessionManager));
  log('info', `[supervisor] session ${id} re-created (pid ${recovered.pid})`);
}

// === RPC handler registration ===

/**
 * Sessions whose daemon.attachSession is replacing their pipe: a size sent
 * meanwhile is provisional (setReplayPendingProbe).
 */
const attachesInFlight = new Set<string>();

/** The task supervisor grant, as main last sent it; none until it does. */
const a2aSupervisorGrant = new DaemonSupervisorGrant();

function registerRpcHandlers(
  pipeServer: DaemonPipeServer,
  sessionManager: DaemonSessionManager,
  stateWriter: StateWriter,
  lanLinkInbox: LanLinkInbox,
  lanLinkController: LanLinkController,
  lanLinkServer: LanLinkServer,
  channelStateWriter: ChannelStateWriter,
  sessionPipes: Map<string, SessionPipe>,
  processMonitor: ProcessMonitor,
  agentProcessTracker: AgentProcessTracker,
  startTime: number,
  sessionDataListeners: Map<string, { bridge: import('./DaemonPTYBridge').DaemonPTYBridge; listener: (data: Buffer) => void }>,
  watchdog: Watchdog,
  paneSupervisor: PaneSupervisor,
  triggerSnapshot: () => void,
  channelService: ChannelService,
  principalService: PrincipalService,
  principalStateWriter: PrincipalStateWriter,
  // envelope PR4: A2A 태스크 데몬 정본. 로그 개방 실패 시 null → 렌더러-only 폴백.
  a2aTaskService: A2aTaskService | null,
  // J0: WorkTask 미션 채널 정본. 로그 개방 실패 시 null → 미션 RPC fail-closed.
  workTaskService: WorkTaskService | null,
): void {
  // #557: shared teardown for both the explicit daemon.detachSession RPC and
  // the onClientGone auto-demote timer. Removes the tracked PTY data listener,
  // stops and drops the SessionPipe, then flips the session to 'detached'.
  // Without routing the auto-demote through this, that path left the pipe
  // listening (able to accept a re-authed client on a now-'detached' session)
  // and leaked the data listener. Callers persist state + log after it returns.
  const detachAndCleanup = async (id: string): Promise<void> => {
    const tracked = sessionDataListeners.get(id);
    if (tracked) {
      tracked.bridge.removeListener('data', tracked.listener);
      sessionDataListeners.delete(id);
    }
    const pipe = sessionPipes.get(id);
    if (pipe) {
      try {
        await pipe.stop();
      } catch (err) {
        log('warn', `Failed to stop session pipe for ${id}:`, err);
      }
      // A concurrent daemon.attachSession may have installed a new pipe while
      // we yielded at pipe.stop(). That attach is newer than this detach: leave
      // its pipe in place and the session attached.
      if (sessionPipes.get(id) !== pipe) return;
      sessionPipes.delete(id);
    }
    sessionManager.detachSession(id);
  };

  // daemon.createSession
  //
  // The body is a NAMED function rather than an inline handler because it has
  // a second caller: `wmux web`'s POST /api/sessions
  // (see sessionLifecycle below). A phone-spawned pane must be the same kind of
  // object as a GUI-spawned one — process-monitored, supervised, persisted,
  // snapshotted — and the only way to guarantee that is for both to run this.
  const createSessionRpc = async (params: Record<string, unknown>, local?: {execLaunchCommand?:string;handoffFrom?:StoredHandoffFrom;paneAccount?:{vendor:PaneAccountVendor};remoteDurable?:true}): Promise<unknown> => {
    // B′ auto-replace (Codex #1): shutdown() snapshots the managed-session
    // list once, so a session created AFTER that snapshot would be disposed
    // without any durable suspended record — silent data loss. shutdown()
    // does not stop the RPC layer (the ack must still flush), so reject
    // creates explicitly once shutdown has begun.
    if (shuttingDown) {
      throw new Error('SHUTTING_DOWN: daemon is shutting down — retry after reconnect');
    }
    // #2375: re-sample before refusing, so a block set by one transient RSS
    // spike lifts as soon as memory is back under the limit.
    if (watchdog.recheckBlock()) {
      throw new Error('Cannot create session: memory pressure too high. Try again later.');
    }
    const p = params as unknown as DaemonCreateSessionParams;
    if (typeof p.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(p.id)) {
      throw new Error('Invalid session ID');
    }
    // #1103 — spawn args over the wire are exactly a validated WSL distro
    // selection for a wsl shell; anything else is refused (the daemon's spawn
    // surface is not a shell parser).
    if (p.args !== undefined && !isWslDistroSpawnArgs(p.cmd, p.args)) {
      throw new Error('Invalid session args: expected [\'-d\', wsl-distro] for a wsl.exe cmd');
    }
    const session = await sessionManager.createSessionAsync({
      id: p.id,
      cmd: p.cmd,
      wslTarget: p.wslTarget,
      args: p.args,
      cwd: p.cwd,
      env: p.env,
      wslAccountLoginEnvKey: p.wslAccountLoginEnvKey,
      // Spawn-only (see DaemonCreateSessionParams.secretEnv): never on meta.
      ...(p.secretEnv !== undefined ? { secretEnv: p.secretEnv } : {}),
      cols: p.cols,
      rows: p.rows,
      agent: p.agent,
      // X8: exec unit + supervision. Fresh creates always start 'armed' —
      // a persisted 'stopped' only ever enters through recovery replay.
      exec: p.exec,
      execLaunchCommand: local?.execLaunchCommand,
      ...(local?.handoffFrom ? { handoffFrom: local.handoffFrom } : {}),
      ...(local?.paneAccount ? { paneAccount: local.paneAccount } : {}),
      ...(local?.remoteDurable ? { remoteDurable: true as const } : {}),
      supervision: p.supervision
        ? {
            restart: p.supervision.restart,
            limit: p.supervision.limit,
            status: 'armed',
            // U-PERM: preserve the consent-gated restore bit through the create
            // RPC — a field-by-field copy silently dropped it (tsc-invisible:
            // the field is optional on the target).
            ...(p.supervision.restorePermissionMode === true ? { restorePermissionMode: true } : {}),
          }
        : undefined,
    });
    if (session.supervision) {
      paneSupervisor.arm(
        session.id,
        { restart: session.supervision.restart, limit: session.supervision.limit },
        session.supervision.status,
      );
    }

    // Start process monitoring
    processMonitor.watch(session.id, session.pid, () => {
      // Process died externally — session manager's bridge exit handler
      // should already handle this via PTY onExit, but this is a safety net
      const managed = sessionManager.getSession(session.id);
      if (managed && managed.meta.state !== 'dead' && managed.meta.state !== 'suspended') {
        managed.meta.state = 'dead';
        sessionManager.emit('session:died', { id: session.id, exitCode: null, reason: 'process-monitor' });
      }
    });

    // Save state immediately
    const state = buildState(sessionManager);
    stateWriter.saveImmediate(state);

    // A1b — fire the snapshot runner so the new session has a .buf on disk
    // before the next 30 s tick. Crashes within that window now keep a
    // recoverable trace instead of losing the brand-new pane entirely.
    triggerSnapshot();

    // 응답에서 자격증명 값 제거(main은 pid 등만 사용). fresh env 교체 — live meta 불변.
    return { ...session, env: stripCredentialValues(session.env) };
  };
  // `auto-` ids belong to scheduled runs, which create through createSessionRpc
  // directly; an external caller may not mint one.
  pipeServer.onRpc('daemon.createSession', params => {
    assertExternalSessionId(params);
    return createSessionRpc(params);
  });

  // daemon.destroySession
  //
  // Named for the same reason as createSessionRpc:
  // DELETE /api/sessions/:id must reap a pane exactly as a pane close does,
  // including the pipe stop, the listener removal and the buffer-dump cleanup.
  //
  // `killTree` (#2388): the pane's whole process tree is killed and checked
  // gone, not just its shell. The tree is captured right before the PTY is
  // destroyed, while the shell still runs (the destroy would orphan it), and
  // killed after; the reply's `tree` says whether every process exited. A
  // caller about to delete the folder the pane ran in keeps it when one did
  // not.
  /** A pane's tree kill or close stop under way, from the capture to its end:
   *  any destroy of the same pane waits for it, and a `killTree` one gets its
   *  tree instead of finding no session (#2388). */
  const destroySessionRpc = createDestroyGate({
    exists: (id) => sessionManager.getSession(id) !== undefined,
    destroyNow: (p, onStopping) => destroySessionNow(p, onStopping),
  });
  const destroySessionNow = async (p: DaemonDestroySessionParams, onStopping?: (stopping: Promise<DaemonDestroySessionTree>) => void): Promise<unknown> => {
    // OBSERVABILITY: log wmux-initiated kills (pane/workspace close, reset) so
    // they can be told apart from a process self-exit in the session:died log.
    log('info', `[lifecycle] destroySession id=${p.id} reason=rpc${p.killTree === true ? ' killTree' : p.stopTree === true ? ` stopTree${paneCloseStopper.keepBackgroundProcesses() ? ' (kept)' : ''}` : ''}`);
    // #2388: a tree that cannot be taken is not orphaned by ending its pane:
    // refused before anything of the session is touched.
    if (p.killTree === true) {
      const meta = sessionManager.getSession(p.id)?.meta;
      const refusal = meta ? treeKillRefusal(meta) : null;
      if (refusal) {
        log('warn', `[lifecycle] destroySession id=${p.id} refused: ${refusal}`);
        throw new Error(refusal);
      }
    }

    // #2493: closing a pane whose session recovery left on disk only (the
    // manager emits no session:destroyed for it) ends that record too.
    diskOnlySessions = diskOnlySessions.filter((s) => s.id !== p.id);

    // Remove data listener to prevent leak
    const tracked = sessionDataListeners.get(p.id);
    if (tracked) {
      tracked.bridge.removeListener('data', tracked.listener);
      sessionDataListeners.delete(p.id);
    }

    // Clean up session pipe if exists
    const pipe = sessionPipes.get(p.id);
    if (pipe) {
      await pipe.stop();
      sessionPipes.delete(p.id);
    }

    // Stop process monitoring
    processMonitor.unwatch(p.id);
    agentProcessTracker.disarm(p.id);
    selfReportGate?.forgetSession(p.id);

    // X8 belt: the session:destroyed event below also disarms, but a
    // destroy of an id the manager no longer holds (restart-failure edge)
    // emits nothing — drop any pending supervised restart explicitly.
    paneSupervisor.disarm(p.id);

    const closing = currentTranscriptBinding?.(p.id);
    if (closing) closingBindings.set(p.id, closing);
    await codexPaneRelays.retire(p.id);
    let captured: CapturedTree | null = null;
    const live = p.killTree === true ? sessionManager.getSession(p.id)?.meta : undefined;
    if (live && (live.state === 'attached' || live.state === 'detached') && live.pid > 0) {
      const recorded = recordedStartOf(live);
      captured = await captureProcessTree(live.pid, { rootIsOurs: recordedRootMatcher(live.pid, recorded, (msg) => log('warn', `[tree-kill] ${msg}`), live.pidStartKernel) });
    }
    if (p.killTree !== true && p.stopTree === true) {
      // A close: the daemon's "Keep background processes" setting decides (paneCloseStop.ts).
      try {
        const { stopping } = await closePaneWithStop(paneCloseStopper, p.id, sessionManager.getSession(p.id)?.meta, () => sessionManager.destroySession(p.id));
        if (stopping) onStopping?.(stopping);
      } finally {
        closingBindings.delete(p.id);
      }
    } else try {
      sessionManager.destroySession(p.id);
    } catch (err) {
      // Nothing killed: the captured tree runs on (POSIX: thawed).
      captured?.release();
      throw err;
    } finally {
      closingBindings.delete(p.id);
    }
    const tree = p.killTree === true ? (captured ? await captured.kill() : { ok: true as const, killed: [] }) : undefined;

    // Clean up buffer dump file if exists
    const bufPath = stateWriter.getBufferDumpPath(p.id);
    removeBufferDump(bufPath);

    const state = buildState(sessionManager);
    stateWriter.saveImmediate(state);

    if (!tree) return { ok: true };
    if (!tree.ok) log('warn', `[lifecycle] destroySession id=${p.id}: ${tree.survivors.length} process(es) of the pane did not exit: ${tree.survivors.map((s) => `${s.pid} (${s.reason})`).join(', ')}`);
    return { ok: true, tree };
  };
  pipeServer.onRpc('daemon.destroySession', destroySessionRpc);

  /**
   * `wmux web`'s pane lifecycle, expressed in terms of the two handlers above.
   *
   * WHAT THIS IS NOT: the MCP `pane_split` / `surface_new` path. Those are RPCs
   * registered in the Electron MAIN process and forwarded to the renderer,
   * which owns the pane TREE and the workspace registry. The daemon cannot call
   * them — `daemonExecuteWall.test.ts` bans importing `src/main/pipe` from
   * anywhere under `src/daemon`, on purpose, because that is where a remote
   * byte could reach the execute machinery. What the renderer's split ULTIMATELY
   * does is issue `daemon.createSession`, so that is what this reuses.
   *
   * CONSEQUENCE, stated plainly: a pane created from the phone is a real
   * daemon session — it appears in `/api/sessions` and `wmux list`, it is
   * monitored, persisted and recoverable, and it can be streamed and typed into
   * over the web. It has no node in the desktop GUI's layout, because only the
   * renderer can mint one and the daemon may not ask it to. A phone-spawned
   * pane is therefore a headless pane until the GUI adopts it.
   *
   * The env comes from `buildWebPaneEnv`: what `createSession`'s own fallback
   * would produce (filtered `process.env`, whole `WMUX_*` namespace stripped)
   * with the identity stamped back on — the channel member id always, the
   * workspace when one is named. Supplying it rather than leaving it to the
   * fallback is what lets the member id exist at all for a workspace-less
   * pane. The human-readable workspace NAME is looked up here, from a live
   * sibling pane, since the daemon has no workspace registry of its own. That
   * live-sibling lookup is what the web layer validates the id against before
   * it ever gets here — an id no live pane is running under is refused rather
   * than stamped into a child's environment on the caller's say-so. See
   * `rejectWorkspaceId` in WebTerminalServer for the trade-off that buys.
   */
  // A workspace's name is decided by the first create that starts it. Two
  // creates racing for the same new id would otherwise each pass the "no pane
  // there yet" check and stamp different names into the same workspace.
  const startingWorkspaceNames = new Map<string, { name: string; holders: number }>();
  const claimWorkspaceName = (workspaceId: string | undefined, requested: string | undefined) => {
    if (!workspaceId || !requested) return { name: requested, release: () => undefined };
    let entry = startingWorkspaceNames.get(workspaceId);
    if (entry) entry.holders += 1;
    else startingWorkspaceNames.set(workspaceId, entry = { name: requested, holders: 1 });
    const held = entry;
    return {
      name: held.name,
      release: () => { if (--held.holders === 0) startingWorkspaceNames.delete(workspaceId); },
    };
  };
  const createWebPane: WebSessionLifecycle['create'] = async ({ workspaceId, cwd, agentLaunch, authorized, account, handoffFrom, workspaceName, dangerousLaunch }) => {
      const id = `web-${randomUUID()}`;
      // The human-readable workspace NAME is copied from a live sibling pane;
      // the daemon has no workspace registry of its own to look one up in.
      const sibling = workspaceId
        ? sessionManager
            .listLiveSessions()
            .find((s) => s.env?.[ENV_KEYS.WORKSPACE_ID] === workspaceId)
        : undefined;
      // Any pane the daemon knows (suspended, dead, awaiting recovery too) makes
      // the workspace an existing one: the caller's name only labels a new one.
      const existing = !!workspaceId && (sibling !== undefined || sessionManager
        .listSessions()
        .some((s) => s.env?.[ENV_KEYS.WORKSPACE_ID] === workspaceId));
      let env = buildWebPaneEnv({
        id,
        parentEnv: process.env,
        ...(workspaceId ? { workspaceId } : {}),
        ...(sibling?.env?.[ENV_KEYS.WORKSPACE_NAME]
          ? { workspaceName: sibling.env[ENV_KEYS.WORKSPACE_NAME] }
          : !existing && workspaceName ? { workspaceName } : {}),
      });
      if (account && !workspaceId) throw new Error('A pane account needs a workspace');
      // A chosen account's vendor binding is not asked for: the account
      // replaces it, so a broken binding for that vendor cannot block the pane.
      if (workspaceId) env = await workspaceAccountEnv(env, workspaceId, desktopPhoneBridge, account?.vendor);
      // A per-pane account replaces only its own vendor's key, after the
      // workspace binding and before the CLI probe and the Codex relay read it.
      if (account) env = applyPaneAccount(env, account);
      const agentCommand = agentLaunch ? buildAgentLaunch(agentLaunch, await installedAgentLaunchOptions(env)) : undefined;
      // The pane runs `$SHELL -lc '<agent>'`, whose profile rewrites PATH and skips
      // ~/.zshrc; the spawn is pinned to the binary and PATH the probe verified
      // (the persisted exec command stays the plain one, without a launch mode:
      // webPaneSpawn). The pane env gets the agent PATH too, for a later recovery
      // that replays the plain command.
      if (agentCommand) env = { ...env, PATH: (await agentExecEnv(env)).PATH ?? env.PATH };
      // N4 — a surely signed-out account gets 409 agent-signed-out instead of a
      // pane stuck on the agent's sign-in screen, before anything is reserved.
      // The phone waits on this create, so the status gets SESSION_LOGIN_WAIT_MS
      // at most; past that the pane is created as before.
      if (agentLaunch) {
        await refuseSignedOutAgent((agent, probeEnv, opts) => agentLoginGate.check(agent, probeEnv, opts), agentLaunch.agent, env,
          (agent) => noteAuthLost?.('', agent, env, 'start'), {
            // The spawn-time refusals below keep their place ahead of this 409.
            beforeRefusing: async () => {
              if (authorized && !await authorized()) throw new SessionAuthorizationExpiredError();
              if (account) assertPaneAccountUsable(desktopPhoneBridge, account);
            },
          });
      }
      let relay: Awaited<ReturnType<CodexPaneRelays['prepare']>> | undefined;
      if (agentLaunch?.agent === 'codex' && process.platform !== 'win32') {
        try { relay = await codexPaneRelays.prepare(id,env.CODEX_HOME); }
        catch (error) {
          // An existing account server enables live controls. A first ordinary
          // Codex launch may create that server itself; do not invent a socket.
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof CodexRelayUnavailableError)) throw error;
        }
      }
      try {
        if (relay && !/^unix:\/\/\/[A-Za-z0-9_./-]+$/.test(relay.url)) throw new Error('Unsupported Codex relay path');
        const relayUrl = relay?.url;
        const spawn = agentCommand ? await webPaneSpawn(agentCommand, dangerousLaunch?.mode,
          relayUrl ? (command) => withCodexRemote(command, relayUrl, codexCdOperand(cwd ?? os.homedir())) : undefined) : undefined;
        // LAST check before a PTY exists. The HTTP layer re-authenticated after
        // reading the body, but everything above this line is asynchronous —
        // the workspace account environment, the installed-CLI lookup and the
        // Codex relay reservation are each a round trip to another process —
        // and a device revoked inside that window would still get its shell.
        // The enclosing catch releases the relay reservation prepared above.
        if (authorized && !await authorized()) throw new SessionAuthorizationExpiredError();
        // The account was resolved several round trips ago: the desktop that
        // resolved it must still be attached and its directory still there.
        if (account) assertPaneAccountUsable(desktopPhoneBridge, account);
        await createSessionRpc({
          id,
          ...(agentCommand ? {exec:{command:agentCommand}} : {}),
          // `cmd` is OMITTED, not empty-string. `createSession` resolves an unset
          // cmd to the daemon's configured default shell, which is the single
          // choke point for that decision (platform tables, Store aliases,
          // $SHELL); naming a shell here would be a second copy of it. `''` took
          // the same branch today only because `resolveShellPath` happens to
          // treat it as falsy — one line elsewhere deciding that an explicitly
          // requested empty command is a request rather than a default, and this
          // spawns nothing at all. Say what is meant. An unset cwd falls back to
          // the home directory the same way.
          ...(cwd ? { cwd } : {}),
          env,
        }, {
          // Relay flags first (they anchor on a leading `codex`), then pin the binary.
          ...(spawn?.launch ? {execLaunchCommand:spawn.launch} : {}),
          // Lineage is on the meta from the moment the session exists, so the
          // first hook of the new pane already carries it.
          ...(handoffFrom ? {handoffFrom} : {}),
          // Which vendor's key is the pane's own choice: chat/launch re-applies it.
          ...(account ? {paneAccount:{vendor:account.vendor}} : {}),
          // A remote client's pane outlives the ordinary detached TTL (bounded).
          remoteDurable: true,
        });
        // The agent now runs in that mode: the desktop is told, as for chat/launch
        // (a security toast), even if the pane closes again below.
        if (dangerousLaunch) {
          const notice = dangerousLaunchNotice(dangerousLaunch.owner, dangerousLaunch.mode, true, id);
          pipeServer.broadcast({ type: 'notification.event', sessionId: id,
            data: { source: 'security', title: notice.title, body: notice.body, ts: Date.now() } });
        }
        if (relay) {
          const managed = sessionManager.getSession(id);
          if (!managed || !relay.commit(managed)) {
            if (managed) await destroySessionRpc({id});
            throw new Error('Codex pane closed during launch');
          }
        }
        return { id };
      } catch (error) { await relay?.close(); throw error; }
  };

  sessionLifecycle = {
    create: async (params) => {
      const claim = claimWorkspaceName(params.workspaceId, params.workspaceName);
      try {
        return await createWebPane({ ...params, ...(claim.name ? { workspaceName: claim.name } : {}) });
      } finally {
        claim.release();
      }
    },
    destroy: async (id) => {
      // A web or phone close follows the daemon's setting, as the app's do.
      await destroySessionRpc(paneCloseParams(id));
    },
  };

  // The panes a headless remote start runs its agent in (a2aRemote/headlessSessions.ts).
  headlessSessionsRef = createHeadlessSessions({
    paneEnv: (id, workspaceId) => buildWebPaneEnv({ id, parentEnv: process.env, workspaceId }),
    createSession: createSessionRpc,
    destroySession: destroySessionRpc,
    meta: (id) => sessionManager.getSession(id)?.meta,
    warn: (msg) => log('warn', msg),
  });
  // Starts the a2a init could not settle before the session RPCs existed.
  void headlessStarterRef?.reconcile();

  // #1305: a CLIENT asking for a pending-recovery pane (the Retry button, an
  // attach/reconnect) is live user interest, so restart the entry's retention
  // clock (recoveryPendingSince, what StateWriter's pending-recovery TTL reads)
  // and persist it, because the restamp only matters across a daemon restart.
  // saveImmediate (not debounced) because the promote this precedes can fail on
  // a path that never saves, and a lost restamp is what the TTL would then act
  // on. No-op for anything that is not pending, and throttled in the manager so
  // a held Retry button cannot turn into one whole-file write per click.
  //
  // Deliberately NOT called from the boot background retry below, and NOT from
  // daemon.listSessions: the first would renew every entry on every boot and
  // the second would renew every entry at once, either of which restores the
  // immortality this TTL exists to end.
  const touchPendingRecovery = (id: string): void => {
    if (!sessionManager.touchPendingRecovery(id)) return;
    const next = buildState(sessionManager);
    // buildState is live sessions + pendingRecovery only, but a recovery-cap-
    // skipped suspended record exists ONLY in sessions.json. Save the disk
    // remainder alongside it or this write erases those panes — the same merge
    // the reboot-survival save in recoverSessions does.
    const liveIds = new Set(next.sessions.map((s) => s.id));
    const onDisk = stateWriter.loadWithStatus();
    // #3247: unreadable reads as zero sessions; saving the merge would replace
    // the file with the live panes only.
    if (onDisk.status === 'unreadable') {
      log('warn', `[recovery] ${stateWriter.getFilePath()} could not be read — not saving the retention restamp for ${id}`);
      return;
    }
    next.sessions.push(...onDisk.state.sessions.filter((s) => !liveIds.has(s.id)));
    stateWriter.saveImmediate(next);
  };

  // #2398 — daemon.holdSession: a pane that attached without promoting (it is
  // hidden) still holds this suspended session; keep it from aging out (see
  // heldSessions.ts). Stamped on the record the next save writes; the save is
  // debounced, so a boot that holds many panes writes once.
  pipeServer.onRpc('daemon.holdSession', (params) => {
    const ids = Array.isArray(params?.['ids']) ? (params['ids'] as unknown[]).filter((id): id is string => typeof id === 'string') : [];
    const now = Date.now();
    let stamped = 0;
    for (const id of ids) {
      const record = sessionManager.getPendingRecovery(id) ?? diskOnlySessions.find((s) => s.id === id);
      if (stampHeld(record, now)) stamped++;
    }
    // `layout`: every terminal the app's layout holds, for the running ones.
    // `layoutUnknown`: the app recovered from a corrupt session and cannot know
    // what the previous layout held, so stamp the listed ones without releasing
    // existing holds for omitted terminals.
    const layout = params?.['layout'];
    const layoutUnknown = params?.['layoutUnknown'] === true;
    const layoutChanged = Array.isArray(layout) && applyLayoutHold(
      sessionManager.listManagedSessions().map((m) => m.meta),
      new Set(layout.filter((id): id is string => typeof id === 'string')),
      now,
      { preserveUnlisted: layoutUnknown },
    );
    if (stamped > 0 || layoutChanged) stateWriter.saveDebounced(buildState(sessionManager));
    return Promise.resolve({ ok: true, stamped });
  });

  // daemon.attachSession
  pipeServer.onRpc('daemon.attachSession', async (params) => {
    const p = params as unknown as DaemonSessionIdParams & { promote?: boolean; scrollback?: number };
    if (sessionManager.getPendingRecovery(p.id)) {
      // #2398 — `promote: false` (a pane not on screen) leaves a pending
      // recovery pending: nothing is spawned until the pane is shown.
      if (p.promote === false) return { ok: false, pending: true };
      // #3049 — a held user shell starts only by main's promote.
      if (sessionManager.isStartPending(p.id)) return { ok: false, pending: true };
      touchPendingRecovery(p.id);
      const result = await promoteOnce(p.id);
      if (!result.ok) throw new Error(result.error?.message || 'WSL recovery failed; retry after checking the target');
    }
    sessionManager.attachSession(p.id);

    // Create and start SessionPipe for data streaming
    const managed = sessionManager.getSession(p.id);
    if (managed) {
      // Remove any previous data listener to prevent leaks
      const prev = sessionDataListeners.get(p.id);
      if (prev) {
        prev.bridge.removeListener('data', prev.listener);
        sessionDataListeners.delete(p.id);
      }

      // Stop existing SessionPipe if still listening (prevents EADDRINUSE on reconnect)
      const existingPipe = sessionPipes.get(p.id);
      if (existingPipe) {
        // The new viewer's replay is due while the old pipe goes: a size it
        // sends meanwhile is provisional (setReplayPendingProbe below).
        attachesInFlight.add(p.id);
        try {
          // Input the old client already sent still reaches the PTY (#3073).
          await existingPipe.releaseClient().catch(() => undefined);
          await existingPipe.stop().catch(() => undefined);
          sessionPipes.delete(p.id);
        } finally {
          attachesInFlight.delete(p.id);
        }
      }

      // TASK-10: dims provider enables the attach-flush snapshot (large ring
      // buffers serialize daemon-side instead of shipping 8 MB raw). Read at
      // flush time so a resize between attach RPC and socket connect is seen.
      const pipe = new SessionPipe(p.id, managed.ringBuffer, pipeServer.getAuthToken(), () => {
        const live = sessionManager.getSession(p.id);
        return {
          // 80x24 backstop: a recovered session whose meta predates dims
          // tracking must not hand NaN to the headless terminal ctor.
          cols: live?.meta.cols ?? managed.meta.cols ?? 80,
          rows: live?.meta.rows ?? managed.meta.rows ?? 24,
        };
      }, () => sessionManager.getSession(p.id)?.bridge.outputModes ?? managed.bridge.outputModes, p.scrollback, managed.windowsPty);
      sessionPipes.set(p.id, pipe);

      // #557: demote a stuck-'attached' session to 'detached' if its authed
      // client dies without a detach RPC (GUI crash / kill). A single grace
      // timer per pipe, reset on each onClientGone; .unref() so it never holds
      // the daemon alive. On fire, re-validate everything before demoting so a
      // reconnect during the grace window (which re-auths and sets hasClient())
      // cancels the demotion.
      let orphanTimer: NodeJS.Timeout | null = null;
      pipe.onClientGone = () => {
        if (orphanTimer) clearTimeout(orphanTimer);
        orphanTimer = setTimeout(() => {
          orphanTimer = null;
          void (async () => {
            if (sessionPipes.get(p.id) !== pipe) return; // superseded by a newer pipe
            if (pipe.hasClient()) return; // a client re-authenticated in the grace window
            const s = sessionManager.getSession(p.id);
            if (!s || s.meta.state !== 'attached') return;
            // Route through the shared teardown so the pipe + data listener are
            // torn down exactly like an explicit detach — not just the state flip.
            await detachAndCleanup(p.id);
            stateWriter.saveImmediate(buildState(sessionManager));
            log('info', `[lifecycle] auto-demoted attached→detached id=${p.id} (client gone without detach RPC, grace ${ATTACHED_ORPHAN_GRACE_MS}ms elapsed)`);
          })().catch((err) => log('warn', `auto-demote failed for ${p.id}:`, err));
        }, ATTACHED_ORPHAN_GRACE_MS);
        orphanTimer.unref();
      };

      // Main fell behind reading this pipe and has drained: ask it to re-flush.
      pipe.onResyncNeeded = (ask) => {
        if (sessionPipes.get(p.id) !== pipe) return;
        // A main that never answers (one older than this request) gets asked
        // every 5 s for as long as the pane stays behind: log the first ask,
        // then one line per SESSION_PIPE_RESYNC_ASK_LOG_EVERY.
        if (ask === 1 || ask % SESSION_PIPE_RESYNC_ASK_LOG_EVERY === 0) {
          log('info', `[resync] session=${p.id} pipe fell behind: asking main to re-flush${ask > 1 ? ` (ask ${ask}, unanswered)` : ''}`);
        }
        const event: DaemonEvent = { type: 'session.resyncNeeded', sessionId: p.id, data: null };
        pipeServer.broadcast(event);
      };

      // A viewer that lags holds the PTY's reads (PIPE_HOLD_BYTES) under this
      // pipe's own reason; the PTY is looked up at each change (a respawn
      // replaces it).
      bindViewerHold(pipe, () => (sessionManager.getSession(p.id)?.ptyProcess ?? managed.ptyProcess) as TerminalPty, () => sessionPipes.get(p.id) === pipe);

      // Forward PTY output to session pipe
      const onData = (data: Buffer) => {
        pipe.writeToClient(data);
      };
      managed.bridge.on('data', onData);
      sessionDataListeners.set(p.id, { bridge: managed.bridge, listener: onData });

      // Forward client input to PTY. noteInput ignores ordinary typing and
      // bracketed-paste newlines; only the submitted CR/LF re-arms running.
      pipe.onInput((data: Buffer) => {
        const input = data.toString();
        // Past the high-water mark (other writers can fill it while this client
        // is not paused) the chunk waits in SessionPipe's retry slot instead of
        // the PTY adapter, which drops input past its own bound.
        if (!admitPaneInput((managed.ptyProcess as TerminalPty).pendingInputBytes, () => managed.ptyProcess.write(data))) return false;
        managed.bridge.noteInput(input);
        if (((managed.ptyProcess as TerminalPty).pendingInputBytes ?? 0) >= PANE_INPUT_HIGH_WATER) pipe.setInputPaused(true);
      });
      const inputDrain = (managed.ptyProcess as TerminalPty).onInputDrain?.(() => pipe.setInputPaused(false));
      if (inputDrain) pipe.setInputDrainSubscription(() => inputDrain.dispose());

      try {
        await pipe.start();
      } catch (err) {
        inputDrain?.dispose();
        managed.bridge.removeListener('data', onData);
        sessionDataListeners.delete(p.id);
        sessionPipes.delete(p.id);
        log('error', `Failed to start session pipe for ${p.id}:`, err);
        throw err;
      }
    }

    const state = buildState(sessionManager);
    stateWriter.saveImmediate(state);

    // A1b — fire the snapshot runner after attach so a freshly-attached
    // recovered session has its .buf refreshed inside the first 30 s window.
    triggerSnapshot();

    // RCA A8 — log the attach lifecycle event. Previously success was silent,
    // so a client re-attaching (the renderer reconnect path) left no daemon-side
    // trace to correlate with renderer ptyId-clear / session-replacement.
    log('info', `[lifecycle] attachSession id=${p.id} pipe=${managed ? 'started' : 'no-managed-session'} total=${sessionManager.listSessions().length}`);
    // A surviving agent turn may predate this renderer/main connection.
    // Replay its current state after attach, even if it produces no new bytes.
    if (managed) {
      pipeServer.broadcast({
        type: 'agent.turn', sessionId: p.id,
        data: { running: managed.bridge.isAgentMidTurn() && managed.bridge.getAgentStatus() !== 'awaiting_input' },
      });
      if (stallWatch) {
        const compactions = stallWatch.stallCompactions(p.id);
        pipeServer.broadcast({
          type: 'agent.stall', sessionId: p.id,
          data: { stalledSince: stallWatch.stalledSince(p.id), ...(compactions !== undefined ? { compactions } : {}) },
        });
      }
    }

    return { ok: true };
  });

  // daemon.detachSession
  pipeServer.onRpc('daemon.detachSession', async (params) => {
    const p = params as unknown as DaemonSessionIdParams;

    await detachAndCleanup(p.id);

    const state = buildState(sessionManager);
    stateWriter.saveImmediate(state);

    // RCA A8 — log the detach lifecycle event (was silent on success).
    log('info', `[lifecycle] detachSession id=${p.id} total=${sessionManager.listSessions().length}`);

    return { ok: true };
  });

  // daemon.resizeSession
  pipeServer.onRpc('daemon.resizeSession', async (params) => {
    const p = params as unknown as DaemonResizeParams;
    sessionManager.resizeSession(p.id, p.cols, p.rows);
    return { ok: true };
  });

  // daemon.setSessionViewerVisibility (#766) — the renderer's "is this pane
  // actually on screen" report. Not persisted and not a lifecycle event: the
  // flag lives on the managed session and is read at request time by the
  // phone resize route. Unknown ids are a no-op (the report can race a
  // dispose), matching the fire-and-forget relay in pty.handler.
  pipeServer.onRpc('daemon.setSessionViewerVisibility', async (params) => {
    // #2372 — `updates` sets several panes in one call, in order.
    if (params['updates'] !== undefined) {
      const updates = viewerVisibilityUpdates(params['updates']);
      for (const u of updates) sessionManager.setSessionViewerVisibility(u.id, u.visible);
      return { ok: true, batched: true };
    }
    const p = params as unknown as { id: string; visible: boolean };
    if (typeof p.id !== 'string' || typeof p.visible !== 'boolean') {
      throw new Error('setSessionViewerVisibility: id (string) and visible (boolean) are required');
    }
    sessionManager.setSessionViewerVisibility(p.id, p.visible);
    return { ok: true };
  });

  // daemon.resyncSession (phase 3 PR-B) — re-run the flush sequence on the
  // live, already-connected session pipe: RESYNC_BEGIN marker → headless
  // snapshot (or raw-replay degrade) → FLUSH_DONE marker. The socket is never
  // torn down, so input keeps flowing throughout ("무단절 reflush").
  pipeServer.onRpc('daemon.resyncSession', async (params) => {
    const p = params as unknown as { id: string; scrollback?: number };
    const managed = sessionManager.getSession(p.id);
    if (!managed) {
      throw new Error(`SESSION_NOT_FOUND: ${p.id}`);
    }
    if (managed.meta.state === 'dead' || managed.meta.state === 'suspended') {
      throw new Error(`SESSION_DEAD: ${p.id} is ${managed.meta.state} — use daemon.serializeSession`);
    }
    const pipe = sessionPipes.get(p.id);
    if (!pipe || !pipe.isFlushed) {
      throw new Error(`NO_PIPE: session ${p.id} has no flushed client pipe`);
    }
    const result = await pipe.reflush({
      bridge: managed.bridge,
      cols: managed.meta.cols,
      rows: managed.meta.rows,
      scrollback: typeof p.scrollback === 'number' ? p.scrollback : undefined,
      // The reflush owns the global snapshot slot for its whole
      // suppress→finalize window (Codex P2: announcing RESYNC_BEGIN while
      // queued would suppress the pane for N×budget under concurrent
      // reveals), so it takes the slot-acquirer and the unqueued generator.
      generate: generateSnapshotUnqueued,
      enqueue: enqueueSnapshotJob,
    });
    log('info', `[resync] session=${p.id} mode=${result.mode}${result.fallbackReason ? ` fallback=${result.fallbackReason}` : ''}`);
    return { ok: true, mode: result.mode, fallbackReason: result.fallbackReason };
  });

  // daemon.serializeSession (phase 3 PR-B) — read-only snapshot of a session
  // that has NO live pipe (dead/suspended), returned over the control RPC so
  // a dirty reveal can paint the final screen. NEVER clears or replaces the
  // session (F2: a dead pane's last screen must survive reveal). Payload is
  // size-capped for the 1 MB control-pipe line limit: an oversized snapshot
  // retries viewport-only, then reports 'unavailable' (renderer keeps its
  // current stale screen — status quo, never wrong).
  pipeServer.onRpc('daemon.serializeSession', async (params) => {
    const p = params as unknown as { id: string; scrollback?: number };
    const managed = sessionManager.getSession(p.id);
    if (!managed) {
      throw new Error(`SESSION_NOT_FOUND: ${p.id}`);
    }
    return serializeSession(
      {
        ringBuffer: managed.ringBuffer,
        outputModes: managed.bridge.outputModes,
        cols: managed.meta.cols,
        rows: managed.meta.rows,
        windowsPty: managed.windowsPty,
      },
      p.scrollback,
      (line) => log('info', `[serialize] session=${p.id} ${line}`),
    );
  });

  // daemon.readSessionText (TASK-9 cold-park) — read-only PLAIN-TEXT snapshot
  // of a session's grid (scrollback + viewport), ANSI stripped, for the search
  // / readScreen fallback when a workspace is cold-parked and has no renderer
  // xterm buffer. Returns physical rows with wrap flags so the renderer can
  // rebuild a SearchableBuffer and run the identical search engine — no silent
  // misses. Never resurrects or mutates the session. Works for live, dead, or
  // suspended sessions (it only reads the ring).
  pipeServer.onRpc('daemon.readSessionText', async (params) => {
    const p = params as unknown as { id: string; scrollback?: number; tail?: boolean };
    const managed = sessionManager.getSession(p.id);
    if (!managed) {
      throw new Error(`SESSION_NOT_FOUND: ${p.id}`);
    }
    const scrollback = Math.min(typeof p.scrollback === 'number' ? p.scrollback : 5000, MAX_SCROLLBACK);
    // Answered from the ring's newest bytes when that gives the same rows, else
    // from the whole ring in the same job (#3510): a whole-ring parse per read
    // queued every read behind the others while panes wrote heavily. `tail:
    // true` is Fleet's preview, counted apart; `tail: false` asks for the whole ring.
    const outcome = p.tail === false
      ? await queuedTextSnapshot(sessionManager, p.id, scrollback)
      : await queuedTextTail(sessionManager, p.id, scrollback, p.tail === true ? 'fleet' : 'read');
    if (!outcome) throw new Error(`SESSION_NOT_FOUND: ${p.id}`);
    if (!outcome.ok) {
      log('info', `[readText] session=${p.id} unavailable reason=${outcome.reason}`);
      return { ok: true, mode: 'unavailable', reason: outcome.reason };
    }
    // Frame budget: keep the JSON response under the 1 MiB control-pipe frame
    // limit (leaving envelope headroom) by dropping oldest rows; see
    // capTextRowsToFrameBudget. Without this a parked pane with 10k+ rows blows
    // the frame and the RPC times out to empty.
    const MAX_ROWS_BYTES = 700 * 1024;
    const capped = capTextRowsToFrameBudget(outcome.rows, MAX_ROWS_BYTES);
    if (capped.truncated) {
      log('info', `[readText] session=${p.id} response truncated to fit frame budget (${outcome.rows.length} rows)`);
    }
    return {
      ok: true, mode: 'rows', rows: capped.rows, bufferType: outcome.bufferType, rowsBelowCursor: outcome.rowsBelowCursor, truncated: capped.truncated,
      ...('via' in outcome ? { via: outcome.via } : {}),
    };
  });

  // #2408: how long a session list waits for a recovered pane's screen read.
  const RECOVERED_SIGHTING_LIST_WAIT_MS = 300;
  // #2408: per recovered pane, the ring position its screen was last read at
  // and whether that screen showed a live agent the screen tier sighted.
  const recoveredSighting = new Map<string, { at: number; onScreen: boolean }>();
  const sightingReads = new Map<string, Promise<void>>();
  /**
   * #2408: read a recovered pane's screen again when its fresh detector
   * sighted Claude or Codex since the restart and output has arrived since the
   * last read. The verdict (the agent's composer at the bottom of the grid, or
   * its dialog) only hides the pill; the offer stays until a hook or a live
   * process consumes it. Panes with no sighting are never rendered, and an
   * unreadable frame leaves the last verdict standing. Returns the read in
   * flight, if any.
   */
  const readRecoveredSighting = (id: string): Promise<void> | undefined => {
    const managed = sessionManager.getSession(id);
    const slug = managed && recoveredAgentShellIds.has(id) ? sightedRecoveredAgent(managed.bridge.getLastAgent()) : undefined;
    if (!managed || !slug) {
      recoveredSighting.delete(id);
      return undefined;
    }
    const inFlight = sightingReads.get(id);
    if (inFlight || recoveredSighting.get(id)?.at === managed.ringBuffer.totalBytesWritten) return inFlight;
    const read = renderPaneScreen(() => sessionManager.getSession(id), generateTextSnapshot, { reuse: true })
      .then((frame) => {
        if (frame && sessionManager.getSession(id) === managed && recoveredAgentShellIds.has(id)) {
          recoveredSighting.set(id, { at: frame.mark, onScreen: screenShowsLiveAgent(frame.rows, slug) });
        }
      })
      .catch(() => undefined)
      .finally(() => sightingReads.delete(id));
    sightingReads.set(id, read);
    return read;
  };
  // A burst of output has settled, so the screen is drawn: read it then, and
  // a list finds the verdict ready instead of waiting on a render.
  sessionManager.on('session:idle', (payload: { sessionId: string }) => readRecoveredSighting(payload.sessionId));

  // Before the pipe opens, so that the first list finds the answers.
  void askConversationFolders(sessionManager.listSessions());

  // daemon.listSessions
  pipeServer.onRpc('daemon.listSessions', async (rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    const includeSuspended = params['includeSuspended'] === true;
    // #2393: asked with `withRecovery`, the list comes as `{sessions,
    // recoveryDone}`, so a client can tell "still restoring" from "no
    // sessions". Additive: without it the reply stays the bare list, and a
    // client that gets a bare list back (an older daemon) takes it as
    // recovered, as every read was taken before.
    const withRecovery = params['withRecovery'] === true;
    // Taken before the sighting wait below, so `recoveryDone` never describes
    // a later state than the sessions listed after it.
    const doneBeforeList = startupRecovery.done();
    const reply = (sessions: unknown[]): unknown => (withRecovery ? { sessions, recoveryDone: doneBeforeList } : sessions);
    // #2408: a sighted recovered pane whose screen changed since its last
    // read is read now, waited on only briefly: the snapshot queue is shared,
    // and a read that takes longer lands on a later list.
    for (const id of recoveredSighting.keys()) {
      if (!recoveredAgentShellIds.has(id)) recoveredSighting.delete(id);
    }
    const sightingReadsNow = [...recoveredAgentShellIds.keys()].flatMap((id) => readRecoveredSighting(id) ?? []);
    if (sightingReadsNow.length > 0) {
      await Promise.race([
        Promise.all(sightingReadsNow),
        new Promise<void>((resolve) => { setTimeout(resolve, RECOVERED_SIGHTING_LIST_WAIT_MS).unref?.(); }),
      ]);
    }
    const folderAnswers = askConversationFolders(sessionManager.listSessions());
    if (folderAnswers) await folderAnswers;
    // X8: join the supervisor's volatile runtime (restart counts, pending
    // backoff) onto supervised sessions — additive field consumed by
    // `wmux list --json` and the sidebar badge.
    // X6 ②: attach resumeAgent ONLY for sessions recovered-this-boot that were
    // interactive agents (recoveredAgentShellIds) — drives the resume pill.
    const activeSessions = sessionManager.listSessions().map((s) => {
      // The slug is held in the map (captured from the persisted session at
      // recovery) — NOT read off the live meta, which is a fresh shell here.
      const resumeAgent = liveRecoveryHint(s.id, (id) => namedAgentAlive(agentProcessTracker.identityFor(id)), recoveredAgentShellIds, recoveredResumeBindings);
      // X6 ③: the captured binding for the EXACT-session resume, also recovery-
      // only (same transient-map reasoning as resumeAgent) and guarded by the
      // cwd-match + transcript existence-probe at recovery time.
      const resumeBinding = recoveredResumeBindings.get(s.id);
      // meta.resumeBinding is an INTERNAL durability field — it is persisted
      // (and carried forward across consecutive recoveries) so the EXACT-session
      // resume survives multiple reboots, but it must NOT leak to clients raw:
      // the pill only ever gets the recovery-SURFACED binding (which passed the
      // cwd + existence guards). Strip the meta field, then re-attach the
      // guarded transient one. Without this strip, the carry-forward would
      // bypass the D5/F7 guards (caught by x6-resume-binding-dogfood D/E).
      // 자격증명 값을 뺀 fresh env로 교체 — 데몬 토큰 보유 클라이언트가 RPC로 세션
      // 자격증명을 읽지 못하게. s.env는 live 인메모리 meta.env와 동일 참조라 in-place
      // 수정 금지(스폰이 깨짐); stripCredentialValues는 fresh를 반환하므로 교체만 한다.
      // #3049 — `startPending`: a held user shell main starts with its
      // credentials (main's reconnect promotes it, never holds it). On the
      // reply only; the record never carries it, so it is never persisted.
      const base = { ...s, env: stripCredentialValues(s.env), ...(sessionManager.isStartPending(s.id) ? { startPending: true as const } : {}), ...(recoveredLostCwd.has(s.id) ? { lostCwd: recoveredLostCwd.get(s.id) } : {}), ...(unsentBoxWatch?.inBox(s.id) ? { unsentInBox: true as const } : {}) };
      // Capture the durable meta binding before stripping it — reused below to
      // surface a guard-passed binding for LIVE agent panes too, so the per-pane
      // resume affordance (Inspect/pane-header UUID + 복구) works ANY time, not
      // only right after a reboot.
      const durableBinding = base.resumeBinding;
      delete base.resumeBinding;
      // The live mid-turn mark is internal too: clients get only the recovered
      // pane's one-shot `resumeWasRunning` below, read off the old record.
      delete base.turnRunningSince;
      delete base.resumeContinuePending;
      delete base.lastCustomAgent;
      // A recovered pane whose last agent was a custom one, while no agent
      // runs in it: its session picker may be offered (main allows the line).
      const customOffer = recoveredCustomAgents.get(s.id);
      const resumeCustomAgent = customOffer && !namedAgentAlive(agentProcessTracker.identityFor(s.id)) && !agentProcessTracker.customAgentFor(s.id)
        ? customOffer
        : undefined;
      if (resumeCustomAgent) Object.assign(base, { resumeCustomAgent });
      // The custom agent running in the pane now, by stem: a resume closes the
      // recovered shell only once its agent is seen here.
      const customLive = agentProcessTracker.customAgentFor(s.id);
      if (customLive) Object.assign(base, { customAgentLive: customLive.stem });
      if (!resumeAgent) spendContinue(sessionManager, stateWriter, s.id);
      const withRuntime = base.supervision
        ? { ...base, supervisionRuntime: paneSupervisor.getRuntime(s.id) }
        : base;
      // #2408: additive, and present only for a pane whose screen tier sighted
      // Claude or Codex since the restart: true while the last read shows it
      // on screen, false while it is gone or not read yet. An older daemon
      // sends none and the renderer gates the pill as before.
      const sighted = !!resumeAgent && !!sightedRecoveredAgent(sessionManager.getSession(s.id)?.bridge.getLastAgent());
      const withAgent = resumeAgent
        ? {
          ...withRuntime,
          resumeAgent,
          ...(sighted ? { resumeAgentOnScreen: recoveredSighting.get(s.id)?.onScreen === true } : {}),
          // The agent was mid-turn when the old daemon died: an automatic
          // resume carries a prompt that continues the turn.
          ...(recoveredWasRunning.has(s.id) ? { resumeWasRunning: true as const } : {}),
        }
        : withRuntime;
      // Binding to SURFACE: the recovery-transient one (recovered-this-boot,
      // cwd+transcript guarded) OR the durable meta binding re-probed for
      // transcript existence (D5). The cwd guard (F7) is deliberately NOT applied
      // here — the renderer re-checks cwd against the LIVE surface cwd when it
      // assembles the command (exact `--resume` vs. cwd-relative `--continue`),
      // exactly like the recovery pill — so the UUID stays viewable after a `cd`
      // while an EXACT resume never fires against a mismatched directory. The
      // existsSync is a per-poll stat but only for agent panes that carry a
      // binding, and it is what keeps a purged conversation from surfacing a
      // dead `--resume` (F8).
      const surfacedBinding =
        resumeBinding ??
        (durableBinding && bindingTranscriptLives(durableBinding) ? durableBinding : undefined);
      // OSC 133 shell-integration state — the AUTHORITATIVE resume-chip gate.
      // Only surfaced when this pane's shell actually emits markers (size > 0);
      // an empty log means shell integration is off, so we send `undefined` and
      // the renderer falls back to its activity heuristic. `true` = a foreground
      // command (e.g. a live `claude`) owns the PTY, so the chip stays hidden
      // even while the agent sits idle past the activity TTL — the exact gap the
      // heuristic alone can't close.
      const managedForPrompt = sessionManager.getSession(s.id);
      // Only a shell that has proven it emits C can say "at a prompt" — see
      // PromptEventLog.commandRunningIfKnown.
      const commandRunning = managedForPrompt?.promptLog.commandRunningIfKnown();
      const withCommand =
        commandRunning === undefined ? withAgent : { ...withAgent, commandRunning };
      // The agent the pane's LIVE process is — process truth only, the one
      // tier with a death edge, so the renderer can name a pane whose hook and
      // banner both stayed silent (a resumed Codex) and a dead agent is never
      // reported. agentProcessAlive below carries only liveness, slugless picks too.
      const tracked = agentProcessTracker.identityFor(s.id);
      const withPrompt0 = tracked?.alive && tracked.slug
        ? { ...withCommand, liveAgent: tracked.slug }
        : withCommand;
      // Fan-out bypass inheritance reads this one fact, never the raw binding:
      // the pane's live Claude was LAUNCHED in bypass (its argv) AND still
      // reports bypass (a binding captured after that launch). A conversation
      // resumed without the flag, or switched out of bypass, says no.
      const withPrompt = paneRunsBypassClaude(agentLaunchFacts.get(s.id), tracked, agentProcessTracker.pidFor(s.id), durableBinding)
        ? { ...withPrompt0, liveClaudeBypass: true as const }
        : withPrompt0;
      // Agent process truth — the resume chip's busy gate, and the death edge
      // the #1794 prompt-mode guard re-asks on (#2030), which an agent with no
      // resume binding (Codex, an unbound claude) needs too. So it is reported
      // whether or not a binding surfaces, as readResumeStateForWeb already
      // does. Three states: true = the agent process is observed alive,
      // false = it was observed and DIED (the alive→dead edge), undefined =
      // never attributed (renderer keeps its heuristic). Exec units are their
      // own agent process: while the session lives the agent runs (its exit
      // kills the session), so they are always `true`; 'suspended' tombstones
      // hold no live PTY and stay undecided.
      const agentProcessAlive = s.exec
        ? (s.state === 'attached' || s.state === 'detached' ? true : undefined)
        : agentProcessTracker.statusFor(s.id);
      const withAlive0 = agentProcessAlive !== undefined ? { ...withPrompt, agentProcessAlive } : withPrompt;
      // A pane this daemon respawned at recovery runs a fresh shell until
      // something shows an agent there again (its banner, a hook, the process
      // watch): said only while that holds, so a client can tell "no agent
      // since the restart" from "never attributed".
      const withAlive1 = managedForPrompt?.recoveredAgentUnconfirmed === true && agentProcessAlive !== true
        ? { ...withAlive0, recoveredAgentUnconfirmed: true as const }
        : withAlive0;
      // The live agent's executable was deleted under it (an update removed
      // its version directory): it keeps running but can fail at any tool
      // call. Additive and only ever true; pane.list hands it to pane_list.
      const withAlive = agentProcessTracker.agentImageMissingFor(s.id) === true
        ? { ...withAlive1, agentImageMissing: true as const }
        : withAlive1;
      // A person-driven pane whose conversation folder is gone says so, instead
      // of the picker in a folder that cannot list that conversation.
      return surfacedBinding
        ? { ...withAlive, resumeBinding: markCwdMissing(surfacedBinding, s, bindingTranscriptLives, folderKnown) }
        : withAlive;
    });

    // Fix B: when includeSuspended is requested, append cap-skipped suspended
    // sessions from the persisted state that aren't already in the active set.
    // #2398 — with their exec and supervision (suspendedListEntry), so main's
    // pty:reconnect and the renderer's reconcile start a cap-skipped unit
    // instead of holding it as a plain shell.
    if (includeSuspended) {
      const activeIdSet = new Set(activeSessions.map((s: { id: string }) => s.id));
      const persistedState = stateWriter.load();
      const suspendedEntries = persistedState.sessions
        .filter((s) => s.state === 'suspended' && !activeIdSet.has(s.id))
        .map((s) => suspendedListEntry(s, isUsableResumeBinding(s.resumeBinding) && bindingTranscriptLives(s.resumeBinding)));
      return reply([...activeSessions, ...suspendedEntries]);
    }
    return reply(activeSessions);
  });

  // daemon.promoteSession — on-demand recovery of a cap-skipped suspended
  // session. Boot recovery honours a session cap, so a workspace beyond the cap
  // came back with its ptyId absent and reconcile destructively cleared it. This
  // lets the renderer spawn exactly the one session it still needs, keeping the
  // ptyId stable so scrollback restores from the daemon's ring buffer.
  const promoteSession = async (rawParams: Record<string, unknown>): Promise<PromoteResult> => {
    if (shuttingDown) return { ok: false, error: { code: 'SHUTTING_DOWN', message: 'Daemon is shutting down; retry after reconnect.' } };
    const params = (rawParams ?? {}) as Record<string, unknown>;
    const sessionId = typeof params['id'] === 'string' ? params['id'] : '';
    if (!sessionId) {
      return { ok: false, error: { code: 'INVALID_PARAMS', message: 'id is required' } };
    }

    // Idempotent: if already active, succeed silently.
    const existing = sessionManager.getSession(sessionId);
    if (existing) {
      return { ok: true, alreadyActive: true };
    }

    await leftoverShellStops.get(sessionId);
    const state = stateWriter.load();
    const session = sessionManager.getPendingRecovery(sessionId) ?? state.sessions.find((s) => s.id === sessionId && s.state === 'suspended');
    if (!session) {
      return { ok: false, error: { code: 'NOT_FOUND', message: `No suspended session with id ${sessionId}` } };
    }

    // #1305 — the way out of a pane whose directory is gone. An ordinary
    // promote reopens the SAME directory and resumes the SAME conversation, so
    // while the directory is missing every Retry fails identically and the only
    // remaining action is closing the pane, losing its id and its scrollback.
    // Starting fresh keeps both and gives up exactly the two things that cannot
    // be honoured: the directory (home instead) and the resume (the original
    // command instead). Never implicit — a silent home fallback would resume an
    // unrelated project's conversation, which is the mistake `recoveryCwd` and
    // `resumeLaunchCommand` are both written to avoid.
    const startFresh = params['fresh'] === true;

    // #3049 — a user shell boot held for main (recoverySelector
    // heldForCredentials), and the credential values main passed for it. The
    // values go to the spawn only (DaemonSessionManager credentialEnv) and are
    // refused for an exec unit or a supervised session.
    const heldStart = sessionManager.isStartPending(sessionId);
    const credentialEnv = params['credentialEnv'] === undefined ? undefined : sanitizeCredentialEnv(params['credentialEnv']);
    if (credentialEnv === null || (credentialEnv && (session.exec || session.supervision))) {
      return { ok: false, error: { code: 'INVALID_PARAMS', message: 'credentialEnv is refused for this session' } };
    }

    // createSession enforces the same cap as boot recovery and throws
    // RESOURCE_EXHAUSTED when it is already full.
    try {
      let scrollbackData: Buffer | undefined;
      if (session.bufferDumpPath && fs.existsSync(session.bufferDumpPath)) {
        scrollbackData = readBufferDump(session.bufferDumpPath);
      }
      // '~' rather than a Windows homedir for WSL: the probe resolves it inside
      // the distribution, which is the only side that knows where home is.
      const cwd = startFresh
        ? (isWslShell(session.cmd) ? '~' : os.homedir())
        : recoveryCwdLogged(session);

      // Its agent stopped with the suspended pane: settle the stored binding before
      // the pane is recreated, so the exec relaunch and the pill both see the result.
      if (!startFresh) settleStoredBinding(session);

      const PROMOTE_RETRIES = heldStart ? RECOVERY_PTY_RETRIES : 4;
      let promoted: ReturnType<typeof sessionManager.createSession> | undefined;
      let lastErr: unknown;
      for (let attempt = 1; attempt <= PROMOTE_RETRIES; attempt++) {
        try {
          promoted = await sessionManager.createSessionAsync({
            id: session.id,
            cmd: session.cmd,
            wslTarget: session.wslTarget,
          ...(session.args ? { args: session.args } : {}),
            cwd,
            // The old spawn directory is the one that is gone; carrying it would
            // aim the NEXT recovery at it again.
            spawnCwd: startFresh ? undefined : session.spawnCwd,
            env: session.env,
            ...(credentialEnv ? { credentialEnv } : {}),
            cols: session.cols,
            rows: session.rows,
            agent: session.agent,
            incarnationId: session.incarnationId,
            createdAt: session.createdAt,
            lastActivity: session.lastActivity,
            deadTtlHours: session.deadTtlHours,
            exec: session.exec,
            execLaunchCommand: startFresh ? undefined : resumeLaunchCommand(session, readResumeSpoolMap().get(session.id)),
            supervision: session.supervision,
            scrollbackData,
            deferOutput: true,
          });
          break;
        } catch (err) {
          lastErr = err;
          const msg = err instanceof Error ? err.message : String(err);
          // ConPTY error 87 is the known transient spawn race; anything else is
          // a real failure and must not be retried.
          if (!msg.includes('error code: 87')) break;
          if (attempt < PROMOTE_RETRIES) {
            await new Promise((resolve) => setTimeout(resolve, 200 + attempt * 100));
          }
        }
      }
      if (!promoted) {
        throw lastErr ?? new Error('PTY spawn failed during promote');
      }

      processMonitor.watch(promoted.id, promoted.pid, () => {
        const managed = sessionManager.getSession(promoted!.id);
        if (managed && managed.meta.state !== 'dead' && managed.meta.state !== 'suspended') {
          managed.meta.state = 'dead';
          sessionManager.emit('session:died', { id: promoted!.id, exitCode: null, reason: 'promote' });
        }
      });

      const promotedSession = sessionManager.getSession(sessionId);
      if (promotedSession) {
        // Lineage is where the pane came from, not a resume offer: kept either way.
        if (session.handoffFrom && !promotedSession.meta.handoffFrom) promotedSession.meta.handoffFrom = session.handoffFrom;
        if (session.paneAccount && !promotedSession.meta.paneAccount) promotedSession.meta.paneAccount = session.paneAccount;
        if (session.remoteDurable) promotedSession.meta.remoteDurable = true;
        // Started for a pane, which may have reported its layout while this was
        // still suspended: a hold from now on. The next report corrects it.
        promotedSession.meta.heldAt = new Date().toISOString();
        // A fresh start drops the binding outright. It names a conversation in
        // the directory that no longer exists, and the pane did not resume it —
        // keeping it would leave the pane advertising a resume offer for a
        // conversation this shell has nothing to do with. (The cwd guard below
        // already refuses it; the meta assignment did not.)
        if (!startFresh) {
          if (session.resumeBinding) session.resumeBinding = alignResumeCwd(session.resumeBinding, promotedSession.meta);
          promotedSession.meta.resumeBinding = session.resumeBinding;
          promotedSession.meta.lastDetectedAgent = session.lastDetectedAgent;
          promotedSession.meta.lastDetectedAgentEvidence = session.lastDetectedAgentEvidence;
          promotedSession.meta.codexRelayResume = session.codexRelayResume;
          promotedSession.meta.lastCustomAgent = session.lastCustomAgent;
        }
        if (!startFresh && heldStart) {
          // #3049 — a held user shell finishes as boot recovery would have
          // finished it (the turn mark off the old record, the spool, the
          // offer), so it keeps the resume pill it would have had.
          if (recordWasMidTurn(session, Date.now())) promotedSession.meta.resumeContinuePending = true;
          ingestResumeSpool(sessionManager, stateWriter);
          finishRecoveredPane(sessionManager, sessionId);
        } else if (!startFresh && customResumeOffer(promotedSession.meta)) {
          recoveredCustomAgents.set(sessionId, customResumeOffer(promotedSession.meta) as CustomResumeOffer);
          delete promotedSession.meta.resumeContinuePending;
        } else if (!startFresh) {
          const offer = resumeOfferForRecovered(promotedSession.meta);
          if (offer) recoveredAgentShellIds.set(sessionId, offer as AgentSlug);
          // Read off the persisted record and the transcript, as at boot recovery.
          if (offer && recordWasMidTurn(session, Date.now()) && recordedTurnStillOpen(session.resumeBinding, session.env)) {
            recoveredWasRunning.add(sessionId);
            promotedSession.meta.resumeContinuePending = true;
          } else delete promotedSession.meta.resumeContinuePending;
          if (isUsableResumeBinding(session.resumeBinding) && normalizeResumeCwd(session.resumeBinding.cwd) === normalizeResumeCwd(promotedSession.meta.cwd)
            && (isWslShell(session.cmd) || bindingTranscriptLives(session.resumeBinding))) {
            recoveredResumeBindings.set(sessionId, session.resumeBinding);
          }
        }
      }
      if (promoted.supervision) paneSupervisor.arm(sessionId, promoted.supervision, promoted.supervision.status);
      stateWriter.saveImmediate(buildState(sessionManager));

      if (session.bufferDumpPath) {
        removeBufferDump(session.bufferDumpPath);
      }

      log('info', `[promote] Promoted suspended session ${sessionId} in ${cwd}`);
      return { ok: true, alreadyActive: false, ...(credentialEnv ? { credentialsApplied: true as const } : {}) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log('error', `[promote] Failed to promote session ${sessionId}: ${msg}`);
      // No terminal core: the placeholder stays held (no clock, no TTL), with
      // its scrollback, whatever kind of session it was. The pane shows why.
      if (isTerminalCoreMissing(err)) {
        if (!shuttingDown) {
          sessionManager.holdPendingRecovery(sessionManager.dropPendingRecovery(sessionId) ?? session);
          stateWriter.saveImmediate(buildState(sessionManager));
        }
        return { ok: false, error: { code: TERMINAL_CORE_MISSING, message: msg } };
      }
      if (isWslShell(session.cmd) && !shuttingDown && sessionManager.getPendingRecovery(sessionId)) {
        sessionManager.keepPendingRecovery(session, msg);
        stateWriter.saveImmediate(buildState(sessionManager));
      }
      // #3049 — a held user shell that cannot start (the session cap filled
      // while it was held, a spawn error) is released and kept as an ordinary
      // pending recovery with its error, as a WSL or cap-skipped pane is: its
      // record and scrollback stay, and the pane's Retry promotes it again
      // through main, which still grants its credentials.
      if (heldStart && !shuttingDown && sessionManager.isStartPending(sessionId)) {
        const record = sessionManager.dropPendingRecovery(sessionId);
        if (record) {
          sessionManager.keepPendingRecovery(record, msg);
          stateWriter.saveImmediate(buildState(sessionManager));
        }
      }
      // #1305 — CWD_MISSING is not SPAWN_FAILED with a different sentence: it
      // is the one failure Retry cannot clear, and the renderer offers the
      // start-fresh action on it alone.
      return { ok: false, error: { code: isWslCwdMissingError(err) ? 'CWD_MISSING' : 'SPAWN_FAILED', message: msg } };
    }
  };
  // #2398 — answers `joined` to a caller that joined the background start.
  const promoteOnce = createPromoteOnce((p) => promoteSession(p), (id) => !!sessionManager.getSession(id));
  sessionManager.on('session:died', (payload: { id: string }) => promoteOnce.forget(payload.id));
  sessionManager.on('session:destroyed', (payload: { id: string }) => promoteOnce.forget(payload.id));
  // #3049 — credentials, and a held user shell before the fallback, are
  // main's alone (heldUserShellStart.ts promoteNeedsFirstParty, which states
  // the honest scope of that check). The refusal, or null to go ahead.
  const firstPartyPromoteRefusal = (id: string, credentialEnv: unknown, clientId: string): PromoteResult | null => {
    const needed = promoteNeedsFirstParty({ credentialEnv: credentialEnv !== undefined, startPending: sessionManager.isStartPending(id), fallbackFired: heldStartFallback?.fired() === true });
    if (!needed || pipeServer.isFirstParty(clientId)) return null;
    log('warn', `[promote] refused daemon.promoteSession of ${id} from non-first-party client ${clientId}`);
    return { ok: false, error: { code: 'FIRST_PARTY_ONLY', message: 'Only the wmux app may start this pane' } };
  };
  pipeServer.onRpc('daemon.promoteSession', (params, ctx) => {
    const id = String(params?.id ?? '');
    // #2398 — `joinOnly` (a stop key, a repaint): join an attempt in flight,
    // never start one (see createPromoteOnce for the answer when none is).
    // Not a retry, so the pending entry is not renewed.
    if (params?.['joinOnly'] === true) return promoteOnce(id, false, 'rpc', true);
    const credentialEnv = params?.['credentialEnv'];
    const refused = firstPartyPromoteRefusal(id, credentialEnv, ctx.clientId);
    if (refused) return Promise.resolve(refused);
    // Before the attempt, so an attempt that fails on a path with no save
    // still records that the user is actively retrying this pane (#1305).
    touchPendingRecovery(id);
    return promoteOnce(id, params?.['fresh'] === true, 'rpc', false, credentialEnv as Record<string, string> | undefined);
  });
  // #3049 — main() fires this a fixed time after the pipe opens: every held
  // user shell main has not started by then starts without credentials, with
  // the background origin (the daemon started it, as at boot).
  heldStartFallback = createHeldStartFallback({
    heldIds: () => sessionManager.startPendingIds(),
    start: (id) => promoteOnce(id, false, 'background'),
    log: (line) => log('warn', line),
  });
  // Defer cold WSL starts until RPC registration/event wiring can finish.
  // Independent panes recover concurrently; foreground attach shares the same
  // in-flight promotion. Exec units also resume when no GUI is attached.
  // #2398 (owner decision §6-4) — only exec units and supervised sessions,
  // which must run whether or not anyone looks at them. A plain WSL shell
  // starts when its pane is first shown (the renderer's attach promotes it),
  // so a cold start with many restored workspaces does not start one per
  // pane nobody opened.
  setImmediate(() => {
    if (shuttingDown) return;
    const promotions: Array<Promise<unknown>> = [];
    try {
      const pending = sessionManager.listSessions().filter(s => {
        const placeholder = sessionManager.getPendingRecovery(s.id);
        return !!placeholder && recoversInBackground(placeholder);
      });
      const selected = selectRecoverableSessions(pending, Math.min(loadConfig().session.maxSessions, MAX_RECOVER_SESSIONS));
      for (const session of pending.filter(s => selected.recoverableIds.has(s.id))) {
        promotions.push(promoteOnce(session.id, false, 'background').catch(err => log('error', `WSL background recovery ${session.id}:`, err)));
      }
    } catch (err) {
      log('error', 'WSL background recovery could not start:', err);
    } finally {
      // Recovery is done for daemon.listSessions once these settle. Always
      // tracked: a pass that threw must not leave it "not done" for good.
      startupRecovery.track(promotions);
    }
  });


  // wmux web (read-only-by-default browser terminal). Lives in the daemon so it
  // can tee the NON-exclusive DaemonPTYBridge without contending with the GUI's
  // single-client SessionPipe, and so web access survives a GUI close. Nothing
  // listens until daemon.web.start; a fresh web token is minted per start (the
  // daemon master token never reaches the network — see WebTerminalServer).
  // Token-only daemon-pipe methods (same class as daemon.serializeSession):
  // deliberately NOT in the RpcMethod union / methodCapabilityMap.
  if (!webTerminalServer) {
    webTerminalServer = new WebTerminalServer({
      sessionManager,
      assetsDir: resolveWebAssetsDir(),
      log: (level, msg) => log(level, msg),
      // #1163 — canonical agent state for /api/workspaces (see restoreWebServer).
      agentState: (id) => readAgentStateForWeb?.(id),
      // #1342 — see the restore path.
      resumeState: (id) => readResumeStateForWeb?.(id),
      beforeResumeStates: () => askConversationFolders(sessionManager.listSessions()),
      // See the restore path.
      sessionText: sessionTextReader(sessionManager),
      // M3 — see the restore path for why the roster is injected at both sites.
      devices: getDeviceStore(),
      // Guest bots: injected at both construction sites, like the roster.
      guests: getGuestBotStore(),
      runHistory: getRunHistory,
      searchSlots,
      turnFailure: (id) => sessionManager.getSession(id)?.bridge.getLastFailure(),
      inputReceipts: getInputReceipts,
      phoneWorktrees: () => getPhoneWorktrees(sessionManager),
      phoneGitWrite: getPhoneGitWriteGate,
      answerReceipts: getAnswerReceipts,
      decisionForms: phoneDecisionForms,
      ...webDecisionDeps(sessionManager),
        desktop: () => desktopPhoneBridge,
        agentLaunchOptions: installedAgentLaunchOptions,
        agentSettings: (id,authorized,choice)=>paneCodexSettings({
          session: paneId=>sessionManager.getSession(paneId),
          agentName: paneId=>readAgentStateForWeb?.(paneId)?.agentName,
          selection: paneId=>codexPaneRelays.selection(paneId,sessionManager.getSession(paneId)),
        },id,authorized,choice),
        codexAccountStatus: {
          accountHome: (id) => codexPaneRelays.accountHome(id, sessionManager.getSession(id)),
          liveIds: () => codexPaneRelays.liveIds(),
          read: (codeHome) => codexAccountStatusReader.read(codeHome),
        },
      // See the restore path: the lifecycle routes need this and answer 503
      // without it. Registered by the time either site runs.
      ...(sessionLifecycle ? { lifecycle: sessionLifecycle } : {}),
      // M2 — see the restore path: the approval routes need the registry, and
      // it exists by the time either site runs.
      ...(approvalRegistry ? { approvals: approvalRegistry } : {}),
      // Phone channel Inbox (§9) — see the restore path. registerRpcHandlers
      // takes channelService as a parameter, but the seam reads the module ref
      // so both construction sites keep the same shape.
      ...(channelPhoneApi ? { channels: channelPhoneApi } : {}),
      // See the restore path for why this directory and not another.
      uploadsDir: path.join(wmuxDir, 'uploads', 'phone'),
        roomAttachmentsDir: path.join(wmuxDir, 'factory', 'room-attachments'),
        roomFilesDir: path.join(wmuxDir, 'factory', 'room-files'),
        paneFenceOn: (id: string) => paneFenceOnInRecord(wmuxDir, id),
      // See the restore path.
      auditSentFile: (entry) => getDeviceStore().recordSentFile(entry),
      // See the restore path.
      moaPane: currentMoaPane,
      browserHelp: () => browserHelpTable,
      moaPrompts: readMoaPrompts,
      moaWake: getMoaWake,
      auditMoaSend: (entry) => getDeviceStore().recordMoaSend(entry),
      moaPromptRefused: (sessionId) => moaPrompt?.noteRefusedPress(sessionId),
      // See the restore path: lazy projector for the phone turn view (#782).
      projector: () => transcriptProjector,
      chat: () => chatBridge,
      chatV2: () => chatV2Host,
      // #783 — see the restore path.
      gateConfig: () => coerceGate(loadConfig().gate),
      // See the restore path — the read side of the runtime escape hatch.
      gateEnabled: () => !gateRuntimeOff,
      // See the restore path — lazy, because the pusher is built after this.
      liveActivityPush: () => liveActivityPusher?.enabled === true,
      // See the restore path.
      liveActivityRegistered: () => liveActivityPusher?.onApprovalsChanged(),
      setGateEnabled: (enabled) => {
        gateRuntimeOff = !enabled;
        gateFlag?.sync();
        log('info', `[gate] runtime escape: gate ${enabled ? 'on' : 'off'}`);
        if (!enabled) gateBroker?.cancelAll('gate-disabled');
      },
    });
  }
  const webServer = webTerminalServer;
  // Serialize every operator web RPC behind the boot restore (#596). `await
  // null` is a no-op, so this costs nothing once the restore has settled.
  const afterRestore = async (): Promise<void> => {
    if (webRestore) await webRestore;
  };
  // Bumped by every operator stop. An in-place grant change
  // (`onlyIfRunning`) that a stop overtook must not bring the server back.
  let webStopGeneration = 0;
  // The last start's bind failure (code, port, address), reported by status
  // while the server is down so the popover can name the port's holder.
  let webListenError: { code: string; port: number; host: string } | null = null;
  const webStatus = (): WebTerminalInfo => {
    const info = webServer.status();
    return {
      ...info,
      ...(!info.running && webListenError ? { listenError: webListenError } : {}),
      preferredPort: loadWebPrefs(wmuxDir).port ?? WEB_DEFAULT_PORT,
    };
  };
  pipeServer.onRpc('daemon.web.start', syncGateAfter(async (params) => {
    await afterRestore();
    const p = params as {
      port?: number;
      host?: string;
      allowInput?: boolean;
      allowUpload?: boolean;
      allowTranscript?: boolean;
      allowDangerousLaunch?: boolean;
      allowGitWrite?: boolean;
      allowPlaintextInput?: boolean;
      gitWriteLogin?: unknown;
      inlineImages?: boolean;
      inheritUnsetGrants?: boolean;
      onlyIfRunning?: boolean;
      allowedHosts?: unknown;
      newToken?: boolean;
      tailscale?: boolean;
      tls?: unknown;
      trustedProxy?: unknown;
      rememberPort?: boolean;
    };
    const port =
      typeof p.port === 'number' && p.port > 0 && p.port < 65536 ? Math.floor(p.port) : 7681;
    // Safe default: bind loopback only. Network exposure is an explicit
    // caller decision (the CLI `--expose` flag sends host '0.0.0.0').
    const host = typeof p.host === 'string' && p.host ? p.host : '127.0.0.1';
    // Extra Host-header names for reverse-proxy fronts (`tailscale serve`
    // forwards the MagicDNS name). Strings only; anything else is dropped.
    const allowedHosts = Array.isArray(p.allowedHosts)
      ? p.allowedHosts.filter((h): h is string => typeof h === 'string')
      : [];
    const requestedTls = parseWebTlsConfig(p.tls);
    // Never persisted and never inherited: a start that does not send it runs without it.
    const trustedProxy = parseTrustedProxyConfig(p.trustedProxy);
    if (trustedProxy && webHostIsLoopback(host)) {
      throw new Error(
        `--trust-proxy-* needs a non-loopback bind: a proxy at ${[...trustedProxy.from].join(', ')} cannot reach ${host}. Add --expose or --host <address>`,
      );
    }
    const tailscale = p.tailscale === true;
    // The desktop's in-place grant change restarts a RUNNING server. A stop
    // that landed after it read status wins: nothing is started, and the
    // record the stop cleared is not written back.
    const onlyIfRunning = p.onlyIfRunning === true;
    const stopGeneration = webStopGeneration;
    if (onlyIfRunning && !webServer.currentStartState) return webStatus();
    const loadedPrevious = loadWebStateWithDiagnostics(wmuxDir);
    // Each grant is its own opt-in and fail-closed: a caller that says nothing
    // gets a read-only server that cannot write files, read transcripts, or
    // launch agents with approvals off (contract §3.4). The one exception is a
    // caller that asks to inherit what it does not send (the desktop popover,
    // which has no control for every grant) — see resolveWebStartGrants.
    const { allowInput, allowUpload, allowTranscript, allowDangerousLaunch, allowGitWrite } = resolveWebStartGrants(
      p,
      webServer.currentStartState,
      loadedPrevious.state,
    );
    const gitWriteLogin = resolveWebGitWriteLogin(p.gitWriteLogin, webServer.currentStartState, loadedPrevious.state);
    const allowPlaintextInput = resolveWebAllowPlaintextInput(
      p.allowPlaintextInput,
      webServer.currentStartState,
      loadedPrevious.state,
    );
    const inlineImages = resolveWebInlineImages(
      p.inlineImages,
      webServer.currentStartState,
      loadWebPrefs(wmuxDir),
    );
    // An explicit choice is an operator preference: it outlives this server,
    // including an operator stop (see webPrefsStore).
    if (typeof p.inlineImages === 'boolean' && !saveWebPrefs(wmuxDir, { ...loadWebPrefs(wmuxDir), inlineImages })) {
      log('warn', '[web] could not persist the inline images preference; it applies until the next restart');
    }
    const { tls, token, rotateCredentials } = decideWebStartPolicy({
      requestedTls,
      live: webServer.currentStartState,
      previous: loadedPrevious.state,
      previousTransportInvalid: loadedPrevious.transportInvalid,
      host,
      tailscale,
      newToken: p.newToken === true,
    });
    let info: WebTerminalInfo;
    try {
      info = await webServer.start({
        port,
        host,
        allowInput,
        allowUpload,
        allowTranscript,
        allowDangerousLaunch,
        allowGitWrite,
        ...(allowPlaintextInput ? { allowPlaintextInput: true } : {}),
        ...(gitWriteLogin ? { gitWriteLogin } : {}),
        inlineImages,
        allowedHosts,
        tailscale,
        ...(tls ? { tls } : {}),
        ...(trustedProxy ? { trustedProxy } : {}),
        token,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      webListenError = typeof code === 'string' && (err as NodeJS.ErrnoException).syscall === 'listen' ? { code, port, host } : null;
      throw err;
    }
    webListenError = null;
    // "Use port N" in the popover: the port it picked is where the next start goes too.
    if (p.rememberPort === true && loadWebPrefs(wmuxDir).port !== info.port && typeof info.port === 'number') {
      if (!saveWebPrefs(wmuxDir, { ...loadWebPrefs(wmuxDir), port: info.port })) {
        log('warn', '[web] could not persist the web port; the next start uses the default again');
      }
    }
    if (onlyIfRunning && stopGeneration !== webStopGeneration) {
      await webServer.stop();
      return webStatus();
    }
    if (rotateCredentials) {
      // A device authenticates with its own durable `deviceId.secret`, so
      // rotating only the operator token is not a credential rotation. Do
      // this after start validated and bound the new transport but before the
      // event loop can serve a request or the RPC can expose its fresh token.
      // start() also closed every old stream; disconnectDevice clears any
      // remaining device-bound tickets defensively.
      const revocationCause = p.newToken === true ? 'token-rotation' : 'transport-change';
      if (!revokeAllWebDevices(webServer, revocationCause)) {
        // Fail closed: in-memory revocation already blocks the devices, but a
        // restart could reload the old roster. Do not leave the new listener
        // running or claim that the boundary rotation succeeded.
        await webServer.stop();
        throw new Error(
          'web credentials were not rotated: the device roster could not be written, ' +
            'so the paired devices could not be durably revoked',
        );
      }
    }
    const statePersisted = persistWebState(info, allowedHosts, tailscale, tls);
    if (rotateCredentials && !statePersisted) {
      // A successful-looking rotation with an older locked record still on
      // disk could resurrect the old operator token after a restart. Match the
      // roster's fail-closed contract: leave no new listener and report that
      // durability, not transport setup, was the failed step.
      await webServer.stop();
      throw new Error(
        'web credentials were rotated in memory, but the new web state could not be durably persisted',
      );
    }
    return info;
  }));
  pipeServer.onRpc('daemon.web.stop', syncGateAfter(async () => {
    // Operator-initiated stop = "do not bring this back", and it revokes every
    // web credential with it. Distinct from stop() inside shutdown(), which is
    // a teardown of a server the operator still wants and therefore preserves
    // both the persisted listener and its paired devices.
    await afterRestore();
    webStopGeneration += 1;
    webListenError = null;
    // #783 — the answering surface is going away, so every gate still holding a
    // bridge open is now unanswerable. Defer them here instead of making each
    // one wait out its own deadline in front of a blocked agent.
    gateBroker?.cancelAll('web-stopped');
    const devicesRevoked = revokeAllWebDevices(webServer, 'operator-stop');
    const result = await stopWebServerDurably(
      () => clearWebState(wmuxDir),
      () => webServer.stop(),
    );
    if (!devicesRevoked) {
      throw new Error(
        'the web server was stopped, but paired devices could not be durably revoked',
      );
    }
    return result;
  }));
  pipeServer.onRpc('daemon.web.status', async () => {
    // Without this a status() called during boot would report `running:false`
    // for a server that is about to come back, and the GUI popover would latch
    // that stale answer.
    await afterRestore();
    return webStatus();
  });
  // Firewall and port diagnosis for the three listeners another PC reaches
  // (src/daemon/net/rpc.ts). Read-only: the elevated Fix runs in main.
  const netTarget = (listener: FirewallListener): ProbeTarget => {
    if (listener === 'a2a') {
      const f = a2aServerRef?.firewallFacts();
      return {
        listener,
        // Bound to loopback, no other PC reaches it.
        applicable: f?.listening === true && !(f.address !== null && isLoopbackHost(f.address)),
        port: f?.port ?? null,
        ips: f?.ips ?? [],
        inboundSeenAt: a2aServerRef?.status().inboundSeenAt ?? null,
        tailnet: (f?.tailnetIps.length ?? 0) > 0,
      };
    }
    if (listener === 'web') {
      const info = webServer.status();
      const host = info.host ?? '127.0.0.1';
      const exposed = info.running && !isLoopbackHost(host);
      const ranked = rankedExternalIpv4s();
      const ips = !exposed ? [] : host === '0.0.0.0' || host === '::' ? ranked.map((r) => r.address) : isIpv4(host) ? [host] : [];
      return { listener, applicable: exposed, port: info.port ?? null, ips, inboundSeenAt: info.inboundSeenAt ?? null, tailnet: ips.some(isTailnetIpv4) };
    }
    const f = lanLinkServer.firewallFacts();
    return { listener, applicable: f.listening, port: f.port, ips: f.ip ? [f.ip] : [], inboundSeenAt: null, tailnet: f.ip ? isTailnetIpv4(f.ip) : false };
  };
  registerNetRpc((method, handler) => pipeServer.onRpc(method, handler), {
    target: netTarget,
    failure: (listener) => {
      if (listener === 'a2a') {
        const st = a2aServerRef?.status();
        return st?.enabled && st.lastErrorCode
          ? { code: st.lastErrorCode, port: st.lastErrorPort ?? st.port, address: a2aServerRef?.boundAddress() ?? null }
          : null;
      }
      if (listener === 'web') {
        return webListenError && !webServer.status().running ? { code: webListenError.code, port: webListenError.port, address: webListenError.host } : null;
      }
      const rt = lanLinkServer.runtimeStatus();
      if (rt.stopReason !== 'listen-failed') return null;
      const attempt = lanLinkServer.lastBindAttempt();
      return attempt.port === null ? null : { code: rt.listenErrorCode ?? null, port: attempt.port, address: attempt.ip };
    },
    records: new FirewallRecordStore(wmuxDir),
    scope: { dataSuffix: dataSuffix(), user: currentRuleUser(), group: FIREWALL_GROUP },
  });

  // Operator-initiated pairing-code refresh — the escape hatch when a code has
  // been used or has expired and another device still needs to pair.
  pipeServer.onRpc('daemon.web.pairRefresh', async () => {
    await afterRestore();
    return webServer.refreshPairCode();
  });

  // M3 — per-device credentials. Same class of token-only string method as the
  // rest of daemon.web.*: deliberately NOT in the RpcMethod union or
  // methodCapabilityMap, so they add no gen-api-reference surface. These three
  // are the whole operator surface for the roster — the GUI Settings UI is
  // M6-adjacent and out of scope; these RPCs are the seam it will call.
  //
  // All three wait on the boot restore for the reason the comment above gives:
  // an operator RPC that lands mid-restore must not race the restore's own bind.
  pipeServer.onRpc('daemon.web.pairStart', async (params) => {
    await afterRestore();
    const name = typeof params['name'] === 'string' ? params['name'].trim() : '';
    // Naming is REQUIRED here rather than defaulted, and this is the layer that
    // enforces it: the operator is present at exactly this moment, and a roster
    // of unnamed devices cannot be operated — "which of these three do I
    // revoke" has no answer six months later. The server tolerates an absent
    // name (it has to; the pre-M3 pairing path still exists), so the
    // requirement lives at the operator seam.
    if (!name) return { ok: false, error: 'a device name is required to pair' };
    // Forwarded ONLY when the caller actually stated one. Coercing an absent
    // field to `false` here would override the server's default and mute every
    // device paired by a client that predates this parameter — including the
    // CLI, which has no way to state it.
    const allowInput = params['allowInput'];
    // Which card is pairing. Absent is the phone card — the only one a caller
    // predating this field could have meant.
    const flow = params['flow'] === 'computer' ? 'computer' : 'phone';
    return webServer.startPairing({
      name,
      flow,
      ...(typeof allowInput === 'boolean' ? { allowInput } : {}),
      // `wmux web pair --kind desktop` only; the server ignores it on a phone pairing.
      ...(params['grantCreateWorkspace'] === true ? { grantCreateWorkspace: true } : {}),
    });
  });

  // End the pairing in progress, whichever card started it.
  pipeServer.onRpc('daemon.web.pairCancel', async () => {
    await afterRestore();
    return webServer.cancelPairing();
  });

  pipeServer.onRpc('daemon.web.deviceList', async () => {
    await afterRestore();
    // `activeNow` is computed here, at list time, from the store's in-memory
    // `lastSeenAt` and the server's live streams. Never persisted. Same for
    // `viewingSessions`: the panes each device is streaming right now.
    const store = getDeviceStore();
    // A grandfathered grant says so, for the desktop only: the routes that need
    // an explicit one refuse it, and the Remote page offers to set it.
    const listed = store.list().map((d) => (d.allowInput && d.revokedAt === undefined && !store.hasExplicitInputGrant(d.deviceId)
      ? { ...d, inputGrantImplicit: true as const }
      : d));
    const devices = withActivity(listed, webServer.liveDeviceIds(), Date.now());
    return { devices: withViewingSessions(devices, webServer.liveSessionsByDevice()) };
  });

  pipeServer.onRpc('daemon.web.deviceSetInput', async (params) => {
    await afterRestore();
    const deviceId = typeof params['deviceId'] === 'string' ? params['deviceId'] : '';
    if (!deviceId) return { ok: false, reason: 'not-found' };
    // Explicit boolean only. Coercing a missing field would let a malformed
    // call silently revoke or hand out a typing grant.
    if (typeof params['allowInput'] !== 'boolean') return { ok: false, reason: 'not-found' };
    const allowInput = params['allowInput'];
    const result = getDeviceStore().setInput(deviceId, allowInput, 'desktop');
    // Taking input away has a live half, exactly like revoke: a device holding
    // an open SSE stream keeps receiving pane bytes, and while the WRITE routes
    // re-check the roster per request (so typing stops immediately either way),
    // dropping the streams makes the phone re-handshake and pick up its new,
    // smaller grant instead of showing a composer it can no longer use.
    // NOT gated on `result.ok`. A failed persist still leaves the device
    // read-only in memory, so its open streams are already outliving the
    // capability behind them — leaving them up means a phone showing a live
    // composer that 403s on every keystroke.
    if (!allowInput) webServer.disconnectDevice(deviceId);
    return result;
  });

  // Guest bots (shared/guestBots.ts): the owner's Bots page, through main.
  // Token-only like the device roster RPCs above. A token leaves only in
  // `create`'s answer, once.
  pipeServer.onRpc(GUEST_BOT_RPC.list, async () => {
    await afterRestore();
    try {
      const store = getGuestBotStore();
      return { ok: true, guests: store.list(), wholeSince: store.wholeSince(), gates: { enabled: store.enabled(), ...webServer.guestGates() } };
    } catch {
      return { ok: false, code: 'unavailable' };
    }
  });

  pipeServer.onRpc(GUEST_BOT_RPC.create, async (params) => {
    await afterRestore();
    try {
      const { guest, token } = await getGuestBotStore().create({ name: params['name'], scope: params['scope'], joinSeq: params['joinSeq'] });
      log('info', `[web] guest bot ${guest.guestId} added for ${guest.scope.threadId}`);
      return { ok: true, guest, token };
    } catch (err) {
      if (err instanceof GuestStoreError) return { ok: false, code: err.code };
      log('warn', `[web] guest bot not added: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, code: 'persist-failed' };
    }
  });

  pipeServer.onRpc(GUEST_BOT_RPC.revoke, async (params) => {
    await afterRestore();
    const guestId = typeof params['guestId'] === 'string' ? params['guestId'] : '';
    try {
      const revoked = getGuestBotStore().revoke(guestId);
      webServer.forgetGuest(guestId);
      if (revoked) log('info', `[web] guest bot ${guestId} revoked`);
      return revoked ? { ok: true } : { ok: false, code: 'not-found' };
    } catch {
      // Revoked in memory (refused from now on), not on disk.
      webServer.forgetGuest(guestId);
      return { ok: false, code: 'persist-failed' };
    }
  });

  pipeServer.onRpc(GUEST_BOT_RPC.setEnabled, async (params) => {
    await afterRestore();
    // Explicit boolean only: a malformed call never turns the feature on.
    if (typeof params['enabled'] !== 'boolean') return { ok: false, code: 'invalid' };
    try {
      getGuestBotStore().setEnabled(params['enabled']);
      log('info', `[web] guest bots ${params['enabled'] ? 'on' : 'off'}`);
      return { ok: true };
    } catch {
      return { ok: false, code: 'persist-failed' };
    }
  });

  pipeServer.onRpc('daemon.web.deviceRevoke', async (params) => {
    await afterRestore();
    const deviceId = typeof params['deviceId'] === 'string' ? params['deviceId'] : '';
    // Ordering lives in revokeDeviceAndDisconnect (persist first, then cut the
    // live streams — and cut them even when the write failed, because an
    // established SSE never re-authenticates). Extracted so the three branches
    // are unit-testable without a daemon; see its tests.
    return revokeDeviceAndDisconnect(deviceId, getDeviceStore(), webServer, 'desktop');
  });

  // X8 supervision control — renderer-only surface (main IPC → daemon).
  // External pipe clients are blocked upstream by the 'wmux.internal'
  // capability gate; nobody but the user re-arms a tripped runaway guard.
  pipeServer.onRpc('daemon.superviseRearm', async (params) => {
    const p = params as unknown as DaemonSessionIdParams;
    return { ok: paneSupervisor.rearm(p.id) };
  });

  pipeServer.onRpc('daemon.superviseStop', async (params) => {
    const p = params as unknown as DaemonSessionIdParams;
    return { ok: paneSupervisor.stop(p.id) };
  });

  // X6 ③: persist the resume binding captured live from the claude hook (main
  // forwards it after env-first ptyId resolution). Always refresh the in-memory
  // meta (ts freshness), but only saveImmediate when a DURABLE field changes
  // (sessionId / permissionMode / cwd) — bounding sync writes to ~once per
  // permission-mode transition, exactly like lastDetectedAgent (X6 ②). The
  // SIGKILL-survival rule is the whole point: the binding must be on disk before
  // a reboot, and a reboot fires no exit hook.
  //
  // Extracted from the RPC body so the daemon-side hook ingest (M1) can make
  // the SAME capture as a plain local call: after M1 the bridge reaches the
  // daemon directly and main never sees the signal, so this must not stay
  // reachable only over the wire. Returns false when there is nothing to
  // apply (dead session / empty binding) — the callers report it differently.
  //
  // `paneExact`: the capture came from the pane itself (its WMUX_PTY_ID, its
  // agent's command line or relay), not a hook routed to it by its folder.
  const applyResumeBinding = (id: string, resumeBinding: ResumeBinding | undefined, paneExact: boolean): boolean => {
    const managed = sessionManager.getSession(id);
    // A binding without its folder can never be resumed (`--resume` is
    // cwd-scoped) and must not be stored: refuse it like an empty one.
    if (!managed || !isUsableResumeBinding(resumeBinding)) return false;
    // #1823: the RPC and main's hooks.signal fallback reach here without
    // HookIngest's checks; an id the agent cannot resume is never stored.
    if (!isPlausibleResumeSessionId(resumeBinding.agent, resumeBinding.sessionId)) {
      log('warn', `[resume] refused ${resumeBinding.agent} binding for ${id}: session id is not ${resumeBinding.agent}-shaped`);
      return false;
    }
    // The daemon's own hook ingest validates the claimed transcript path before
    // it gets here, but this function is ALSO the body of the
    // `daemon.setResumeBinding` RPC, and main's hooks.signal fallback calls that
    // with the raw hook payload. Persisting an unchecked path would hand the
    // projector (and the D5 liveness probe) a file nobody vetted, so drop the
    // field here too — the rest of the binding is still worth keeping, exactly
    // as on the hook path. TranscriptProjector re-checks at read time; this is
    // the writer half of the same rule.
    let vetted = resumeBinding;
    if (vetted.transcriptPath) {
      const check = checkNativeTranscriptPath(vetted.agent, vetted.transcriptPath, vetted.sessionId, managed.meta.env);
      if (!check.ok) {
        log('warn', `[resume] refused transcript path for ${id}: ${check.reason}`);
        const { transcriptPath: _refused, ...rest } = vetted;
        vetted = rest;
      }
    }
    // The same writer half for a WSL pane's Linux transcript path: only that
    // pane's own Claude transcript is kept (the projector re-checks on read).
    const ownWsl = keepOwnWslTranscriptPath(vetted, managed.meta.wslTarget, managed.meta.env);
    if (ownWsl.dropped) log('warn', `[resume] refused WSL transcript path for ${id}`);
    vetted = ownWsl.binding;
    // A capture left without a path (none sent, or one refused above) may
    // start a transcript search, whose find re-enters below: it keeps this
    // capture's exactness (#2730).
    if (hasAuthoritativeTranscript(vetted)) discoveryPaneExact.delete(id);
    else discoveryPaneExact.set(id, paneExact);
    vetted = withCaptureTsNotAhead(vetted, Date.now());
    const p = { id, resumeBinding: vetted };
    // Resume-chip edge trigger: a hook reaching this RPC proves claude is
    // running in the pane RIGHT NOW — attach the process watch (no-op while a
    // live watch exists, so hook storms cost nothing). Runs before the
    // staleness guards below on purpose: even a capture we discard as stale
    // still proves the process is alive.
    agentProcessTracker.arm(p.id, managed.meta.pid);
    sessionManager.confirmAgent(p.id);
    const prev = managed.meta.resumeBinding;
    // codex P2: ignore a STALE capture — an older hook RPC (a delayed Stop /
    // SessionStart from a prior turn) reaching the daemon after a newer one must
    // not replace the durable exact id. The spool ingest already does this; mirror
    // it on the live path so a reboot can't resume the wrong conversation.
    if (prev && typeof p.resumeBinding.ts === 'number' && p.resumeBinding.ts < prev.ts) {
      return true;
    }
    // Chat View — F9 early availability. A SessionStart proves claude is running
    // and names the transcript (`<agentSessionId>.jsonl`) but carries no path,
    // so without this the pane stays `no-transcript-path` until the first
    // agent.stop and the operator has to spend a whole turn to open Chat.
    // TranscriptDiscovery looks the file up BY NAME under the Claude projects
    // root and adopts it the moment it appears — no cwd→slug derivation, and the
    // adopted path re-enters through this very function, so it clears exactly
    // the same guard a hook-supplied path does.
    //
    // Placed after the ts-stale guard (an out-of-order old capture must not
    // start a search for a session that has moved on) and BEFORE the
    // provisional-capture guard below, which drops the SessionStart outright on
    // a reused pane — the `/clear` case where discovery matters most.
    if (p.resumeBinding.agent === 'codex') {
      // #1624: Codex decides admission BEFORE any search starts, so a title
      // thread with no rollout can neither bind nor displace a pending search.
      const decision = admitCodexCapture(id, prev, p.resumeBinding, managed.meta.env, transcriptDiscovery);
      if (!decision.apply) return true;
      p.resumeBinding = decision.binding;
    } else if (hasAuthoritativeTranscript(p.resumeBinding)) {
      // The hook is authoritative. Once it has delivered a real path there is
      // nothing left to discover (a WSL pane's is inside its distro, where the
      // search could never find it).
      transcriptDiscovery?.cancel(id);
    } else if (p.resumeBinding.agent === 'claude') {
      transcriptDiscovery?.start(id, p.resumeBinding.sessionId, p.resumeBinding.cwd, p.resumeBinding.agent);
    }
    // codex P2: a SessionStart fired before its transcript exists (F9) sends the
    // #12235-UNSAFE payload.session_id as the id and carries NO transcriptPath.
    // Don't let that provisional capture overwrite an existing transcript-derived
    // (authoritative) binding for a DIFFERENT session — a reboot in between would
    // then `--resume <wrong id>`.
    if (isProvisionalCapture(prev, p.resumeBinding)) {
      return true;
    }
    // The hook reports a symlinked project's real path: give it the pane's
    // spelling, as recovery did, so the merge sees the same conversation (keeping
    // the sticky fields) and the binding does not flip back to the real path.
    p.resumeBinding = alignResumeCwd(p.resumeBinding, managed.meta);
    // Sticky-merge: a capture that couldn't read permissionMode (transcript tail
    // miss) must not wipe a previously-captured mode (codex review 2026-06-14).
    // A synchronous exact-ID discovery may have just supplied the path.
    const next = mergeResumeBinding(managed.meta.resumeBinding, p.resumeBinding);
    // The agent may have changed directory without the shell (EnterWorktree).
    // Recovery spawns the pane in meta.cwd and resumes the exact session only
    // when that matches the binding's cwd, so the pane follows the agent, but
    // only when the transcript moved with it: after a Bash `cd` the hook's cwd
    // changes while `--resume <id>` still works only from the old folder.
    // `session:cwd` persists the move and tells the renderer.
    if (transcriptRelocated(prev, next)) sessionManager.adoptAgentCwd(p.id, next.cwd);
    let durableChange = !prev
      || prev.sessionId !== next.sessionId
      || prev.agent !== next.agent
      || prev.permissionMode !== next.permissionMode
      || prev.cwd !== next.cwd
      // transcriptPath is the D5 liveness-probe input. A SessionStart persists a
      // binding without it (the .jsonl doesn't exist yet, F9); the first Stop
      // fills it in with the same sessionId/cwd — without this the fill is not
      // saveImmediate'd and a reboot loses the probe path (CodeRabbit). It only
      // transitions once (absent → present), so no per-turn write amplification.
      || prev.transcriptPath !== next.transcriptPath
      // A WSL pane's Chat reads this one; the same once-only fill.
      || prev.wslTranscriptPath !== next.wslTranscriptPath;
    managed.meta.resumeBinding = next;
    // #2730: the pane's agent now holds this conversation (a resume typed by
    // hand, the TUI's own /resume). The terminal wins: a chat in another pane
    // on the same conversation gives way. No liveness gate: every writer here
    // is driven by a running agent (its hook, its command line on the alive
    // edge), and the tracker's probe is still pending at a fresh launch's
    // SessionStart, whose newer ts then makes the command-line capture stale.
    chatV2Host?.terminalHolds(id, next.agent, next.sessionId, paneExact);
    // X6 ③ (Rung 1): a captured binding PROVES claude ran in this pane, so the
    // hook is a SECOND, independent writer of the pill gate (lastDetectedAgent) —
    // the live AgentDetector banner is once-per-session and is never re-armed from
    // restored scrollback, so a pane whose banner was missed but whose hook landed
    // would otherwise hold the exact uuid yet show NO pill after a reboot. Bounded
    // to a known slug and a one-time set (the !lastDetectedAgent guard) so it costs
    // at most one extra sync write per pane, exactly like the banner path.
    if (!managed.meta.lastDetectedAgent && KNOWN_AGENT_SLUGS.has(next.agent)) {
      managed.meta.lastDetectedAgent = next.agent as AgentSlug;
      durableChange = true;
    }
    if (durableChange) {
      stateWriter.saveImmediate(buildState(sessionManager));
    }
    return true;
  };

  pipeServer.onRpc('daemon.setResumeBinding', async (params) => {
    const p = params as unknown as DaemonSetResumeBindingParams;
    // Main relays only a pane-exact hook route (hooks.rpc.ts, #1523).
    return { ok: applyResumeBinding(p.id, p.resumeBinding, true) };
  });

  // M1 — daemon.hooks.signal. The hook bridge's daemon-first target: the
  // daemon is the always-on process, so a Stop signal lands here with the GUI
  // closed, and hook-vs-detector dedup becomes local to one process instead of
  // a cross-process race. Token-only string method in the same class as
  // daemon.web.* / daemon.serializeSession — deliberately NOT in the RpcMethod
  // union or methodCapabilityMap, so it adds no gen-api-reference surface.
  //
  // Params are the existing AgentSignal envelope, response the existing
  // HookSignalResponse — both validated inside HookIngest, which never throws
  // (the bridge runs on a 2s budget inside the agent's process and treats an
  // RPC error as a fatal hook).
  // Chat View P1 — daemon.transcript.*. Same class of token-only string method
  // as daemon.hooks.* / daemon.approvals.*: deliberately NOT in the RpcMethod
  // union or methodCapabilityMap, so they add no gen-api-reference surface.
  //
  // Guarded like hookIngest: a second registerRpcHandlers call must not mint a
  // second projector, or the first one's fs.watch handles and poll timers would
  // be orphaned with no owner to tear them down.
  // The persisted binding is the ONLY source of the transcript path — no
  // cwd→slug derivation (agentResume.ts rejects that mapping as
  // version-drift-prone, which is why the path is persisted at all). Shared by
  // the projector and the activity watcher, so both read the same file.
  const resolveTranscriptBinding = (id: string): ResumeBinding | undefined => {
    const pane = sessionManager.getSession(id);
    const live = codexPaneRelays.liveSelection(id, pane);
    if (live.live) {
      const selection = live.selection;
      return selection ? { agent: 'codex', sessionId: selection.threadId, cwd: selection.cwd,
        transcriptPath: selection.transcriptPath, ts: Date.now() } : undefined;
    }
    // The Moa pane's transcript is known only to main (a brain's hooks go
    // there), so it arrives with the pushed fact and is read from memory —
    // never persisted, see web/moaPane.ts. Only while the fact still
    // resolves to this live brain pane.
    const fact = currentMoaPane();
    const binding = pane?.meta.resumeBinding
      ?? (fact?.sessionId === id && resolveMoaPane(fact, (sid) => sessionManager.getSession(sid)) ? fact.binding : undefined);
    const current = agentDisplayToSlug(readDaemonAgentState(id).agentName ?? '');
    return current && binding?.agent !== current ? undefined : binding;
  };
  if (!transcriptProjector) {
    transcriptProjector = new TranscriptProjector({
      getResumeBinding: resolveTranscriptBinding,
      // #782 — splits an absent binding into `stale-session` (agent running, no
      // binding yet) vs `no-hook` (no agent detected → hooks not installed).
      getDetectedAgent: (id) => sessionManager.getSession(id)?.meta.lastDetectedAgent,
      // Only the transcript-path containment check reads this — a workspace
      // profile may relocate CLAUDE_CONFIG_DIR per pane.
      getSessionEnv: (id) => sessionManager.getSession(id)?.meta.env,
      // A WSL pane's transcript is read through this distro's share.
      getWslTarget: (id) => sessionManager.getSession(id)?.meta.wslTarget,
      // A dead pane's distro share is never touched (it would boot the distro).
      isPaneAlive: (id) => {
        const state = sessionManager.getSession(id)?.meta.state;
        return state === 'attached' || state === 'detached';
      },
      // A6 — unicast. An append carries the pane's conversation content, so it
      // goes only to the sockets that subscribed; broadcast would hand every
      // authenticated pipe client the whole transcript AND put an oversized
      // payload on sockets that never asked for it.
      emitAppend: (sessionId, data, clientIds) => {
        // Push side of the running-episode close: an interrupt fires no Stop
        // hook, so the recorded end is the only signal the turn is over.
        const ended = transcriptTurnEnd(data.events, 0);
        if (ended) {
          sessionManager.getSession(sessionId)?.bridge.noteTranscriptTurnEnd(ended.at);
          detectionAgreementLog?.noteTurnEnd(sessionId, ended.at);
        }
        const event: DaemonEvent = { type: 'transcript.appended', sessionId, data };
        for (const clientId of clientIds) {
          // D6 — `sendTo` refuses once a client's unflushed buffer passes
          // SUBSCRIBER_BACKPRESSURE_BYTES. Buffering for a subscriber that
          // stopped reading is unbounded heap growth in the always-on process,
          // so a stalled subscriber loses its subscription instead. It can
          // re-subscribe (and will re-snapshot) whenever it drains.
          if (pipeServer.sendTo(clientId, event)) continue;
          log('warn', `[transcript] dropping subscription for ${clientId} on ${sessionId}: client gone or not draining`);
          transcriptProjector?.unsubscribe(clientId, sessionId);
        }
      },
      log: (level, message) => log(level, message),
    });
    // A4 — subscriptions are keyed by (clientId, sessionId), so a renderer that
    // reloads without unsubscribing must not leave its watchers behind.
    currentTranscriptBinding = resolveTranscriptBinding;
    const projectorForClose = transcriptProjector;
    pipeServer.onClientClose((clientId) => projectorForClose.dropClient(clientId));
    // A closed pane's transcript binding, taken while its session is still held.
    // A new session under a closed pane's id is another pane: forget the record.
    sessionManager.on('session:created', ({ session }: { session: { id: string } }) => destroyedSessions.drop(session.id));
    sessionManager.on('session:destroying', ({ id }: { id: string }) => {
      try { recordDestroyedSession(id); } catch (err) {
        log('warn', `[history] could not record closed pane ${id}: ${String(err)}`);
      }
    });
    const recordDestroyedSession = (id: string): void => {
      const managed = sessionManager.getSession(id);
      if (!managed || isBrainPty({ id, env: managed.meta.env })) return;
      const binding = closingBindings.get(id) ?? resolveTranscriptBinding(id);
      if (!binding?.transcriptPath) return;
      let size: number;
      try { size = fs.statSync(binding.transcriptPath).size; } catch { return; }
      const createdAt = Date.parse(managed.meta.createdAt);
      const agent = managed.meta.agent?.displayName ?? managed.meta.lastDetectedAgent;
      destroyedSessions.record({
        sessionId: id,
        createdAt: Number.isFinite(createdAt) ? createdAt : 0,
        ...(agent ? { agent } : {}),
        ...(managed.meta.cwd ? { cwd: managed.meta.cwd } : {}),
        binding,
        size,
        env: transcriptEnv(managed.meta.env),
        at: Date.now(),
      });
    };
    // Reads only those records, and only for the history search: no other
    // route ever resolves a destroyed pane's transcript.
    destroyedTranscripts = new TranscriptProjector({
      getResumeBinding: (id) => destroyedSessions.get(id)?.binding,
      getSessionEnv: (id) => destroyedSessions.get(id)?.env,
      isPaneAlive: () => false,
      emitAppend: () => undefined,
      log: (level, message) => log(level, message),
    });
  }
  const projector = transcriptProjector;
  // A Claude turn that died on an API error, on an install without the
  // StopFailure hook: the transcript's error entry stands in for the hook. It
  // reads the activity watcher's tail, never a file of its own.
  if (!apiErrorTurnEnds) {
    apiErrorTurnEnds = new ApiErrorTurnEnds({
      isCurrentOpenTurn: (id, at) => {
        const bridge = sessionManager.getSession(id)?.bridge;
        return !!bridge && bridge.isTurnOpen() && bridge.turnAt(at)?.current === true;
      },
      isReader: (id, path) => transcriptActivity?.readsLines(id, path) === true,
      // Only the pane's own session, read from the file its binding names and
      // that file still passing the same check the hook's path had to.
      signalFor: (id, path, end) => {
        const session = sessionManager.getSession(id);
        const binding = resolveTranscriptBinding(id);
        if (!session || isBrainPty({ id, env: session.meta.env })) return null;
        const agent = agentRow(binding?.agent);
        if (!binding || !agent?.apiErrorTurnEnd || binding.transcriptPath !== path) return null;
        if (!checkNativeTranscriptPath(agent.slug, path, binding.sessionId, session.meta.env).ok) return null;
        return stopFailureSignal(id, { agent: agent.slug, sessionId: binding.sessionId, cwd: binding.cwd }, end, Date.now());
      },
      emit: (signal) => {
        log('info', `[hooks] ${signal.ptyId}: API-error turn end (${String(signal.payload.error)}) read from the transcript; no StopFailure hook arrived`);
        hookIngest?.handle(signal);
      },
    });
  }
  const turnEnds = apiErrorTurnEnds;
  // A pane's last refused tool call (shared/toolRefusal.ts), from the same
  // tail; to the app only (not part of any phone payload).
  if (!toolRefusals) {
    const tracker = new ToolRefusalTracker({
      emit: (sessionId, refusal) => {
        const event: DaemonEvent = { type: 'agent.refusal', sessionId, data: { refusal } };
        pipeServer.broadcast(event);
      },
      log: (line) => log('warn', line),
    });
    toolRefusals = tracker;
    sessionManager.on('session:destroyed', (payload: { id: string }) => tracker.drop(payload.id));
  }
  const refusals = toolRefusals;
  // A refusal counts only from the pane's own session, read from the file its
  // binding names, as the API-error turn end above.
  refusals.setTrusted((id, path) => {
    const session = sessionManager.getSession(id);
    const binding = resolveTranscriptBinding(id);
    if (!session || isBrainPty({ id, env: session.meta.env })) return false;
    const agent = agentRow(binding?.agent);
    if (!binding || !agent?.apiErrorTurnEnd || binding.transcriptPath !== path) return false;
    return checkNativeTranscriptPath(agent.slug, path, binding.sessionId, session.meta.env).ok;
  });
  // A Claude lead turn an Agent Teams teammate's message woke (#2494): no
  // prompt hook fires for it, so its start is read from the same tail, and the
  // pane's turn opens the way a running hook opens it. Its Stop (or a
  // StopFailure, or the API-error stand-in above) closes it as usual.
  if (!teammateWakes) {
    teammateWakes = new TeammateWakes({
      isReader: (id, path) => transcriptActivity?.readsLines(id, path) === true,
      mayOpen: (id, path) => {
        const session = sessionManager.getSession(id);
        const binding = resolveTranscriptBinding(id);
        if (!session || isBrainPty({ id, env: session.meta.env })) return false;
        const agent = agentRow(binding?.agent);
        if (!binding || !agent?.apiErrorTurnEnd || binding.transcriptPath !== path) return false;
        if (!checkNativeTranscriptPath(agent.slug, path, binding.sessionId, session.meta.env).ok) return false;
        // A dialog the turn waits on belongs to a person; it is not a new turn.
        return !session.bridge.isAwaitingHuman();
      },
      emit: (id, at) => {
        const bridge = sessionManager.getSession(id)?.bridge;
        if (!bridge) return;
        log('info', `[hooks] ${id}: lead turn woken by a teammate's message, read from the transcript`);
        bridge.noteAgentStatus('running', true, undefined, false, at, { source: 'transcript' });
        const event: DaemonEvent = { type: 'agent.teammateWake', sessionId: id, data: { at } };
        pipeServer.broadcast(event);
      },
    });
  }
  const wakes = teammateWakes;
  if (!transcriptActivity) {
    transcriptActivity = new TranscriptActivityWatcher({
      listSessionIds: () => sessionManager.listLiveSessions().map((s) => s.id),
      // Moa's brain reports its tools through its own hooks, to main.
      getBinding: (id) => (currentMoaPane()?.sessionId === id ? undefined : resolveTranscriptBinding(id)),
      // Process truth when the tracker attributed one; a Codex pane driven
      // through the shared app-server counts while its relay is live.
      isAgentAlive: (id) => (codexPaneRelays.liveSelection(id, sessionManager.getSession(id)).live
        ? true
        : agentProcessTracker.statusFor(id)),
      emit: (sessionId, activity) => {
        const event: DaemonEvent = { type: 'agent.transcriptActivity', sessionId, data: { activity } };
        pipeServer.broadcast(event);
      },
      // An Agent Teams teammate of the pane's Claude still works after the
      // lead's turn ended. Its own event, not `activity.active`: main relays it
      // to the renderer's running stamp and leaves the pane's status (the
      // lead's) alone. Not through the bridge's 'active' / session:active
      // either: that also feeds the completion alarm's working evidence
      // (notePaneWorking), the usage-limit hold and the awaiting verifier, and
      // the lead's turn really did end.
      emitTeammatesWorking: (sessionId) => {
        const event: DaemonEvent = { type: 'agent.teammates', sessionId, data: null };
        pipeServer.broadcast(event);
      },
      emitSubagents: (sessionId, count) => {
        const event: DaemonEvent = { type: 'agent.subagents', sessionId, data: { count } };
        pipeServer.broadcast(event);
      },
      onClaudeLine: (sessionId, path, line) => {
        turnEnds.noteLine(sessionId, path, line);
        refusals.noteLine(sessionId, path, line);
        wakes.noteLine(sessionId, path, line);
      },
      onClaudeGap: (sessionId) => {
        turnEnds.noteGap(sessionId);
        refusals.drop(sessionId);
      },
      onClaudeWatchEnd: (sessionId) => refusals.drop(sessionId),
      afterTick: () => turnEnds.settle(),
    });
    transcriptActivity.start();
  }
  if (!stallWatch) {
    stallWatch = new StallWatch({
      // A paused pane makes no progress on purpose: never "seems stuck".
      listSessionIds: () => sessionManager.listLiveSessions().map((s) => s.id).filter((id) => !treePaused(id)),
      getBinding: (id) => (currentMoaPane()?.sessionId === id ? undefined : resolveTranscriptBinding(id)),
      midTurn: (id) => {
        const bridge = sessionManager.getSession(id)?.bridge;
        return bridge?.isAgentMidTurn() ? bridge.getTurn(bridge.getAgentStatus()).id : null;
      },
      awaitingHuman: (id) => sessionManager.getSession(id)?.bridge.getAgentStatus() === 'awaiting_input'
        || approvalRegistry?.list().pending.some((r) => r.sessionId === id) === true,
      // An estimate, not a gate: read from the ring's newest bytes when that
      // gives the whole ring's rows (guardedTailRead.ts). Its inputs are what
      // the real-data check compares, by count only.
      readScreen: async (id) => {
        const outcome = await queuedScreenTail(sessionManager, id, 'stallwatch', (rows) => ({
          running: screenShowsRunningTurn(rows, STALL_AGENT),
          token: spinnerTokenCount(rows),
        }));
        return outcome?.ok ? outcome.rows.map((r) => r.text) : null;
      },
      titleRunning: (id) => titleShowsRunningTurn(sessionManager.getSession(id)?.bridge.getTitle(), STALL_AGENT, Date.now()),
      emit: (sessionId, stalledSince, compactions) => {
        const event: DaemonEvent = { type: 'agent.stall', sessionId, data: { stalledSince, ...(compactions !== undefined ? { compactions } : {}) } };
        pipeServer.broadcast(event);
      },
    });
    stallWatch.start();
  }

  // Chat View — F9 early availability. Guarded like the projector: a second
  // registerRpcHandlers call must not mint a second searcher, or the first
  // one's fs.watch handles and poll timers would be orphaned with no owner.
  if (!transcriptDiscovery) {
    transcriptDiscovery = new TranscriptDiscovery({
      // Resolved from the PANE's env, not the daemon's — a workspace profile may
      // relocate CLAUDE_CONFIG_DIR, which moves the root both the scan and the
      // containment check have to use.
      getSessionEnv: (id) => sessionManager.getSession(id)?.meta.env,
      onFound: ({ sessionId, agentSessionId, transcriptPath, cwd, agent }) => {
        // Re-enter through the normal writer so the discovered path is vetted,
        // sticky-merged, and saveImmediate'd exactly like a hook-supplied one.
        const paneExact = discoveryPaneExact.get(sessionId) ?? false;
        discoveryPaneExact.delete(sessionId);
        applyResumeBinding(sessionId, {
          agent: agent ?? DISCOVERABLE_AGENT,
          sessionId: agentSessionId,
          cwd,
          transcriptPath,
          ts: Date.now(),
        }, paneExact);
        // `status()` re-reads the binding on every call, so availability flips
        // on its own; this is only for a Chat surface that is ALREADY open and
        // would otherwise wait for the next hook nudge to notice the path.
        transcriptProjector?.rebind(sessionId);
      },
      log: (level, message) => log(level, message),
    });
  }
  if (!codexCwdBinder) {
    // Launch marker: the Codex process's start time, else the OSC 133
    // command-start that launched it. Neither (tmux, no shell integration) is unknown.
    const paneFacts = (s: { id: string; cwd: string; resumeBinding?: ResumeBinding }): CodexPaneFacts => {
      const tracked = agentProcessTracker.identityFor(s.id);
      const managed = sessionManager.getSession(s.id);
      const launchAt = codexProcessStart.get(s.id)
        ?? managed?.promptLog.recent(256).filter((e) => e.type === 'command_start').pop()?.ts;
      // Untracked: the boot-local identity, never the persisted lastDetectedAgent
      // a recovered shell inherits (codexLiveFor).
      const screenAgent = tracked ? undefined : managed?.bridge.getLastAgent();
      const liveSlug = tracked ? undefined
        : canonicalIdentityFor(agentProcessTracker, s.id, screenAgent ? agentDisplayToSlug(screenAgent) : undefined)?.slug;
      return {
        id: s.id,
        cwd: s.cwd,
        ...(s.resumeBinding ? { binding: s.resumeBinding } : {}),
        ...(launchAt !== undefined ? { launchAt } : {}),
        codexLive: codexLiveFor(tracked, liveSlug),
      };
    };
    codexCwdBinder = new CodexCwdBinder({
      pane: (id) => {
        const managed = sessionManager.getSession(id);
        if (!managed || (managed.meta.state !== 'attached' && managed.meta.state !== 'detached')) return undefined;
        const others = sessionManager.listLiveSessions().filter((s) => s.id !== id).map(paneFacts);
        return describeCodexPane(paneFacts({ ...managed.meta, id }), others, managed.meta.env);
      },
      bind: (id, match) => {
        log('info', `[codex] bound ${id} to rollout ${match.threadId} by cwd`);
        // Same writer as a hook-supplied path: vetted, merged, saveImmediate'd.
        applyResumeBinding(id, { agent: 'codex', sessionId: match.threadId, cwd: match.cwd, transcriptPath: match.transcriptPath, ts: Date.now() }, true);
        transcriptProjector?.rebind(id);
      },
      log: (level, message) => log(level, message),
    });
  }
  // Once per agent process: the tracker re-emits `alive` on every re-probe, and
  // by then a `/clear` or `/resume` may have moved the pane on from the id its
  // command line named at launch. A process is its pid plus its start time
  // (POSIX; on Windows the death edge clears the entry, so a reused pid reads
  // afresh). Recorded only after a successful read: a failed one is retried on
  // the next alive edge.
  const commandLineReading = new Set<string>();
  bindFromAgentCommandLine = (id, slug, pid) => {
    const managed = sessionManager.getSession(id);
    // A WSL pane's agent pid is a Linux pid; the host process table would name another process.
    if (!managed || managed.meta.wslTarget || isWslShell(managed.meta.cmd)) return;
    const flight = `${id}:${pid}`;
    if (commandLineReading.has(flight)) return;
    commandLineReading.add(flight);
    void Promise.all([agentProcessTracker.commandLineOf(pid), readProcessStartMs(pid)]).then(([cmdline, startedAt]) => {
      const processKey = `${pid}@${startedAt ?? ''}`;
      if (agentCommandLineRead.get(id) === processKey) return;
      // Relaunched (or closed) while the table was read: this line is not the pane's agent any more.
      if (cmdline === undefined || agentProcessTracker.pidFor(id) !== pid) return;
      const live = sessionManager.getSession(id);
      if (!live) return;
      for (const known of agentCommandLineRead.keys()) if (!sessionManager.getSession(known)) { agentCommandLineRead.delete(known); agentLaunchFacts.delete(known); }
      for (const known of heldAgentStamps.keys()) if (!sessionManager.getSession(known)) heldAgentStamps.delete(known);
      agentCommandLineRead.set(id, processKey);
      // Where the start time cannot be read (Windows), the moment this line was
      // read stands in: it is after the real start, so a binding has to be
      // captured even later to count.
      agentLaunchFacts.set(id, { pid, startedAt: startedAt ?? Date.now(), bypass: slug === 'claude' && claudeLaunchedInBypass(cmdline) });
      // The launch time orders this against hook / relay / notify captures (see commandLineBinding).
      const launchAt = startedAt ?? live.promptLog.recent(256).filter((e) => e.type === 'command_start').pop()?.ts;
      const binding = commandLineBinding(slug, cmdline, live.meta.cwd, live.meta.env, {
        ...(launchAt !== undefined ? { launchAt } : {}),
        ...(live.meta.resumeBinding ? { prev: live.meta.resumeBinding } : {}),
      });
      if (!binding) return;
      log('info', `[resume] bound ${id} to ${slug} conversation ${binding.sessionId} from its command line`);
      // Same writer as a hook-supplied binding: vetted, merged, saveImmediate'd.
      if (applyResumeBinding(id, binding, true)) transcriptProjector?.rebind(id);
    }).catch(() => undefined).finally(() => commandLineReading.delete(flight));
  };

  // D7 — the transcript RPCs are the one part of this surface that returns a
  // pane's full CONVERSATION, and the design note that justified keeping Chat
  // off the main pipe ("adding methods there hands Chat to any authenticated MCP
  // client") is only true if these methods actually check who is asking. They
  // are therefore restricted to the client that identified itself as the app's
  // own process; the CLI's and MCP's existing RPCs are untouched, and a client
  // that never identifies simply sees Chat View as unavailable.
  //
  // Honest scope: this is a classification over one shared token, not a second
  // credential (see DaemonPipeServer.markFirstParty). It removes the accidental
  // and prompt-injection paths, not a local attacker holding the token.
  const firstPartyOnly = (clientId: string, method: string): boolean => {
    if (pipeServer.isFirstParty(clientId)) return true;
    log('warn', `[transcript] refused ${method} from non-first-party client ${clientId}`);
    return false;
  };

  // One delivery at a time into a pane, for main's gated deliveries and the
  // daemon's own writers alike (paneDeliveryLock.ts). Main holds it over RPC
  // and writes only through writeHeldV1, which checks the hold and writes in
  // the same tick.
  pipeServer.onClientClose((clientId) => paneLocks.releaseClient(clientId));
  sessionManager.on('session:died', (payload: { id: string }) => paneLocks.dropSession(payload.id));
  sessionManager.on('session:destroyed', (payload: { id: string }) => paneLocks.dropSession(payload.id));
  sessionManager.on('session:destroyed', (payload: { id: string }) => { heldAgentStamps.delete(payload.id); heldSessionStarts.delete(payload.id); });
  unsentBoxWatch = new UnsentBoxWatch({
    frame: (id) => presenceDeps.frame(id),
    takesEnter: async (id, shown) => {
      const presence = await deliveryPresence(presenceDeps, id, undefined, { phase: 'enter', ...shown });
      return presence.tier !== 'none' && !(holdsInputMidTurn(presence.slug) && presenceDeps.session(id)?.programWorking === true);
    },
    mark: (id) => {
      const managed = sessionManager.getSession(id);
      return managed && `${managed.ringBuffer.totalBytesWritten} ${treePaused(id)} ${presenceDeps.session(id)?.programWorking === true}`;
    },
    onChange: (id, inBox) => pipeServer.broadcast({ type: 'session.unsentPaste', sessionId: id, data: { inBox } }),
  });
  unsentPasteHolds = new UnsentPasteHolds({
    keyRevision: (id) => sessionManager.getSession(id)?.bridge.getKeyInputRevision(),
    promptSubmittedAt: (id) => hookIngest?.promptSubmittedAt(id),
    agentPid: (id) => agentProcessTracker.pidFor(id),
    box: {
      frame: (id) => presenceDeps.frame(id),
      presence: (id, check) => deliveryPresence(presenceDeps, id, undefined, check),
      eraseLine: (id) => eraseLineIn(id),
      quiet: (id) => sessionManager.getSession(id)?.bridge.isKeyInputQuiet() !== false,
    },
    watch: unsentBoxWatch,
    log: (line) => log('info', line),
  });
  /** Ctrl+U into the pane, counted like any write; false: no session, or its process tree is paused. */
  const eraseLineIn = (id: string): boolean => {
    const managed = sessionManager.getSession(id);
    // A paused tree would take the key only once it runs again.
    if (!managed || treePaused(id)) return false;
    managed.ptyProcess.write('\x15');
    managed.bridge.noteInput('\x15');
    return true;
  };
  /** The text the box holds is a person's: not wmux's own unsent paste, which the delivery takes back itself. */
  const personDraft = (id: string): boolean =>
    sessionManager.getSession(id)?.bridge.hasDraft() === true && unsentPasteHolds?.held(id) !== true;
  /** A nudge's view of the pane's input; undefined when the session is gone. */
  const nudgeInput = (id: string) => {
    const bridge = sessionManager.getSession(id)?.bridge;
    return bridge && { hasDraft: () => personDraft(id), isKeyInputQuietFor: (ms: number) => bridge.isKeyInputQuietFor(ms) };
  };
  /** Under the pane's lock: a held paste is taken back first where that can be done, then the send looks at the hold. */
  const afterTakeBack = <T>(id: string, send: () => Promise<T>) => async (): Promise<T> => {
    await unsentPasteHolds?.freeAndSettle(id);
    return send();
  };
  paneLocks.onHeldWrite = (id) => unsentPasteHolds?.wrote(id);
  sessionManager.on('session:died', (payload: { id: string }) => unsentPasteHolds?.sessionEnded(payload.id));
  sessionManager.on('session:destroyed', (payload: { id: string }) => unsentPasteHolds?.sessionEnded(payload.id));
  // Only a live session takes a delivery: a suspended or dead one has no
  // process to write to, and main reports that nothing was delivered. A
  // detached live session (no pane shows it) does, as the daemon's own
  // writers' deliveries do.
  const liveSession = (id: string) => {
    const managed = id ? sessionManager.getSession(id) : undefined;
    return managed && (managed.meta.state === 'attached' || managed.meta.state === 'detached') ? managed : undefined;
  };
  pipeServer.onRpc('daemon.session.deliveryLockV1', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'daemon.session.deliveryLockV1')) return { ok: false, error: 'not allowed' };
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    const nonce = typeof params['nonce'] === 'string' ? params['nonce'].slice(0, 64) : '';
    const waitMs = typeof params['waitMs'] === 'number' && Number.isFinite(params['waitMs']) ? Math.min(Math.max(0, params['waitMs']), PANE_LOCK_MAX_WAIT_MS) : 0;
    if (!nonce || !liveSession(id)) return { ok: false, error: 'no session' };
    const token = await paneLocks.acquire(id, { key: `main:${ctx.clientId}`, clientId: ctx.clientId, nonce }, waitMs);
    if (!liveSession(id)) {
      if (token) paneLocks.release(id, token);
      return { ok: false, error: 'no session' };
    }
    if (!token) return { ok: false, busy: true, holder: paneLocks.holderOf(id) ?? null };
    // The pipe closed while it waited: not handed out.
    if (!paneLocks.holds(id, token, ctx.clientId)) return { ok: false, busy: true };
    return { ok: true, token };
  });
  pipeServer.onRpc('daemon.session.deliveryUnlockV1', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'daemon.session.deliveryUnlockV1')) return { ok: false };
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    if (typeof params['token'] === 'string' && paneLocks.holds(id, params['token'], ctx.clientId)) paneLocks.release(id, params['token']);
    if (typeof params['nonce'] === 'string') paneLocks.releaseNonce(id, ctx.clientId, params['nonce']);
    return { ok: true };
  });
  // The token check and the write are one synchronous step: nothing can end
  // the hold in between. Accounted exactly as the session pipe's input is.
  pipeServer.onRpc('daemon.session.writeHeldV1', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'daemon.session.writeHeldV1')) return { ok: false, error: 'not allowed' };
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    const token = typeof params['token'] === 'string' ? params['token'] : '';
    const data = typeof params['data'] === 'string' ? params['data'] : '';
    const managed = liveSession(id);
    if (managed && treePaused(id)) return { ok: false, error: 'tree_paused' };
    return writeUnderLock(paneLocks, id, token, ctx.clientId, managed ? {
      write: (bytes) => managed.ptyProcess.write(bytes),
      pendingInputBytes: (managed.ptyProcess as TerminalPty).pendingInputBytes,
      noteInput: (bytes) => managed.bridge.noteInput(bytes),
    } : undefined, data);
  });
  // #3393 — main's delivery left its paste in the box. Sent while main still
  // holds the pane, after its last held write: this pipe carried those writes
  // first, so the pane's key count already has every one of them.
  pipeServer.onRpc('daemon.session.unsentPasteV1', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'daemon.session.unsentPasteV1')) return { ok: false, error: 'not allowed' };
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    const token = typeof params['token'] === 'string' ? params['token'] : '';
    if (!token || !paneLocks.holds(id, token, ctx.clientId)) return { ok: false, error: 'not held' };
    // What it looks like stays in memory, to take it back later; it is never logged. An older main sends none.
    const shown = shownPasteOf(params);
    return { ok: unsentPasteHolds?.report(id, 'main delivery', token, shown, params['onlyCopy'] === true, pasteIdOf(params)) === true };
  });
  // Main's delivery, holding the pane, asks for a paste to be taken back: with `shown…`, the one it just left in the box
  // (its own check found it there); without, the one the pane is held for. `result` is unsentPasteHold.ts's answer.
  pipeServer.onRpc('daemon.session.takeBackPasteV1', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'daemon.session.takeBackPasteV1')) return { ok: false, error: 'not allowed' };
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    const token = typeof params['token'] === 'string' ? params['token'] : '';
    if (!token || !paneLocks.holds(id, token, ctx.clientId) || !unsentPasteHolds) return { ok: false, error: 'not held' };
    const shown = shownPasteOf(params);
    // Main may give up on a slow answer and release the pane: no key after that.
    const locked = (): boolean => paneLocks.holds(id, token, ctx.clientId);
    if (!shown) return { ok: true, result: (await unsentPasteHolds.free(id, locked)) ? 'gone' : 'left' };
    return { ok: true, result: await unsentPasteHolds.takeBack(id, 'main delivery', shown, { onlyCopy: params['onlyCopy'] === true, locked, token, pasteId: pasteIdOf(params) }) };
  });

  // wmux_search_history (history/historySearch.ts): main resolves the
  // caller's workspace and sends the pane ids in it; only main may call.
  const historySearch = createHistorySearch({
    sessions: () => sessionManager.listManagedSessions(),
    turns: (id, window) => resolveTurnSource(id, chatBridge, transcriptProjector, window),
    destroyed: destroyedSessions,
    // What a held session's reader would use, or its stored binding: both
    // count for the shared-transcript rule.
    bindingOf: (id) => currentTranscriptBinding?.(id) ?? sessionManager.getSession(id)?.meta.resumeBinding,
    destroyedTurns: (id, window, createdAt) => {
      const record = destroyedSessions.get(id, createdAt);
      return record
        ? resolveTurnSource(id, null, destroyedTranscripts, { ...window, endAt: record.size })
        : Promise.resolve({ kind: 'skip', reason: 'unavailable' });
    },
    history: () => getRunHistory().list(0, 1000).entries,
    slots: searchSlots,
    admission: new SearchAdmission(() => Date.now()),
    refs: createHistoryRefCodec(randomBytes(32)),
    now: () => Date.now(),
  });
  pipeServer.onRpc(DAEMON_HISTORY_SEARCH, async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, DAEMON_HISTORY_SEARCH)) return { ok: false, error: { code: 'NOT_AUTHORIZED', message: 'not allowed' } };
    return historySearch(params);
  });

  desktopPhoneBridge ??= new DesktopPhoneBridge((id,event) => pipeServer.sendTo(id,event));
  pipeServer.onRpc('daemon.phone.register', async (params,ctx) => {
    if (!firstPartyOnly(ctx.clientId,'daemon.phone.register')) return {ok:false};
    const ok = desktopPhoneBridge!.register(ctx.clientId,(params as {commands?:unknown} | undefined)?.commands);
    // Keep the computer awake: a (re)connected desktop learns at once whether
    // a paired phone is attached, and answers with its own keep-awake state.
    if (ok) desktopPhoneBridge?.notifyPhonePresence(webTerminalServer?.phoneAttached() ?? false);
    return {ok};
  });
  // Settings → Terminal → "Keep background processes when a pane closes",
  // pushed by the app on change and at every connect; every close reads it.
  pipeServer.onRpc('daemon.paneClose.set', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'daemon.paneClose.set')) return { ok: false };
    const keep = (params as { keepBackgroundProcesses?: unknown } | undefined)?.keepBackgroundProcesses;
    if (typeof keep !== 'boolean') throw new Error('keepBackgroundProcesses must be a boolean');
    paneCloseStopper.set({ keepBackgroundProcesses: keep });
    nativePaneStop.setKeep(keep);
    return { ok: true };
  });
  // Main's "Keep the computer awake" mode and whether its blocker is held,
  // for `/api/config` `keepAwake`. Only the registered desktop may report it.
  pipeServer.onRpc('daemon.phone.keepAwake', keepAwakeRpc(desktopPhoneBridge,(clientId) => firstPartyOnly(clientId,'daemon.phone.keepAwake')));
  pipeServer.onRpc('daemon.phone.complete', async (params,ctx) => {
    if (!firstPartyOnly(ctx.clientId,'daemon.phone.complete')) return {ok:false};
    return {ok:desktopPhoneBridge!.complete(ctx.clientId,params)};
  });
  // One push of a phone browser stream: only the registered desktop's, and
  // checked by the web server before it reaches a phone. `known:false` tells
  // main to stop that screencast.
  pipeServer.onRpc('daemon.phone.browserStream', async (params,ctx) => {
    if (!firstPartyOnly(ctx.clientId,'daemon.phone.browserStream') || !desktopPhoneBridge?.isOwner(ctx.clientId)) return {ok:false,known:false};
    return webTerminalServer?.browserStreamPush(ctx.clientId,params) ?? {ok:false,known:false};
  });
  pipeServer.onClientClose(id => desktopPhoneBridge?.disconnect(id));
  if (!chatSessions) {
    try {
      const chatProviderList = chatProviders(wmuxDir);
      // #1904 ACP tier: a managed ACP session's phase as its pane's agent status (acpPaneStatus.ts).
      const acpPaneStatus = new AcpPaneStatus({
        hookOwns: (id) => hookIngest?.authorityAgentFor(id) != null,
        broadcast: (id, data) => pipeServer.broadcast({ type: 'agent.event', sessionId: id, data }),
      });
      chatSessions = new ChatSessionService({
        directory: path.join(wmuxDir, 'chat-sessions'), providers: chatProviderList,
        pane: (id) => {
          const pane = sessionManager.getSession(id);
          return pane?.meta.spawnCwd ? { cwd: pane.meta.spawnCwd, env: pane.meta.env } : undefined;
        },
        changed: (id) => {
          const managed = chatSessions?.status(id)?.managed;
          if (managed) acpPaneStatus.note(id, chatProviderList.find((p) => p.id === managed.provider.id)?.agent, managed.provider.transport, managed.phase);
          else acpPaneStatus.forget(id);
          // N7: a phone reading this pane's managed record re-reads on the nudge.
          webTerminalServer?.emitTranscriptNudge(id);
          if (chatPushTimers.has(id)) return;
          chatPushTimers.set(id, setTimeout(() => {
            chatPushTimers.delete(id);
            const page = chatSessions?.snapshot(id); const status = chatSessions?.status(id);
            if (!page || !status) return;
            const seq = (chatPushSeq.get(id) ?? 0) + 1; chatPushSeq.set(id, seq);
            const event: DaemonEvent = { type: 'transcript.appended', sessionId: id,
              data: { seq, events: page.events, cursor: page.cursor, status } };
            for (const clientId of chatSubscribers.get(id) ?? []) {
              if (!pipeServer.sendTo(clientId, event)) chatSubscribers.get(id)?.delete(clientId);
            }
          }, 200));
        },
      });
      pipeServer.onClientClose((clientId) => {
        for (const [id, clients] of chatSubscribers) {
          clients.delete(clientId); if (!clients.size) chatSubscribers.delete(id);
        }
      });
    } catch { log('error', '[chat] invalid provider configuration; managed chat disabled'); }
  }
  if (!chatV2Host) {
    const host = createChatV2Host({
      wmuxDir,
      log: (level, message) => log(level, message),
      now: () => Date.now(),
      sessionManager,
      approvals: () => approvalRegistry,
      // Single writer: a tracked agent can miss a TUI that just started or a
      // reused pid, so the anchor shell must also have no children at all.
      paneFree: (id) => sessionPaneFree(sessionManager, agentProcessTracker, id),
      paneRunsAgent: (id) => sessionPaneRunsAgent(sessionManager, agentProcessTracker, id),
      writeToPane: (id, data) => {
        const pane = sessionManager.getSession(id);
        if (!pane) return false;
        // Another delivery holds the pane (paneDeliveryLock.ts): not written.
        if (!paneLocks.holdSticky(id, 'chat-v2')) return false;
        pane.ptyProcess.write(data);
        pane.bridge.noteInput(data);
        return true;
      },
      sendTo: (clientId, event) => pipeServer.sendTo(clientId, event),
      dropClient: (clientId) => pipeServer.disconnect(clientId),
      processIdentity: async (pid) => {
        const [startTime, commandLine] = await Promise.all([
          getProcessStartTime(pid),
          agentProcessTracker.commandLineOf(pid),
        ]);
        return startTime && commandLine ? { startTime, commandLine } : null;
      },
      killTree: (pid) => killProcessTree(pid),
      // A Codex chat resuming its thread: a terminal Codex on the shared
      // app-server holding it. The chat's own pane counts too: it runs no
      // terminal Codex while the chat is there (paneFree), so a relay of its
      // own on that thread is one that has not let go of it yet.
      codexThreadOwners: (threadId) => codexPaneRelays.threadHolders(threadId),
      // #2730: what terminal agents hold once the records load. A Codex relay's
      // selection is the pane's own; a stored Claude binding may have come
      // from a hook routed by folder, so it does not name the pane.
      terminalBindings: () => sessionManager.listManagedSessions().flatMap((pane) => {
        const id = pane.meta.id;
        const held: Array<{ paneId: string; agent: string; sessionId: string; paneExact: boolean }> = [];
        const relay = codexPaneRelays.liveSelection(id, sessionManager.getSession(id));
        if (relay.live && relay.selection) held.push({ paneId: id, agent: 'codex', sessionId: relay.selection.threadId, paneExact: true });
        const binding = pane.meta.resumeBinding;
        if (binding && agentProcessTracker.identityFor(id)?.alive === true) held.push({ paneId: id, agent: binding.agent, sessionId: binding.sessionId, paneExact: false });
        return held;
      }),
      // Terminal → chat (chat/v2/fromTerminal.ts): the pane's Claude TUI.
      terminal: {
        holdKeyboard: (id) => nativeChatBridge?.holdKeyboard(id) ?? null,
        binding: (id) => sessionManager.getSession(id)?.meta.resumeBinding,
        unsupported: (id) => {
          const meta = sessionManager.getSession(id)?.meta;
          if (!meta) return 'That pane is gone.';
          if (meta.exec) return 'This pane runs a command, not a shell.';
          return meta.wslTarget ? 'A WSL pane cannot move into chat yet.' : null;
        },
        liveAgent: (id) => paneLiveAgent(sessionManager, agentProcessTracker, id),
        notAtRest: async (id) => {
          const pane = sessionManager.getSession(id);
          if (!pane) return 'That pane is gone.';
          const status = pane.bridge.getAgentStatus();
          if (pane.bridge.isTurnOpen() || status === 'running') return 'Claude is still working. Try once its turn ends.';
          if (status === 'awaiting_input') return 'Claude is waiting for an answer in the terminal.';
          // No registry is "may be pending"; any kind of record holds the pane.
          if (!approvalRegistry || approvalRegistry.list().pending.some((r) => r.sessionId === id)) return 'Something in this pane waits for an approval.';
          // No watcher, or no watch of this pane's transcript, is "may be working".
          if (!transcriptActivity || transcriptActivity.helpersWorking(id)) return 'Claude\u2019s teammates or subagents may still be working.';
          const rows = (await queuedComposerRows(sessionManager, id))?.rows ?? null;
          if (screenBlocksChatSend(rows)) return 'A dialog is open in the terminal, or its screen could not be read.';
          if (screenShowsRunningTurn(rows, 'claude') || titleShowsRunningTurn(pane.bridge.getTitle(), 'claude', Date.now())) {
            return 'Claude is still working. Try once its turn ends.';
          }
          if (!claudeComposerEmpty(rows)) {
            if (claudeComposerUnseen(rows)) return 'wmux can\u2019t confirm Claude\u2019s input is empty yet. Resize the pane once to redraw it.';
            return claudeComposerVisible(rows) ? 'Claude\u2019s input holds a draft. Send or clear it first.' : 'Claude\u2019s input is not on screen.';
          }
          return null;
        },
        // notAtRest again, right before the first signal, but for the screen
        // read (async; notAtRest read it just before).
        stillIdle: (id) => {
          const bridge = sessionManager.getSession(id)?.bridge;
          return !!bridge && !!approvalRegistry && !!transcriptActivity
            && paneTurnClosed({ agentStatus: bridge.getAgentStatus(), turnOpen: bridge.isTurnOpen() })
            && !approvalRegistry.list().pending.some((r) => r.sessionId === id)
            && !transcriptActivity.helpersWorking(id)
            && !titleShowsRunningTurn(bridge.getTitle(), 'claude', Date.now());
        },
        tree: (id) => agentProcessTracker.agentProcessTree(id, 'claude'),
        stop: (id, stillIdle) => stopAgentTree({
          tree: () => agentProcessTracker.agentProcessTree(id, 'claude'),
          stillRunning: (entries) => agentProcessTracker.liveness(entries),
          kill: (pid, signal) => process.kill(pid, signal),
          stillIdle,
          // Windows never reparents: a child started after the tree was read outlives the kill.
          ...(process.platform === 'win32'
            ? { sweep: createOrphanSweep({ read: () => agentProcessTracker.processTable(), kill: (pid) => process.kill(pid, 'SIGKILL') }) }
            : {}),
        }),
        processesWithArg: (marker) => agentProcessTracker.processesWithArg(marker),
        otherOwners: (id, sessionId) => sessionManager.listManagedSessions()
          .filter((s) => s.meta.id !== id && s.meta.resumeBinding?.sessionId === sessionId
            && agentProcessTracker.identityFor(s.meta.id)?.alive === true)
          .map((s) => s.meta.id),
      },
    });
    chatV2Host = host;
    pipeServer.onClientClose((clientId) => host.clientGone(clientId));
    // #3275 — a chat's state as its pane's agent state, on the channel terminal
    // agents use (shared/chatv2/paneState.ts), whether or not a view shows it.
    // Only a change into needs-you, finished or error is announced (`decision: 'emit'`), as a terminal
    // agent's turn is; `source: 'chat'` tells main to present it without its hook/detector arbitration.
    host.onPaneState((state, edge) => {
      const status: AgentStatus = state.holds ? state.status : 'idle';
      const agent = agentRow(state.agent)?.display ?? state.agent;
      pipeServer.broadcast({ type: 'agent.event', sessionId: state.paneId, data: {
        agent,
        status,
        message: CHAT_PANE_MESSAGE[status] ?? '',
        source: 'chat',
        decision: edge.announce ? 'emit' : 'internal',
        chatAgent: state.agent,
        ...(state.pending ? { chatPending: state.pending } : {}),
        chatHolds: state.holds,
      } });
      // The phone's header reads a status it does not know as working: a resting or released chat is settled.
      webTerminalServer?.emitAgentLiveness(deriveAgentLiveness(state.paneId, { agent, status: status === 'idle' ? 'complete' : status }, Date.now()));
    });
    void host.start().catch((err) => log('error', `[chatv2] start failed: ${String(err)}`));
  }
  registerChatV2Rpc((method, handler) => pipeServer.onRpc(method, handler), chatV2Host, firstPartyOnly);
  // #3275 — main's replay on connect and on a renderer load: metadata only.
  pipeServer.onRpc(CHATV2_PANE_STATES_RPC, async (_params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, CHATV2_PANE_STATES_RPC)) return { ok: false, error: 'not allowed' };
    // A chat whose anchor pane was destroyed holds nothing the app shows: not replayed.
    const anchored = (id: string) => !!sessionManager.getSession(id) || !!sessionManager.getPendingRecovery(id)
      || diskOnlySessions.some((s) => s.id === id);
    return { ok: true, panes: chatV2Host ? (await chatV2Host.paneStates()).filter((p) => anchored(p.paneId)) : [] };
  });
  // main asks before it types a line that starts an agent (the Resume pill,
  // auto-resume): refused while chat v2 owns the pane, a move holds it, or the
  // line names a conversation an active chat holds (in any pane).
  pipeServer.onRpc(CHATV2_LAUNCH_ALLOWED_RPC, async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, CHATV2_LAUNCH_ALLOWED_RPC)) return { allowed: false };
    const paneId = typeof params['paneId'] === 'string' ? params['paneId'] : '';
    const line = typeof params['line'] === 'string' ? params['line'] : '';
    if (!paneId || isPaneMoving(paneId) || chatV2Host?.ownsPane(paneId) === true) return { allowed: false };
    return { allowed: !chatV2Host?.activeSessionIds().some((id) => line.includes(id)) };
  });
  pipeServer.onRpc('daemon.chat.providers', async (_params, ctx) =>
    firstPartyOnly(ctx.clientId, 'chat.providers') ? chatSessions?.listProviders() ?? [] : []);
  for (const action of ['start', 'reconnect', 'cancel', 'respond', 'close'] as const) {
    pipeServer.onRpc(`daemon.chat.${action}`, async (params, ctx) => {
      if (!firstPartyOnly(ctx.clientId, `chat.${action}`) || !chatSessions) return { ok: false, error: 'Unavailable' };
      const id = typeof params.id === 'string' && params.id.length < 256 ? params.id : '';
      const sessionId = typeof params.agentSessionId === 'string' ? params.agentSessionId : '';
      if (!id || !sessionManager.getSession(id)) return { ok: false, error: 'Pane unavailable' };
      if (action === 'start') return chatSessions.start(id, typeof params.providerId === 'string' ? params.providerId : '');
      if (action === 'respond') {
        if (typeof params.requestId !== 'string' || !params.answer || JSON.stringify(params.answer).length > 32_000) return { ok: false, error: 'Invalid response' };
        return chatSessions.respond(id, sessionId, params.requestId, chatRecord(params.answer) as ChatInteractionAnswer);
      }
      return chatSessions[action](id, sessionId);
    });
  }

  registerClientIdentify(pipeServer, wmuxDir, (message) => log('warn', message));

  // Pushed events are opt-in (issue #659). A client that never calls this reads
  // nothing but replies to its own requests, so "write a request, read one line
  // back" — the obvious client — can no longer read an event by mistake and
  // report it as a failure with an empty error message. The stream carries
  // workspace-bearing channel and a2a events, so only the app socket that
  // identified above may opt in. This is the same shared-token classification
  // boundary as the transcript RPCs, not protection from a local token thief.
  pipeServer.onRpc('daemon.events.subscribe', async (_params, ctx) => {
    // A false result is an expected first step of the compatibility handshake,
    // so do not warn here. DaemonClient identifies and immediately retries.
    const ok = pipeServer.subscribeEvents(ctx.clientId);
    // #1135: a subscribing app has an empty context mirror — re-emit the live
    // port sets so an already-listening dev server shows up without waiting
    // for it to change.
    if (ok) { try { resyncContextWatchers?.(); } catch { /* best effort */ } }
    // Its pane refusals too: it holds none yet.
    if (ok) { try { toolRefusals?.resync(); } catch { /* best effort */ } }
    return { ok };
  });

  pipeServer.onRpc('daemon.events.unsubscribe', async (_params, ctx) => {
    pipeServer.unsubscribeEvents(ctx.clientId);
    return { ok: true };
  });

  if (!terminalChat) {
    terminalChat = new TerminalChatService({ directory: path.join(wmuxDir, 'terminal-chat'), log,
      owner: async id => {
        const pane = sessionManager.getSession(id);
        if (!pane?.meta.incarnationId || !['attached', 'detached'].includes(pane.meta.state)) return undefined;
        const child = agentProcessTracker.pidFor(id);
        const pid = pane.meta.exec
          ? await agentProcessTracker.verifyOwnedRoot(id, pane.meta.pid, 'opencode') ? pane.meta.pid : undefined
          : child && await agentProcessTracker.verifyLive(id, 'opencode') ? child : undefined;
        if (!pid || !await ProcessMonitor.isRunning(pid) || sessionManager.getSession(id) !== pane) return undefined;
        return { pid, incarnation: pane.meta.incarnationId };
      },
      // #1621 — a phone or desktop chat send starts a turn the PTY's stdin never
      // saw: mark it like a submit so the episode and the idle settle know.
      onSent: id => { sessionManager.getSession(id)?.bridge.noteInput('', true); },
      emit: (id, data, clients) => {
        // An OpenCode phase change may be the turn end the phone chat queue waits for.
        nativeChatBridge?.nudgeQueue(id);
        for (const client of clients) {
          // The phone bridge's watch carries no content: a live-only nudge makes
          // watching phones re-read /turns, and it is never dropped for backpressure.
          if (client.startsWith('web:')) { webTerminalServer?.emitTranscriptNudge(id); continue; }
          if (!pipeServer.sendTo(client, { type: 'transcript.appended', sessionId: id, data })) terminalChat?.unsubscribe(client, id);
        }
      },
    });
    pipeServer.onClientClose(client => terminalChat?.dropClient(client));
  }
  /** When the pane's current agent started (epoch ms): its command start or its process's own start. */
  const paneAgentLaunchAt = (id: string): number | undefined => {
    const commandAt = sessionManager.getSession(id)?.promptLog.recent(256).filter((e) => e.type === 'command_start').pop()?.ts;
    // `pid@start` from the launch edge.
    const read = agentCommandLineRead.get(id) ?? '';
    const at = read.indexOf('@');
    const lineRead = at > 0 ? { pid: Number(read.slice(0, at)), startedAt: Number(read.slice(at + 1)) } : undefined;
    return agentLaunchAt(commandAt, [lineRead, agentProcessStart.get(id)], agentProcessTracker.pidFor(id));
  };
  if (!hermesChat) {
    const liveHermes = (id: string): boolean => {
      const state = readDaemonAgentState(id);
      return state.agentVerified && agentDisplayToSlug(state.agentName ?? '') === 'hermes';
    };
    const realCwd = (id: string): string | undefined => {
      const cwd = sessionManager.getSession(id)?.meta.cwd;
      try { return cwd ? fs.realpathSync(cwd) : undefined; } catch { return cwd; }
    };
    hermesChat = new HermesChatService({
      isHermes: liveHermes,
      pane: (id) => {
        const pane = sessionManager.getSession(id);
        return pane && ['attached', 'detached'].includes(pane.meta.state)
          ? { cwd: pane.meta.cwd, env: pane.meta.env, ...(pane.meta.incarnationId ? { incarnationId: pane.meta.incarnationId } : {}) }
          : undefined;
      },
      launchAt: paneAgentLaunchAt,
      sharesFolder: (id) => {
        const cwd = realCwd(id);
        return sessionManager.listManagedSessions().some((other) => other.meta.id !== id && liveHermes(other.meta.id) && realCwd(other.meta.id) === cwd);
      },
      readScreen: async (id) => {
        // Undimmed, so a dim placeholder in the prompt never reads as typed text. A cell the
        // read could not see keeps its UNKNOWN_CELL, so it never reads as an empty prompt either.
        const outcome = await queuedScreenText(sessionManager, id, true, { keepUnknown: true });
        return outcome?.ok ? outcome.rows.map((row) => row.undimmed ?? row.text) : null;
      },
      bracketedPaste: (id) => sessionManager.getSession(id)?.bridge.outputModes?.isSet(2004) === true,
      keyInput: (id) => {
        const bridge = sessionManager.getSession(id)?.bridge;
        return bridge ? { revision: bridge.getKeyInputRevision(), quiet: bridge.isKeyInputQuiet() } : undefined;
      },
      processAlive: (id) => agentProcessTracker.isAgentRunning(id, 'hermes', (pid) => ProcessMonitor.isRunning(pid)),
      write: (id, data) => {
        const managed = sessionManager.getSession(id);
        if (!managed) return false;
        // Another delivery holds the pane (paneDeliveryLock.ts): not written.
        if (!paneLocks.holdSticky(id, 'hermes-chat')) return false;
        managed.ptyProcess.write(data);
        managed.bridge.noteInput(data);
        return true;
      },
      paneLock: (id, send) => paneLocks.runLocked(id, 'hermes-chat', PANE_LOCK_DAEMON_WAIT_MS, afterTakeBack(id, send)),
      unsentPaste: { held: (id) => unsentPasteHolds?.held(id) === true, wrote: (id) => unsentPasteHolds?.wrote(id), record: recordUnsent },
      emit: (id, data, clients) => {
        nativeChatBridge?.nudgeQueue(id);
        for (const client of clients) {
          if (client.startsWith('web:')) { webTerminalServer?.emitTranscriptNudge(id); continue; }
          if (!pipeServer.sendTo(client, { type: 'transcript.appended', sessionId: id, data })) hermesChat?.unsubscribe(client, id);
        }
      },
    });
    pipeServer.onClientClose(client => hermesChat?.dropClient(client));
  }
  const terminalChats = routeTerminalChat(() => terminalChat, hermesChat);
  if (!openCodeDecisions) {
    openCodeDecisions = createOpenCodeDecisions({
      read: async (id, known) => terminalChat ? terminalChat.readDecisions(id, known) : { state: 'unavailable' },
      reply: async (id, reply) => terminalChat ? terminalChat.replyDecision(id, reply) : 'unavailable',
      registry: {
        list: () => approvalRegistry?.list() ?? { pending: [] },
        noteNativeDecision: async (input) => approvalRegistry ? approvalRegistry.noteNativeDecision(input) : null,
        expireNativeRequests: async (id, adapter, ids) => approvalRegistry ? approvalRegistry.expireNativeRequests(id, adapter, ids) : 0,
        expireHookAwaiting: async (id, ids, unkeyed) => approvalRegistry ? approvalRegistry.expireHookAwaiting(id, ids, unkeyed) : 0,
      },
      workspaceOf: (id) => sessionManager.getSession(id)?.meta.env?.[ENV_KEYS.WORKSPACE_ID],
      log,
    });
  }

  if (chatSendReceipts === undefined) {
    try { chatSendReceipts = new ChatSendReceiptStore(wmuxDir); }
    catch (error) {
      // Refusing phone sends beats forgetting which ids may already have been typed.
      chatSendReceipts = null;
      log('error', `[chat] send receipts unreadable; phone chat send disabled: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (chatCancelReceipts === undefined) {
    try { chatCancelReceipts = new ChatCancelReceiptStore(wmuxDir); }
    catch (error) {
      // Same rule as sends: a cancel id that may have pressed ESC must not be forgotten.
      chatCancelReceipts = null;
      log('error', `[chat] cancel receipts unreadable; phone chat cancel disabled: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (chatQueue === undefined) {
    try { chatQueue = new ChatQueueStore(wmuxDir); }
    catch (error) {
      // Without the store a `chat-queue` send takes today's path (not advertised).
      chatQueue = null;
      log('error', `[chat] queue unreadable; phone chat queue disabled: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // Phone native chat bridge (contract v0.3.1). The desktop RPCs below call the
  // same functions, so binding resolution, receipts, launch and skills cannot
  // drift between the two transports.
  const bridge: NativeChatBridge = createChatBridge({
    pane: (id) => sessionManager.getSession(id),
    panesBoundTo: (agent, sessionId) => sessionManager.listManagedSessions()
      .filter((s) => s.meta.resumeBinding?.agent === agent && s.meta.resumeBinding.sessionId === sessionId)
      .map((s) => s.meta.id),
    agentState: (id) => readDaemonAgentState(id),
    chatAgentState: (id) => readChatAgentState(id),
    agentLaunchAt: paneAgentLaunchAt,
    transcriptBinding: resolveTranscriptBinding,
    projector,
    terminalChat: () => terminalChats,
    managed: () => chatSessions,
    approvals: () => approvalRegistry ? {
      pendingFor: (id) => {
        const pending = approvalRegistry?.list().pending.find((request) => request.sessionId === id);
        return pending
          ? {
            id: pending.id,
            kind: pending.kind,
            // Answerable = a whole parse AND not answered yet (a pressed record
            // would only 409 already-answered).
            answerable: !!pending.promptFingerprint && !!pending.choices?.length && pending.pressedAt === undefined,
          }
          : undefined;
      },
    } : null,
    readScreen: async (id) => {
      // The composer check tells a dimmed suggested prompt from typed input, and an unseen cell from a blank.
      return (await queuedComposerRows(sessionManager, id))?.rows ?? null;
    },
    atFolderTrust: async (id, writer) => (await trustRefusal(sessionManager, id, writer, false)) !== null,
    agentProcessAlive: async (id, slug) => {
      if (!isAgentSlug(slug)) return false;
      return agentProcessTracker.isAgentRunning(id, slug, (pid) => ProcessMonitor.isRunning(pid), BY_ATTRIBUTION);
    },
    write: (id, data) => {
      const managed = sessionManager.getSession(id);
      if (!managed) return false;
      // Another delivery holds the pane (paneDeliveryLock.ts): not written.
      if (!paneLocks.holdSticky(id, 'native-chat')) return false;
      managed.ptyProcess.write(data);
      managed.bridge.noteInput(data);
      return true;
    },
    paneLock: (id, send) => paneLocks.runLocked(id, 'native-chat', PANE_LOCK_DAEMON_WAIT_MS, afterTakeBack(id, send)),
    unsentPaste: { held: (id) => unsentPasteHolds?.held(id) === true, wrote: (id) => unsentPasteHolds?.wrote(id), record: recordUnsent },
    receipts: chatSendReceipts,
    cancelReceipts: chatCancelReceipts,
    queue: chatQueue,
    onQueueEvent: (event) => webTerminalServer?.emitChatQueue(event),
    onCancelEvent: (event) => webTerminalServer?.emitChatCancel(event),
    idleShell: (pid, env, anyShell) => agentProcessTracker.idleShellState(pid, env, anyShell),
    installedAgents: (env) => installedAgentLaunchOptions(env),
    relays: {
      retire: (id) => codexPaneRelays.retire(id),
      prepare: async (id, pane) => {
        const relay = await codexPaneRelays.prepare(id, pane.meta.env?.CODEX_HOME);
        return { url: relay.url, commit: () => relay.commit(pane), close: () => relay.close() };
      },
      unavailable: (error) => (error as NodeJS.ErrnoException)?.code === 'ENOENT' || error instanceof CodexRelayUnavailableError,
      selection: (id, pane) => codexPaneRelays.selection(id, pane),
      activeTurn: (id, pane) => codexPaneRelays.activeTurn(id, pane),
      interrupt: (id, pane, turn, opts) => codexPaneRelays.interrupt(id, pane, turn, opts),
      stillRunning: (id, pane, turn) => codexPaneRelays.stillRunning(id, pane, turn),
      turnEnded: (id, ref) => codexPaneRelays.turnEnded(id, ref),
    },
    startCodexRuntime: async (env) => {
      const state = await codexSharedRuntime.ensureStarted(undefined, env);
      if (state.kind === 'failed') throw new Error(state.reason);
    },
    loadSkills: (agent, cwd, env) => loadChatSkills(agent, cwd, env),
    log: (level, message) => log(level, message),
    // Main shows `source:'security'` as an always-on toast. Straight onto the
    // pipe, not session:notification, which would also reach phones as attention.
    notify: (paneId, title, body) => pipeServer.broadcast({ type: 'notification.event', sessionId: paneId,
      data: { source: 'security', title, body, ts: Date.now() } }),
    chatOwnsPane: (id) => chatV2Host?.ownsPane(id) === true || isPaneMoving(id),
  });
  chatBridge = bridge;
  nativeChatBridge = bridge;
  broadcastCodexNotice = (paneId, title, body) => pipeServer.broadcast({ type: 'notification.event',
    ...(paneId ? { sessionId: paneId } : {}), data: { source: 'security', title, body, ts: Date.now() } });
  notifyCodexIdentityRefused = (paneId, reason) => pipeServer.broadcast({ type: 'notification.event', sessionId: paneId,
    data: { source: 'security', title: 'Codex request not sent',
      body: `wmux did not send a Codex request from this pane (${reason}).`,
      ts: Date.now() } });

  pipeServer.onRpc('daemon.chat.skills', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'skills') || typeof params.id !== 'string') return { skills: [], state: 'unavailable' };
    return bridge.desktopSkills(params.id, params.agent);
  });

  pipeServer.onRpc('daemon.chat.launchTerminal', async (params, ctx) => {
    const id = typeof params.id === 'string' ? params.id : '';
    if (!firstPartyOnly(ctx.clientId, 'launchTerminal') || !id || !['claude', 'codex'].includes(String(params.agent))) return { ok: false, error: 'Unavailable' };
    const outcome = await bridge.launch({ id, agent: params.agent as 'claude' | 'codex', prompt: typeof params.prompt === 'string' ? params.prompt : '', mode: params.mode as ChatLaunchRequest['mode'] });
    if (outcome.ok) return { ok: true };
    // The desktop wire stays prose; the tags are the phone's.
    const error = outcome.error === 'launch-pending' ? 'Launch already pending'
      : outcome.error === 'launch-not-ready' ? 'Use Terminal: an empty shell prompt is required.'
        : outcome.error === 'launch-unsupported' ? 'Terminal changed or is busy.'
          : 'Could not start the installed agent. Check Terminal before retrying.';
    return { ok: false, error };
  });

  pipeServer.onRpc('daemon.codex.relay.prepare', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'codex.relay.prepare') || process.platform !== 'win32') throw new Error('Unavailable');
    const id = typeof params.id === 'string' ? params.id : '';
    const owner = sessionManager.getSession(id);
    if (!owner || !['attached','detached'].includes(owner.meta.state)) throw new Error('Terminal is no longer live');
    const codeHome = paneCodexHome(typeof params.codeHome === 'string' ? params.codeHome : undefined, owner.meta.env?.CODEX_HOME);
    const relay = await codexPaneRelays.prepare(id,codeHome);
    if (sessionManager.getSession(id) !== owner || !relay.commit(owner)) {
      await relay.close();
      throw new Error('Terminal changed during launch');
    }
    return {url:relay.url,authToken:relay.authToken,leaseId:codexPaneRelays.leaseId(id)};
  });
  pipeServer.onRpc('daemon.codex.relay.close', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'codex.relay.close') || typeof params.id !== 'string' || typeof params.leaseId !== 'string') throw new Error('Unavailable');
    await codexPaneRelays.release(params.id,params.leaseId);
    return {ok:true};
  });

  pipeServer.onRpc('daemon.transcript.status', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'status')) {
      return { available: false, reason: 'not-authorized' };
    }
    return bridge.status(typeof params['id'] === 'string' ? params['id'] : '');
  });

  pipeServer.onRpc('daemon.transcript.snapshot', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'snapshot')) return null;
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    const before = typeof params['before'] === 'number' ? params['before'] : undefined;
    return bridge.snapshot(id, before);
  });

  // A worker's steps, for the owner's window (shared/workerNow.ts).
  const workerSteps = new WorkerStepReader();
  pipeServer.onRpc('daemon.transcript.steps', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'steps')) return null;
    const file = projector.sentFileBinding(typeof params['id'] === 'string' ? params['id'] : '');
    return file ? workerSteps.read(file.transcriptPath, file.agent) : null;
  });

  pipeServer.onRpc('daemon.transcript.subscribe', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'subscribe')) {
      return { ok: false, status: { available: false, reason: 'not-authorized' } };
    }
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    if (!id) return { ok: false, status: { available: false, reason: 'no-binding' } };
    const found = await bridge.route(id);
    if (found.kind === 'native') { terminalChats.subscribe(ctx.clientId, id); return { ok: true, status: found.read.status }; }
    if (found.kind === 'opencode') return { ok: false, status: { available: false, reason: 'unavailable' } };
    if (found.kind === 'managed' && chatSessions) {
      const clients = chatSubscribers.get(id) ?? new Set<string>();
      clients.add(ctx.clientId); chatSubscribers.set(id, clients);
      return { ok: true, status: chatSessions.status(id) };
    }
    return { ok: true, status: projector.subscribe(ctx.clientId, id) };
  });

  pipeServer.onRpc('daemon.transcript.unsubscribe', async (params, ctx) => {
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    terminalChats.unsubscribe(ctx.clientId, id);
    chatSubscribers.get(id)?.delete(ctx.clientId);
    if (!chatSubscribers.get(id)?.size) chatSubscribers.delete(id);
    if (id) projector.unsubscribe(ctx.clientId, id);
    return { ok: true };
  });

  // A3 — code bodies never ride an append event (one 256KB tail re-encoded with
  // bodies would blow past main's control-buffer cap and take an unrelated
  // event down with it). The chip carries `{n, lines, lang, path, srcOffset}`
  // and the body is fetched here, on expand, as a single bounded line read.
  pipeServer.onRpc('daemon.transcript.codeBlock', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'codeBlock')) return null;
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    const srcOffset = typeof params['srcOffset'] === 'number' ? params['srcOffset'] : -1;
    const n = typeof params['n'] === 'number' ? params['n'] : -1;
    const eventId = typeof params['eventId'] === 'string' ? params['eventId'] : undefined;
    if (id) await projector.ready(id);
    if (!id || !readDaemonAgentState(id).agentName && !projector.status(id).available && chatSessions?.has(id)) return null;
    return projector.codeBlock(id, { srcOffset, n, ...(eventId ? { eventId } : {}) });
  });

  // External sessions (shared/externalSessions.ts): agents running outside
  // wmux whose hooks route to no pane, shown as status rows only. Both methods
  // are first-party, like the transcript reads: a row carries the agent's
  // first prompt, its question and its folder. The change event reaches only
  // event subscribers, which are first-party by construction.
  if (!externalSessions) {
    externalSessions = new ExternalSessionRegistry({
      isPidRunning: isPidAlive,
      onChanged: (sessions) => pipeServer.broadcast({ type: EXTERNAL_SESSIONS_CHANGED_EVENT, sessionId: '', data: sessions }),
    });
  }
  const externalRegistry = externalSessions;
  pipeServer.onRpc(EXTERNAL_SESSIONS_RPC.list, async (_params, ctx) =>
    (firstPartyOnly(ctx.clientId, EXTERNAL_SESSIONS_RPC.list) ? externalRegistry.list() : []));
  pipeServer.onRpc(EXTERNAL_SESSIONS_RPC.hide, async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, EXTERNAL_SESSIONS_RPC.hide)) return { ok: false };
    const id = typeof params?.['id'] === 'string' ? params['id'] : '';
    return { ok: id.length > 0 && externalRegistry.hide(id) };
  });

  // A pane started with its own key or token runs on that, not on its config
  // folder's sign-in: it is never continued, and its answers prove nothing.
  const hasOwnSignIn = (id: string): boolean => sessionManager.getSession(id)?.meta.signInEnv === true;
  if (!hookIngest) {
    hookIngest = new HookIngest({
      listLiveSessions: () => sessionManager.listLiveSessions(),
      emitAgentEvent: (sessionId, data) => {
        const historySession = sessionManager.getSession(sessionId);
        const now = Date.now();
        // A scheduled run's turn that failed on a temporary provider error is
        // held for one continue (automation/transientFailure.ts); a usage-limit
        // notice stays with the usage-limit registry.
        const automationPane = automationEngine?.ownsPane(sessionId) === true;
        const classifiedStop = data.signal.kind === 'agent.stop_failure'
          ? classifyClaudeStopFailure(data.signal.payload ?? {}, now) : undefined;
        const transientFailure = automationPane && classifiedStop !== undefined
          && isTransientTurnFailure(classifiedStop, claudeUsageLimitFromStopFailure(data.signal.payload, now) !== null);
        // Contract v-next item 1: a Claude StopFailure is a typed turn failure.
        // Computed once, here, and handed unchanged to history, the liveness
        // frame and the push, so `turnId`/`at` match on every surface. The
        // same filters history applies: a vetoed or held delivery is not one.
        // A late delivery (the next turn already opened) is stamped with the
        // turn it ended, kept for history only, and never shown as live.
        const served = classifiedStop && data.status === 'error' && historySession
          && !['internal', 'veto', 'pending'].includes(data.decision ?? '')
          && !isBrainPty({ id: sessionId, env: historySession.meta.env })
          ? serveTurnFailure(historySession.bridge, classifiedStop, {
            ts: Number.isFinite(data.signal.ts) ? data.signal.ts : now,
            ...(data.signal.agentSessionId ? { agentSessionId: data.signal.agentSessionId } : {}),
            push: (f) => {
              // A held scheduled run is not final yet: only its final failure notifies.
              if (!shouldPushTurnFailure(transientFailure, () => automationEngine?.armTransientRetry(sessionId, data.decision) === true)) return;
              pushTurnFailed?.(sessionId, f);
              if (f.reason === 'auth') {
                noteAuthLost?.(sessionId, 'claude', historySession.meta.env, 'turn', f.providerCode,
                  wslAuthEvidencePlace(historySession.meta, data.signal.agentSessionId, data.signal.payload));
              }
            },
          })
          : undefined;
        const interrupted = data.signal.kind === 'agent.stop' && data.signal.payload?.['wmux_turn_reason'] === 'aborted';
        if (data.signal.kind === 'agent.stop' && data.status === 'complete' && historySession
          && isAuthLostAgent(data.signal.agent)
          && !['internal', 'veto', 'pending'].includes(data.decision ?? '')) {
          noteAuthWorks?.(data.signal.agent, historySession.meta.env,
            wslAuthEvidencePlace(historySession.meta, data.signal.agentSessionId, data.signal.payload));
          if (continuesAfterSignIn(data.signal.agent) && data.signal.ptyId === sessionId && !hasOwnSignIn(sessionId)) {
            // A Stop sent for an interrupted turn says nothing of an answer.
            if (!interrupted) authResume?.noteAnswer(sessionId, paneAuthKey(data.signal.agent, historySession.meta.env), data.signal.ts);
          }
        }
        // An interrupted turn's Stop is often 'internal' (nothing to announce); the turn is over all the same.
        if ((served && classifiedStop?.reason !== 'auth') || (interrupted && data.signal.ptyId === sessionId)) authResume?.noteOtherFailure(sessionId, data.signal.ts);
        const failure = served?.failure;
        const liveFailure = served?.current ? served.failure : undefined;
        // Scheduled runs keep their own history; they are not phone runs.
        if (historySession && !automationPane) recordHistory(store => {
          const { env, wslTarget, cmd } = historySession.meta;
          const id = store.ingest(sessionId, env, data, historySession.meta.handoffFrom, failure);
          // A Codex Stop carries no text: its turn's last words come from the rollout, a moment later.
          const readText = TURN_TEXT_READERS[data.signal.agent];
          if (!id || !readText || wslTarget || isWslShell(cmd)) return;
          void readText(data.signal, { env, binding: () => currentTranscriptBinding?.(sessionId) })
            .then(text => { if (text) recordHistory(s => s.setSummary(id, text)); });
        });
        if (automationPane) {
          automationEngine?.onAgentEvent(sessionId, {
            kind: data.signal.kind,
            status: data.status,
            ...(data.decision ? { decision: data.decision } : {}),
            ...(data.signal.agentSessionId ? { agentSessionId: data.signal.agentSessionId } : {}),
            ...(classifiedStop?.reason === 'auth' ? { authFailure: true } : {}),
            ...(transientFailure ? { transientFailure: true } : {}),
          }).catch((err) => log('warn', `[automation] agent event handling failed for ${sessionId}:`, err));
        }
        // Hook Stop/awaiting-input is authoritative inside the same daemon that
        // owns byte activity. Settle the bridge before broadcasting so a later
        // idle repaint cannot race the renderer back to stale running.
        // #1463 — an AskUserQuestion is marked as one (by its hook fire time),
        // so only its own answer signal can release it.
        const questionAt = data.signal.kind === 'agent.awaiting_input'
          && data.signal.payload?.['tool_name'] === 'AskUserQuestion'
          ? data.signal.ts
          : undefined;
        const hookBridge = sessionManager.getSession(sessionId)?.bridge;
        // A Codex stop the rollout has not confirmed is not a turn end yet; the
        // detection agreement log must not take it as ground truth either.
        let codexStopUnconfirmed = false;
        // #1463 — SessionStart applies the same edge, then may mark the pane pre-turn.
        if (data.signal.kind === 'agent.session_start') {
          hookBridge?.noteSessionStart(data.signal.ts, data.signal.payload?.['source']);
        } else if (hookBridge && data.signal.agent === 'codex' && data.signal.kind === 'agent.stop' && data.status !== 'running') {
          // A Codex stop arrives through the notify chain, and a wrapper in it
          // can fire one between tool calls. The status settles as always, but
          // the running episode ends only once the rollout records that turn's
          // end (matching the hook's turn id when it names one); otherwise the
          // next running edge resumes the same episode.
          hookBridge.noteAgentStatus(data.status, true, questionAt, true, undefined, { source: 'hook', kind: data.signal.kind });
          const endedAt = confirmedStopAt(projector.snapshot(sessionId)?.events, turnIdOf(data.signal));
          if (endedAt !== undefined) hookBridge.noteTranscriptTurnEnd(endedAt);
          codexStopUnconfirmed = endedAt === undefined;
        } else {
          hookBridge?.noteAgentStatus(data.status, true, questionAt, false, data.signal.ts, { source: 'hook', kind: data.signal.kind });
        }
        detectionAgreementLog?.noteHook(sessionId, data, { provisionalStop: codexStopUnconfirmed });
        const event: DaemonEvent = { type: 'agent.event', sessionId, data };
        pipeServer.broadcast(event);
        // #2494 — a woken lead turn waits for the turn end it follows to be
        // applied, held Stops included (see teammateWake.ts).
        const turnEnd = turnEndAt(data);
        if (turnEnd !== undefined) teammateWakes?.noteTurnEnd(sessionId, turnEnd);
        // Phone liveness header. The desktop reads pane state off this same
        // broadcast; the phone has no pipe, so the web server gets the projected
        // state (non-recording, coalesced, watchers only — see
        // WebTerminalServer.emitAgentLiveness). Harmless when the web server is
        // off or nobody opened the pane's turn view.
        webTerminalServer?.emitAgentLiveness({
          ...deriveAgentLiveness(sessionId, data, liveFailure?.at ?? now),
          ...(liveFailure ? { failure: liveFailure } : {}),
        });
        // A turn may have ended: the phone chat queue delivers its next item.
        nativeChatBridge?.nudgeQueue(sessionId);
        // Outbound notification sinks: the END of a turn, and only the real one.
        // `agent.subagent_stop` also reports `status:'complete'`, and a run with
        // a dozen subagents would fire a dozen pings for one turn — so this keys
        // on the signal kind, not the projected status alone. The status guard
        // covers the one stop that is NOT a turn end: a lead stop with leftover
        // background work projects 'running' (#1096), and pinging "finished"
        // there would contradict the roster it just corrected.
        if (data.signal.kind === 'agent.stop' && data.status !== 'running') {
          webhookSink?.notify(
            buildAttentionNotifyPayload(
              { sessionId, ...(data.agent ? { agent: data.agent } : {}) },
              { id: randomUUID(), now: Date.now() },
            ),
          );
        }
      },
      applyResumeBinding: (id, binding, paneExact) => { applyResumeBinding(id, binding, paneExact); },
      // The pane's agent started again (a startup/resume SessionStart with a
      // new session id): re-attribute it now (deliveryPresence restartedSince).
      onAgentRestart: (id) => agentProcessTracker.noteAgentRestart(id),
      liveAgentFor: (id) => {
        const tracked = agentProcessTracker.identityFor(id);
        return tracked?.alive ? tracked.slug : undefined;
      },
      // HookIngest re-reads the tracked pid's liveness on a mismatch.
      agentPidFor: (id) => identifiedAgentPid(agentProcessTracker.identityFor(id), agentProcessTracker.pidFor(id)),
      shellAtPromptFor: (id) => {
        const pane = sessionManager.getSession(id);
        return !!pane && shellAtPrompt(pane.promptLog, pane.ringBuffer.totalBytesWritten);
      },
      isPidRunning: (pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (err) {
          return classifyKillOutcome((err as NodeJS.ErrnoException).code) === 'alive';
        }
      },
      onStaleAgentPid: (id) => {
        const managed = sessionManager.getSession(id);
        if (managed) agentProcessTracker.rearm(id, managed.meta.pid);
      },
      log: (level, message) => log(level, message),
      isAutomationPane: (id) => automationEngine?.ownsPane(id) === true,
      newPackagesFor: (command, cwd, shell) => newPackagesForCommand(command, cwd, () => readNewPackageNote(getWmuxDir()), { shell }),
      latestEndedTurn: (id) => sessionManager.getSession(id)?.bridge.endedTurnId() ?? null,
      // M2 — hook-sourced awaiting_input is the ONLY thing that mints an
      // approval request. Wired here, on the daemon-internal path, because this
      // is where provenance and the dedup decision are both already known.
      ...(approvalRegistry ? { approvals: approvalRegistry } : {}),
      // #783 — the gated-tools list from daemon config. A GETTER so `wmux gate
      // --add` takes effect on the next tool call without a daemon restart.
      gateConfig: () => coerceGate(loadConfig().gate),
      onResolvedSignal: (sessionId, signal) => {
        // A conversation started in the pane (a compaction keeps it): a held
        // delivery stamped before it is not taken back after an app restart.
        if (signal.kind === 'agent.session_start' && signal.ptyId === sessionId && signal.payload?.['source'] !== 'compact') {
          heldSessionStarts.set(sessionId, { seq: (heldSessionStarts.get(sessionId)?.seq ?? 0) + 1, at: Date.now() });
        }
        // The conversation reports from a pane now, so it is not external.
        if (signal.agentSessionId) externalSessions?.forget(signal.agent, signal.agentSessionId);
        // Exact pane identity only: a cwd-resolved guess could hold (or later
        // type a continue into) a sibling pane in the same directory (#919).
        if (signal.ptyId === sessionId) usageLimits?.noteHookSignal(sessionId, signal);
        if (signal.ptyId === sessionId && continuesAfterSignIn(signal.agent) && !hasOwnSignIn(sessionId)) {
          if (signal.kind === 'agent.user_prompt_submit') authResume?.notePrompt(sessionId, signal.ts);
          // /clear or /resume: the pane shows another conversation now.
          else if (signal.kind === 'agent.session_start' && isFreshSessionSource(signal.payload?.['source'])) authResume?.forget(sessionId);
          else if (isModelAnswerSignal(signal)) authResume?.noteAnswer(sessionId, paneAuthKey(signal.agent, sessionManager.getSession(sessionId)?.meta.env), signal.ts);
        }
      },
      onUnroutedSignal: (signal) => { externalSessions?.note(signal); },
      dialogOnScreen: (sessionId) => dialogOnScreen?.(sessionId) ?? Promise.resolve(null),
      onTentativeDialogLapsed: (sessionId) => { tentativeDialogLapsed?.(sessionId); },
      // Chat View P1 — the tail nudge rides the existing hook signals rather
      // than a new hook. Fired for every resolved kind; a no-op for panes with
      // no Chat surface open.
      onTranscriptNudge: (sessionId, kind, agentSessionId, ts, promptId) => {
        projector.nudge(sessionId, kind, agentSessionId);
        // The turn's last lines (a refused tool call) reach the app before its Stop does.
        if (kind === 'agent.stop') transcriptActivity?.readLinesNow(sessionId);
        // A hook-fed session's own activity line wins over the transcript.
        transcriptActivity?.noteHookSignal(sessionId, kind);
        stallWatch?.noteHookSignal(sessionId, kind);
        apiErrorTurnEnds?.noteHookSignal(sessionId, kind, ts, promptId);
        teammateWakes?.noteHookSignal(sessionId, kind, ts);
        // #782 — phone turn-view nudge. Non-recording: bypasses attentionLog so
        // a busy pane cannot evict a pending approval and blank the badge on
        // replay (CRITICAL 3). Delivered only to devices watching this pane; a
        // no-op until one opens it, and harmless when the web server is off.
        webTerminalServer?.emitTranscriptNudge(sessionId);
        nativeChatBridge?.nudgeQueue(sessionId);
      },
      // CompletionAlarm — a held detector candidate confirms its window LATER,
      // after the `session:agent` handler that would have broadcast it has
      // long returned (decision:'pending' → no broadcast there). Same fan-out
      // the handler performs, minus what already ran before arbitration
      // (lastDetectedAgent persistence, resume-chip arm).
      emitDetectorEvent: (sessionId, data) => {
        // #919 — same canonical rule as the live `session:agent` site: a held
        // completion contradicted by the pane's tier-1/2 identity must not
        // broadcast (or drive phone liveness) when its window expires either.
        const screenSlug = agentDisplayToSlug(data.agent);
        // `false` also tells HookIngest not to record a terminal_prompt for it.
        const screenName = sessionManager.getSession(sessionId)?.bridge.getLastAgent();
        if (detectorSuppressedBy(canonicalIdentityFor(agentProcessTracker, sessionId, screenName ? agentDisplayToSlug(screenName) : undefined), screenSlug)) {
          sessionManager.getSession(sessionId)?.bridge.noteSuppressedHeldDetector(data.status as AgentEventStatus);
          return false;
        }
        sessionManager.getSession(sessionId)?.bridge.noteAgentStatus(data.status as AgentEventStatus);
        const event: DaemonEvent = { type: 'agent.event', sessionId, data };
        pipeServer.broadcast(event);
        webTerminalServer?.emitAgentLiveness(deriveAgentLiveness(sessionId, data, Date.now()));
        return true;
      },
      // #919 (Codex #8) — every resolved hook signal proves the bridge is
      // alive on this pane RIGHT NOW, banner or not. Arming here means a quiet
      // claude mid-tool-call (only PreToolUse/activity hooks firing) becomes
      // process-corroborated without waiting for a detector banner. arm() is
      // a no-op while a live agent is tracked and backoff-bounded otherwise,
      // so the hot path stays cheap.
      onAuthorityTouched: (sessionId, signal) => {
        const managed = sessionManager.getSession(sessionId);
        if (!managed) return;
        sessionManager.confirmAgent(sessionId);
        // The hook tier changed: persist it like the banner and process sites
        // do. This is what corrects a rename the screen tier was refused when
        // the agent's attribution then fails. The tier rule keeps a stale,
        // cwd-routed or process-contradicted hook out, and the write happens
        // once per transition, not per tool use.
        const screenAgent = managed.bridge.getLastAgent();
        const canonical = canonicalIdentityFor(
          agentProcessTracker,
          sessionId,
          screenAgent ? agentDisplayToSlug(screenAgent) : undefined,
        );
        const identitySeeded = managed.bridge.noteHookAgentIdentity(signal, canonical);
        if (recordPaneIdentity(managed.meta, canonical, Date.now())) {
          stateWriter.saveImmediate(buildState(sessionManager));
        }
        // A hook that resolves to a live agent (hook or process tier) is the
        // other evidence that consumes a recovered pane's resume offer.
        if (canonical && canonical.source !== 'screen') {
          recoveredAgentShellIds.delete(sessionId);
          recoveredResumeBindings.delete(sessionId);
          spendContinue(sessionManager, stateWriter, sessionId);
          recoveredCustomAgents.delete(sessionId);
          // A registry agent now runs after the pane's custom one.
          if (forgetCustomAgentOnRegistryStart(managed.meta)) stateWriter.saveImmediate(buildState(sessionManager));
        }
        const wslTarget = managed.meta.wslTarget;
        if (!wslTarget) {
          agentProcessTracker.arm(sessionId, managed.meta.pid);
          return;
        }
        // #1727 — a WSL pane: only the pane's own hook may name its agent
        // process (exact ptyId), and only as the agent the hook speaks for.
        const agent = reportedAgentForPane(sessionId, true, signal);
        if (agent) {
          agentProcessTracker.armWsl(sessionId, {
            shell: managed.meta.cmd, target: wslTarget, hostPid: managed.meta.pid,
          }, agent, identitySeeded ? signal.ts : undefined);
        }
      },
      // #1463 — the agent's own "question answered" signal takes the same
      // release path an answer key does (the `answered` → `session:answered`
      // running broadcast). A no-op unless the pane is blocked on a question
      // asked no later than the answer.
      onInputAnswered: (sessionId, answeredAt) => {
        sessionManager.getSession(sessionId)?.bridge.clearAnsweredQuestion(answeredAt);
      },
      openCodeDecisions: async (sessionId, requestId) => openCodeDecisions ? openCodeDecisions.covers(sessionId, requestId) : 'unavailable',
    });
  }
  const ingest = hookIngest;
  // #783 — the permission gate needs to HOLD the RPC response open until the
  // phone answers. Normal signals go through `ingest.handle` and return
  // immediately; `agent.awaiting_permission` goes through `handlePermissionGate`
  // and then awaits the GateBroker, which resolves on phone answer or self-defers.
  pipeServer.onRpc('daemon.hooks.signal', async (params) => {
    if (
      params && typeof params === 'object' &&
      'kind' in params && params.kind === 'agent.awaiting_permission'
    ) {
      if (!isAgentSignal(params)) return { ok: false, reason: 'invalid-envelope' };
      const signal: AgentSignal = params;
      // #783 — runtime escape hatch (POST /api/gate/off). The tool passes
      // through ungated; we still emit agent.tool_started for phone liveness.
      // Never `allow`: the wide PreToolUse matcher sees EVERY tool, so a
      // blanket auto-approval would silently override Claude Code's own
      // permission prompts and the user's settings.json deny rules. Only a real
      // phone approval says `allow`.
      // #898 — but the no-opinion answer is an ABSENT decision, not `ask`. This
      // used to return `ask`, believing it meant "wmux has no opinion, use the
      // local flow". It does not: `ask` actively forces a prompt and overrides
      // the session's permission mode, so the escape hatch left every tool call
      // — Read included — prompting in a bypassPermissions session. Omitting
      // the field lets the bridge write nothing, which is the real fall-through.
      // #783 — the gate arms ONLY while the card it raises can actually be
      // ANSWERED. The desktop app raises a "Permission needed" notification but
      // has no answer UI, so `POST /api/approvals/:id` is the only resolution
      // path — and that route refuses a gate record without `--allow-input`.
      // Both halves matter: a stopped web server AND a read-only one (the
      // default) leave the card unanswerable, and the agent blocks for the full
      // deadline before falling back to the local prompt. MEASURED on a live
      // daemon: 120.1 s per gated tool call, paid by every Bash/Write/Edit in
      // every pane. Dormant leaves the desktop-only user exactly where they
      // were; `wmux web --allow-input` arms the gate.
      // The module-level binding, not the captured `webServer` const: the
      // restore path can assign the instance after this handler is registered.
      // #3846 — and only while somebody is there to answer it: with no stream
      // or paired device holding the input grant, the call goes straight to
      // the session's own permission flow instead of waiting out the deadline.
      if (!shouldArmGate({ answerable: gateAnswerable, hasAnswerer: () => webTerminalServer?.hasGateAnswerer === true })) {
        // A gate that could be answered but has nobody to answer it: the tool
        // start still retires a stale question, as the gated path does.
        if (gateAnswerable()) ingest.retireStaleQuestionOnToolStart(signal);
        // Claude Code's own post-turn fork (recap, prompt suggestion) is not
        // the pane's turn: as tool_started it relit an idle pane for good.
        if (!isInternalForkPayload(signal.payload)) ingest.handle({ ...signal, kind: 'agent.tool_started' });
        return { ok: true };
      }
      // The new-package line reads files: it is awaited here, off the hook's
      // synchronous path and bounded by its own timeout, so the gate is
      // created once with it rather than updated after the phone saw it.
      const packageCheck = await ingest.gatePackageCheck(signal);
      const gate = ingest.handlePermissionGate(signal, packageCheck);
      if (!gate.ok || !gate.gateId) {
        // Unroutable or non-gated tool (or a bypassPermissions session, which
        // handlePermissionGate deliberately never gates) — hand it back to the
        // local flow by saying nothing. #898: this is the path a plain Read
        // takes, and returning `ask` here is what re-prompted for every tool
        // the gate does not even cover.
        return {
          ok: gate.ok,
          ...(gate.reason ? { reason: gate.reason } : {}),
        };
      }
      // Gated: await the broker. The bridge holds its stdout open until this
      // resolves. The broker self-defers at 120s; the bridge times out at 130s.
      const verdict = await gateBroker!.awaitVerdict(gate.gateId, gate.sessionId ?? '');
      // A self-deferred broker (nobody answered in 120 s) carries no verdict, so
      // the field is omitted and the bridge stays silent — the call then follows
      // the session's own permission flow. #898: `ask` here forced a prompt even
      // on a session that had opted out of prompting entirely.
      const permissionDecision = verdict.decision === 'allow'
        ? 'allow' as const
        : verdict.decision === 'deny'
          ? 'deny' as const
          : undefined;
      // Release the phone's liveness header. `agent.awaiting_permission` put it
      // in "waiting on you, elapsed N s", and nothing else would take it back
      // out: the wide PostToolUse hook this used to ride was removed, so the
      // next signal may be a whole tool call away — and after a 120 s self-defer
      // there may not be one at all. Without this the header keeps counting up
      // on a pane that is running again. Allowed → the tool is executing now;
      // denied or deferred → the pane is working but not on this call.
      if (gate.sessionId) {
        webTerminalServer?.emitAgentLiveness(deriveAgentLiveness(gate.sessionId, {
          agent: agentSlugToDisplay(signal.agent),
          status: 'running',
          message: '',
          source: 'hook',
          hookKind: permissionDecision === 'allow' ? 'agent.tool_started' : 'agent.activity',
          decision: 'activity',
          signal,
        }, Date.now()));
      }
      return { ok: true, ...(permissionDecision ? { permissionDecision } : {}) };
    }
    // A Codex stop for a thread with no rollout (the title thread) is not the
    // pane's turn end. Answer the bridge now (its 2s budget spools on timeout)
    // and decide once the rollout had its grace.
    if (isAgentSignal(params) && params.agent === 'codex' && params.kind === 'agent.stop') {
      const signal: AgentSignal = params;
      const pane = signal.ptyId ? sessionManager.getSession(signal.ptyId) : undefined;
      const now = gateCodexStop(signal, {
        ...(pane?.meta.resumeBinding ? { bound: pane.meta.resumeBinding } : {}),
        ...(pane?.meta.env ? { env: pane.meta.env } : {}),
        wsl: !!pane?.meta.wslTarget,
        admit: (late) => { ingest.handle(late); },
        drop: () => {
          log('info', `[codex] ignored stop for ${signal.ptyId ?? '?'}: thread ${signal.agentSessionId} has no rollout`);
          // That stop may be all a submit got: a /status runs no turn on the pane's
          // own thread, so no stop of its own ends the episode the Enter opened.
          if (pane && signal.ptyId && transcriptTurnState(projector.snapshot(signal.ptyId)?.events) === 'ended') {
            pane.bridge.noteNoTranscriptTurn();
          }
        },
      });
      return now ? ingest.handle(now) : { ok: true };
    }
    return ingest.handle(params);
  });
  // A2 — signal-health readout for the Settings "Plugin signal health" card.
  // Main's own meter goes dark once the bridge targets the daemon directly, so
  // the card has to poll the daemon instead. Read-only and non-destructive; see
  // HookIngest.health for the two time bases in the payload.
  pipeServer.onRpc('daemon.hooks.health', async () => ingest.health());

  // M2 — daemon.approvals.*. Same class of token-only string method as
  // daemon.web.* / daemon.hooks.*: deliberately NOT in the RpcMethod union or
  // methodCapabilityMap, so they add no gen-api-reference surface. These are the
  // seam the desktop/deck UI will use later; M2 ships only the daemon + web
  // halves.
  //
  // The registry is optional at this point only for defensive reasons (main()
  // constructs it before we run). With no registry the honest answers are an
  // empty list and a 'not-found' resolve — never a thrown RPC, because both
  // callers have to turn this into a status code.
  pipeServer.onRpc('daemon.approvals.list', async () =>
    approvalRegistry?.list() ?? { pending: [], recentlyResolved: [] });

  // The desktop's answer to Claude's plan dialog and the plan it shows: the
  // first-party client only (see parsePlanAnswerRequest). Every other client
  // keeps answering it in the terminal or from a paired phone.
  pipeServer.onRpc('daemon.approvals.answerPlan', async (params, ctx) => {
    const request = parsePlanAnswerRequest(params as Record<string, unknown>, {
      isFirstParty: firstPartyOnly(ctx.clientId, 'daemon.approvals.answerPlan'),
    });
    if ('ok' in request) return request;
    if (!approvalRegistry) return { ok: false, reason: 'not-found' };
    return approvalRegistry.answerPlanFromDesktop(request);
  });
  pipeServer.onRpc('daemon.approvals.detail', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'daemon.approvals.detail')) return null;
    const id = typeof (params as { id?: unknown }).id === 'string' ? (params as { id: string }).id : '';
    return planDetailOnly(id ? approvalRegistry?.terminalPromptDetail(id) ?? null : null);
  });

  // ── Main → daemon bot approvals waiting on the owner (phone push) ─────────
  // The whole table, on every change; see shared/botApprovalPush.ts.
  pipeServer.onRpc('daemon.botApprovals.set', async (params, ctx) => {
    // First-party only: a client that could write this table would choose
    // which approval banners reach the owner's phone.
    if (!firstPartyOnly(ctx.clientId, 'daemon.botApprovals.set')) {
      return { ok: false, error: 'daemon.botApprovals.set is first-party only' };
    }
    const rows = parseBotApprovalPushRows((params as { requests?: unknown } | undefined)?.requests);
    if (!rows) return { ok: false, error: 'daemon.botApprovals.set requires a requests array' };
    pushBotApprovals?.(rows);
    botApprovalsPublisher = ctx.clientId;
    return { ok: true, accepted: rows.length };
  });
  // The same for a bot's open prompts; see shared/botPromptPush.ts.
  pipeServer.onRpc('daemon.botPrompts.set', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'daemon.botPrompts.set')) {
      return { ok: false, error: 'daemon.botPrompts.set is first-party only' };
    }
    const rows = parseBotPromptPushRows((params as { prompts?: unknown } | undefined)?.prompts);
    if (!rows) return { ok: false, error: 'daemon.botPrompts.set requires a prompts array' };
    pushBotPrompts?.(rows);
    botPromptsPublisher = ctx.clientId;
    return { ok: true, accepted: rows.length };
  });
  // Main's open browser help requests (shared/phoneBrowserHelp.ts): the whole
  // table, from the registered desktop only. The phone lists it and gets a
  // live `browser.help` frame for each one that opens or closes.
  browserHelpTable ??= new BrowserHelpTable({
    firstParty: (clientId) => firstPartyOnly(clientId, BROWSER_HELP_SET_METHOD),
    isOwner: (clientId) => desktopPhoneBridge?.isOwner(clientId) === true,
    emit: (frames) => webTerminalServer?.emitBrowserHelp(frames),
    onRows: (rows, closed) => pushBrowserHelp?.(rows, closed),
    log: (level, message) => log(level, message),
  });
  const helpTable = browserHelpTable;
  pipeServer.onRpc(BROWSER_HELP_SET_METHOD, async (params, ctx) => {
    const result = helpTable.set(ctx.clientId, params);
    if (result.ok) browserHelpPublisher = ctx.clientId;
    return result;
  });
  pipeServer.onClientClose((clientId) => helpTable.onClientClose(clientId));

  // ── Main → daemon Moa pane (phone access to the HQ brain) ────────────────
  // Which daemon session is the Moa (HQ brain) pane, while Moa is on and its
  // HQ is present; null otherwise. Main pushes it on every change, and the web
  // server opens that one brain pane's turns, chat and input routes to a
  // paired device for exactly as long as it stands. See web/moaPane.ts.
  if (!moaPaneRpc) {
    const prompt = new MoaPromptSync({
      registry: () => approvalRegistry,
      current: currentMoaPane,
      resolves: (fact) => !!resolveMoaPane(fact, (sid) => sessionManager.getSession(sid)),
      log: (level, message) => log(level, message),
    });
    moaPrompt = prompt;
    approvalRegistry?.onEvent((event) => prompt.onApprovalEvent(event));
    moaPaneRpc = new MoaPaneRpc<ManagedSession>({
      isFirstParty: (clientId) => firstPartyOnly(clientId, 'daemon.moa.set'),
      getSession: (id) => sessionManager.getSession(id),
      onChanged: (prev, next, pane) => {
        // First, and for every push (withdrawals included): the Moa prompt
        // record follows the dialog, and its expiries are queued right here.
        prompt.onChanged(next, pane);
        // The phone's global `moa` event, withdrawals included (deduped on
        // the resolved id inside the server).
        webTerminalServer?.emitMoaChanged();
        if (!next || !pane) return;
        // The brain's hooks go to main, so none of the hook paths that attach
        // the process watch ever runs for this pane, and a chat send needs the
        // live claude process proven (`agentVerified`). Main vouching for the
        // pane is that evidence's trigger here. Idempotent while a watch is live.
        agentProcessTracker.arm(next.sessionId, pane.meta.pid);
        // A new answer (Stop) or a dialog opening/closing is news for a phone
        // reading this pane: the brain's hooks never reach the daemon's own
        // transcript nudge path, so the push is that path.
        const sameBinding = prev?.sessionId === next.sessionId && JSON.stringify(prev.binding) === JSON.stringify(next.binding);
        const sameDialog = prev?.sessionId === next.sessionId && JSON.stringify(prev.dialog) === JSON.stringify(next.dialog)
          && prev.blockedOnTui === next.blockedOnTui;
        if (!sameBinding) transcriptProjector?.rebind(next.sessionId);
        if (!sameBinding || !sameDialog) webTerminalServer?.emitTranscriptNudge(next.sessionId);
      },
      log: (level, message) => log(level, message),
    });
  }
  const moaRpc = moaPaneRpc;
  pipeServer.onRpc('daemon.moa.set', async (params, ctx) => moaRpc.handle(params, ctx.clientId));
  // #1772 — the desktop's Moa chat reads and answers the Moa pane's own
  // permission prompt. First-party only, and like daemon.approvals.* these are
  // token-only string methods: NOT in the RpcMethod union or
  // methodCapabilityMap, and main calls them only from its renderer IPC — no
  // pipe route, MCP tool or CLI verb reaches them.
  const moaPromptRpc = moaPrompt;
  pipeServer.onRpc('daemon.moa.prompt', async (_params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'daemon.moa.prompt')) return { ok: false, error: 'daemon.moa.prompt is first-party only' };
    return { ok: true, prompt: moaPromptRpc?.view() ?? null };
  });
  pipeServer.onRpc('daemon.moa.answerPrompt', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'daemon.moa.answerPrompt')) return { ok: false, reason: 'first-party-only' };
    return moaPromptRpc ? moaPromptRpc.answer(params) : { ok: false, reason: 'not-pending' };
  });
  // A phone wake main accepted and then learned the brain never took (it
  // stopped on a startup screen, or never came up): recorded on the wake's
  // receipt. First-party only and token-only, like the two above.
  pipeServer.onRpc('daemon.moa.wakeResult', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'daemon.moa.wakeResult')) return { ok: false, reason: 'first-party-only' };
    const p = (params ?? {}) as { actor?: unknown; clientMessageId?: unknown; failure?: unknown };
    if (typeof p.actor !== 'string' || typeof p.clientMessageId !== 'string' || !isMoaWakeFailure(p.failure)) {
      return { ok: false, reason: 'invalid' };
    }
    return { ok: await getMoaWake().recordFailure(p.actor, p.clientMessageId, p.failure) };
  });
  // The prompt of an agent Moa delegated work to, answered from Moa's panel.
  // First-party only like the two above: main scopes it to Moa's delegated
  // panes, and no agent, CLI verb or phone route reaches it.
  pipeServer.onRpc('daemon.moa.answerDelegatedPrompt', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'daemon.moa.answerDelegatedPrompt')) return { ok: false, reason: 'first-party-only' };
    return moaPromptRpc ? moaPromptRpc.answerDelegated(params) : { ok: false, reason: 'not-pending' };
  });

  const readDaemonAgentState = (id: string): {
    agentName: string | null;
    agentVerified: boolean;
    agentStatus: AgentStatus;
    inputQuiet: boolean;
    inputRevision: number;
    incarnationId: string | null;
  } => {
    const session = id ? sessionManager.getSession(id) : undefined;
    // #919 — answer canonically, not raw: the detector's getLastAgent is
    // sticky screen truth, which mislabels exactly when this RPC is consulted
    // (post-exit, agent swapped). Both canonical inputs are boot-local, so a
    // rebooted daemon answers from the screen tier until evidence arrives —
    // no persisted slug can claim a fresh shell. Canonical undefined WITH a
    // mappable screen slug is the residue veto (confirmed-dead same slug):
    // report no agent instead of resurrecting the label.
    const agentStatus = session?.bridge.getAgentStatus() ?? 'idle';
    const inputQuiet = session?.bridge.isInputQuiet() ?? false;
    const inputRevision = session?.bridge.getInputRevision() ?? 0;
    const rawName = session?.bridge.getLastAgent();
    const incarnationId = session?.meta.incarnationId ?? null;
    const state = { agentStatus, inputQuiet, inputRevision, incarnationId };
    if (!session) return { agentName: null, agentVerified: false, ...state };
    // #1303 — no detector name does not mean no agent: a resumed or named
    // session draws no banner, but the hook/process tiers may still know it.
    const screenSlug = rawName ? agentDisplayToSlug(rawName) : undefined;
    const canonical = canonicalIdentityFor(agentProcessTracker, id, screenSlug);
    // #1307 — agentVerified proves a live process (see provesLiveAgent),
    // stricter than the display name: hook/screen naming has no death
    // edge, and an OSC 133 prompt means the foreground command returned.
    const shellAtPrompt = session.promptLog.commandRunningIfKnown() === false;
    // #1392 — the shell is back at its prompt, so whatever agent this pane ran
    // has returned. The screen tier is sticky by design and the process
    // tracker's death edge needs an attributed process — on Windows that
    // attribution can fail outright, and the pane then reads
    // `Claude Code / running` for good. The renderer already clears its own
    // label on this exact OSC 133 signal (#1210), so answering from it here
    // keeps every reader of this state on one source of truth for "gone".
    // A verified live process outranks the marker: a wrapper or nested shell
    // can emit a prompt-end while the agent it launched is still running, and
    // process truth is the stronger of the two signals (review, #1400).
    const liveProcess =
      !!canonical && provesLiveAgent(agentProcessTracker.identityFor(id), canonical.slug);
    if (shellAtPrompt && !liveProcess) {
      return { agentName: null, agentVerified: false, ...state, agentStatus: 'idle' };
    }
    const agentVerified = liveProcess;
    return {
      agentName: reportedAgentName({ rawName, screenSlug, canonical, customName: agentProcessTracker.customAgentNameFor(id) }),
      agentVerified,
      ...state,
    };
  };
  // #1163 — /api/workspaces answers with this same canonical state, so a
  // remote roster row appears and disappears exactly when a local one would.
  readAgentStateForWeb = readDaemonAgentState;

  // #1342 — /api/workspaces answers with the SAME resume facts `pty.list` gives
  // the local renderer: the durable binding re-probed for transcript existence
  // (D5 — a purged conversation must not surface a dead `--resume`), plus the
  // two gate signals. The cwd guard (F7) is NOT applied here either; the web
  // serialiser turns the recorded cwd into its own `cwdMatches` verdict.
  readResumeStateForWeb = (id) => {
    const managed = sessionManager.getSession(id);
    if (!managed) return undefined;
    const durable = managed.meta.resumeBinding;
    // A gone folder is marked as for pty.list, so the host never calls a stale
    // pane cwd that still names it a match (resumeInfoOf).
    const binding = durable && bindingTranscriptLives(durable)
      ? markCwdMissing(durable, managed.meta, bindingTranscriptLives, folderKnown)
      : undefined;
    const commandRunning = managed.promptLog.commandRunningIfKnown();
    // Same three-state derivation as pty.list: an exec unit IS its agent
    // process, a tracked pane answers from the tracker, and anything else stays
    // undecided so the desktop keeps its own heuristic.
    const agentProcessAlive = managed.meta.exec
      ? (managed.meta.state === 'attached' || managed.meta.state === 'detached' ? true : undefined)
      : agentProcessTracker.statusFor(id);
    // The same recovery hint daemon.listSessions hands pty.list (X6 ②): set only
    // for a pane recovered this boot whose agent has not been re-detected. The
    // web stream stamps it on the snapshot meta so its stale-replay gate reads
    // exactly the desktop's inputs.
    const resumeAgent = liveRecoveryHint(id, (pid) => namedAgentAlive(agentProcessTracker.identityFor(pid)), recoveredAgentShellIds, recoveredResumeBindings);
    return {
      ...(binding ? { binding } : {}),
      ...(commandRunning !== undefined ? { commandRunning } : {}),
      ...(agentProcessAlive !== undefined ? { agentProcessAlive } : {}),
      ...(resumeAgent ? { resumeAgent } : {}),
    };
  };

  // Authoritative detector state bypasses desktop reconnect/event timing.
  pipeServer.onRpc('daemon.getAgentName', async (params) => {
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    return readDaemonAgentState(id);
  });
  // #1919 / #1933 — the fan-out launch check: did the agent start in this
  // pane? `absent` only on positive evidence (see launchPresence.ts). The
  // process table is read only when `probeProcess` is set — the check polls
  // cheaply and asks for the read once, after its bound — and only when no
  // cheaper signal already decided.
  pipeServer.onRpc('daemon.getLaunchPresence', async (params) => {
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    const original = id ? sessionManager.getSession(id) : undefined;
    return inspectLaunchPresence(() => {
      const session = id ? sessionManager.getSession(id) : undefined;
      return { session: session ?? null, incarnationId: session?.meta.incarnationId ?? null,
        inputRevision: session?.bridge.getInputRevision() ?? 0,
        outputBytes: session?.ringBuffer.totalBytesWritten ?? 0,
        recoveredAgentUnconfirmed: session?.recoveredAgentUnconfirmed === true,
        inputs: {
          sessionExists: !!session,
          agentName: readDaemonAgentState(id).agentName ?? null,
          trackerAlive: agentProcessTracker.statusFor(id),
          commandRunning: session?.promptLog.commandRunningIfKnown(),
          isExec: !!session?.meta.exec,
          isWsl: !!session?.meta.wslTarget,
          exitAfterPrompt: session?.promptLog.exitAfterPrompt(),
          lineNeverRead: !!session && promptLineState(session.promptLog.snapshot(), session.ringBuffer.totalBytesWritten) === 'idle-at-prompt',
        } };
    }, params['probeProcess'] === true, async () => original
      ? agentProcessTracker.idleShellState(original.meta.pid, original.meta.env, true, { fresh: true })
      : 'error');
  });
  // #1904 — why a pane shows its agent state: the status branch and the
  // recorded reports (rule ids and hook kinds only, never screen text).
  // Daemon-only, read by `wmux doctor detect --explain`.
  pipeServer.onRpc(DETECT_EXPLAIN_RPC, async (params): Promise<DetectExplainResponse> => {
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    const bridge = sessionManager.getSession(id)?.bridge;
    if (!bridge) return { error: 'no-session' };
    const agentName = bridge.getLastAgent();
    const canonical = canonicalIdentityFor(agentProcessTracker, id, agentName ? agentDisplayToSlug(agentName) : undefined);
    return {
      sessionId: id,
      ...bridge.explainStatus(),
      agentName,
      identity: canonical ? { slug: canonical.slug, source: canonical.source } : null,
      capacity: DETECT_EXPLAIN_CAPACITY,
    };
  });
  // #2372 — `ids` reads several panes in one call (see agentStateBatch.ts).
  pipeServer.onRpc('daemon.getAgentState', async (params) => (params['ids'] !== undefined
    ? agentStatesFor(params['ids'], agentStateFor)
    : agentStateFor(typeof params['id'] === 'string' ? params['id'] : '', params['transcriptOffset'] === true)));
  function agentStateFor(id: string, withTranscriptOffset = false) {
    const state = readDaemonAgentState(id);
    const bridge = sessionManager.getSession(id)?.bridge;
    if (!bridge) return state;
    // A set draft mark asks the screen in the background: the next read has its answer.
    const draft = bridge.hasDraft();
    if (draft) void draftOnScreen?.(id);
    // #1680 — additive, for main's fresh-context step: the key-only input
    // counter and quiet flag (focus and pointer-motion reports do not move
    // them), and whether the CURRENT agent's hooks have reported (reset when
    // the agent ends). Kept out of readDaemonAgentState, which also answers
    // the web roster.
    // Asked for one pane only (a delivery's submit proof): the size of its bound transcript now.
    const transcript = withTranscriptOffset ? transcriptProjector?.transcriptPath(id) ?? null : null;
    const transcriptSize = transcript ? statTranscript(transcript)?.size : undefined;
    return {
      ...state,
      keyInputRevision: bridge.getKeyInputRevision(),
      // Additive: the epoch that count is in (a recovered session's bridge counts again from 0).
      keyEpoch: bridge.getKeyEpoch(),
      ...(transcriptSize !== undefined ? { transcriptOffset: transcriptSize } : {}),
      keyInputQuiet: bridge.isKeyInputQuiet(),
      hookReports: bridge.hasHookReports(),
      // Additive, for a delivery that waits for the person to stop typing:
      // whether the composer holds a draft, and how long keys have been quiet.
      hasDraft: draft,
      keyInputIdleMs: bridge.keyInputIdleMs(),
      // #2263 — additive, for main's resync after it subscribes to events
      // again: the latest window title, which it may have missed meanwhile,
      // and whether a turn is open (a quiet turn reads `idle` above).
      title: bridge.getTitle().title,
      turnOpen: bridge.isTurnOpen(),
      agentMidTurn: bridge.isAgentMidTurn() && bridge.getAgentStatus() !== 'awaiting_input',
      // Additive, for main's idle stop of a reported bot worker after an app
      // restart: how long ago the pane's last result settled (null: none
      // since its agent started), so its idle window runs from that end.
      settledAgoMs: bridge.settledAgoMs(),
      // #3393 — additive: the input box holds a delivery's paste left
      // unsubmitted (unsentPasteHold.ts), with its clears applied now.
      unsentPasteHeld: unsentPasteHolds?.held(id) === true,
      // Additive: which of main's pastes that is, which ones were erased from the box since, by any delivery, and which
      // the person submitted or cleared.
      unsentPasteIds: { ...(unsentPasteHolds?.pasteIds(id) ?? { erased: [] }), ...unsentBoxWatch?.pasteIds(id) },
    };
  }
  // Deliveries wait for a verified agent process (deliveryPresence.ts): what
  // main, and the channel wake worker, ask right before the paste and the
  // Enter of any text typed on someone's behalf.
  const presenceDeps: DeliveryPresenceDeps = {
    treePaused,
    session: (sid) => {
      const managed = sessionManager.getSession(sid);
      if (!managed || (managed.meta.state !== 'attached' && managed.meta.state !== 'detached')) return undefined;
      const named = readDaemonAgentState(sid).agentName;
      return {
        shellPid: managed.meta.pid,
        exec: !!managed.meta.exec,
        commandRunning: managed.promptLog.commandRunningIfKnown(),
        namedSlug: named ? agentDisplayToSlug(named) : undefined,
        bracketedPaste: managed.bridge.outputModes?.isSet(2004) === true,
        programWorking: managed.bridge.programReportsWorking(),
      };
    },
    tracked: (sid) => agentProcessTracker.identityFor(sid),
    probe: (sid, shellPid, timeoutMs) => agentProcessTracker.probeNamedAgentNow(sid, shellPid, timeoutMs),
    reprobe: (sid, shellPid, timeoutMs) => agentProcessTracker.reprobeNow(sid, shellPid, timeoutMs),
    restartedSince: (sid) => agentProcessTracker.restartedSince(sid),
    noAgentUnderShell: (sid, since) => agentProcessTracker.reprobeSawNoAgent(sid, since),
    canReprobe: (sid) => agentProcessTracker.canReprobe(sid),
    agentRunning: (sid, slug) => agentProcessTracker.isAgentRunning(sid, slug, (pid) => ProcessMonitor.isRunning(pid), BY_ATTRIBUTION),
    ownedRoot: (sid, pid, slug) => agentProcessTracker.verifyOwnedRoot(sid, pid, slug, BY_ATTRIBUTION),
    processRunning: (pid) => ProcessMonitor.isRunning(pid),
    agentPid: (sid) => agentProcessTracker.pidFor(sid),
    holdsForeground: (pid) => processHoldsForeground(pid),
    frame: async (sid) => {
      const outcome = await queuedScreenText(sessionManager, sid, true, { keepUnknown: true });
      if (!outcome?.ok) return null;
      return deliveryFrameOf(outcome.rows, outcome.rowsBelowCursor);
    },
    platform: process.platform,
    log: (line) => log('info', line),
  };
  pipeServer.onRpc('daemon.deliveryPresence', async (params) => {
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    const expectAgent = isAgentSlug(params['expectAgent']) ? params['expectAgent'] : undefined;
    const check: DeliveryCheck = params['phase'] === 'enter' ? { phase: 'enter', ...shownFieldsOf(params) } : { phase: 'paste' };
    return deliveryPresence(presenceDeps, id, expectAgent, check);
  });
  deliveryPresenceRef = (id, check) => deliveryPresence(presenceDeps, id, undefined, check);
  // A screen checkpoint rebuilt from a ring that had dropped bytes leaves cells Claude never rewrites
  // unseen, and every composer reader then refuses the pane: one redraw at rest (screenCheckpointRepair.ts).
  onUnseenScreenCheckpoint((ring, lineage) => {
    const managed = sessionManager.listManagedSessions().find((s) => s.ringBuffer === ring);
    if (!managed) return;
    const id = managed.meta.id;
    const size = (): { cols: number; rows: number } | null => {
      const live = sessionManager.getSession(id);
      return live === managed && live.meta.cols > 0 && live.meta.rows > 0 ? { cols: live.meta.cols, rows: live.meta.rows } : null;
    };
    void repairUnseenScreen(lineage, {
      atRest: () => {
        const live = sessionManager.getSession(id);
        if (live !== managed || (live.meta.state !== 'attached' && live.meta.state !== 'detached')) return false;
        const { bridge } = live;
        if (live.tallLook) return false;
        // Not refused for a held unsent paste: it is taken back only once the box can be read, and a redraw types nothing.
        return !bridge.isMuted && !bridge.isTurnOpen() && bridge.getAgentStatus() !== 'running' && bridge.isKeyInputQuiet();
      },
      composerUnseen: async () => claudeComposerUnseen((await queuedComposerRows(sessionManager, id))?.rows ?? null),
      size,
      resizePty: (cols, rows) => {
        if (sessionManager.getSession(id) !== managed) return;
        managed.ptyProcess.resize(cols, rows);
        // The repaint that follows is a resize's, not new output (agent detection's redraw guard).
        managed.bridge.noteResize();
      },
      pause: (on) => pauseScreenCheckpoints(ring, on),
      refresh: () => {
        const modes = managed.bridge.outputModes;
        return modes ? enqueueSnapshotJob(() => takeScreenCheckpoint(ring, modes, size)) : Promise.resolve(false);
      },
      delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      noteNudge: noteScreenRepairNudge,
      log: (line) => log('info', `${line} on pane ${id}`),
    }).then((outcome) => {
      // Busy past the repair's wait: the chain's next checkpoint (the long turn writes plenty) asks again.
      if (outcome === 'gave-up') releaseScreenRepairLineage(lineage);
    }).catch(() => undefined);
  });
  // A draft mark the key path left after the draft was erased (Backspace), cleared
  // by a fresh frame of the agent's empty prompt (draftScreen.ts).
  draftOnScreen = draftScreenCheck({
    bridge: (sid) => sessionManager.getSession(sid)?.bridge,
    slug: (sid) => {
      const named = readDaemonAgentState(sid).agentName;
      return named ? agentDisplayToSlug(named) : undefined;
    },
    frame: presenceDeps.frame,
  });

  // #1594 — what main's terminal_send needs to paste into a session: the agent
  // and DECSET 2004 from the live output stream. A hidden pane's renderer xterm
  // may not have seen the bytes that set or cleared the mode; this stream has.
  pipeServer.onRpc('daemon.getSendTarget', async (params) => {
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    const bracketedPaste = sessionManager.getSession(id)?.bridge.outputModes?.isSet(2004) ?? null;
    return { agentName: readDaemonAgentState(id).agentName, bracketedPaste };
  });
  // Main's folder-trust check for a pane its renderer has no screen for.
  registerFolderTrustRpc(pipeServer, sessionManager);
  const readChatAgentState = (id: string) => {
    const keyed = sessionManager.getSession(id)?.bridge;
    // A chat send fences on keys only: a pointer drifting over a mouse-tracking
    // TUI (Claude's fullscreen renderer) writes motion reports, not text.
    const live = { ...readDaemonAgentState(id),
      ...(keyed ? { keyInputQuiet: keyed.isKeyInputQuiet(), keyInputRevision: keyed.getKeyInputRevision() } : {}) };
    // A chat-v2 driver reports its own run state from its stream, not from
    // hooks or the screen, under the agent its record runs (Codex or Claude).
    const chatBinding = chatV2Host?.bindingForPane(id);
    const driven = chatBinding ? chatDriverAgentState(chatBinding.status, chatBinding.agent, chatV2Host?.sessionForPane(id)) : null;
    if (driven) return { ...live, ...driven };
    const bridge = sessionManager.getSession(id)?.bridge;
    if (['Claude Code', 'Codex CLI'].includes(live.agentName ?? '') && bridge && live.agentStatus !== 'awaiting_input') {
      const events = projector.snapshot(id)?.events;
      // Backstop for the append push: an interrupt fires no Stop hook, so a
      // recorded end also closes the running episode (the bridge ignores an end
      // older than the episode).
      const ended = transcriptTurnEnd(events, 0);
      if (ended) {
        bridge.noteTranscriptTurnEnd(ended.at);
        detectionAgreementLog?.noteTurnEnd(id, ended.at);
      }
      const agentStatus = chatAgentStatus(live.agentStatus, events, bridge.getTurnEvidenceStartedAt());
      return { ...live, agentStatus, turn: bridge.getTurn(agentStatus) };
    }
    return bridge ? { ...live, turn: bridge.getTurn(live.agentStatus) } : live;
  };
  // A submit into an open episode checks the transcript first: nobody may be
  // subscribed to push its interrupt record, and none of it reaches a hook.
  DaemonPTYBridge.transcriptTurnEndProbe = (id) =>
    ['Claude Code', 'Codex CLI'].includes(readDaemonAgentState(id).agentName ?? '')
      ? transcriptTurnEnd(projector.snapshot(id)?.events, 0)?.at
      : undefined;
  // Windows only: the tracker names a new agent after its OSC 7501 query
  // (#2838). An agent the pane took is launch evidence: the tracker probes now.
  if (process.platform === 'win32') {
    DaemonPTYBridge.shellChildAgentProbe = {
      read: (pid, since) => shellChildAgent(pid, since),
      accepted: (sessionId, pid) => agentProcessTracker.rearm(sessionId, pid),
    };
  }
  // Versioned method name is a rolling-upgrade safety boundary. An older
  // daemon's v1 handler would ignore the additive incarnationId parameter and
  // write anyway; v2 makes mixed versions fail with Unknown method pre-write.
  // Named so scheduled runs (automation engine) paste through the same proof.
  // Scheduled prompts and automation runs are automatic input: a pane held at
  // a usage limit answers 'busy', which the schedulers retry on their next
  // tick, so the prompt lands after the reset instead of into a dead turn.
  // Only the registry's own continue message passes `bypassUsageHold`.
  const deliverPromptToSession = async (
    id: string, agentSlug: AgentSlug, incarnationId: string, prompt: string, bypassUsageHold = false,
  ): Promise<SessionPromptScheduleResult> => {
    if (treePaused(id)) return 'busy';
    if (!bypassUsageHold && usageLimits?.holds(id)) return 'busy';
    return deliverPromptToSessionNow(id, agentSlug, incarnationId, prompt, {}, 'scheduled prompt', 'owner');
  };
  // Every caller is automated input (a schedule, a run, a nudge, a usage-limit
  // continue), so a screen that cannot rule out a folder-trust prompt stops it
  // too. `writer` names the caller in the refusal's log line.
  const deliverPromptToSessionNow = async (
    id: string, agentSlug: AgentSlug, incarnationId: string, prompt: string,
    opts: Pick<ScheduledPromptDeliveryDeps, 'acceptError' | 'authorized' | 'onWrite'>,
    writer: string,
    author: PromptAuthor,
    trust: { refuseUnknown?: boolean; onRefused?: (verdict: ScreenBlock) => void } = {},
  ): Promise<SessionPromptScheduleResult> => {
    // The pane's delivery lock, held from before the writer's first look at
    // the pane through its Enter: no other delivery writes in between. Not
    // granted in time: busy, which every caller already retries.
    const result = await paneLocks.runLocked(id, `daemon:${writer}`, PANE_LOCK_DAEMON_WAIT_MS, () => deliverUnderHold({
      holds: unsentPasteHolds,
      sessionId: id,
      writer,
      text: prompt,
      deliver: (onWrite) => deliverPromptToSessionLocked(id, agentSlug, incarnationId, prompt, { ...opts, onWrite }, writer, author, trust),
      ...(opts.onWrite ? { onWrite: opts.onWrite } : {}),
      // #3393 — an earlier paste still in the box: busy (reason unsent-paste); one this writer leaves is taken back
      // while the box shows exactly its own text, or else held.
      presence: (check) => deliveryPresence(presenceDeps, id, agentSlug, check),
      eraseLine: () => eraseLineIn(id),
      // wmux's own lines are notices, and a peer's task is stored; a prompt of the owner's may be nowhere else.
      onlyCopy: author === 'owner',
      log: (line) => log('info', line),
    }));
    return result ?? 'busy';
  };
  const deliverPromptToSessionLocked = (
    id: string, agentSlug: AgentSlug, incarnationId: string, prompt: string,
    opts: Pick<ScheduledPromptDeliveryDeps, 'acceptError' | 'authorized' | 'onWrite'>,
    writer: string,
    author: PromptAuthor,
    trust: { refuseUnknown?: boolean; onRefused?: (verdict: ScreenBlock) => void },
  ) =>
    deliverScheduledPrompt(agentSlug, incarnationId, prompt, {
      ...opts,
      // Deliveries wait for a verified agent in plain input mode
      // (deliveryPresence.ts): before the first write, and as the last await
      // before the submit. A peer's text needs the agent's plain prompt on
      // screen; the owner's own prompt, or wmux's own fixed line, also goes to
      // an agent wmux has no plain-prompt reader for, on the process tier. A
      // refusal before anything is written is not final: the caller comes
      // back as it would at a busy pane.
      authorized: async (stage) => {
        if (opts.authorized) {
          const granted = await opts.authorized(stage);
          if (granted !== true) return granted;
        }
        const presence = await deliveryPresence(presenceDeps, id, agentSlug, { phase: stage === 'first-write' ? 'paste' : 'enter' });
        const grant = promptGrant(presence, author);
        // The caller's grant again: it may have been withdrawn during that
        // check (each caller's is a synchronous read, so nothing waits after it).
        return grant === true && opts.authorized ? opts.authorized(stage) : grant;
      },
      // Each of these is tried again later: one log line per pane while the
      // refusal holds. No person waits on them, so the read may take longer.
      // Each presses Enter on its own, so any dialog on screen stops it too.
      folderTrustBlocks: async () => {
        const refused = await trustRefusal(sessionManager, id, writer, trust.refuseUnknown ?? true, { once: true, budgetMs: FOLDER_TRUST_DELIVERY_BUDGET_MS, refuseDialog: true });
        if (refused) trust.onRefused?.(refused);
        return refused;
      },
      getAgentState: () => {
        const current = readDaemonAgentState(id);
        const slug = current.agentName ? agentDisplayToSlug(current.agentName) : undefined;
        const bridge = sessionManager.getSession(id)?.bridge;
        // #1307 — an unverified pane (hook/screen-only, or a shell at rest
        // past exit) reports as no agent here, refusing delivery the same
        // way a stale-agent or missing-session snapshot already does.
        return slug && current.agentVerified && bridge ? {
          slug,
          incarnationId: current.incarnationId,
          status: current.agentStatus,
          ...deliveryInputFence(bridge),
        } : null;
      },
      isAgentProcessAlive: async () => {
        try {
          // #1307 — a reused pid is no longer the pane's agent descendant, and
          // a stopped (Ctrl+Z) or zombie agent is not running. #1727 — a WSL
          // pane's agent is checked inside its distro the same way.
          return await agentProcessTracker.isAgentRunning(id, agentSlug, (pid) => ProcessMonitor.isRunning(pid), BY_ATTRIBUTION);
        } catch {
          return false;
        }
      },
      write: (data) => {
        const managed = sessionManager.getSession(id);
        if (!managed) return false;
        managed.ptyProcess.write(data);
        managed.bridge.noteInput(data);
        unsentPasteHolds?.wrote(id);
        return true;
      },
    });
  // A remote task into a headless agent: the same checked paste and Enter, asked
  // again before each write whether the delivery still owns the session.
  headlessDeliverRef = async (id, agent, prompt, authorized, onWrite) => {
    const incarnationId = readDaemonAgentState(id).incarnationId;
    if (!incarnationId) return 'unavailable';
    return deliverPromptToSessionNow(id, agent, incarnationId, prompt, { authorized: async () => authorized(), onWrite: () => onWrite(), acceptError: false }, 'headless-delivery', 'peer', { refuseUnknown: true });
  };
  pipeServer.onRpc('daemon.deliverScheduledPromptV2', async (params) => {
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    const agentSlug = isAgentSlug(params['agentSlug']) ? params['agentSlug'] : null;
    const incarnationId = typeof params['incarnationId'] === 'string'
      ? params['incarnationId']
      : '';
    const prompt = typeof params['prompt'] === 'string' ? params['prompt'] : '';
    if (!id || !agentSlug || !incarnationId || incarnationId.length > 128 ||
      !prompt.trim() || prompt.length > 16_000) {
      return { result: 'error' as const };
    }
    const result = await deliverPromptToSession(id, agentSlug, incarnationId, prompt);
    return { result };
  });
  // The fan-out caller nudge: one fixed line for the pane that started a
  // fan-out. Same identity and input-revision proof as a scheduled prompt, and
  // it waits while a person is typing there (callerNudgeDelivery.ts). A new
  // method name, so an older daemon answers Unknown method before any write.
  pipeServer.onRpc('daemon.deliverCallerNudgeV1', async (params) => {
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    const agentSlug = isAgentSlug(params['agentSlug']) ? params['agentSlug'] : null;
    const incarnationId = typeof params['incarnationId'] === 'string' ? params['incarnationId'] : '';
    const prompt = typeof params['prompt'] === 'string' ? params['prompt'] : '';
    if (!id || !agentSlug || !incarnationId || incarnationId.length > 128) {
      return { result: 'error' as const, pasted: false };
    }
    return deliverCallerNudge(prompt, {
      // A caller whose own agent is signed out waits too: its turn could only fail.
      usageHeld: () => usageLimits?.holds(id) === true || treePaused(id) || signedOutPanes.has(id),
      input: () => nudgeInput(id),
      refreshDraft: async () => draftOnScreen?.(id),
      deliver: (opts) => deliverPromptToSessionNow(id, agentSlug, incarnationId, prompt, opts, 'caller nudge', 'wmux'),
    });
  });

  // The one fixed continue message, shared by the usage-limit resume and a
  // scheduled run's retry after a temporary provider error.
  // Both pass the same folder-trust checks as any automated writer.
  const deliverContinueMessage = async (
    id: string, slug: AgentSlug, incarnationId: string, stillWanted: () => boolean,
    writer: string, trust: { refuseUnknown?: boolean; onRefused?: (verdict: ScreenBlock) => void },
  ): Promise<SessionPromptScheduleResult> => {
    // A human draft in the composer is a wait, not a failure: answering
    // 'busy' keeps the pane armed and retries once the draft is sent or cleared.
    if (personDraft(id) && (await draftOnScreen?.(id)) !== false) return 'busy';
    return deliverPromptToSessionNow(id, slug, incarnationId, USAGE_LIMIT_CONTINUE_PROMPT, {
      // A turn that died on the limit (or on a provider error) leaves the pane at `error`.
      acceptError: true,
      // Asked before the paste and before the Enter: the hold must still be
      // this one and still armed, and no human draft may sit in the
      // composer (the input-revision proof covers the gap after the paste).
      // Refused before the first write, nothing was typed: 'busy', not 'error',
      // so a draft that appeared since the check above does not cost the try.
      authorized: async (stage) => (stage === 'submit' ? stillWanted()
        : (stillWanted() && !personDraft(id)) || 'busy'),
    }, writer, 'wmux', trust);
  };
  const isVerifiedCodex = (id: string): boolean => {
    const state = readDaemonAgentState(id);
    return state.agentName === 'Codex CLI' && state.agentVerified;
  };
  const setProviderWait = (sessionId: string, wait: ProviderWait | null): void => {
    const prev = providerWaits.get(sessionId);
    if (!wait && !prev) return;
    const now = Date.now();
    const next = wait ? { ...wait, since: prev?.since ?? now, updatedAt: now } : null;
    if (next) providerWaits.set(sessionId, next); else providerWaits.delete(sessionId);
    pipeServer.broadcast({ type: 'session.providerWait', sessionId, data: { wait: next } });
  };
  usageLimits = new UsageLimitRegistry({
    broadcast: (event) => pipeServer.broadcast(event),
    // The agent verified on the pane when the limit was seen. The continue
    // expects exactly that process (slug + incarnation), so a relaunched or
    // swapped agent answers `session_changed` instead of receiving it.
    identify: (id) => {
      const state = readDaemonAgentState(id);
      const slug = state.agentName ? agentDisplayToSlug(state.agentName) : undefined;
      return slug && state.agentVerified && state.incarnationId ? { slug, incarnationId: state.incarnationId } : null;
    },
    look: (id) => {
      const managed = sessionManager.getSession(id);
      if (managed && (managed.meta.state === 'attached' || managed.meta.state === 'detached')) agentProcessTracker.armIfAgent(id, managed.meta.pid);
    },
    deliverContinue: async (id, expected, stillWanted, armed) => {
      // A person's Continue stops only at a prompt seen (a dialog is one).
      // Any refusal answers 'folder_trust', which waits without spending the
      // busy retries.
      // A refusal after the paste stays 'error', so the continue is never
      // pasted twice.
      let refused = false;
      const result = await deliverContinueMessage(id, expected.slug, expected.incarnationId, stillWanted,
        'usage-limit continue', { refuseUnknown: armed, onRefused: () => { refused = true; } });
      return refused && result !== 'error' ? 'folder_trust' : result;
    },
    log: (message) => log('info', message),
  });
  for (const [id, saved] of usageLimitsTakenOver) usageLimits.takeOver(id, saved);
  usageLimitsTakenOver.clear();
  // A pane whose turn died on an expired sign-in: one continue once its account
  // works, to exactly the process that failed. Panes whose retry has another
  // owner are never taken: a scheduled run, a bot's brain, an agent another PC
  // started, and a pane spawned with its own key or token, which signing in
  // again does not change.
  const resumableProcess = (id: string) => {
    const managed = sessionManager.getSession(id);
    const state = readDaemonAgentState(id);
    const slug = state.agentName ? agentDisplayToSlug(state.agentName) : undefined;
    const pid = agentProcessTracker.pidFor(id);
    return managed && state.agentVerified && continuesAfterSignIn(slug) && state.incarnationId && pid !== undefined
      ? { managed, identity: { slug, incarnationId: state.incarnationId, pid } } : null;
  };
  authResume?.dispose();
  authResume = new AuthResumeRegistry({
    identify: (id) => {
      const found = resumableProcess(id);
      if (!found || hasOwnSignIn(id) || automationEngine?.ownsPane(id) === true || isHeadlessPane(id)
        || isBrainPty({ id, env: found.managed.meta.env })) return null;
      return found.identity;
    },
    deliverContinue: async (id, expected, stillWanted) => {
      if (usageLimits?.holds(id) === true || treePaused(id)) return 'busy';
      const samePid = (): boolean => agentProcessTracker.pidFor(id) === expected.pid;
      if (!samePid()) return 'session_changed';
      return deliverContinueMessage(id, expected.slug, expected.incarnationId, () => stillWanted() && samePid(),
        'sign-in continue', { refuseUnknown: true });
    },
    log: (message) => log('info', message),
  });
  // The app's setting for panes stopped by an expired sign-in, and the panes
  // whose work was handed on; app only, sent on connect and at every change.
  pipeServer.onRpc('daemon.agentAuth.setContinue', async (params, ctx) => {
    const state = pipeServer.isFirstParty(ctx.clientId) ? parseContinueAfterSignIn(params) : null;
    if (!state || !authResume) return { ok: false };
    authResume.configure(state.on, new Map(Object.entries(state.handedOn)));
    return { ok: true };
  });
  pipeServer.onRpc('daemon.usageLimit.list', async () => ({ limits: usageLimits?.list() ?? [] }));
  pipeServer.onRpc('daemon.providerWait.list', async () => ({
    waits: [...providerWaits].map(([sessionId, wait]) => ({ sessionId, ...wait })),
  }));
  usageReserveHolds = loadUsageReserveHolds(getWmuxDir());
  // The usage reserve's holds, from the app only (main reads the usage):
  // account key → when its 5h window resets. Replaced whole on every push.
  pipeServer.onRpc('daemon.usageReserve.set', async (params, ctx) => {
    if (!pipeServer.isFirstParty(ctx.clientId)) return { ok: false };
    return takeUsageReserveHolds(getWmuxDir(), params['holds'], (next) => { usageReserveHolds = next; }, (line) => log('warn', line));
  });
  // Edits come from the app only (main relays the renderer's verbs and the
  // reset fill): an agent holding the daemon token for its hooks must not be
  // able to dismiss or re-time a hold.
  pipeServer.onRpc('daemon.usageLimit.update', async (params, ctx) => {
    if (!pipeServer.isFirstParty(ctx.clientId)) return { ok: false };
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    const raw = params['patch'];
    if (!id || !raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false };
    const p = raw as Record<string, unknown>;
    const patch: PaneUsageLimitPatch = {
      ...(typeof p['autoResume'] === 'boolean' ? { autoResume: p['autoResume'] } : {}),
      ...(typeof p['resetsAt'] === 'number' ? { resetsAt: p['resetsAt'] } : {}),
      ...(p['dismiss'] === true ? { dismiss: true as const } : {}),
      ...(p['resumeNow'] === true ? { resumeNow: true as const } : {}),
    };
    return { ok: (await usageLimits?.update(id, patch)) === true };
  });
  // Named resource leases (shared/leases.ts, leases/LeaseService.ts). The
  // holder is a live pane; its workspace comes from the daemon's own session
  // record. Memory-only by design: a restart drops every lease (the boot id
  // in each answer says so).
  const leasePaneState = (ptyId: string) => {
    const managed = liveSession(ptyId);
    const workspaceId = managed?.meta.env?.[ENV_KEYS.WORKSPACE_ID];
    if (!managed || typeof workspaceId !== 'string' || !workspaceId.trim()) return undefined;
    const bridge = managed.bridge;
    // A paused pane's turn counts as closed: its leases lapse on the idle TTL
    // instead of being held by a frozen agent for as long as it is paused.
    const pausedAt = paneTreePausesRef?.pausedAt(ptyId);
    const closedByTurn = leaseTurnClosed({
      hasHookReports: bridge.hasHookReports(),
      agentStatus: bridge.getAgentStatus(),
      turnOpen: bridge.isTurnOpen(),
      lastOutputAt: new Date(managed.meta.lastActivity).getTime(),
      now: Date.now(),
    });
    const turnClosed = pausedAt !== undefined || closedByTurn;
    const closedSinceByTurn = leaseClosedSince({
      hasHookReports: bridge.hasHookReports(),
      settledAgoMs: bridge.settledAgoMs(),
      lastOutputAt: new Date(managed.meta.lastActivity).getTime(),
      now: Date.now(),
    });
    // Paused after its turn had already closed: the earlier time stands. A
    // turn still open when the pause came counts from the pause.
    const closedSince = pausedAt === undefined ? closedSinceByTurn
      : closedByTurn && closedSinceByTurn !== undefined ? Math.min(pausedAt, closedSinceByTurn) : pausedAt;
    const agentPid = agentProcessTracker.pidFor(ptyId);
    return {
      workspaceId: workspaceId.trim(),
      turnClosed,
      ...(closedSince !== undefined ? { closedSince } : {}),
      ...(agentPid !== undefined ? { agentPid } : {}),
    };
  };
  const leaseNudge = async (ptyId: string, line: string, stillCurrent: () => boolean): Promise<LeaseNudgeOutcome> => {
    if (!liveSession(ptyId)) return 'gone';
    if (!stillCurrent()) return 'held';
    const state = readDaemonAgentState(ptyId);
    const slug = state.agentName ? agentDisplayToSlug(state.agentName) : undefined;
    if (!slug || !state.agentVerified || !state.incarnationId) return 'held';
    const incarnationId = state.incarnationId;
    const reply = await deliverCallerNudge(line, {
      accepts: isLeaseNudge,
      usageHeld: () => usageLimits?.holds(ptyId) === true || treePaused(ptyId),
      input: () => nudgeInput(ptyId),
      refreshDraft: async () => draftOnScreen?.(ptyId),
      deliver: (opts) => deliverPromptToSessionNow(ptyId, slug, incarnationId, line, {
        ...opts,
        authorized: async (stage) => (stillCurrent() ? (opts.authorized ? opts.authorized(stage) : true) : false),
      }, 'lease nudge', 'wmux'),
    });
    if (reply.result === 'sent') return 'sent';
    if (reply.result === 'unavailable' || reply.result === 'session_changed') return liveSession(ptyId) ? 'held' : 'gone';
    // A paste that may be in the composer is never written twice.
    return reply.pasted ? 'sent' : 'held';
  };
  leaseService = new LeaseService({
    bootId: randomUUID().slice(0, 8),
    pane: leasePaneState,
    limits: readLeaseLimits,
    nudge: leaseNudge,
    emit: (data, sessionId) => pipeServer.broadcast({ type: 'lease.changed', sessionId, data }),
    log: (line) => log('info', line),
  });
  const leases = leaseService;
  // One queue per pane: a pane that stays busy delays only its own notes.
  const lapsedNudges = new Map<string, Promise<void>>();
  leasePauseHooks = {
    held: (ptyId) => leases.list().rows.filter((row) => row.holder?.ptyId === ptyId).map((row) => row.name),
    // One at a time per pane: each nudge waits for the composer the one
    // before used. A pane not ready yet (working, typed into, held) is asked again,
    // for a while; a note already pasted is never written twice.
    tellLapsed: (ptyId, name) => {
      const queued = (lapsedNudges.get(ptyId) ?? Promise.resolve()).then(async () => {
        for (let attempt = 0; attempt < LAPSED_NUDGE_ATTEMPTS; attempt++) {
          if (attempt > 0) await new Promise<void>((resolve) => { setTimeout(resolve, LAPSED_NUDGE_RETRY_MS).unref?.(); });
          if (treePaused(ptyId)) continue;
          if (await leaseNudge(ptyId, buildLeasePausedNudge(name), () => true) !== 'held') return;
        }
      }).then(() => undefined, () => undefined);
      lapsedNudges.set(ptyId, queued);
      void queued.then(() => { if (lapsedNudges.get(ptyId) === queued) lapsedNudges.delete(ptyId); });
    },
  };
  sessionManager.on('session:died', (payload: { id: string }) => leases.paneGone(payload.id));
  sessionManager.on('session:destroyed', (payload: { id: string }) => leases.paneGone(payload.id));
  setInterval(() => {
    try {
      leases.sweep();
    } catch (err) {
      log('warn', '[lease] sweep failed:', err);
    }
  }, 15_000).unref();
  // claim / release name a holder pane, so only main (which resolved that
  // pane from the caller's own process tree) may send them. The list is a
  // read of names and pane ids, open to any client holding the token.
  pipeServer.onRpc(LEASE_RPC.claim, async (params, ctx) => {
    if (!pipeServer.isFirstParty(ctx.clientId)) return { ok: false, error: { code: 'NOT_ALLOWED', message: 'lease claim: first-party only' }, bootId: leases.bootId };
    const ptyId = typeof params['holderPtyId'] === 'string' ? params['holderPtyId'] : '';
    return leases.claim({ name: params['name'], ptyId, ttlSec: params['ttlSec'], waitSec: params['waitSec'] });
  });
  pipeServer.onRpc(LEASE_RPC.release, async (params, ctx) => {
    if (!pipeServer.isFirstParty(ctx.clientId)) return { ok: false, error: { code: 'NOT_ALLOWED', message: 'lease release: first-party only' }, bootId: leases.bootId };
    const ptyId = typeof params['holderPtyId'] === 'string' ? params['holderPtyId'] : '';
    return leases.release({ name: params['name'], ptyId, rev: params['rev'], force: params['force'] });
  });
  pipeServer.onRpc(LEASE_RPC.list, async (params) => leases.list(params['name']));
  sessionManager.on('session:usageLimit', (payload: { sessionId: string; event: { provider: ScreenUsageLimitProvider; resetsAt?: number; message?: string } }) => {
    // Only while that agent itself (Codex, Gemini CLI, agy) is the pane's
    // verified agent: the detector's gate outlives the process, and a shell
    // printing the same row (cat, a paste) after it exited is not a limit.
    const state = readDaemonAgentState(payload.sessionId);
    if (!state.agentName || agentDisplayToSlug(state.agentName) !== payload.event.provider || !state.agentVerified) return;
    usageLimits?.noteScreenLimit(payload.sessionId, payload.event.provider, payload.event);
  });
  sessionManager.on('session:inputSubmitted', (payload: { sessionId: string }) => usageLimits?.noteSubmitted(payload.sessionId));
  // A Codex pane waiting on its provider (shared/providerWait): Codex retries
  // by itself, so this is shown, never acted on. Same verified-agent gate.
  // A wait seen before the Codex process is verified is held, not dropped:
  // the scanner reports an unchanged row once, so it is checked again until
  // the process is verified or the row clears.
  sessionManager.on('session:providerWait', (payload: { sessionId: string; wait: ProviderWait | null }) => {
    if (payload.wait && !isVerifiedCodex(payload.sessionId)) {
      pendingProviderWaits.set(payload.sessionId, payload.wait);
      setProviderWait(payload.sessionId, null);
      pendingProviderWaitTimer ??= setInterval(() => {
        for (const [id, wait] of pendingProviderWaits) {
          if (!sessionManager.getSession(id)) pendingProviderWaits.delete(id);
          else if (isVerifiedCodex(id)) { pendingProviderWaits.delete(id); setProviderWait(id, wait); }
        }
        if (pendingProviderWaits.size === 0 && pendingProviderWaitTimer) {
          clearInterval(pendingProviderWaitTimer);
          pendingProviderWaitTimer = null;
        }
      }, 5_000);
      pendingProviderWaitTimer.unref();
      return;
    }
    pendingProviderWaits.delete(payload.sessionId);
    setProviderWait(payload.sessionId, payload.wait);
  });
  sessionManager.on('session:interrupted', (payload: { id: string }) => { usageLimits?.drop(payload.id); pendingProviderWaits.delete(payload.id); setProviderWait(payload.id, null); });
  trackCodexPaneOwnerCleanup(sessionManager,path.join(os.homedir(),'.codex'),
    (error)=>log('warn','[codex] pane ownership cleanup failed:',error));
  sessionManager.on('session:died', (payload: { id: string }) => { usageLimits?.drop(payload.id); signedOutPanes.drop(payload.id); authResume?.drop(payload.id); providerWaits.delete(payload.id); pendingProviderWaits.delete(payload.id); });
  sessionManager.on('session:destroyed', (payload: { id: string }) => { usageLimits?.drop(payload.id); signedOutPanes.drop(payload.id); authResume?.drop(payload.id); providerWaits.delete(payload.id); pendingProviderWaits.delete(payload.id); });
  sessionManager.on('session:died', (payload: { id: string }) => trustRefusalLogged.delete(payload.id));
  sessionManager.on('session:destroyed', (payload: { id: string }) => trustRefusalLogged.delete(payload.id));

  // A pane with no agent whose command waits on stdin (y/N, Enter, a
  // password): reported to main as the pane's Needs you. Informational only.
  if (!shellPrompts) {
    shellPrompts = new ShellPromptWatcher({
      listSessionIds: () => sessionManager.listLiveSessions().map((s) => s.id),
      probe: (id) => {
        const managed = sessionManager.getSession(id);
        if (!managed) return null;
        const commandRunning = managed.promptLog.commandRunningIfKnown() === true;
        return {
          // Only asked while a command runs: the canonical agent reader is not free.
          agentPresent: commandRunning && readDaemonAgentState(id).agentName !== null,
          commandRunning,
          altScreen: managed.bridge.outputModes?.altScreen === true,
          bytes: managed.ringBuffer.totalBytesWritten,
          keyRevision: managed.bridge.getKeyInputRevision(),
          ...(typeof managed.meta.pid === 'number' ? { pid: managed.meta.pid } : {}),
        };
      },
      // The last 4 KiB of raw output: a copy, no parse.
      tailLine: (id) => {
        const data = sessionManager.getSession(id)?.ringBuffer.readAll();
        return data ? lastLineOfOutput(data.subarray(Math.max(0, data.length - 4096)).toString('utf8')) : null;
      },
      // Only the ring's tail, and under the small-snapshot gate: never a whole
      // replay, never queued ahead of an attach or a reveal.
      readRows: (id) => renderPaneTail(
        () => sessionManager.getSession(id),
        (req) => runSmallSnapshotJob(() => generateTextSnapshotUnqueued(req)),
      ),
      ttyWait: (pid) => (typeof pid === 'number' ? foregroundTtyWait(pid) : 'unknown'),
      emit: (sessionId, change) => {
        const event: DaemonEvent = { type: 'shell.prompt', sessionId, data: change };
        pipeServer.broadcast(event);
      },
      log: (level, message) => log(level, message),
    });
    shellPrompts.start();
  }
  const watchedPrompts = shellPrompts;
  // Main asks on every (re)connect: events are sent on change only, so a GUI
  // that connects while a prompt waits, or missed a clear, starts from this.
  pipeServer.onRpc('daemon.shellPrompt.list', async () => watchedPrompts.list());
  sessionManager.on('session:prompt', (payload: { sessionId: string; event?: { type?: string } }) => {
    if (payload.event?.type === 'command_end') watchedPrompts.noteCommandEnd(payload.sessionId);
  });
  sessionManager.on('session:fenceInput', (payload: { sessionId: string }) => watchedPrompts.noteKey(payload.sessionId));
  sessionManager.on('session:died', (payload: { id: string }) => watchedPrompts.dropSession(payload.id));
  sessionManager.on('session:destroyed', (payload: { id: string }) => watchedPrompts.dropSession(payload.id));

  // Scheduled runs. Every effect goes through the same session RPCs and
  // readers a GUI pane uses; the engine owns only its store and run state.
  const liveManaged = (id: string) => {
    const managed = sessionManager.getSession(id);
    return managed && (managed.meta.state === 'attached' || managed.meta.state === 'detached') ? managed : undefined;
  };
  automationEngine = new AutomationEngine({
    wmuxDir: getWmuxDir(),
    parentEnv: process.env,
    log: (level, message) => log(level, message),
    emit: (event) => pipeServer.broadcast({ type: AUTOMATION_EVENT, sessionId: '', data: event }),
    buildBaseCommand: async (choice, env) => buildAgentLaunch(choice, await installedAgentLaunchOptions(env)),
    signedOut: async (agent, env) => {
      const signedIn = await agentLoginGate.check(agent, env);
      if (signedIn === true) noteAuthWorks?.(agent, env);
      return signedIn === null ? null : !signedIn;
    },
    authLost: (agent, env) => noteAuthLost?.('', agent, env, 'schedule'),
    reserveHold: (account) => usageReserveHoldAt(usageReserveHolds, account, Date.now()),
    createSession: async ({ id, cwd, env, command }) => {
      await createSessionRpc({ id, cwd, env, exec: { command } });
    },
    sessionPid: (id) => liveManaged(id)?.meta.pid ?? null,
    isAttached: (id) => sessionManager.getSession(id)?.meta.state === 'attached',
    destroySession: async (id) => { await destroySessionRpc({ id }); },
    readScreen: async (id) => {
      const outcome = await queuedScreenText(sessionManager, id);
      return outcome?.ok ? outcome.rows.map((r) => r.text).join('\n') : '';
    },
    sendKey: async (id, sequence) => {
      if (!liveManaged(id)) throw new Error('session gone');
      // Escape (the first-run dismiss key) stops only at a prompt seen, as any
      // Escape does; Enter also at a screen that cannot rule one out. No
      // person waits on the key, so the read may take longer.
      const refused = await trustRefusal(sessionManager, id, 'automation key', sequence !== '\x1b', { once: true, budgetMs: FOLDER_TRUST_DELIVERY_BUDGET_MS });
      if (refused) throw new FolderTrustRefusedError(refused);
      const managed = liveManaged(id);
      if (!managed) throw new Error('session gone');
      managed.ptyProcess.write(sequence);
      managed.bridge.noteInput(sequence, true);
    },
    readAgent: (id) => {
      const state = readDaemonAgentState(id);
      return {
        slug: state.agentName ? agentDisplayToSlug(state.agentName) ?? null : null,
        verified: state.agentVerified,
        status: state.agentStatus,
        inputQuiet: state.inputQuiet,
        incarnationId: state.incarnationId,
      };
    },
    armAgentTracker: (id) => {
      const managed = liveManaged(id);
      if (managed) agentProcessTracker.arm(id, managed.meta.pid);
    },
    // Same usage-limit hold as deliverPromptToSession, plus the paste edge the
    // engine needs to tell "nothing written" from "pasted, not submitted".
    deliverPrompt: async (id, slug, incarnationId, prompt, onWrite) => (usageLimits?.holds(id) || treePaused(id)
      ? 'busy'
      : deliverPromptToSessionNow(id, slug, incarnationId, prompt, onWrite ? { onWrite } : {}, 'automation run', 'owner')),
    // A pane held at a usage limit is that registry's to resume. The trust
    // checks run before the paste and before Enter: 'unknown' or another
    // dialog before any write answers 'busy' (the engine asks again within
    // its grace), a folder-trust prompt on screen 'folder_trust' (final), and
    // any of them after the paste 'error' (final: the continue is never
    // pasted twice).
    deliverContinue: async (id, slug, incarnationId, stillWanted) => (usageLimits?.holds(id) || treePaused(id)
      ? 'busy'
      : deliverContinueMessage(id, slug, incarnationId, stillWanted, 'automation retry', { refuseUnknown: true })),
    // No person waits on a scheduled run's check, so the read may take longer.
    folderTrustState: (id) => folderTrustState({ getSession: (sid) => sessionManager.getSession(sid), timeoutMs: FOLDER_TRUST_DELIVERY_BUDGET_MS }, id),
    hasPendingApproval: (id) => approvalRegistry?.list().pending.some((r) => r.sessionId === id) ?? false,
    transcriptTurnEndAt: (id) => transcriptTurnEnd(projector.snapshot(id)?.events, 0)?.at,
    transcriptLastEventAt: (id) => projector.snapshot(id)?.events.at(-1)?.ts,
    snapshotText: async (id) => {
      const outcome = await queuedTextSnapshot(sessionManager, id, 2000);
      return outcome?.ok ? outcome.rows.map((r) => r.text).join('\n') : null;
    },
    killTree: (pid) => killProcessTree(pid),
  });
  registerAutomationRpc((method, handler) => pipeServer.onRpc(method, handler), automationEngine, firstPartyOnly,
    (clientId) => pipeServer.isFirstParty(clientId));
  void automationEngine.start().catch((err) => log('error', '[automation] engine start failed:', err));

  // Human chat input shares the scheduler's input-revision/identity guards,
  // with the displayed conversation and approval state checked at both writes.
  // The phone's send route runs the same bridge function under its own owner.
  pipeServer.onRpc('daemon.transcript.send', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'send')) return { result: 'unavailable' };
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    const agentSessionId = typeof params['agentSessionId'] === 'string' ? params['agentSessionId'] : '';
    const text = typeof params['text'] === 'string' ? params['text'] : '';
    const attachments = params['attachments'];
    if (!validChatAttachments(attachments)) return { result: 'error' };
    if (!id) return { result: 'unavailable' };
    return bridge.desktopSend({ id, agentSessionId, text, requestId: params.requestId, ...(attachments?.length ? { attachments } : {}) });
  });

  // Chat view's Stop for a terminal-bound agent: the same ESC its TUI takes,
  // through the bridge's cancel path, so the desktop Stop and the phone cancel
  // share one send lock, one once-per-turn latch and one cooldown.
  pipeServer.onRpc('daemon.transcript.interrupt', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'interrupt')) return { result: 'unavailable' };
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    const agentSessionId = typeof params['agentSessionId'] === 'string' ? params['agentSessionId'] : '';
    return { result: await bridge.desktopInterrupt(id, agentSessionId) };
  });

  // A turn that seems stuck (StallWatch): Keep waiting doubles its threshold;
  // Stop and prefill interrupts it and puts the last prompt back, unsent.
  pipeServer.onRpc('daemon.chat.stallKeepWaiting', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'stallKeepWaiting')) return { ok: false };
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    return { ok: stallWatch?.keepWaiting(id) === true };
  });
  pipeServer.onRpc('daemon.chat.stallPrefill', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'stallPrefill')) return { result: 'unavailable' };
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    // The card may be older than the stall: only the turn the stall was recorded for is stopped.
    const stalledTurn = stallWatch?.stalledTurn(id);
    if (stalledTurn === undefined) return { result: 'not_running' };
    // Moa's brain pane is not watched, so it is never stopped from here either.
    const binding = id && currentMoaPane()?.sessionId !== id ? resolveTranscriptBinding(id) : undefined;
    if (binding?.agent !== STALL_AGENT || !binding.transcriptPath) return { result: 'unavailable' };
    const transcriptPath = binding.transcriptPath;
    const result = await stopAndPrefill({
      // A dialog or approval that appeared after the chip: an ESC would answer it.
      blocked: () => sessionManager.getSession(id)?.bridge.getAgentStatus() === 'awaiting_input'
        || !approvalRegistry || approvalRegistry.list().pending.some((r) => r.sessionId === id),
      interrupt: () => bridge.desktopInterrupt(id, binding.sessionId, stalledTurn),
      turnId: () => {
        const paneBridge = sessionManager.getSession(id)?.bridge;
        return paneBridge?.getTurn(paneBridge.getAgentStatus()).id;
      },
      // The turn's own prompt, as written (not the projected, length-capped text).
      lastPrompt: () => {
        const tail = readTranscriptTail(transcriptPath);
        return tail ? lastHumanPrompt(tail.entries) : null;
      },
      holdKeyboard: () => bridge.holdKeyboard(id),
      readScreen: async () => (await queuedComposerRows(sessionManager, id))?.rows ?? null,
      write: (data) => {
        const managed = sessionManager.getSession(id);
        if (!managed || resolveTranscriptBinding(id)?.sessionId !== binding.sessionId) return false;
        managed.ptyProcess.write(data);
        managed.bridge.noteInput(data);
        return true;
      },
    });
    // The turn was stopped: its stall is over now, not at the next tick.
    if (result === 'filled' || result === 'kept' || result === 'stopped') stallWatch?.dropSession(id);
    // The send queue was held off the keyboard for the paste: let it try now.
    void bridge.kickQueue(id);
    return { result };
  });

  // Pane menu "Rewind" for a terminal Claude: its own double ESC, only at rest
  // with an empty composer (see openClaudeRewind), under the bridge's send lock.
  pipeServer.onRpc('daemon.transcript.rewind', async (params, ctx) => {
    if (!firstPartyOnly(ctx.clientId, 'rewind')) return { result: 'unavailable' };
    const id = typeof params['id'] === 'string' ? params['id'] : '';
    return { result: await bridge.desktopRewind(id, { kitty: params['kitty'] === true }) };
  });

  // F26 — type into a session only if it has not moved since main looked at
  // it: the compare and the PTY write are one synchronous step (see
  // writeIfUnchanged.ts). Used for a fan-out task pane's second launch line.
  pipeServer.onRpc('daemon.writeIfUnchanged', async (params) => {
    const sessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
    const data = typeof params['data'] === 'string' ? params['data'] : '';
    const expect = parseWriteExpectation(params['expect']);
    if (!sessionId || !data || data.length > 64 * 1024 || !expect) {
      throw new Error('daemon.writeIfUnchanged: sessionId, data (at most 64 KiB) and expect are required');
    }
    if (!sessionManager.getSession(sessionId)) return { written: false };
    if (treePaused(sessionId)) return { written: false, reason: 'tree_paused' };
    // A folder-trust prompt gets nothing; a screen that cannot rule one out
    // stops all but a line a person asked for (`origin: 'human'`, the
    // first-run sample command). Callers try again: one log line per pane.
    // No person waits on a line wmux types on its own, so its read may take longer.
    const human = params['origin'] === 'human';
    const trustOpts = human ? { once: true } : { once: true, budgetMs: FOLDER_TRUST_DELIVERY_BUDGET_MS };
    if (await trustRefusal(sessionManager, sessionId, human ? 'sample command' : 'launch line', !human, trustOpts)) {
      return { written: false, reason: 'folder_trust' };
    }
    const managed = sessionManager.getSession(sessionId);
    if (!managed) return { written: false };
    try {
      return {
        written: writeIfUnchanged({
          keyInputRevision: managed.bridge.getKeyInputRevision(),
          incarnationId: managed.meta.incarnationId,
          emptyShellPrompt: managed.bridge.isEmptyShellPrompt(),
          ringBuffer: managed.ringBuffer,
          promptLog: managed.promptLog,
          write: (input) => {
            managed.ptyProcess.write(input);
            managed.bridge.noteInput(input);
          },
        }, data, expect),
      };
    } catch {
      // A PTY that refused the write (backpressure, gone): not written.
      return { written: false };
    }
  });

  // daemon.readPromptEvents — read structured OSC 133 prompt/command events
  // from a session's PromptEventLog. Falls back to an empty response when the
  // session doesn't exist so callers can degrade gracefully.
  pipeServer.onRpc('daemon.readPromptEvents', async (params) => {
    const sessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
    if (!sessionId) {
      throw new Error('daemon.readPromptEvents: sessionId is required');
    }
    const managed = sessionManager.getSession(sessionId);
    if (!managed) {
      return {
        events: [],
        lastCompletedRange: null,
        totalBytesWritten: 0,
        sessionFound: false,
      };
    }

    const limit = typeof params['limit'] === 'number' ? Math.max(0, Math.floor(params['limit'])) : 32;
    const sinceOffset = typeof params['sinceOffset'] === 'number' ? params['sinceOffset'] : null;
    const lastCommandOnly = params['lastCommandOnly'] === true;

    const lastCompletedRange = managed.promptLog.lastCompletedCommandRange();
    const totalBytesWritten = managed.ringBuffer.totalBytesWritten;

    if (lastCommandOnly) {
      return {
        events: [],
        lastCompletedRange,
        totalBytesWritten,
        sessionFound: true,
      };
    }

    const events = sinceOffset !== null
      ? managed.promptLog.since(sinceOffset)
      : managed.promptLog.recent(limit);

    return {
      events,
      // The whole log's size, not just this page: daemon.writeIfUnchanged
      // compares against it.
      eventCount: managed.promptLog.size,
      keyInputRevision: managed.bridge.getKeyInputRevision(),
      incarnationId: managed.meta.incarnationId,
      emptyShellPrompt: managed.bridge.isEmptyShellPrompt(),
      lastCompletedRange,
      totalBytesWritten,
      sessionFound: true,
    };
  });

  // daemon.inbox.poll — LanLink PR-2 cursor-pull. Returns every inbox record
  // with seq > cursor (the DELIVERY guarantee; the lanlink.remote.received
  // broadcast is only a re-pull nudge). The store degrades gracefully (typed
  // empty) on a bogus cursor. No origin gating — the daemon control pipe is
  // machine-local; remote bytes never reach here (they land in the inbox via
  // the PR-4 LAN listener, which this PR does not build).
  pipeServer.onRpc('daemon.inbox.poll', async (params) => {
    const cursor = typeof params['cursor'] === 'number' ? params['cursor'] : 0;
    return lanLinkInbox.poll(cursor);
  });

  // LanLink PR-3 — control-plane read/write. Like inbox.poll these are NOT origin-
  // gated: the daemon control pipe is machine-local (the future PR-4 LAN listener
  // is a SEPARATE net.Server with its own allow-list router that never registers
  // these). `lanlink.status` reads persisted state + live NICs; `lanlink.configure`
  // validates the renderer-supplied patch (coerceLanLinkPatch — throws on garbage),
  // persists, and fires the 'changed' seam. Network-0: no listener is started here.
  // Both answer the persisted state merged with the listener's live state;
  // configure waits for the reconcile it triggered (which reads the network
  // category), so the caller sees whether LanLink is listening and why not.
  pipeServer.onRpc('lanlink.status', async () => {
    return { ...lanLinkController.getStatus(), ...lanLinkServer.runtimeStatus() };
  });
  pipeServer.onRpc('lanlink.configure', async (params) => {
    const status = lanLinkController.configure(coerceLanLinkPatch(params));
    // Bounded below the RPC timeout: a pass already reading the category can
    // run ahead of the one this queued. Past the deadline the answer says
    // `checking: true`, and the status-changed nudge follows.
    let deadline: NodeJS.Timeout | undefined;
    await Promise.race([
      lanLinkServer.settled(),
      new Promise<void>((resolve) => { deadline = setTimeout(resolve, QUERY_TIMEOUT_MS); }),
    ]);
    clearTimeout(deadline);
    return { ...status, ...lanLinkServer.runtimeStatus() };
  });

  // LanLink PR-4 — pairing + peer control plane. Machine-local control-pipe RPCs
  // (NOT origin-gated, NOT registered on the LAN net.Server, which carries framed
  // bytes only). `pair.begin` mints a 6-digit PIN + arms the <=2min window;
  // `pair.join`/`send` are the OUTBOUND initiator paths; `peers.remove` revokes a
  // peer and destroys its live AEAD connection (C13). These are control-pipe RPCs,
  // not RpcMethods — the renderer/Settings UI bridge for them is PR-5.
  const coercePort = (v: unknown): number =>
    typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 65535 ? v : 0;
  pipeServer.onRpc('lanlink.pair.begin', async () => lanLinkServer.beginPairing());
  pipeServer.onRpc('lanlink.pair.status', async () => lanLinkServer.pairingStatus());
  pipeServer.onRpc('lanlink.pair.cancel', async () => {
    lanLinkServer.cancelPairing();
    return { ok: true };
  });
  pipeServer.onRpc('lanlink.pair.join', async (params) => {
    const host = typeof params['host'] === 'string' ? params['host'] : '';
    const port = coercePort(params['port']);
    const pin = typeof params['pin'] === 'string' ? params['pin'] : '';
    if (!host || !port || !pin) throw new Error('lanlink.pair.join: host, port, and pin are required');
    return lanLinkServer.joinPeer(host, port, pin);
  });
  pipeServer.onRpc('lanlink.send', async (params) => {
    const host = typeof params['host'] === 'string' ? params['host'] : '';
    const port = coercePort(params['port']);
    const peerUuid = typeof params['peerUuid'] === 'string' ? params['peerUuid'] : '';
    const text = typeof params['text'] === 'string' ? params['text'] : '';
    if (!host || !port || !peerUuid) throw new Error('lanlink.send: host, port, and peerUuid are required');
    await lanLinkServer.sendMessage(host, port, peerUuid, text);
    return { ok: true };
  });
  pipeServer.onRpc('lanlink.peers.list', async () => ({ peers: lanLinkServer.listPeers() }));
  pipeServer.onRpc('lanlink.peers.remove', async (params) => {
    const peerUuid = typeof params['peerUuid'] === 'string' ? params['peerUuid'] : '';
    if (peerUuid) lanLinkServer.revokePeer(peerUuid);
    return { ok: true };
  });

  // __lanlink.inject — DEV/TEST ONLY synthetic inject (no real LAN peer). Gated
  // so it never registers in a production build. Lets PR-2 be exercised end to
  // end (durable append → nudge → main cursor-pull → renderer) independently of
  // the PR-4 LAN transport. The future PR-4 receive path and the channels
  // deliver() remote endpoint call the SAME LanLinkInbox.append() under the hood.
  // Positive dev-detection (matches enforcementMode.detectIsDev). This codebase
  // does NOT set NODE_ENV='production' for packaged builds — it judges prod via
  // app.isPackaged — so a `!== 'production'` gate would WRONGLY register this in
  // packaged production (NODE_ENV is unset there). Allowlist dev/test/explicit
  // opt-in only, so the inject RPC is absent in a shipped build.
  if (
    process.env.NODE_ENV === 'development' ||
    process.env.NODE_ENV === 'test' ||
    process.env.WMUX_LANLINK_INJECT === '1'
  ) {
    pipeServer.onRpc('__lanlink.inject', async (params) => {
      const { seq } = lanLinkInbox.injectSynthetic({
        id: typeof params['id'] === 'string' ? params['id'] : undefined,
        peerName: typeof params['peerName'] === 'string' ? params['peerName'] : 'peer',
        text: typeof params['text'] === 'string' ? params['text'] : '',
      });
      // The durable write already completed (append is synchronous) BEFORE we
      // broadcast — the nudge is best-effort and may be dropped; the cursor-pull
      // is the delivery guarantee.
      pipeServer.broadcast({
        type: 'lanlink.remote.received',
        sessionId: LANLINK_SENTINEL_SESSION_ID,
        data: { seq },
      });
      return { ok: true, seq };
    });
  }

  // daemon.ping
  pipeServer.onRpc('daemon.ping', async (params, ctx) => {
    const sessions = sessionManager.listSessions();
    const uptime = Math.floor((Date.now() - startTime) / 1000);
    // RCA A4 — report event-loop lag (ms) so the controller distinguishes a
    // busy-but-responsive daemon from a hung one. histogram.mean is in
    // nanoseconds and is NaN before the first sample; reset so the next ping
    // reflects lag since this one.
    const meanNs = eventLoopMonitor.mean;
    const eventLoopLagMs = Number.isFinite(meanNs) ? Math.round(meanNs / 1e6) : 0;
    eventLoopMonitor.reset();
    // `pid` lets the launcher restore daemon.pid after a Step ③ reconnect
    // (the redundant-daemon path cleaned the pid file). Log-only otherwise.
    // `bootTrace` is additive (S-A cold-start instrumentation): the perf
    // bench reads it; launcher/respawn-controller only read status/pid.
    // `spawnedByVersion` + `channelsEpoch` are additive (B′ auto-replace):
    // the launcher's staleness gate compares them against the running app.
    // A pre-B′ daemon omits both — that absence is itself the gate's
    // "positively old" signal (see SPAWNED_BY_VERSION sentinel note).
    // `eventLogFormatVersion` is additive (§6.4a): present only when the event
    // log is durable-active (value = active manifest.formatVersion); absent when
    // the daemon runs the legacy channels.json commit path (migration incomplete
    // /fail-open). Its absence = pre-envelope legacy generation — the B′ gate
    // treats an unknown formatVersion as fail-closed (B′ verdict itself is out of
    // PR5 scope; exposing the value is PR5's part).
    return {
      status: 'ok',
      ...(params?.includeTerminalCore === true ? { terminalCore: terminalCoreRuntime() } : {}),
      ...(params?.includeLabs === true ? { labs: { ringCompression: sessionManager.ringCompressionEnabled() } } : {}),
      pid: process.pid,
      uptime,
      sessions: sessions.length,
      // #2398: how pane shells join the kill-on-close job ('inherit': the
      // daemon is in it), shells in it, and ones it could not take.
      paneJob: paneJob.stats(),
      // Sessions with a running PTY (attached or detached). An upgrade over SSH
      // restarts the daemon only when this is 0.
      liveSessions: sessionManager.listLiveSessions().length,
      eventLoopLagMs,
      bootTrace: { jsStartEpochMs: DAEMON_BOOT.jsStartEpochMs, marks: DAEMON_BOOT.marks },
      ...(DAEMON_VERSION ? { version: DAEMON_VERSION } : {}),
      spawnedByVersion: SPAWNED_BY_VERSION,
      channelsEpoch: CHANNELS_EPOCH,
      // A newer app reads these, and liveSessions above, to stay attached to
      // this daemon after an update (shared/daemon/daemonCompat.ts).
      daemonProtocol: DAEMON_PROTOCOL,
      ownRuntime: OWN_RUNTIME,
      // The hooks of the panes this daemon opens run from its copy, which stays as long as they do.
      ...(OWN_RUNTIME ? { runtimeExe: process.execPath } : {}),
      // A newer app asks for the panes (daemon.handOver) only where this says so.
      ...(handsOverPanes() ? { handsOverPanes: true } : {}),
      ...pingFormatVersionField(activeEventLogFormatVersion),
      // Whether THIS caller still receives pushed events. broadcast() drops a
      // subscriber whose socket buffer passes the backpressure cap but leaves
      // the connection up, so the app could not tell it had gone deaf: no
      // agent status, titles or notifications until it restarted. Its health
      // probe reads this and subscribes again.
      eventsSubscribed: pipeServer.isEventSubscriber(ctx.clientId),
      // Explicitly requested diagnostics only: routine health probes stay cheap.
      ...(params?.includeMemory === true ? {
        memory: collectDaemonMemoryDiagnostics(sessionManager.listManagedSessions(), sessionPipes),
        socketSendBuffers: socketSendBufferDiagnostics(),
      } : {}),
      // Agent self-report outcomes by reason, counts only (`wmux doctor`).
      ...(params?.includeAgentReports === true && selfReportGate ? { agentReports: selfReportGate.counters() } : {}),
    };
  });

  // === A2A Channels (a2a-channels U4) ===
  // Seven thin pass-throughs onto ChannelService. Each handler validates the
  // caller-supplied shape enough to keep `params as unknown as XParams`
  // sound, then returns the service's Result envelope verbatim. Wire-format
  // errors (the `ChannelError` branch) flow back to the renderer untouched
  // so a typed RPC failure mirrors the typed service error. The Post path
  // additionally emits a `channel.message` event via the injected emit
  // sink (ChannelService.emit → pipeServer.broadcast) — see ChannelService
  // plan KTD3 for the critical-section placement.
  //
  // Capability enforcement lives upstream in RpcRouter (methodCapabilityMap)
  // and gates these as either `a2a.channel.read` (list, get, getMessages,
  // getMembers) or `a2a.channel.send` (create, post, join, leave, archive).
  // The pipe layer has no per-call identity context here; the auth token
  // covers the daemon transport, and finer-grained plugin permission will
  // land in the follow-up PR that introduces the permission enforcer for
  // method dispatch (mcp-plugin-spec).
  //
  // Channels v2 Step 0 — daemon-side caller stamping. Every handler below
  // (EXCEPT archive/kick, which stay humans-only: their honest reachable
  // surface remains the renderer-local mutate path) first runs
  // `stampChannelCaller`: a pre-stamped `verifiedWorkspaceId` is trusted
  // verbatim (main D5 / renderer paths, unchanged), and a headless caller
  // that supplies only `senderPtyId` gets a SERVER-side stamp resolved from
  // the daemon's own session record (env WMUX_WORKSPACE_ID, persisted at
  // spawn by main). See channelCallerIdentity.ts for the acceptance rules.
  // LIVE sessions only (attached/detached): the manager retains dead
  // tombstones for hours (dead-TTL) and suspended records across restarts,
  // and a pane that no longer has a usable PTY child cannot legitimately be
  // the caller — a stale senderPtyId must fail closed exactly like an
  // unknown one (CodeRabbit review). Uses the manager's canonical live
  // filter rather than re-implementing state checks here.
  const resolveSessionWorkspace = (sessionId: string): string => {
    const meta = sessionManager.listLiveSessions().find((m) => m.id === sessionId);
    const ws = meta?.env?.[ENV_KEYS.WORKSPACE_ID];
    return typeof ws === 'string' && ws.trim().length > 0 ? ws.trim() : '';
  };
  const stampCaller = (
    rawParams: Record<string, unknown>,
    callerField: CallerFieldSpec,
  ): ReturnType<typeof stampChannelCaller> => stampChannelCaller(resolveSessionWorkspace, rawParams, callerField);

  pipeServer.onRpc('a2a.channel.list', async (rawParams) => {
    const stamped = stampCaller(rawParams, { kind: 'none' });
    if (!stamped.ok) return stamped;
    const params = stamped.params;
    const verifiedWorkspaceId =
      typeof params['verifiedWorkspaceId'] === 'string' ? params['verifiedWorkspaceId'] : '';
    if (!verifiedWorkspaceId) {
      return {
        ok: false,
        error: {
          code: 'NOT_AUTHORIZED',
          message: 'verifiedWorkspaceId is required',
        },
      };
    }
    // `channelsEpoch` is additive (ship review C1): the renderer compares it
    // against its own CHANNELS_EPOCH on hydration to detect a stale daemon
    // (pre-P5 daemons simply omit the field).
    return { ok: true, channelsEpoch: CHANNELS_EPOCH, channels: channelService.list(verifiedWorkspaceId) };
  });

  pipeServer.onRpc('a2a.channel.get', async (rawParams) => {
    const stamped = stampCaller(rawParams, { kind: 'none' });
    if (!stamped.ok) return stamped;
    const params = stamped.params;
    const channelId = typeof params['channelId'] === 'string' ? params['channelId'] : '';
    const verifiedWorkspaceId =
      typeof params['verifiedWorkspaceId'] === 'string' ? params['verifiedWorkspaceId'] : '';
    if (!channelId) {
      return { ok: false, error: { code: 'CHANNEL_NOT_FOUND', message: 'channelId is required' } };
    }
    if (!verifiedWorkspaceId) {
      return {
        ok: false,
        error: {
          code: 'NOT_AUTHORIZED',
          message: 'verifiedWorkspaceId is required',
        },
      };
    }
    const channel = channelService.get(channelId, verifiedWorkspaceId);
    if (!channel) {
      return { ok: false, error: { code: 'CHANNEL_NOT_FOUND', message: `No such channel: ${channelId}` } };
    }
    return { ok: true, channel };
  });

  pipeServer.onRpc('a2a.channel.getMessages', async (rawParams) => {
    const stamped = stampCaller(rawParams, { kind: 'none' });
    if (!stamped.ok) return stamped;
    const params = stamped.params;
    const channelId = typeof params['channelId'] === 'string' ? params['channelId'] : '';
    const verifiedWorkspaceId =
      typeof params['verifiedWorkspaceId'] === 'string' ? params['verifiedWorkspaceId'] : '';
    if (!channelId) {
      return { ok: false, error: { code: 'CHANNEL_NOT_FOUND', message: 'channelId is required' } };
    }
    if (!verifiedWorkspaceId) {
      return {
        ok: false,
        error: {
          code: 'NOT_AUTHORIZED',
          message: 'verifiedWorkspaceId is required',
        },
      };
    }
    const sinceSeq = typeof params['sinceSeq'] === 'number' ? params['sinceSeq'] : undefined;
    // Normalize limit to a finite non-negative integer before it reaches
    // getMessages — a NaN/Infinity/negative/fractional value would otherwise
    // produce a nonsensical tail slice (CodeRabbit review). Invalid ⇒ undefined
    // (no cap), the documented renderer default.
    const rawLimit = params['limit'];
    const limit =
      typeof rawLimit === 'number' && Number.isInteger(rawLimit) && rawLimit >= 0
        ? rawLimit
        : undefined;
    return { ok: true, messages: channelService.getMessages(channelId, sinceSeq, verifiedWorkspaceId, limit) };
  });

  pipeServer.onRpc('a2a.channel.getMembers', async (rawParams) => {
    const stamped = stampCaller(rawParams, { kind: 'none' });
    if (!stamped.ok) return stamped;
    const params = stamped.params;
    const channelId = typeof params['channelId'] === 'string' ? params['channelId'] : '';
    const verifiedWorkspaceId =
      typeof params['verifiedWorkspaceId'] === 'string' ? params['verifiedWorkspaceId'] : '';
    if (!channelId) {
      return { ok: false, error: { code: 'CHANNEL_NOT_FOUND', message: 'channelId is required' } };
    }
    if (!verifiedWorkspaceId) {
      return {
        ok: false,
        error: {
          code: 'NOT_AUTHORIZED',
          message: 'verifiedWorkspaceId is required',
        },
      };
    }
    return { ok: true, members: channelService.getMembers(channelId, verifiedWorkspaceId) };
  });

  pipeServer.onRpc('a2a.channel.ack', async (rawParams) => {
    const stamped = stampCaller(rawParams, { kind: 'none' });
    if (!stamped.ok) return stamped;
    const params = stamped.params;
    const channelId = typeof params['channelId'] === 'string' ? params['channelId'] : '';
    const verifiedWorkspaceId =
      typeof params['verifiedWorkspaceId'] === 'string' ? params['verifiedWorkspaceId'] : '';
    const rawUpto = params['uptoSeq'];
    // Guard NaN/Infinity/negative/fractional (review A1 P3 + CodeRabbit) —
    // uptoSeq is a monotonic seq floor and the cursor it advances persists,
    // so only whole seq values may reach ChannelService.ack. Invalid ⇒ 0
    // (a no-op ack: the cursor never moves backwards).
    const uptoSeq = typeof rawUpto === 'number' && Number.isSafeInteger(rawUpto) && rawUpto >= 0 ? rawUpto : 0;
    // Channels v2: optional member narrowing (agent path). Absent = whole-ws ack.
    const memberId = typeof params['memberId'] === 'string' && params['memberId'].length > 0 ? params['memberId'] : undefined;
    if (!channelId) {
      return { ok: false, error: { code: 'CHANNEL_NOT_FOUND', message: 'channelId is required' } };
    }
    if (!verifiedWorkspaceId) {
      return { ok: false, error: { code: 'NOT_AUTHORIZED', message: 'verifiedWorkspaceId is required' } };
    }
    return channelService.ack({ channelId, verifiedWorkspaceId, uptoSeq, ...(memberId !== undefined ? { memberId } : {}) });
  });

  // Shared nudge ledger (remediation 2a-2) — the renderer reports a mention
  // paste it just delivered, so the wake worker's re-nudge budget/backoff
  // counts it and does not immediately double-paste the same member. Exposed
  // to callers ONLY via the renderer-local mutate path (channelLocal.handler);
  // the MAIN pipe router (a2a.channel.rpc.ts) deliberately does NOT register
  // it — a forgeable pipe caller could otherwise suppress ANOTHER member's
  // re-nudges. Direct daemon-pipe reachability bottoms out at the same
  // same-user ceiling as kick/purge (#113, documented residual).
  pipeServer.onRpc('a2a.channel.nudgeRecorded', async (rawParams) => {
    const params = (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
      ? rawParams
      : {}) as Record<string, unknown>;
    const channelId = typeof params['channelId'] === 'string' ? params['channelId'] : '';
    const verifiedWorkspaceId =
      typeof params['verifiedWorkspaceId'] === 'string' ? params['verifiedWorkspaceId'] : '';
    const memberId =
      typeof params['memberId'] === 'string' && params['memberId'].length > 0 ? params['memberId'] : '';
    if (!channelId || !memberId) {
      return { ok: false, error: { code: 'INVALID_PARAMS', message: 'channelId and memberId are required' } };
    }
    if (!verifiedWorkspaceId) {
      return { ok: false, error: { code: 'NOT_AUTHORIZED', message: 'verifiedWorkspaceId is required' } };
    }
    // Best-effort by design: `recorded:false` means the ledger did not change
    // (worker not booted yet, or the tuple is not a live membership row — the
    // worker validates before inserting so bogus keys cannot grow its map).
    const recorded = channelWakeWorkerRef?.recordExternalNudge(channelId, verifiedWorkspaceId, memberId) ?? false;
    return { ok: true, recorded };
  });

  // Channels v2 — per-member unread summary (durable-inbox read model).
  // Read-only; the wake worker computes the same numbers in-process, this
  // RPC is the CLI/agent surface.
  pipeServer.onRpc('a2a.channel.unread', async (rawParams) => {
    const stamped = stampCaller(rawParams, { kind: 'none' });
    if (!stamped.ok) return stamped;
    const params = stamped.params;
    const verifiedWorkspaceId =
      typeof params['verifiedWorkspaceId'] === 'string' ? params['verifiedWorkspaceId'] : '';
    if (!verifiedWorkspaceId) {
      return { ok: false, error: { code: 'NOT_AUTHORIZED', message: 'verifiedWorkspaceId is required' } };
    }
    const memberId = typeof params['memberId'] === 'string' && params['memberId'].length > 0 ? params['memberId'] : undefined;
    return { ok: true, entries: channelService.unreadFor(verifiedWorkspaceId, memberId) };
  });

  pipeServer.onRpc('a2a.channel.create', async (rawParams) => {
    const stamped = stampCaller(rawParams, { kind: 'ref', key: 'createdBy' });
    if (!stamped.ok) return stamped;
    const p = stamped.params as unknown as import('./channels/ChannelService').CreateChannelParams;
    if (!p.name || !p.visibility || !p.createdBy) {
      return { ok: false, error: { code: 'INVALID_NAME', message: 'name, visibility, and createdBy are required' } };
    }
    // D5: create is a mutating call whose server-pinned `createdBy` feeds the
    // archive authz gate — require a server-resolved verifiedWorkspaceId and
    // fail closed without one, identical to join/leave/post/archive below.
    if (!p.verifiedWorkspaceId) {
      return {
        ok: false,
        error: {
          code: 'NOT_AUTHORIZED',
          message: 'name, visibility, createdBy, and a server-resolved verifiedWorkspaceId are required',
        },
      };
    }
    return channelService.create(p);
  });

  // NOTE (Channels v2 Step 0): archive is deliberately NOT run through
  // `stampCaller` — archive/kick are HUMANS-ONLY (renderer-local mutate path,
  // which pre-stamps verifiedWorkspaceId). Stamping here would hand every
  // pane agent an honest daemon-pipe route to a destructive humans-only op.
  pipeServer.onRpc('a2a.channel.archive', async (params) => {
    const channelId = typeof params['channelId'] === 'string' ? params['channelId'] : '';
    const archivedBy = typeof params['archivedBy'] === 'string' ? params['archivedBy'] : '';
    const verifiedWorkspaceId =
      typeof params['verifiedWorkspaceId'] === 'string' ? params['verifiedWorkspaceId'] : '';
    if (!channelId || !archivedBy || !verifiedWorkspaceId) {
      return {
        ok: false,
        error: {
          code: 'NOT_AUTHORIZED',
          message: 'channelId, archivedBy, and verifiedWorkspaceId are required',
        },
      };
    }
    return channelService.archive({ channelId, archivedBy, verifiedWorkspaceId });
  });

  // Trash lifecycle (trash / restore / destroy) — HUMANS-ONLY, exactly like
  // archive above: no `stampCaller`, because these ride the renderer-local
  // mutate path which pre-stamps `verifiedWorkspaceId`. Stamping here would
  // hand every pane agent an honest daemon-pipe route to hiding or destroying
  // a channel. `destroy` additionally refuses anything not already in the
  // trash, so even a caller on this path cannot skip the undo window.
  //
  // ACCEPTED RESIDUAL (owner decision) — like archive, these three trust a
  // caller-supplied `verifiedWorkspaceId`, so a client that already speaks the
  // daemon control pipe directly can call them as any workspace. That is the
  // documented same-user trust-root residual (#113 / plans F1) and nothing here
  // widens it: the MCP/agent router does not register these methods, and the
  // renderer path is pipe-unreachable. What DOES change with `destroy` is the
  // GRADE of the residual — archive is reversible, permanent deletion is not.
  // Accepted as-is: closing it needs the same server-resolved identity anchor
  // the whole F1 epic is about, and a partial gate here would only move the
  // hole. Do not add `stampCaller` — that would hand every pane agent an honest
  // route to the same ops.
  for (const [method, run] of [
    ['a2a.channel.trash', (p: { channelId: string; verifiedWorkspaceId: string }) => channelService.trash(p)],
    ['a2a.channel.restore', (p: { channelId: string; verifiedWorkspaceId: string }) => channelService.restore(p)],
    ['a2a.channel.destroy', (p: { channelId: string; verifiedWorkspaceId: string }) => channelService.destroy(p)],
  ] as const) {
    pipeServer.onRpc(method, async (params) => {
      const channelId = typeof params['channelId'] === 'string' ? params['channelId'] : '';
      const verifiedWorkspaceId =
        typeof params['verifiedWorkspaceId'] === 'string' ? params['verifiedWorkspaceId'] : '';
      if (!channelId || !verifiedWorkspaceId) {
        return {
          ok: false,
          error: {
            code: 'NOT_AUTHORIZED',
            message: 'channelId and verifiedWorkspaceId are required',
          },
        };
      }
      return run({ channelId, verifiedWorkspaceId });
    });
  }

  pipeServer.onRpc('a2a.channel.join', async (rawParams) => {
    const stamped = stampCaller(rawParams, { kind: 'ref', key: 'member' });
    if (!stamped.ok) return stamped;
    const p = stamped.params as unknown as import('./channels/ChannelService').JoinChannelParams;
    if (!p.channelId || !p.member || !p.verifiedWorkspaceId) {
      return {
        ok: false,
        error: { code: 'NOT_AUTHORIZED', message: 'channelId, member, and a server-resolved verifiedWorkspaceId are required' },
      };
    }
    return channelService.join(p);
  });

  pipeServer.onRpc('a2a.channel.leave', async (rawParams) => {
    const stamped = stampCaller(rawParams, { kind: 'flat', key: 'workspaceId' });
    if (!stamped.ok) return stamped;
    const p = stamped.params as unknown as import('./channels/ChannelService').LeaveChannelParams;
    if (!p.channelId || !p.workspaceId || !p.memberId || !p.verifiedWorkspaceId) {
      return {
        ok: false,
        error: { code: 'NOT_AUTHORIZED', message: 'channelId, workspaceId, memberId, and a server-resolved verifiedWorkspaceId are required' },
      };
    }
    return channelService.leave(p);
  });

  pipeServer.onRpc('a2a.channel.post', async (rawParams) => {
    const stamped = stampCaller(rawParams, { kind: 'ref', key: 'sender' });
    if (!stamped.ok) return stamped;
    const p = stamped.params as unknown as import('./channels/ChannelService').PostMessageParams;
    if (!p.channelId || !p.sender || typeof p.text !== 'string' || !p.verifiedWorkspaceId) {
      return {
        ok: false,
        error: {
          code: 'NOT_AUTHORIZED',
          message: 'channelId, sender, text, and verifiedWorkspaceId are required',
        },
      };
    }
    return channelService.post(p);
  });

  pipeServer.onRpc('a2a.channel.invite', async (rawParams) => {
    // NOTE: `invitedMember` is a TARGET identity, never backfilled — only the
    // INVITER's verifiedWorkspaceId is stamped here.
    const stamped = stampCaller(rawParams, { kind: 'none' });
    if (!stamped.ok) return stamped;
    const p = stamped.params as unknown as import('./channels/ChannelService').InviteChannelParams;
    if (
      !p.channelId ||
      !p.invitedMember ||
      !p.invitedMember.workspaceId ||
      !p.invitedMember.memberId ||
      !p.verifiedWorkspaceId
    ) {
      return {
        ok: false,
        error: {
          code: 'NOT_AUTHORIZED',
          message: 'channelId, invitedMember{workspaceId,memberId}, and a server-resolved verifiedWorkspaceId are required',
        },
      };
    }
    return channelService.invite(p);
  });

  // a2a.channel.kick — eject another member. HUMANS-ONLY: this handler lives on
  // the DAEMON pipe (both renderer and pipe callers ultimately land here), but the
  // MAIN-process pipe router (a2a.channel.rpc.ts) deliberately does NOT register
  // 'a2a.channel.kick', so no MCP/agent client can reach it — only the renderer-only
  // channels:mutate-local IPC forwards it. See KickChannelParams for the rationale.
  pipeServer.onRpc('a2a.channel.kick', async (params) => {
    // Deliberately NOT stamped (humans-only, same rationale as archive above).
    const p = params as unknown as import('./channels/ChannelService').KickChannelParams;
    if (!p.channelId || !p.targetWorkspaceId || !p.targetMemberId || !p.verifiedWorkspaceId) {
      return {
        ok: false,
        error: {
          code: 'NOT_AUTHORIZED',
          message:
            'channelId, targetWorkspaceId, targetMemberId, and a server-resolved verifiedWorkspaceId are required',
        },
      };
    }
    return channelService.kick(p);
  });

  pipeServer.onRpc('a2a.channel.purgeMembership', async (params) => {
    // R2 system cleanup — same humans-only convention as kick, reachable only
    // via the renderer-only path (`channels:mutate-local`). Not registered on
    // the pipe router. For the same reason as archive/kick, it does not run
    // `stampCaller` (review C2): stamping would hand a pipe agent that only has
    // senderPtyId an honest daemon-pipe path to a humans-only destructive op
    // (bulk removal across all channels). Only a pre-stamped
    // verifiedWorkspaceId (filled by the renderer) is accepted.
    const verifiedWorkspaceId =
      typeof params['verifiedWorkspaceId'] === 'string' ? params['verifiedWorkspaceId'] : '';
    if (!verifiedWorkspaceId) {
      return { ok: false, error: { code: 'NOT_AUTHORIZED', message: 'verifiedWorkspaceId is required' } };
    }
    const workspaceId = typeof params['workspaceId'] === 'string' ? params['workspaceId'] : '';
    if (!workspaceId) {
      return { ok: false, error: { code: 'NOT_AUTHORIZED', message: 'workspaceId is required' } };
    }
    const memberId =
      typeof params['memberId'] === 'string' && params['memberId'].length > 0
        ? params['memberId']
        : undefined;
    const principalId =
      typeof params['principalId'] === 'string' && params['principalId'].length > 0
        ? params['principalId']
        : undefined;
    // B(패널·완료증거 §③ E10): whole-workspace purge(memberId·principalId 모두
    // 부재)는 workspace 제거 teardown 신호다(workspaceSlice). 데몬이 이 사실을 아는
    // 유일 지점이므로, 여기서 그 workspace로 향한 non-terminal A2A 태스크를 정본
    // (로그)에서 force-fail한다 — 렌더러 캐시에서만 죽이면 재시작 시 restoreFromLog가
    // 부활시켜 정본이 실제와 어긋난다. per-member purge(paneSlice)는 teardown이
    // 아니므로 제외. 로그 커밋을 await해 응답 전 내구화(데몬 미가용 아님 — 동일 프로세스).
    // Tasks this purge failed, returned to main so their work links record the
    // failure and its reason like any other transition.
    const failedA2aTasks: Task[] = [];
    if (a2aTaskService && memberId === undefined && principalId === undefined) {
      try {
        const n = await a2aTaskService.failTasksForWorkspaceRemoved(
          workspaceId,
          'Receiver workspace was removed before this task completed.',
          (task) => { failedA2aTasks.push(task); },
        );
        if (n > 0) log('info', `A2A: force-failed ${n} task(s) for removed workspace ${workspaceId}`);
      } catch (err) {
        log('warn', `A2A: failTasksForWorkspaceRemoved(${workspaceId}) failed:`, err);
      }
    }
    const purged = await channelService.purgeMembership({
      workspaceId,
      verifiedWorkspaceId,
      ...(memberId !== undefined ? { memberId } : {}),
      ...(principalId !== undefined ? { principalId } : {}),
    });
    return failedA2aTasks.length > 0 && purged && typeof purged === 'object' ? { ...purged, failedA2aTasks } : purged;
  });

  // a2a.channel.operatorJoin — 오퍼레이터(사람)가 에이전트들이 만든 비공개 채널에
  // 스스로 들어가는 신뢰 경로(operator-join 설계 §2.1). kick/purgeMembership과 동일한
  // HUMANS-ONLY 관례: 파이프 라우터(a2a.channel.rpc.ts)에 등록되지 않고 렌더러 전용
  // channels:mutate-local IPC로만 도달한다. stampCaller를 돌리지 않는다(archive/kick과
  // 동일 근거): 스탬프하면 senderPtyId만 가진 파이프 에이전트에게 humans-only 목적지로
  // 향하는 정직한 데몬-파이프 경로를 열어주게 된다. 렌더러가 미리 채운
  // verifiedWorkspaceId만 수용한다.
  //
  // §2.1.2 직결 잔여(명시 수용, kick 선례와 동일 클래스): 데몬 소켓 직결 호출자(같은
  // OS 유저)는 이 메서드를 임의 verifiedWorkspaceId로 호출해 사람 좌석을 임의 채널에
  // 심을 수 있다. 그러나 이 호출자는 이미 channels.json을 디스크에서 메시지 전문 포함
  // 읽을 수 있으므로(L3 천장, #113) operatorJoin이 새로 주는 읽기 능력은 없다. 새로
  // 생기는 "위조된 사람 입장 신호"는 ChannelService가 남기는 서버-발행 시스템 메시지
  // (§2.1.1)가 사람에게 가시화한다 — 유일하게 가능한 방어 형태다.
  pipeServer.onRpc('a2a.channel.operatorJoin', async (params) => {
    // Deliberately NOT stamped (humans-only, kick/purgeMembership과 동일 근거).
    const channelId = typeof params['channelId'] === 'string' ? params['channelId'] : '';
    const verifiedWorkspaceId =
      typeof params['verifiedWorkspaceId'] === 'string' ? params['verifiedWorkspaceId'] : '';
    if (!channelId || !verifiedWorkspaceId) {
      return {
        ok: false,
        error: {
          code: 'NOT_AUTHORIZED',
          message: 'channelId and a server-resolved verifiedWorkspaceId are required',
        },
      };
    }
    // 좌석 행은 ChannelService.operatorJoin이 상수로만 구성한다 — 여기서 params의
    // 여분 필드(member/includeHistory 등)를 전달하지 않는다(§2.1 파라미터 표면 제거).
    return channelService.operatorJoin({ channelId, verifiedWorkspaceId });
  });

  // a2a.channel.operatorList — 비공개 채널 발견 어포던스(설계 §2.2, 읽기 전용).
  // operatorJoin과 동일한 humans-only 트랜스포트: private 채널은 list()에서 비멤버에게
  // 숨겨지므로 GUI가 "들어갈 수 있는 방"을 보여주려면 이 메서드가 필요하다. 읽기지만
  // 파이프에 노출하면 에이전트가 전 private 채널 이름을 열거할 수 있으므로 외부 파이프
  // (main RpcRouter) 미등록 + 렌더러 전용 경로만. 이 daemon 내부 파이프(DaemonPipeServer)
  // 에는 등록돼 있으나 main process만 접근 가능.
  // §2.2 직결 잔여: 같은 호출자는 이미 디스크에서 동일
  // 정보+메시지 전문을 읽는다 — API가 디스크보다 강하지 않다(명시 수용).
  pipeServer.onRpc('a2a.channel.operatorList', async (params) => {
    const verifiedWorkspaceId =
      typeof params['verifiedWorkspaceId'] === 'string' ? params['verifiedWorkspaceId'] : '';
    if (!verifiedWorkspaceId) {
      return { ok: false, error: { code: 'NOT_AUTHORIZED', message: 'verifiedWorkspaceId is required' } };
    }
    return { ok: true, channels: channelService.operatorList({ verifiedWorkspaceId }) };
  });

  // ── A2A task registry (envelope PR4 §5 D11) ─────────────────────────
  // 데몬 정본 A2A 태스크 서비스. main의 a2a.rpc.ts가 렌더러 delivery와 병행해 이
  // 핸들러로 정본 상태(생성·전이·취소)를 커밋한다(dual-write 브리지 — D1). 정본은
  // 데몬 로그, 렌더러 a2aSlice는 캐시로 강등. a2aTaskService가 null(로그 개방 실패)
  // 이면 렌더러-only로 degrade한다 — A2A는 역사적으로 best-effort 비내구(a2aSlice
  // 30분 GC)라 로그 부재가 파국이 아니다.
  pipeServer.onRpc('a2a.task.create', async (rawParams, ctx) => {
    if (!a2aTaskService) return { ok: false, error: 'a2a.task.create: task log unavailable' };
    // 초기 히스토리(첫 메시지)는 생성 envelope에 실려 내구화된다. 이후 증분
    // 히스토리(reply) 내구화는 §6.F 몫 — 전이·생성·취소가 이 PR의 로그 정본.
    // A caller's `remote` marker never passes, and an rt- id is refused.
    // `holdForBlockers` is taken from main only (a company task it held back).
    const parsed = parsePublicCreateTask(rawParams as Record<string, unknown>, { firstParty: pipeServer.isFirstParty(ctx.clientId) });
    if (!parsed.ok) return parsed;
    return a2aTaskService.createTask(parsed.input);
  });

  pipeServer.onRpc('a2a.task.update', async (rawParams, ctx) => {
    if (!a2aTaskService) return { ok: false, error: 'a2a.task.update: task log unavailable' };
    const p = rawParams as Record<string, unknown>;
    const taskId = typeof p.taskId === 'string' ? p.taskId : '';
    const workspaceId = typeof p.workspaceId === 'string' ? p.workspaceId : '';
    const status = typeof p.status === 'string' ? p.status : '';
    if (!taskId || !workspaceId || !status) {
      return { ok: false, error: 'a2a.task.update: taskId, workspaceId, and status are required' };
    }
    // 'canceled' is allowed here as the RECEIVER's drop (#1598): same authz and
    // state machine as any transition, with a reason (evidence.summary).
    if (!isTaskState(status)) return { ok: false, error: `a2a.task.update: invalid status "${status}"` };
    // Only the app's main process reads the pane tree; take the list from it
    // alone. Anything else leaves it unknown (no relaxation). The same goes
    // for the other fields main sets (trustedLane, callerCompanySeat).
    const firstParty = pipeServer.isFirstParty(ctx.clientId);
    const livePaneIds = firstParty ? normalizeLivePaneIds(p.livePaneIds) : undefined;
    let message: Message | undefined;
    try {
      message = statusMessageFromWire(p.message, randomUUID);
    } catch (err) {
      return { ok: false, error: `a2a.task.update: ${err instanceof Error ? err.message : 'invalid message'}` };
    }
    const moved = await a2aTaskService.transition({
      taskId,
      to: status,
      callerWorkspaceId: workspaceId,
      // S-C2: 페인 신원 주장 여부 — 페인 핀 태스크면 서비스가 soft-defer해 main이
      // 렌더러 페인 게이트(오늘의 판정 지점)로 폴백한다(ptyId→pane 해석은 렌더러 소유).
      callerHasPaneIdentity: typeof p.senderPtyId === 'string' && p.senderPtyId.trim() !== '',
      // Main resolves the caller's pane from its pane tree; with it the service
      // runs the pane gate here instead of deferring (a deferral never reached
      // the durable log, so the task stayed `submitted` here). A claimed pane
      // can only narrow the workspace-level authz, never widen it.
      ...(typeof p.callerPaneId === 'string' && p.callerPaneId ? { callerAddr: { paneId: p.callerPaneId } } : {}),
      ...(p.requirePaneIdentity === true ? { requirePaneIdentity: true } : {}),
      ...(firstParty && p.trustedLane === true ? { trustedLane: true } : {}),
      // Main's read of the caller's pane (same read as callerPaneId): its seat
      // in its workspace's company, which decides who marks a company task done.
      ...(firstParty && parseCompanySeat(p.callerCompanySeat) ? { callerCompanySeat: parseCompanySeat(p.callerCompanySeat) } : {}),
      // #1598: main's read of the caller workspace's panes (same read as
      // callerPaneId); lets a verified pane adopt a task whose pane is gone.
      ...(livePaneIds ? { livePaneIds } : {}),
      // evidence는 서비스가 normalizeCompletionEvidenceWire로 재검증(sanitize)한 뒤
      // 완료증거 게이트(PR-B)로 판정한다 — completed/failed는 구조화 증거 강제(거부는
      // completion_evidence_* 사유코드로 호출자에 포워딩).
      ...(p.evidence !== undefined ? { evidence: p.evidence } : {}),
      ...(message ? { message } : {}),
      ...(typeof p.idempotencyKey === 'string' ? { idempotencyKey: p.idempotencyKey } : {}),
    });
    // A cross-host task: the peer hears this state in the same call (ledger first, then outbox).
    if (moved.ok && isRemoteTaskId(taskId)) await a2aDeliveryRef?.syncTask(taskId);
    return moved;
  });

  pipeServer.onRpc('a2a.task.cancel', async (rawParams, ctx) => {
    if (!a2aTaskService) return { ok: false, error: 'a2a.task.cancel: task log unavailable' };
    const p = rawParams as Record<string, unknown>;
    const taskId = typeof p.taskId === 'string' ? p.taskId : '';
    const workspaceId = typeof p.workspaceId === 'string' ? p.workspaceId : '';
    if (!taskId || !workspaceId) return { ok: false, error: 'a2a.task.cancel: taskId and workspaceId are required' };
    // As the task supervisor: main's verified pane and grant stamp (supervisorTaskRpc.ts).
    if (isSupervisorCall(p)) {
      return supervisorCancel(p, {
        service: a2aTaskService,
        firstParty: pipeServer.isFirstParty(ctx.clientId),
        sendToCaller: (event) => { pipeServer.sendTo(ctx.clientId, event); },
      });
    }
    const canceled = await a2aTaskService.cancelTask({
      taskId,
      callerWorkspaceId: workspaceId,
      ...(typeof p.callerPaneId === 'string' && p.callerPaneId ? { callerPaneId: p.callerPaneId } : {}),
      // Main sets this, as on a2a.task.update.
      ...(pipeServer.isFirstParty(ctx.clientId) && p.trustedLane === true ? { trustedLane: true } : {}),
      ...(typeof p.idempotencyKey === 'string' ? { idempotencyKey: p.idempotencyKey } : {}),
      // A bulk cancel's dry run (#3068): the same checks, nothing written.
      ...(p.dryRun === true ? { dryRun: true } : {}),
    });
    if (canceled.ok && canceled.dryRun !== true && isRemoteTaskId(taskId)) await a2aDeliveryRef?.syncTask(taskId);
    return canceled;
  });

  pipeServer.onRpc('a2a.task.reopen', async (rawParams, ctx) => {
    if (!a2aTaskService) return { ok: false, error: 'a2a.task.reopen: task log unavailable' };
    const p = rawParams as Record<string, unknown>;
    const taskId = typeof p.taskId === 'string' ? p.taskId : '';
    const workspaceId = typeof p.workspaceId === 'string' ? p.workspaceId : '';
    if (!taskId || !workspaceId) return { ok: false, error: 'a2a.task.reopen: taskId and workspaceId are required' };
    return a2aTaskService.reopenTask({
      taskId,
      callerWorkspaceId: workspaceId,
      ...(typeof p.callerPaneId === 'string' && p.callerPaneId ? { callerPaneId: p.callerPaneId } : {}),
      // Main sets this once a working slot is taken for the seat.
      ...(pipeServer.isFirstParty(ctx.clientId) && p.handBack === true ? { handBack: true } : {}),
    });
  });

  pipeServer.onRpc('a2a.task.query', async (rawParams, ctx) => {
    if (!a2aTaskService) return { ok: false, error: 'a2a.task.query: task log unavailable' };
    const p = rawParams as Record<string, unknown>;
    const workspaceId = typeof p.workspaceId === 'string' ? p.workspaceId : '';
    if (!workspaceId) return { ok: false, error: 'a2a.task.query: workspaceId is required' };
    if (isSupervisorCall(p)) return supervisorQuery(p, { service: a2aTaskService, firstParty: pipeServer.isFirstParty(ctx.clientId) });
    // Main's read of the caller's pane, or its own lane (as on a2a.task.update).
    // A company task not yet given to its seat (waiting on a blocker, or
    // released and not started to it) is left out for its receiving side;
    // without a pane the caller counts as that side.
    const firstParty = pipeServer.isFirstParty(ctx.clientId);
    const caller = {
      ...(firstParty && typeof p.callerPaneId === 'string' && p.callerPaneId ? { paneId: p.callerPaneId } : {}),
      ...(firstParty && p.trustedLane === true ? { trusted: true } : {}),
    };
    const tasks = a2aTaskService.queryTasks(workspaceId, {
      ...(typeof p.status === 'string' && isTaskState(p.status) ? { status: p.status } : {}),
      ...(p.role === 'user' || p.role === 'agent' ? { role: p.role } : {}),
      ...(typeof p.updatedSince === 'string' && p.updatedSince ? { updatedSince: p.updatedSince } : {}),
    }, caller);
    // The ids left out, so main drops its renderer's copies of them too.
    const withheld = a2aTaskService.withheldTaskIds(workspaceId, caller);
    // view: 'page' → summaries, or the one named task in full: a list reply
    // must stay far below the 1 MiB control-line cap of DaemonClient.
    // A task this PC sent: with the newest status its worker there sent (never a reply, never a state).
    const remote = a2aDeliveryRef;
    const shown = remote ? tasks.map((t) => (isRemoteTaskId(t.id) ? remote.withRemoteStatus(t) : t)) : tasks;
    // A task named by id that ended and was collected since: said so, with when it ended, rather than a bare "not found".
    const named = typeof p.taskId === 'string' && p.taskId ? p.taskId : '';
    const collectedAt = named && !shown.some((t) => t.id === named) ? a2aTaskService.evictedAt(named, workspaceId) : undefined;
    return {
      ok: true,
      workspaceId,
      tasks: applyTaskQueryView(shown, p),
      ...(withheld.length > 0 ? { withheld } : {}),
      ...(collectedAt ? { collected: { taskId: named, at: collectedAt } } : {}),
    };
  });

  // Company mode: tasks held on their blockers (main's delivery RPCs).
  registerCompanyHoldRpc(pipeServer, a2aTaskService);

  // Deliveries main held for a busy pane, kept here so an app restart does
  // not lose them (shared/heldDelivery.ts). The stamp is the pane's live
  // agent process: its pid and start, as read when it was launched.
  {
    const liveSession = (ptyId: string): { incarnationId: string | null } | undefined => {
      const s = sessionManager.getSession(ptyId);
      return s && (s.meta.state === 'attached' || s.meta.state === 'detached') ? { incarnationId: s.meta.incarnationId ?? null } : undefined;
    };
    const currentStamp = (ptyId: string): HeldAgentStamp | undefined => {
      const pid = agentProcessTracker.pidFor(ptyId);
      const stamp = heldAgentStamps.get(ptyId);
      return pid !== undefined && agentProcessTracker.identityFor(ptyId)?.alive && stamp?.pid === pid ? stamp : undefined;
    };
    let heldStore: HeldDeliveryStore | null = null;
    try {
      heldStore = new HeldDeliveryStore({
        dir: path.join(wmuxDir, 'a2a'),
        runId: heldDeliveryRunId,
        taskState: (taskId) => {
          if (!a2aTaskService) return null;
          const task = a2aTaskService.getTask(taskId);
          if (!task) return 'missing';
          return (TERMINAL_STATES as readonly string[]).includes(task.status.state) ? 'ended' : 'open';
        },
        taskSides: (taskId) => {
          const meta = a2aTaskService?.getTask(taskId)?.metadata;
          if (!meta) return undefined;
          const fromPaneId = meta.from?.paneId;
          const fromSurfaceId = meta.from?.surfaceId;
          const toName = meta.to?.displayName;
          return {
            ...(typeof fromPaneId === 'string' && fromPaneId.length > 0 && fromPaneId.length <= 256 ? { fromPaneId } : {}),
            ...(typeof fromSurfaceId === 'string' && fromSurfaceId.length > 0 && fromSurfaceId.length <= 256 ? { fromSurfaceId } : {}),
            ...(typeof toName === 'string' && toName.length > 0 ? { toName: toName.slice(0, HELD_NAME_MAX) } : {}),
          };
        },
        taskPins: (taskId): HeldTaskPins | undefined => {
          const meta = a2aTaskService?.getTask(taskId)?.metadata;
          if (!meta) return undefined;
          const sides = [meta.to, meta.from];
          // A side pinned to its workspace only takes any of its panes: no pin then.
          if (sides.some((side) => !side?.paneId && !side?.ptyId)) return undefined;
          return {
            paneIds: sides.map((side) => side?.paneId).filter((v): v is string => typeof v === 'string' && v.length > 0),
            ptyIds: sides.map((side) => side?.ptyId).filter((v): v is string => typeof v === 'string' && v.length > 0),
          };
        },
        session: liveSession,
        currentStamp,
        sessionStart: (ptyId) => heldSessionStarts.get(ptyId),
        agentStamp: (ptyId) => {
          const known = currentStamp(ptyId);
          if (known) return known;
          const pid = agentProcessTracker.pidFor(ptyId);
          if (pid === undefined || !agentProcessTracker.identityFor(ptyId)?.alive) return undefined;
          // The start read at the agent's launch: its command-line read, or the
          // launch-time read of an agent whose line names no conversation.
          const fact = [agentLaunchFacts.get(ptyId), agentProcessStart.get(ptyId)].find((f) => f?.pid === pid && typeof f.startedAt === 'number');
          if (!fact || fact.startedAt === undefined) return undefined;
          const stamp = { pid, startedAt: fact.startedAt };
          heldAgentStamps.set(ptyId, stamp);
          return stamp;
        },
        log: (level, msg) => log(level, msg),
      });
      const store = heldStore;
      store.sweep();
      setInterval(() => { store.sweep(); }, 5 * 60 * 1000).unref();
    } catch (err) {
      log('warn', 'held deliveries: store unavailable:', err);
    }
    registerHeldDeliveryRpc(pipeServer, heldStore);
  }
  // The task supervisor grant: set by main only, held in memory only.
  registerSupervisorGrantRpc(pipeServer, a2aSupervisorGrant, (message) => log('warn', `[a2a] ${message}`));

  // ── WorkTask 미션 채널 (J0 §3) ──────────────────────────────────────
  // start/close/list. 신원은 a2a.channel.* 변이와 동일 규율(stampCaller로
  // senderPtyId→verifiedWorkspaceId 서버 해석, 해석 불가 fail-closed). owner는
  // 서비스가 born-owned로 강제 투입(§5.1) — wire는 title·invite·memberId만.
  // 로그 미가용(workTaskService=null)이면 명시 에러(fail-closed, §1 D).

  pipeServer.onRpc('task.mission.start', async (rawParams) => {
    if (!workTaskService) {
      return { ok: false, error: { code: 'NOT_AVAILABLE', message: 'task.mission.start: mission log unavailable' } };
    }
    const stamped = stampCaller(rawParams, { kind: 'none' });
    if (!stamped.ok) return stamped;
    const p = stamped.params;
    const verifiedWorkspaceId =
      typeof p['verifiedWorkspaceId'] === 'string' ? p['verifiedWorkspaceId'] : '';
    if (!verifiedWorkspaceId) {
      return {
        ok: false,
        error: { code: 'NOT_AUTHORIZED', message: 'task.mission.start: a server-resolved verifiedWorkspaceId is required' },
      };
    }
    const title = typeof p['title'] === 'string' ? p['title'] : '';
    if (!title) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'task.mission.start: title is required' } };
    }
    // memberId: 채널 생성자 멤버 좌표. 미제공이면 verifiedWorkspaceId를 폴백으로 삼는다
    // (a2a.channel.create의 createdBy.memberId와 동일 시멘틱 — pipe 클라이언트는 자신의
    // memberId를 알 수도, 모를 수도 있다).
    const memberId =
      typeof p['memberId'] === 'string' && p['memberId'].length > 0 ? p['memberId'] : verifiedWorkspaceId;
    // invite: 선택 초대 목록(채널 초기 멤버). 형태 방어적 파싱.
    const invite = Array.isArray(p['invite'])
      ? (p['invite'] as unknown[])
          .map((m) => (m && typeof m === 'object' ? (m as Record<string, unknown>) : null))
          .filter((m): m is Record<string, unknown> => m !== null)
          .filter((m) => typeof m['workspaceId'] === 'string' && typeof m['memberId'] === 'string')
          .map((m) => ({ workspaceId: m['workspaceId'] as string, memberId: m['memberId'] as string }))
      : undefined;
    return workTaskService.startMission({
      title,
      verifiedWorkspaceId,
      memberId,
      ...(invite && invite.length > 0 ? { invite } : {}),
      ...(typeof p['idempotencyKey'] === 'string' ? { idempotencyKey: p['idempotencyKey'] } : {}),
    });
  });

  pipeServer.onRpc('task.mission.close', async (rawParams) => {
    if (!workTaskService) {
      return { ok: false, error: { code: 'NOT_AVAILABLE', message: 'task.mission.close: mission log unavailable' } };
    }
    const stamped = stampCaller(rawParams, { kind: 'none' });
    if (!stamped.ok) return stamped;
    const p = stamped.params;
    const verifiedWorkspaceId =
      typeof p['verifiedWorkspaceId'] === 'string' ? p['verifiedWorkspaceId'] : '';
    if (!verifiedWorkspaceId) {
      return {
        ok: false,
        error: { code: 'NOT_AUTHORIZED', message: 'task.mission.close: a server-resolved verifiedWorkspaceId is required' },
      };
    }
    const taskId = typeof p['taskId'] === 'string' ? p['taskId'] : '';
    if (!taskId) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'task.mission.close: taskId is required' } };
    }
    return workTaskService.closeMission({
      taskId,
      verifiedWorkspaceId,
      ...(typeof p['idempotencyKey'] === 'string' ? { idempotencyKey: p['idempotencyKey'] } : {}),
      // Non-destructive detach close (frees the child from its parent). This RPC
      // path never touches worktree/branch/PTY in the first place, so detach only
      // adds evidence to the close record.
      ...(p['detach'] === true ? { detach: true } : {}),
    });
  });

  pipeServer.onRpc('task.mission.list', async (rawParams) => {
    if (!workTaskService) {
      return { ok: false, error: { code: 'NOT_AVAILABLE', message: 'task.mission.list: mission log unavailable' } };
    }
    // Batched form (#2372): many owners in one call, checked before the
    // caller stamp so a pane caller cannot batch (missionListBatch.ts).
    if (rawParams['verifiedWorkspaceIds'] !== undefined) {
      const service = workTaskService;
      return listMissionsBatch(rawParams, (owner) => service.listMissions(owner));
    }
    const stamped = stampCaller(rawParams, { kind: 'none' });
    if (!stamped.ok) return stamped;
    const p = stamped.params;
    const verifiedWorkspaceId =
      typeof p['verifiedWorkspaceId'] === 'string' ? p['verifiedWorkspaceId'] : '';
    if (!verifiedWorkspaceId) {
      return {
        ok: false,
        error: { code: 'NOT_AUTHORIZED', message: 'task.mission.list: a server-resolved verifiedWorkspaceId is required' },
      };
    }
    return { ok: true, verifiedWorkspaceId, tasks: workTaskService.listMissions(verifiedWorkspaceId) };
  });

  // task.mission.update(J1 §5): 물질화 필드 단조 커밋. 신원 규율은 start/close와
  // 동형(stampCaller로 senderPtyId→verifiedWorkspaceId, fail-closed). wire
  // 화이트리스트: {taskId, branch?, worktreePath?, paneGroupId?, prUrl?} —
  // prUrl(J3 §2)은 비단조·closed 단독 갱신 허용·형식 검증(WORKTASK_PR_URL_RE).
  pipeServer.onRpc('task.mission.update', async (rawParams) => {
    if (!workTaskService) {
      return { ok: false, error: { code: 'NOT_AVAILABLE', message: 'task.mission.update: mission log unavailable' } };
    }
    const stamped = stampCaller(rawParams, { kind: 'none' });
    if (!stamped.ok) return stamped;
    const p = stamped.params;
    const verifiedWorkspaceId =
      typeof p['verifiedWorkspaceId'] === 'string' ? p['verifiedWorkspaceId'] : '';
    if (!verifiedWorkspaceId) {
      return {
        ok: false,
        error: { code: 'NOT_AUTHORIZED', message: 'task.mission.update: a server-resolved verifiedWorkspaceId is required' },
      };
    }
    const taskId = typeof p['taskId'] === 'string' ? p['taskId'] : '';
    if (!taskId) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'task.mission.update: taskId is required' } };
    }
    return workTaskService.updateMission({
      taskId,
      verifiedWorkspaceId,
      ...(typeof p['branch'] === 'string' ? { branch: p['branch'] } : {}),
      ...(typeof p['worktreePath'] === 'string' ? { worktreePath: p['worktreePath'] } : {}),
      ...(typeof p['paneGroupId'] === 'string' ? { paneGroupId: p['paneGroupId'] } : {}),
      ...(typeof p['prUrl'] === 'string' ? { prUrl: p['prUrl'] } : {}),
      ...(typeof p['prUrlGithubHost'] === 'string' ? { prUrlGithubHost: p['prUrlGithubHost'] } : {}),
      // worktree:false fan-out folder (additive; write-once like the J1 fields).
      ...(typeof p['outputDir'] === 'string' ? { outputDir: p['outputDir'] } : {}),
    });
  });

  // ── Principal registry (R2) ─────────────────────────────────────────
  // The three writes are renderer-only system actions: reachable only via
  // main's `channels:mutate-local` (renderer-only IPC), and deliberately not
  // registered on the pipe router (a2a.channel.rpc.ts) — same humans-only
  // convention as kick (#113: same-machine agent identity is forgeable, so we
  // do not open a path for agents to register/delete arbitrary principals).
  // verifiedWorkspaceId is always stamped by mutateLocal, so we only check the
  // "no anonymous mutation" posture.

  pipeServer.onRpc('a2a.principal.upsert', async (rawParams) => {
    const params = rawParams as Record<string, unknown>;
    const verifiedWorkspaceId =
      typeof params['verifiedWorkspaceId'] === 'string' ? params['verifiedWorkspaceId'] : '';
    if (!verifiedWorkspaceId) {
      return { ok: false, error: { code: 'NOT_AUTHORIZED', message: 'verifiedWorkspaceId is required' } };
    }
    const record = params['record'];
    if (!isPrincipalUpsertInput(record)) {
      return { ok: false, error: { code: 'INVALID_PARAMS', message: 'Malformed principal record' } };
    }
    // Review I7 — ptyId cross-check: an upsert is not display, it changes the
    // wake worker's PTY-write target. Using the daemon's own session records
    // (WMUX_WORKSPACE_ID stamped by main on spawn — the same anchor
    // stampChannelCaller uses), verify that record.ptyId really is a session of
    // record.workspaceId. A mismatch / unresolved (dead session, env not bound)
    // is rejected — and even on registration failure the wake worker degrades
    // safely to the existing heuristic.
    if (record.kind === 'pane-agent' && typeof record.ptyId === 'string' && record.ptyId.length > 0) {
      const sessionWs = resolveSessionWorkspace(record.ptyId);
      if (!sessionWs || sessionWs !== record.workspaceId) {
        return {
          ok: false,
          error: {
            code: 'NOT_AUTHORIZED',
            message: `principal ptyId does not resolve to workspace ${String(record.workspaceId)}`,
          },
        };
      }
    }
    return { ok: true, principal: principalService.upsert(record) };
  });

  pipeServer.onRpc('a2a.principal.remove', async (rawParams) => {
    const params = rawParams as Record<string, unknown>;
    const verifiedWorkspaceId =
      typeof params['verifiedWorkspaceId'] === 'string' ? params['verifiedWorkspaceId'] : '';
    if (!verifiedWorkspaceId) {
      return { ok: false, error: { code: 'NOT_AUTHORIZED', message: 'verifiedWorkspaceId is required' } };
    }
    const principalId = typeof params['principalId'] === 'string' ? params['principalId'] : '';
    if (!principalId) {
      return { ok: false, error: { code: 'INVALID_PARAMS', message: 'principalId is required' } };
    }
    return { ok: true, removed: principalService.remove(principalId) };
  });

  pipeServer.onRpc('a2a.principal.markStaleWorkspace', async (rawParams) => {
    const params = rawParams as Record<string, unknown>;
    const verifiedWorkspaceId =
      typeof params['verifiedWorkspaceId'] === 'string' ? params['verifiedWorkspaceId'] : '';
    if (!verifiedWorkspaceId) {
      return { ok: false, error: { code: 'NOT_AUTHORIZED', message: 'verifiedWorkspaceId is required' } };
    }
    const workspaceId = typeof params['workspaceId'] === 'string' ? params['workspaceId'] : '';
    if (!workspaceId) {
      return { ok: false, error: { code: 'INVALID_PARAMS', message: 'workspaceId is required' } };
    }
    return { ok: true, changed: principalService.markStaleByWorkspace(workspaceId) };
  });

  // daemon.shutdown — gracefully terminate the daemon process. A2 makes
  // this RPC awaitable: the handler runs the full shutdown body (dumps,
  // state save, dispose) before returning, then defers the pipe stop and
  // process.exit to setImmediate so the RPC ack actually flushes back to
  // the caller. Callers (e.g., main before-quit / WM_ENDSESSION) can
  // await this with a per-call timeoutMs override (DaemonClient.rpc opt).
  let ending: Promise<{ status: 'ok'; stateSaved: boolean }> | null = null;
  // macOS, Linux: this process goes on as that daemon instead of ending.
  let next: NextDaemon | undefined;
  let leftPanes = false;
  /** Windows: the reaper that waits with them stops them at once. */
  const endHeldPanes = (): void => {
    if (process.platform !== 'win32') return;
    try { fs.writeFileSync(`${HANDOVER_FILE}.end`, ''); } catch { /* they end once nobody took them */ }
  };
  // A second request joins the first: answered on its own, it would end the process before the first had saved.
  const shutdownForRpc = (signal: string, letGo?: () => void): Promise<{ status: 'ok'; stateSaved: boolean }> => (ending ??= endForRpc(signal, letGo));
  const endForRpc = async (signal: string, letGo?: () => void): Promise<{ status: 'ok'; stateSaved: boolean }> => {
    const { stateSaved } = await shutdown(
      signal,
      sessionManager,
      pipeServer,
      stateWriter,
      channelStateWriter,
      principalStateWriter,
      sessionPipes,
      processMonitor,
      watchdog,
      { skipPipeStop: true, skipExit: true, letGo, keepLock: next !== undefined, late: () => {
        // The panes were left already, so the next daemon has them; at worst it reads the last snapshot of their text.
        if (!next) return;
        stateWriter.saveImmediate({ version: 1, sessions: sessionsToSave(sessionManager), bootId: cachedBootId ?? getBootIdSync() });
        keepLockForNext();
        becomeNextDaemon(next);
      } },
    );
    if (next) await paneTreePausesRef?.savedForNext(PAUSES_SAVE_LIMIT_MS);
    // ack flushes after this return; then the pipe + process tear down.
    //
    // Orphan-daemon fix: `pipeServer.stop()` awaits `server.close(cb)`, and
    // Node only fires that callback once EVERY tracked connection has closed.
    // If one client socket won't close (the very socket we just acked on, a
    // half-open session pipe, or a lingering Windows named-pipe handle), the
    // callback never fires, the returned promise never settles, and the
    // `.finally(() => process.exit(0))` never runs — leaving the daemon alive
    // forever after it already acked shutdown. That was the zombie `wmux.exe`
    // daemon users saw survive every Quit. Guard with a force-exit timer that
    // is deliberately NOT unref()'d, so it keeps the event loop alive until it
    // fires and guarantees the process dies even when stop() hangs.
    const end = (): void => {
      if (next) becomeNextDaemon(next);
      releaseLock();
      process.exit(0);
    };
    setImmediate(() => {
      const forceExit = setTimeout(() => {
        log('warn', 'daemon.shutdown: pipeServer.stop() did not finalize in 1s — forcing process.exit(0)');
        end();
      }, 1000);
      // Delay stop()+exit by a tick so the `{status:'ok'}` ack flushes to the
      // caller's socket FIRST. pipeServer.stop() destroys every connected
      // socket; running it in the same macrotask as the queued ack write drops
      // the ack before it leaves the kernel buffer, and the caller (main's
      // full-shutdown race) then waits out its ENTIRE RPC timeout (~8-10s
      // observed) before the pid-kill backstop fires — a sluggish, ugly "Shut
      // down completely". 50 ms is ample for a local named-pipe / UDS flush;
      // the 1 s forceExit above still bounds a genuinely hung stop().
      setTimeout(() => {
        void pipeServer.stop().catch(() => { /* best effort */ }).finally(() => {
          clearTimeout(forceExit);
          // Issue #545 — last line before control leaves us. See logExitHandoff.
          logExitHandoff(signal);
          end();
        });
      }, 50);
    });
    // `stateSaved` is additive (B′ auto-replace): false tells the caller the
    // suspended records did not land and recovery will be snapshot-grade.
    return { status: 'ok', stateSaved };
  };
  pipeServer.onRpc('daemon.shutdown', () => {
    log('info', 'Shutdown requested via RPC');
    // Of a handover on its way too: the panes stop with this process.
    next = undefined;
    if (leftPanes) endHeldPanes();
    return shutdownForRpc('rpc.shutdown');
  });

  /** Why the panes cannot leave this daemon now, or null. What it names lives in this process and would end with it. */
  const handoverBlocker = (): string | null => {
    if (shuttingDown) return 'the daemon is stopping';
    for (const { meta } of sessionManager.listManagedSessions()) {
      if (meta.state !== 'attached' && meta.state !== 'detached') continue;
      if (automationEngine?.ownsPane(meta.id) || isHeadlessPane(meta.id)) return 'an automation is running';
      if (codexPaneRelays.liveSelection(meta.id, sessionManager.getSession(meta.id)).live) return 'a Codex pane is connected through the daemon';
    }
    for (const id of chatV2Host?.activePaneIds() ?? []) {
      const status = chatV2Host?.statusForPane(id);
      if (status === 'starting' || status === 'running' || status === 'needs-input') return 'a chat is working';
    }
    return null;
  };
  // daemon.handOver — daemon.shutdown for a restart that keeps the panes: they
  // go to the daemon the caller starts next (paneHandover.ts). `refused`: this
  // daemon goes on as it was, and nothing was lost. `again`: only for now.
  const handOver = async (params: Record<string, unknown>) => {
    const asked = process.platform === 'win32' ? undefined : parseNextDaemon(params['next']);
    const unable = asked === undefined ? null : cannotBecome(asked);
    if (unable !== null) return { status: 'refused', reason: unable };
    const live = () => sessionManager.listManagedSessions()
      .filter(({ meta }) => meta.state === 'attached' || meta.state === 'detached')
      .map(({ meta, ptyProcess }) => ({ id: meta.id, pid: meta.pid, handover: (ptyProcess as TerminalPty).handover }));
    // One that runs (tallLook.ts) is over in some two seconds at most.
    while (sessionManager.listManagedSessions().some((m) => m.tallLook)) await new Promise((resolve) => { setTimeout(resolve, 20); });
    let reason = handoverBlocker();
    let again: true | undefined;
    if (!reason) {
      let native;
      try { native = loadNativeTerminalCore('pane-handover-v1'); } catch { reason = 'this build cannot move panes'; }
      if (native) {
        // The blocker is asked again after the wait: a chat may have begun a turn meanwhile.
        const left = await leavePanes({ panes: live, native: paneHolding(native), file: HANDOVER_FILE, blocker: handoverBlocker });
        if (left.ok) {
          log('info', `[handover] left ${left.panes} pane(s) for the next daemon`);
          next = asked ?? undefined;
          leftPanes = true;
          const ended = await shutdownForRpc('rpc.handOver', left.letGo);
          return { ...ended, panes: left.panes, ...(next ? { samePid: true } : {}) };
        }
        reason = left.reason;
        again = left.again;
      }
    }
    log('info', `[handover] refused: ${reason}`);
    return { status: 'refused', reason, ...(again ? { again } : {}) };
  };
  // One move at a time: whoever asks during one gets its answer. A second would
  // stop and start the same panes' output across the first.
  let moving: ReturnType<typeof handOver> | null = null;
  pipeServer.onRpc('daemon.handOver', (params) => {
    // No look at a tall dialog begins from here on, unless the panes stay.
    panesLeaving = true;
    return (moving ??= handOver(params).finally(() => { moving = null; panesLeaving = false; }));
  });
}

let ableToHandOver: boolean | undefined;
/** Whether daemon.handOver can work here at all. What the panes do now is a question for the call itself. */
function handsOverPanes(): boolean {
  if (ableToHandOver === undefined) {
    try { loadNativeTerminalCore('pane-handover-v1'); ableToHandOver = true; } catch { ableToHandOver = false; }
  }
  return ableToHandOver;
}

// === Event wiring ===

function wireEvents(
  sessionManager: DaemonSessionManager,
  pipeServer: DaemonPipeServer,
  stateWriter: StateWriter,
  sessionPipes: Map<string, SessionPipe>,
  processMonitor: ProcessMonitor,
  agentProcessTracker: AgentProcessTracker,
  sessionDataListeners: Map<string, { bridge: import('./DaemonPTYBridge').DaemonPTYBridge; listener: (data: Buffer) => void }>,
): void {
  // Awaiting-state screen verifier: releases a Claude-family pane stuck at
  // awaiting_input once its dialog is gone from the screen (two dialog-free
  // reads in a row). Renders only for awaiting panes, one at a time per pane,
  // on the shared snapshot queue. See AwaitingScreenVerifier.ts.
  const paneAgentSlug = (id: string): string | undefined => {
    const managed = sessionManager.getSession(id);
    const screenAgent = managed?.bridge.getLastAgent() ?? null;
    return (screenAgent ? agentDisplayToSlug(screenAgent) : undefined) ?? managed?.meta.lastDetectedAgent;
  };
  const installApprovalReader = (id: string): void => {
    const managed = sessionManager.getSession(id);
    if (!managed) return;
    managed.bridge.setApprovalScreenReader(async (ptyId) => {
      if (ptyId !== id || sessionManager.getSession(id) !== managed) return null;
      const cols = managed.ptyProcess.cols;
      const rows = managed.ptyProcess.rows;
      const frame = await renderPaneScreen(() => sessionManager.getSession(id), generateTextSnapshot, { reuse: true });
      if (!frame) return null;
      const isCurrent = (): boolean => sessionManager.getSession(id) === managed
        && !managed.bridge.isMuted && managed.ringBuffer.totalBytesWritten === frame.mark
        && managed.ptyProcess.cols === cols && managed.ptyProcess.rows === rows;
      return isCurrent() ? { rows: frame.rows, isCurrent } : null;
    });
  };
  for (const session of sessionManager.listSessions()) installApprovalReader(session.id);
  sessionManager.on('session:created', (payload: { session: { id: string } }) => installApprovalReader(payload.session.id));
  const awaitingVerifier = new AwaitingScreenVerifier({
    isAwaiting: (id) => sessionManager.getSession(id)?.bridge.isAwaitingHuman() === true,
    eligible: (id) => isClaudeFamilyAgent(paneAgentSlug(id)),
    outputMark: (id) => sessionManager.getSession(id)?.ringBuffer.totalBytesWritten ?? null,
    render: (id) => renderPaneScreen(() => sessionManager.getSession(id), generateTextSnapshot, { reuse: true }),
    clear: (id) => { sessionManager.getSession(id)?.bridge.clearAwaiting('screen-cleared'); },
    holdsPrompt: (id) => approvalRegistry?.list().pending
      // An agent-held (native) decision is not a dialog on this screen.
      .some((request) => request.sessionId === id && request.kind === 'terminal_prompt' && !isNativeDecision(request)) === true,
    // #1901 — an AskUserQuestion still in flight, consulted on a narrow grid only.
    holdsQuestion: (id) => {
      const managed = sessionManager.getSession(id);
      return !!managed && questionInFlight({
        sessionId: id,
        pending: approvalRegistry?.list().pending ?? [],
        agentAlive: agentProcessTracker.identityFor(id)?.alive,
        commandRunning: managed.promptLog.commandRunningIfKnown(),
      });
    },
    log: (level, message) => log(level, message),
  });
  // A question record that ends (answered, expired, superseded) or an agent
  // that exits changes the verdict without drawing anything: judge again now.
  approvalRegistry?.onEvent((event) => {
    if (event.type !== 'create' && event.type !== 'press' && event.request.kind === 'awaiting_input') {
      awaitingVerifier.trigger(event.request.sessionId, 'signal');
    }
  });
  reverifyAwaiting = (sessionId) => awaitingVerifier.trigger(sessionId, 'signal');
  // One render on the shared snapshot queue (two on a miss), only for a
  // PermissionRequest on a pane that has never sent the permission_prompt
  // Notification, PERMISSION_NOTIFY_GRACE_MS after the first one. The
  // same two predicates the verifier releases a pane on: the dialog owns the
  // bottom of the screen, or its cursor row sits there with no agent output
  // after it. A grid narrower than the dialog's footer wraps it beyond what
  // either test can see (#1901), so it is not judged.
  dialogOnScreen = async (sessionId) => {
    const frame = await renderPaneScreen(() => sessionManager.getSession(sessionId), generateTextSnapshot, { reuse: true });
    if (!frame || frame.rows.every((row) => row.trim().length === 0)) return null;
    if (typeof frame.cols === 'number' && frame.cols < AWAITING_NARROW_DIALOG_COLS) return null;
    return screenShowsActiveDialog(frame.rows) || screenShowsPermissionDialog(frame.rows);
  };
  // A tentative PermissionRequest that raised no alert still holds the
  // terminal_prompt record minted when it landed, and the awaiting verifier
  // never looks at a pane that was not marked awaiting. Retired like a
  // screen-cleared answer, once two reads a moment apart show no dialog (one
  // read is one sample). A dialog still up (someone typing at it, which
  // defers Claude's Notification) is looked at again every few seconds,
  // since its answer may come with no hook and no awaiting state to report
  // it; less often after a while, for a subagent's dialog that outlives the
  // lead's turn can wait for hours.
  // A newer PermissionRequest owns whatever record is pending (its dialog may
  // not be drawn yet): the sweep expires nothing until that request's own
  // lapse rebases it, or, since one that got its Notification never lapses,
  // until it is some looks old. Records are not tracked by id, since the registry
  // replaces the same dialog's record with a new one as it re-reads it; a card
  // follows the dialog when another one took its place.
  const LAPSE_SWEEP_GAP_MS = 3_000;
  const LAPSE_SWEEP_LOOKS = 40;
  const LAPSE_SWEEP_SLOW_GAP_MS = 15_000;
  const LAPSE_SWEEP_NEWER_LOOKS = 10;
  const sweepDelay = (ms: number): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); });
  // One sweep per pane at a time. A later lapse while it runs rebases it onto
  // that request.
  const lapseSweeps = new Map<string, { rebase: boolean }>();
  tentativeDialogLapsed = (sessionId) => {
    const registry = approvalRegistry;
    if (!registry) return;
    const running = lapseSweeps.get(sessionId);
    if (running) {
      running.rebase = true;
      return;
    }
    const hasCard = (): boolean => registry.list().pending
      .some((r) => r.sessionId === sessionId && r.kind === 'terminal_prompt');
    const hasPrompt = (): boolean => registry.subagentAsks(sessionId) || hasCard();
    const requests = (): number => hookIngest?.permissionRequestCount(sessionId) ?? 0;
    if (!hasPrompt()) return;
    let baseline = requests();
    let newer = { count: baseline, looks: 0 };
    const sweep = { rebase: false };
    lapseSweeps.set(sessionId, sweep);
    void (async () => {
      for (let look = 0; ; look++) {
        if (look > 0) await sweepDelay(look < LAPSE_SWEEP_LOOKS ? LAPSE_SWEEP_GAP_MS : LAPSE_SWEEP_SLOW_GAP_MS);
        if (sweep.rebase) {
          sweep.rebase = false;
          baseline = requests();
          look = 0;
        }
        if (!hasPrompt() || !sessionManager.getSession(sessionId)) return;
        if (requests() !== baseline) {
          if (newer.count !== requests()) newer = { count: requests(), looks: 0 };
          if (++newer.looks < LAPSE_SWEEP_NEWER_LOOKS) continue;
          baseline = newer.count;
        }
        if (!(await registry.dialogGoneFromScreen(sessionId))) {
          await registry.followReplacedPrompt(sessionId);
          continue;
        }
        await sweepDelay(DIALOG_RECHECK_MS);
        if (!(await registry.dialogGoneFromScreen(sessionId))) continue;
        if (sweep.rebase || requests() !== baseline) continue;
        // Without a card there is nothing to expire, and no quiet period to start anew.
        if (hasCard()) await registry.expireForSession(sessionId, 'screen-cleared', 'terminal_prompt');
        // A request too young for two looks to end it: looked at once more.
        if (!registry.subagentAsks(sessionId)) return;
      }
    })().catch((err: unknown) => log('warn', `[approvals] lapsed permission request sweep failed for ${sessionId}: ${String(err)}`))
      .finally(() => { lapseSweeps.delete(sessionId); });
  };
  const forgetAwaiting = (payload: { id: string }): void => awaitingVerifier.forget(payload.id);
  sessionManager.on('session:died', forgetAwaiting);
  sessionManager.on('session:destroyed', forgetAwaiting);

  // Names an agent from process truth when neither a hook nor its banner did
  // (see commandStartAgentProbe.ts). Exec units have no shell and emit no
  // OSC 133, so only interactive panes reach it.
  const armIfAgent = (sessionId: string): void => {
    const managed = sessionManager.getSession(sessionId);
    if (!managed || managed.meta.exec) return;
    if (managed.meta.state !== 'attached' && managed.meta.state !== 'detached') return;
    agentProcessTracker.armIfAgent(sessionId, managed.meta.pid);
  };
  const commandStartAgentProbe = new CommandStartAgentProbe({
    stillRunning: (sessionId) =>
      sessionManager.getSession(sessionId)?.promptLog.commandRunningIfKnown() === true,
    named: (sessionId) => {
      const tracked = agentProcessTracker.identityFor(sessionId);
      return tracked?.alive === true && tracked.slug !== undefined;
    },
    probe: armIfAgent,
  });

  // session:died → broadcast DaemonEvent + save state + cleanup.
  //
  // Each side-effect runs inside its own try/catch. A single broken pipe,
  // file-system EBUSY, or transient broadcast error must NEVER turn into an
  // uncaughtException — the daemon's uncaughtException handler treats three
  // repeats as fatal and shuts the whole daemon down, killing every other
  // session as collateral damage. Per-step isolation ensures one session's
  // exit can't cascade into a mass kill.
  sessionManager.on('session:died', (payload: { id: string; exitCode: number | null; signal?: number; cmd?: string; lastActivityMsAgo?: number; reason?: string }) => {
    void codexPaneRelays.retire(payload.id);
    recordHistory(store => store.interrupted(payload.id));
    // OBSERVABILITY: PTY deaths were previously unlogged — a session could
    // vanish (e.g. powershell exiting -1 under a TUI like claude) with zero
    // trace in the daemon log, making root-cause impossible. Log the forensics
    // on every death. Read it as: NO preceding `destroySession` log for this id
    // ⇒ the process exited on its own (exitCode/signal say why); a
    // `destroySession` log just before ⇒ wmux killed it.
    log('info', `[lifecycle] session:died id=${payload.id} reason=${payload.reason ?? 'pty-exit'} exitCode=${payload.exitCode ?? 'null'} signal=${payload.signal ?? 'none'} cmd=${payload.cmd ?? '?'} idleMsBeforeExit=${payload.lastActivityMsAgo ?? '?'} liveTotal=${sessionManager.listSessions().length}`);
    recoveredAgentShellIds.delete(payload.id); // X6 ②: drop a stale resume hint
    recoveredCustomAgents.delete(payload.id);
    recoveredResumeBindings.delete(payload.id); // X6 ③: ...and its exact binding (id reuse, CodeRabbit)
    spendContinue(sessionManager, stateWriter, payload.id);
    recoveredLostCwd.delete(payload.id);
    // M1: drop the dedup ledger + hook authority for the dead pane. Without
    // this the ledger accrues dead-id entries over a long daemon lifetime, and
    // a reused id would inherit a hook veto that suppresses its detector.
    hookIngest?.dropPty(payload.id);
    // #783 — cancel any gate waiters for this session. The bridge process died
    // with the pane; without this the daemon's promise would hang until the
    // broker's self-defer timer fires, and the registry's expireForSession
    // (called by dropPty above) already flipped the record to expired.
    gateBroker?.cancelForSession(payload.id, 'pane-gone');
    // Transcript projection: the pane is gone, so its watch has no reader left…
    chatSessions?.drop(payload.id);
    chatSubscribers.delete(payload.id);
    transcriptProjector?.dropPty(payload.id);
    transcriptActivity?.dropSession(payload.id);
    stallWatch?.dropSession(payload.id);
    apiErrorTurnEnds?.dropSession(payload.id);
    teammateWakes?.dropSession(payload.id);
    terminalChat?.dropPty(payload.id);
    hermesChat?.dropPty(payload.id);
    // …and nothing left to discover a transcript FOR.
    transcriptDiscovery?.cancel(payload.id);
    codexCwdBinder?.reset(payload.id);
    codexProcessStart.delete(payload.id);
    try {
      const event: DaemonEvent = {
        type: 'session.died',
        sessionId: payload.id,
        // signal: a killed shell reports exitCode 0 with the signal beside it,
        // so the renderer needs both to tell `exit` from `kill -9` (#1838).
        data: { exitCode: payload.exitCode, ...(typeof payload.signal === 'number' ? { signal: payload.signal } : {}) },
      };
      pipeServer.broadcast(event);
    } catch (err) {
      log('warn', `session:died broadcast failed for ${payload.id}:`, err);
    }

    // Remove data listener to prevent leak
    try {
      const tracked = sessionDataListeners.get(payload.id);
      if (tracked) {
        tracked.bridge.removeListener('data', tracked.listener);
        sessionDataListeners.delete(payload.id);
      }
    } catch (err) {
      log('warn', `session:died data-listener cleanup failed for ${payload.id}:`, err);
    }

    // Clean up session pipe. What it still queues is the session's last output.
    try {
      const pipe = sessionPipes.get(payload.id);
      if (pipe) {
        pipe.stop({ flush: true }).catch(() => undefined);
        sessionPipes.delete(payload.id);
      }
    } catch (err) {
      log('warn', `session:died pipe stop failed for ${payload.id}:`, err);
    }

    // Stop process monitoring
    try {
      processMonitor.unwatch(payload.id);
      agentProcessTracker.disarm(payload.id);
      selfReportGate?.forgetSession(payload.id);
    } catch (err) {
      log('warn', `session:died unwatch failed for ${payload.id}:`, err);
    }

    // Clean up buffer dump file — dead sessions don't need snapshots. A
    // hibernated ring's bytes live only in that file: the dead pane keeps its
    // scrollback in memory until its TTL, so bring them back first, and keep
    // the file (the TTL reaper removes it) when they cannot be read yet.
    try {
      const bufPath = stateWriter.getBufferDumpPath(payload.id);
      const awake = sessionManager.getSession(payload.id)?.ringBuffer.wake() !== false;
      if (awake) removeBufferDump(bufPath);
    } catch { /* ignore */ }

    // Save state. This is the persistence anchor: even if every other step
    // failed above, the dead-state record still lands on disk so recovery
    // doesn't try to resurrect a process that's gone.
    try {
      const state = buildState(sessionManager);
      stateWriter.saveImmediate(state);
    } catch (err) {
      log('error', `session:died state save failed for ${payload.id}:`, err);
    }
  });

  // session:interrupted → shutdown-kill path (reboot-reattach RCA 2026-07-02).
  // The PTY was torn down by the OS (system shutdown/logoff), not by the user.
  // Suspend-in-place: dump the ring buffer, persist state 'suspended' so the
  // post-reboot recovery replays the SAME session id and the renderer's saved
  // ptyId binding reconnects. Deliberately NOT done here (vs session:died):
  //  - no `session.died` broadcast — a still-alive renderer must not clear its
  //    binding during the shutdown window;
  //  - no buffer-dump deletion — the dump IS the recovery payload;
  //  - no supervisor restart — spawning processes during OS shutdown just
  //    yields 0xC0000142 corpses; recovery replays supervision after reboot.
  // Misclassification safety net: if the daemon is still alive after
  // SHUTDOWN_KILL_RECLASSIFY_MS (cancelled shutdown / isolated conhost kill),
  // reclassify as a genuine death and run the standard died flow.
  //
  // Pipe/listener cleanup IS done here (adversarial review), unlike the other
  // died-only steps above: an isolated conhost kill (the exact case the
  // reclassify timer exists for) leaves the daemon AND a still-connected
  // renderer alive for up to SHUTDOWN_KILL_RECLASSIFY_MS. Without stopping the
  // SessionPipe, its `onInput` closure keeps forwarding client keystrokes
  // straight into the now-destroyed `ptyProcess.write()` — an unhandled
  // socket 'error' with no listener, which the daemon's own uncaughtException
  // handler treats as fatal after 3 repeats, killing every OTHER session as
  // collateral. Stopping the pipe destroys the client's connection for THIS
  // session only (the renderer's own reconnect-with-retry handles that as a
  // transient failure) without broadcasting session.died or touching the
  // renderer's saved binding.
  sessionManager.on('session:interrupted', (payload: { id: string; exitCode: number | null; signal?: number; cmd?: string; lastActivityMsAgo?: number }) => {
    log('info', `[lifecycle] session:interrupted id=${payload.id} exitCode=${payload.exitCode ?? 'null'} signal=${payload.signal ?? 'none'} cmd=${payload.cmd ?? '?'} — shutdown-kill classified, suspending for recovery (reclassify in ${SHUTDOWN_KILL_RECLASSIFY_MS}ms if daemon survives)`);
    // The PTY is gone — stop the liveness poll BEFORE it can observe the dead
    // pid and re-emit session:died (which would resurrect the purge this fix
    // removes). The watch closures also skip 'suspended' as defense in depth.
    try {
      processMonitor.unwatch(payload.id);
      agentProcessTracker.disarm(payload.id);
      selfReportGate?.forgetSession(payload.id);
    } catch (err) {
      log('warn', `session:interrupted unwatch failed for ${payload.id}:`, err);
    }
    // Graceful-shutdown race (posix SIGTERM fan-out / mid-suspend deaths): the
    // shutdown loop already stops every session's pipe (see `pipeStops` above)
    // and is dumping every non-dead session's buffer — doing either again here
    // would just race the same pipe/file.
    if (shuttingDown) return;

    // Remove the PTY→client data listener to prevent a leak (mirrors
    // session:died) — the bridge is dead and will emit nothing more, but the
    // map entry would otherwise dangle.
    try {
      const tracked = sessionDataListeners.get(payload.id);
      if (tracked) {
        tracked.bridge.removeListener('data', tracked.listener);
        sessionDataListeners.delete(payload.id);
      }
    } catch (err) {
      log('warn', `session:interrupted data-listener cleanup failed for ${payload.id}:`, err);
    }

    // Stop the SessionPipe so its onInput closure can never write another
    // keystroke into the destroyed ptyProcess (see comment above the
    // listener). This is the crash-prevention step.
    try {
      const pipe = sessionPipes.get(payload.id);
      if (pipe) {
        pipe.stop().catch(() => undefined);
        sessionPipes.delete(payload.id);
      }
    } catch (err) {
      log('warn', `session:interrupted pipe stop failed for ${payload.id}:`, err);
    }

    const managed = sessionManager.getSession(payload.id);
    if (!managed) return;
    try {
      stateWriter.ensureBufferDir();
      const dumpPath = stateWriter.getBufferDumpPath(payload.id);
      managed.ringBuffer
        .dumpToFile(dumpPath)
        .then(() => {
          managed.meta.bufferDumpPath = dumpPath;
        })
        .catch((err) => {
          // Dump failed — recovery still replays via the 30s snapshot (or
          // empty scrollback); losing scrollback beats losing the session.
          log('warn', `session:interrupted buffer dump failed for ${payload.id}:`, err);
        })
        .finally(() => {
          // Persistence anchor: the 'suspended' record MUST land before the
          // OS kills us. saveImmediate is synchronous-atomic on the state file.
          try {
            stateWriter.saveImmediate(buildState(sessionManager));
          } catch (err) {
            log('error', `session:interrupted state save failed for ${payload.id}:`, err);
          }
        });
    } catch (err) {
      log('error', `session:interrupted suspend failed for ${payload.id}:`, err);
    }

    const timer = setTimeout(() => {
      interruptedTimers.delete(payload.id);
      const current = sessionManager.getSession(payload.id);
      // Destroyed/replayed meanwhile → nothing to reclassify.
      if (!current || current.meta.state !== 'suspended') return;
      log('info', `[lifecycle] session:interrupted id=${payload.id} — daemon survived ${SHUTDOWN_KILL_RECLASSIFY_MS}ms, no shutdown happened → reclassifying as death`);
      current.meta.state = 'dead';
      sessionManager.emit('session:died', { ...payload, reason: 'interrupted-timeout' });
      sessionManager.emit('session:stateChanged', { id: payload.id, state: 'dead' });
    }, SHUTDOWN_KILL_RECLASSIFY_MS);
    interruptedTimers.set(payload.id, timer);
  });

  // session:phantomExit → reap-and-die (#646).
  //
  // node-pty told us the PTY exited, but the shell pid is still alive: this is
  // the ConPTY conout-socket-close path, not a death. The transport is gone for
  // good (node-pty already destroyed its outSocket), so the shell is
  // unreachable — but it and its agent child keep running, which is how users
  // ended up with powershell.exe processes outliving their daemon by days.
  //
  // Policy: run the ordinary death flow with a `phantom-exit` reason so the
  // log says what happened, then kill the tree. Deliberately NOT the
  // session:interrupted (suspend) path: that respawns the session on recovery
  // and would leave the still-live shell behind — exactly the orphan this fix
  // exists to prevent. Reattaching to the live ConPTY instead of killing it is
  // a separate piece of work (likely an upstream node-pty fix).
  sessionManager.on('session:phantomExit', (payload: { id: string; pid?: number; pidCreatedAtFt?: string; pidStartTime?: string; pidStartKernel?: string; exitCode: number | null; signal?: number; cmd?: string; lastActivityMsAgo?: number; raw?: string }) => {
    // `raw` is the verbatim node-pty payload — printed as-is because the
    // native-layer investigation needs the exact shape node-pty produced, not
    // our reading of it.
    log(
      'info',
      `[lifecycle] session:phantomExit id=${payload.id} pid=${payload.pid ?? '?'} exitCode=${payload.exitCode ?? 'null'} signal=${payload.signal ?? 'none'} cmd=${payload.cmd ?? '?'} idleMsBeforeExit=${payload.lastActivityMsAgo ?? '?'} rawPtyPayload=${payload.raw ?? '?'} — PTY reported an exit with no code and no signal, but the pid is STILL ALIVE (node-pty conout-socket-close, see #646). Reaping the orphaned process tree, then marking dead.`,
    );
    // Mark dead SYNCHRONOUSLY, before the reap. The reap shells out to
    // taskkill and can take seconds; leaving the session 'attached' for that
    // window meant a graceful shutdown landing in it would persist the session
    // as 'suspended', and the next boot would faithfully respawn a pane over a
    // shell we had just reaped. Nothing about the death depends on the kill
    // succeeding — the transport is gone either way — so the kill runs in the
    // background afterwards.
    const managed = sessionManager.getSession(payload.id);
    // Destroyed meanwhile (user closed the pane) → the destroy path already
    // did the teardown, so announcing a death now would be a ghost event. The
    // process still has to go, so this only skips the bookkeeping.
    if (managed) {
      managed.meta.state = 'dead';
      managed.meta.exitCode = payload.exitCode;
      sessionManager.emit('session:died', { ...payload, reason: 'phantom-exit' });
      sessionManager.emit('session:stateChanged', { id: payload.id, state: 'dead' });
    }
    if (payload.pid === undefined) return;
    // Identity-check even here, where the exit event just named this pid: the
    // shell could have exited for real between the event and this probe, and
    // the pid could already belong to something else. If it cannot be
    // confirmed the kill is skipped — the session is already dead regardless.
    void reapIfIdentityConfirmed({
      pid: payload.pid,
      cmd: payload.cmd ?? '',
      storedCreatedAtFt: payload.pidCreatedAtFt,
      storedStartTime: payload.pidStartTime,
      storedStartKernel: payload.pidStartKernel,
      reason: `phantom exit of session ${payload.id}`,
    });
  });

  // #1621 — plugin-less OpenCode turn ends, read from the terminal chat plugin.
  const openCodeIdleSettler = new OpenCodeIdleSettler({
    bridge: id => sessionManager.getSession(id)?.bridge,
    agentSlug: id => {
      const screenAgent = sessionManager.getSession(id)?.bridge.getLastAgent();
      return canonicalIdentityFor(agentProcessTracker, id, screenAgent ? agentDisplayToSlug(screenAgent) : undefined)?.slug;
    },
    read: async id => {
      const inspected = await terminalChat?.inspect(id);
      if (!inspected) return null;
      if ('read' in inspected) return inspected.read;
      // No chat plugin on this pane backs off; an owner check that has not caught up does not.
      return ['no-record', 'transport-refused', 'invalid-record'].includes(inspected.failure) ? null : undefined;
    },
    sendCount: id => terminalChat?.sendCount(id) ?? 0,
    emit: (id, data) => {
      pipeServer.broadcast({ type: 'agent.event', sessionId: id, data });
      webTerminalServer?.emitAgentLiveness(deriveAgentLiveness(id, data, Date.now()));
      nativeChatBridge?.nudgeQueue(id);
    },
  });

  // A pane the user closes while a reclassification is pending must not get a
  // ghost died event 15s later.
  sessionManager.on('session:destroyed', (payload: { id: string }) => {
    void codexPaneRelays.retire(payload.id);
    nativeChatBridge?.paneClosed(payload.id);
    openCodeIdleSettler.drop(payload.id);
    recordHistory(store => store.interrupted(payload.id));
    const t = interruptedTimers.get(payload.id);
    if (t) {
      clearTimeout(t);
      interruptedTimers.delete(payload.id);
    }
  });

  // session:created → save state (debounced since saveImmediate is called in RPC handler)
  sessionManager.on('session:created', () => {
    const state = buildState(sessionManager);
    stateWriter.saveDebounced(state);
  });

  // session:stateChanged → save state debounced
  sessionManager.on('session:stateChanged', () => {
    const state = buildState(sessionManager);
    stateWriter.saveDebounced(state);
  });

  // Bridge-level events: forward agent/critical/idle/active from all sessions
  // to clients (main process). These are emitted by DaemonSessionManager
  // which re-emits bridge events.
  sessionManager.on('session:idle', (payload: { sessionId: string; preTurn?: boolean }) => {
    const bridge = sessionManager.getSession(payload.sessionId)?.bridge;
    const event: DaemonEvent = {
      type: 'activity.idle',
      sessionId: payload.sessionId,
      // #1463 — silence before any turn (a TUI boot): main settles it.
      data: {
        ...(payload.preTurn ? { preTurn: true } : {}),
        agentMidTurn: bridge?.isAgentMidTurn() === true && bridge.getAgentStatus() !== 'awaiting_input',
      },
    };
    pipeServer.broadcast(event);
    // #1621 — an OpenCode turn with no lifecycle `agent.stop` ends here, on
    // silence. The chat plugin's phase says whether the turn is really over.
    if (payload.preTurn) return;
    openCodeIdleSettler.onIdle(payload.sessionId).then(settled => {
      if (settled) log('info', `[opencode] ${payload.sessionId} turn ${settled} without a lifecycle stop; settled from the chat plugin phase`);
    }, (err: unknown) => log('warn', `[opencode] idle settle failed for ${payload.sessionId}: ${String(err)}`));
  });

  sessionManager.on('session:active', (payload: { sessionId: string; agentName?: string; likelyRepaint?: boolean }) => {
    // #1621 — let the OpenCode chat plugin see the busy session and mint its turn.
    if (!payload.likelyRepaint) {
      openCodeIdleSettler.onActive(payload.sessionId)
        .catch((err: unknown) => log('warn', `[opencode] running probe failed for ${payload.sessionId}: ${String(err)}`));
    }
    // An output burst on an awaiting pane may be its dialog closing. A no-op
    // for every pane that is not awaiting.
    awaitingVerifier.trigger(payload.sessionId, 'output');
    // CompletionAlarm byte-activity feed (brief rule 4 / D3): any PTY output
    // — the user typing the next prompt, a background build chattering —
    // rebuts an open completion window and arms the turn gate. The detected
    // agent name is the primary key; a pane with no live detection falls back
    // to the persisted lastDetectedAgent so an ungoverned agent pane still
    // gets text-only-turn rebuttals. A GOVERNED pane no longer needs this feed
    // for that: hooks.json and `wmux setup-hooks` both register
    // UserPromptSubmit, whose cue arms the gate at the exact turn start.
    // EXCEPT a resize repaint: a refit burst right after pty:resize is not
    // work, and letting it rebut would silently kill a real completion
    // alarm (the same class of false-negative the resize-redraw guard in
    // DaemonPTYBridge already protects the detector dedup from). The bridge
    // emits a passive burst inside the resize-redraw window only for a cycle
    // a hook's running edge armed in a still-open turn, flagged.
    // #919 — compute canonical identity ONCE for this burst and use it for
    // both feeds below. Leaving either on the raw screen name would re-assert
    // the detector's sticky label on every output burst, undoing whatever the
    // canonical rule had corrected (Codex #5).
    const activeScreenSlug = agentDisplayToSlug(payload.agentName ?? '');
    const activeScreenName = sessionManager.getSession(payload.sessionId)?.bridge.getLastAgent();
    const activeCanonical = canonicalIdentityFor(agentProcessTracker, payload.sessionId, activeScreenName ? agentDisplayToSlug(activeScreenName) : undefined);
    // Past a usage-limit hold, real output means the agent works again.
    if (!payload.likelyRepaint) usageLimits?.noteActive(payload.sessionId);
    if (!payload.likelyRepaint) hookIngest?.notePaneWorking(
      payload.sessionId,
      // Canonical undefined + a mappable screen slug IS the residue veto
      // (confirmed-dead same-slug read) — falling back to the persisted
      // lastDetectedAgent there would feed the DEAD agent's slug to the
      // alarm as if it were working (review #4). The legacy fallback only
      // applies when the burst named no known agent at all.
      activeCanonical?.slug
        ?? (activeScreenSlug ? undefined
          : sessionManager.getSession(payload.sessionId)?.meta.lastDetectedAgent
          ?? undefined),
    );
    const event: DaemonEvent = {
      type: 'activity.active',
      sessionId: payload.sessionId,
      // Canonical agent name (or null) rides data to main — the daemon-mode
      // path that fills running-state agentName (local mode stays on
      // PTYBridge's getLastAgent). Undefined canonical with a mappable screen
      // slug is the residue veto: null, not the dead agent's sticky label.
      // A live custom agent names the pane when no registry agent does.
      data: reportedAgentName({
        rawName: payload.agentName,
        screenSlug: activeScreenSlug,
        canonical: activeCanonical,
        customName: agentProcessTracker.customAgentNameFor(payload.sessionId),
      }),
    };
    pipeServer.broadcast(event);
  });

  sessionManager.on('session:agent', (payload: { sessionId: string; event: { agent: string; status: string; message: string } }) => {
    // X6 Feature ②: record the detected agent SLUG on the session so a future
    // reboot knows this interactive pane was an agent. agentDisplayToSlug maps
    // the AgentDetector display name ('Claude Code') → canonical slug ('claude').
    const slug = agentDisplayToSlug(payload.event.agent);
    const managed = sessionManager.getSession(payload.sessionId);
    // A banner names Codex before (or without) the process probe: try the cwd bind.
    if (slug === 'codex') codexCwdBinder?.arm(payload.sessionId);
    if (slug) {
      sessionManager.confirmAgent(payload.sessionId);
      // Resume-chip edge trigger: a live banner PROVES the agent is running
      // right now — attach the process watch so the chip can hide on process
      // truth and reappear exactly on the agent's exit edge. Covers codex,
      // which has no hooks (the setResumeBinding arm never fires for it).
      // #919: a banner naming a DIFFERENT slug than the tracked one is launch
      // evidence — the old pick's death poll can lag a fresh launch by up to
      // one monitor cadence, so force the probe instead of no-op'ing on the
      // stale "alive" state.
      if (managed) {
        const tracked = agentProcessTracker.identityFor(payload.sessionId);
        // Only a LIVE conflicting pick needs the forced probe — a tracked
        // pick that already DIED is exactly the case plain arm() handles
        // (alive=false lets it re-probe), and rearm() would burn its 10s
        // cooldown for nothing, potentially blocking the real launch probe
        // moments later (review #3).
        if (tracked?.slug !== undefined && tracked.slug !== slug && tracked.alive) {
          agentProcessTracker.rearm(payload.sessionId, managed.meta.pid);
        } else {
          agentProcessTracker.arm(payload.sessionId, managed.meta.pid);
        }
      }
    }
    // #919 — canonical identity decides what the pane IS. The screen tier
    // (nothing stronger known) keeps today's behavior exactly: persist the
    // detected slug. Hook/process tiers correct it; the residue veto
    // (canonical undefined on a confirmed-dead same-slug read) persists
    // nothing. arm() above is fire-and-forget, so the FIRST banner on an
    // unarmed pane still resolves screen-tier — corrected on the tracker's
    // attribution callback or the next event once the probe lands.
    const screenName = managed?.bridge.getLastAgent();
    const canonical = canonicalIdentityFor(agentProcessTracker, payload.sessionId, screenName ? agentDisplayToSlug(screenName) : undefined);
    // A screen-tier identity may name an unnamed pane, never rename one
    // (mayPersistIdentity): the flip is what made a Claude pane "codex" for
    // the resume pill after a quoted banner row or a post-exit shell echo.
    if (managed && recordPaneIdentity(managed.meta, canonical, Date.now())) {
      // X6 ②: persist IMMEDIATELY, not debounced. lastDetectedAgent is the
      // SOLE basis for the post-reboot resume offer (resumeOfferForRecovered
      // reads it off the persisted session). A real OS reboot SIGKILLs the
      // daemon — flush()/process.on('exit') never run — so a 30s debounce
      // (or the periodic snapshot) can drop a fresh detection that has no
      // other state-changing event to opportunistically flush it.
      // recordPaneIdentity bounds this to one sync write per agent
      // transition (effectively once per idle agent pane), so the cost is
      // negligible vs. the durability it buys.
      stateWriter.saveImmediate(buildState(sessionManager));
    }
    // The agent is live again → this pane is no longer a "resume me" shell.
    // Only a hook or a live process proves that. A screen-tier read is a row
    // that looks like an agent's chrome: output quoting a banner on a
    // recovered shell would otherwise consume the recovery offer and its
    // exact binding, and the pill would be gone after the next reconnect.
    // A real relaunch reaches process truth on the tracker's launch edge,
    // where liveRecoveryHint drops the pair on its next read; until then the
    // renderer hides the pill on its own live-agent and running-command state,
    // and on the screen sighting listSessions reports (#2408), which hides
    // without consuming.
    if (slug && canonical && canonical.source !== 'screen') {
      recoveredAgentShellIds.delete(payload.sessionId);
      recoveredResumeBindings.delete(payload.sessionId);
      spendContinue(sessionManager, stateWriter, payload.sessionId);
    }
    // M1: the daemon owns hook-vs-detector arbitration now — the hook lands
    // here, not in main, so main can no longer run it and reads the outcome
    // off the payload instead (see HookIngest.arbitrateDetector for the
    // semantics, which are a straight port of main's DaemonNotificationRouter).
    // Before registerRpcHandlers has run there is no ingest and nothing to
    // arbitrate against; the bare tag is the legacy always-emit behavior.
    const arbitration: HookArbitration =
      hookIngest?.arbitrateDetector(payload.sessionId, payload.event) ?? { source: 'detector' };
    // Recorded before the pending/suppression returns below: a held or vetoed
    // read is exactly what the agreement log is there to judge.
    detectionAgreementLog?.noteDetector(payload.sessionId, payload.event, arbitration.decision);
    // CompletionAlarm: a provisional completion window is open — the stash
    // broadcast (ledger write + agent.event) fires from the alarm at window
    // expiry via `emitDetectorEvent`. Everything ABOVE this point already ran
    // and stays: lastDetectedAgent persistence, resume-chip arm, the
    // recovered-set deletes.
    // #1904 — what arbitration did with a detector read, for `wmux doctor detect --explain`.
    const decision = arbitration.decision;
    if (decision === 'veto' || decision === 'pending' || decision === 'internal') managed?.bridge.markLastDetectorOutcome(decision);
    if (arbitration.decision === 'pending') return;
    // #919 — a detector event contradicted by a tier-1/2 canonical identity
    // is a false detection: suppress the broadcast entirely (data.agent is
    // NEVER rewritten — main keys notification dedup off it and the
    // arbitration stamp describes the raw detection).
    if (detectorSuppressedBy(canonical, slug)) {
      managed?.bridge.markLastDetectorOutcome('suppressed-identity');
      return;
    }
    const event: DaemonEvent = {
      type: 'agent.event',
      sessionId: payload.sessionId,
      data: {
        ...payload.event,
        ...arbitration,
        // #919 — additive identity stamp for future consumers; main ignores
        // unknown fields today.
        ...(canonical ? { identity: { slug: canonical.slug, source: canonical.source } } : {}),
      },
    };
    pipeServer.broadcast(event);
  });

  // Notify-only heads-up ("the pane printed something spicy"), never an
  // approvable request — the payload is forwarded whole so `matchedLine` says
  // WHICH spicy thing. Anything answerable rides the approval registry.
  sessionManager.on('session:critical', (payload: { sessionId: string; event: { action: string; riskLevel: string; matchedLine?: string } }) => {
    const event: DaemonEvent = {
      type: 'agent.critical',
      sessionId: payload.sessionId,
      data: payload.event,
    };
    pipeServer.broadcast(event);
  });

  // The agent printed its own "turn interrupted" row. No Stop hook follows an
  // interrupt, so main settles the pane's turn latch on this.
  sessionManager.on('session:turnInterrupted', (payload: { sessionId: string; agent: string }) => {
    const event: DaemonEvent = {
      type: 'agent.interrupted',
      sessionId: payload.sessionId,
      data: { agent: payload.agent },
    };
    pipeServer.broadcast(event);
  });

  // A human answered the dialog a pane was blocked on (DaemonPTYBridge
  // noteInput: an option digit, ESC or Enter). The bridge has already dropped
  // its awaiting state. Tell main the pane is running again — on a
  // hook-governed pane nothing else would, because main mutes the byte
  // heuristic while the hook's turn latch is held — and cancel a still-held
  // awaiting window, which would otherwise re-mark the pane when it confirms.
  // Input that reached a pane blocked on a human. Logged by size only — never
  // the text — so a dogfood log shows whether an answer arrived in a shape the
  // lone-key check did not recognise (glued to mouse reports, for instance).
  sessionManager.on('session:awaitingActivity', (payload: {
    sessionId: string; cause: 'input' | 'output'; bytes?: number; nonKeyBytes?: number; answered?: boolean;
  }) => {
    if (payload.cause === 'input') {
      log('debug', `[awaiting] input on ${payload.sessionId} while awaiting: ${payload.bytes ?? 0} byte(s), ` +
        `${payload.nonKeyBytes ?? 0} non-key, answered=${payload.answered === true}`);
    }
    if (payload.answered !== true) awaitingVerifier.trigger(payload.sessionId, payload.cause);
  });

  // A key or click reached a pane: a pending remote terminal-prompt answer it
  // overtook is refreshed once the input settles, so the phone re-confirms the
  // dialog as it is now instead of a stale record answering 409 forever.
  sessionManager.on('session:fenceInput', (payload: { sessionId: string }) => {
    approvalRegistry?.noteFenceInput(payload.sessionId);
  });

  // Someone typed into a pane, by any path (desktop, phone/web, MCP, A2A).
  // Main's workspace settle reads it as activity; throttled in the bridge.
  sessionManager.on('session:typedInput', (payload: { sessionId: string }) => {
    pipeServer.broadcast({ type: 'input.typed', sessionId: payload.sessionId, data: null });
  });

  sessionManager.on('session:answered', (payload: {
    sessionId: string;
    reason?: 'input' | 'screen-cleared';
    desk?: { key?: DeskAnswerKey; keyRevision: number };
  }) => {
    // Input typed into the pane answered it: the key, with the pane's output
    // bytes and incarnation read here, in the same synchronous step as the
    // key's write, so before any output the key caused (deskAnswer.ts).
    const answeredPane = payload.desk ? sessionManager.getSession(payload.sessionId) : undefined;
    const desk: DeskAnswer | undefined = payload.desk && answeredPane
      ? {
          ...(payload.desk.key ? { key: payload.desk.key } : {}),
          keyRevision: payload.desk.keyRevision,
          bytes: answeredPane.ringBuffer.totalBytesWritten,
          incarnation: answeredPane.meta.incarnationId ?? null,
        }
      : undefined;
    awaitingVerifier.forget(payload.sessionId);
    // The dialog is closed, so its terminal_prompt record is done too (a record
    // a phone already answered resolves rather than expires). Before any early
    // return below: a pane with no detected agent name would otherwise keep its
    // card. A screen-cleared release also starts the registry's per-dialog
    // creation cooldown for the pane.
    approvalRegistry?.expireForSession(
      payload.sessionId,
      payload.reason === 'screen-cleared' ? 'screen-cleared' : 'answered-locally',
      'terminal_prompt',
      undefined,
      desk,
    ).catch((err: unknown) => log('warn', `[approvals] answered sweep failed for ${payload.sessionId}: ${String(err)}`));
    // A card that only said "waiting on you" is over too (#1918: Copilot sends
    // no hook when its permission prompt is cancelled with Esc).
    approvalRegistry?.expireAnsweredInformational(
      payload.sessionId,
      payload.reason === 'screen-cleared' ? 'screen-cleared' : 'answered-locally',
    ).catch((err: unknown) => log('warn', `[approvals] answered card sweep failed for ${payload.sessionId}: ${String(err)}`));
    // An AskUserQuestion dismissed with Esc sends no hook: its record is
    // retired once the screen shows the question gone.
    approvalRegistry?.noteDialogKey(payload.sessionId);
    const managed = sessionManager.getSession(payload.sessionId);
    const screenAgent = managed?.bridge.getLastAgent() ?? null;
    const slug = (screenAgent ? agentDisplayToSlug(screenAgent) : undefined) ?? managed?.meta.lastDetectedAgent;
    hookIngest?.noteAnswered(payload.sessionId, slug);
    const agent = screenAgent ?? (slug ? agentSlugToDisplay(slug) : null);
    if (!agent) return;
    const data = {
      agent,
      status: 'running',
      message: 'Prompt answered',
      source: 'detector' as const,
      decision: 'internal' as const,
    };
    pipeServer.broadcast({ type: 'agent.event', sessionId: payload.sessionId, data });
    webTerminalServer?.emitAgentLiveness(deriveAgentLiveness(payload.sessionId, data, Date.now()));
    // The turn the dialog paused goes on: its open turn was withheld while the
    // pane waited on a human (`session:agentTurn`), and nothing else restores it.
    // `afterAnswer`: main applies it even while it still shows the dialog.
    if (managed?.bridge.isAgentMidTurn()) {
      pipeServer.broadcast({ type: 'agent.turn', sessionId: payload.sessionId, data: { running: true, afterAnswer: true } });
    }
  });

  // OSC 133 prompt/command markers — broadcast to main so
  // DaemonNotificationRouter can mirror the local-mode PTYBridge OSC 133
  // tee onto the EventBus as `source:'osc133'` agent.lifecycle events.
  // Daemon-side PromptEventLog remains the byte-offset authoritative log
  // used by `terminal_read_events`; this broadcast is a parallel projection
  // for workspaceId-scoped poll consumers.
  sessionManager.on('session:prompt', (payload: { sessionId: string; event: { type: string; ts: number; byteOffset: number; exitCode?: number } }) => {
    const event: DaemonEvent = {
      type: 'prompt.event',
      sessionId: payload.sessionId,
      data: payload.event,
    };
    pipeServer.broadcast(event);
    commandStartAgentProbe.onPromptEvent(payload.sessionId, payload.event.type);
  });

  // Desktop-notification sequences (OSC 9/777/99) parsed in the daemon
  // bridge. Broadcast so main can tee them onto the EventBus as
  // `notification.received` and drive toasts/badges — same projection
  // pattern as prompt.event above.
  sessionManager.on('session:notification', (payload: { sessionId: string; event: { source: string; title: string | null; body: string; ts: number } }) => {
    const event: DaemonEvent = {
      type: 'notification.event',
      sessionId: payload.sessionId,
      data: payload.event,
    };
    pipeServer.broadcast(event);
  });

  // Working-directory change (OSC 7 / prompt scrape, detected in the daemon
  // bridge). Broadcast so main can forward it to the renderer as
  // IPC.CWD_CHANGED, giving daemon-mode panes the same live per-surface cwd
  // the local path already had.
  sessionManager.on('session:cwd', (payload: { sessionId: string; cwd: string }) => {
    const event: DaemonEvent = {
      type: 'cwd.changed',
      sessionId: payload.sessionId,
      data: payload.cwd,
    };
    pipeServer.broadcast(event);
    // Persist the new cwd NOW but asynchronously (saveAsap, not
    // saveImmediate). Recovery replays meta.cwd AND the X6 ② resume pill
    // pastes `claude --continue`, which is cwd-scoped — so the cwd must not
    // wait out the 30s debounce. But the write must not run synchronously
    // either: at fleet scale (30 sessions) sessions.json grows to hundreds
    // of KB and concurrent agents `cd` constantly, so the old sync write +
    // .bak rotation stalled the event loop right when it was busiest — the
    // stall pattern that starves daemon.ping and gets a live daemon
    // force-respawned. saveAsap persists within ms via the coalescing
    // queue; only a SIGKILL inside that window can lose the cwd, and the
    // next lifecycle event re-persists it.
    stateWriter.saveAsap(buildState(sessionManager));
  });

  // An agent turn started or ended (meta.turnRunningSince, set by the session
  // manager). Persisted within a second, not on the 30 s debounce: a daemon
  // killed right after a turn ended must not leave a record that says it was
  // running, or recovery would continue a finished turn. The short window
  // coalesces a fleet's edges into one write (see the cwd handler above on why
  // writes must stay async and few).
  const AGENT_TURN_SAVE_DELAY_MS = 1_000;
  let agentTurnSaveTimer: NodeJS.Timeout | null = null;
  sessionManager.on('session:agentTurn', (payload: { sessionId: string; runningSince: number | null }) => {
    // A pane blocked on a human is not running, whatever its episode says (the
    // same guard attach, the status RPC and `activity.idle` apply): a start
    // edge is left out then, never sent as an end, and the dialog's answer
    // restores it (`session:answered`).
    const turnBridge = sessionManager.getSession(payload.sessionId)?.bridge;
    if (payload.runningSince === null || turnBridge?.getAgentStatus() !== 'awaiting_input') {
      pipeServer.broadcast({ type: 'agent.turn', sessionId: payload.sessionId, data: { running: payload.runningSince !== null } });
    }
    if (agentTurnSaveTimer || shuttingDown) return;
    agentTurnSaveTimer = setTimeout(() => {
      agentTurnSaveTimer = null;
      if (!shuttingDown) void stateWriter.saveAsap(buildState(sessionManager));
    }, AGENT_TURN_SAVE_DELAY_MS);
    agentTurnSaveTimer.unref?.();
  });

  // The first submit into a recovered pane spends its continue mark: the
  // automatic resume line itself, or anything typed before it, after which the
  // pane is the user's and its old turn is not continued on its own.
  sessionManager.on('session:inputSubmitted', (payload: { sessionId: string }) => {
    spendContinue(sessionManager, stateWriter, payload.sessionId);
    // #3443 — the pane is in use: its lost-folder notice has been seen (or is moot).
    recoveredLostCwd.delete(payload.sessionId);
  });

  // Window-title change (OSC 0/2, detected in the daemon bridge). Broadcast so
  // main can forward it to the renderer as IPC.TERMINAL_TITLE_CHANGED — same
  // shape as cwd.changed above.
  sessionManager.on('session:title', (payload: { sessionId: string; title: string }) => {
    const event: DaemonEvent = {
      type: 'title.changed',
      sessionId: payload.sessionId,
      data: payload.title,
    };
    pipeServer.broadcast(event);
  });

  // Explicit destroy (pty:dispose path): distinct from session:died (natural
  // PTY exit). Both must clear the main-side agentStatus so the sidebar dot
  // doesn't lie about a closed terminal (Codex P2).
  sessionManager.on('session:destroyed', (payload: { id: string }) => {
    recoveredAgentShellIds.delete(payload.id); // X6 ②: drop hint on explicit close too (CodeRabbit #2)
    recoveredCustomAgents.delete(payload.id);
    recoveredResumeBindings.delete(payload.id); // X6 ③: drop the exact binding too (id reuse, CodeRabbit)
    spendContinue(sessionManager, stateWriter, payload.id);
    recoveredLostCwd.delete(payload.id);
    // #2493: a closed pane's old disk-only record must not come back on the next save.
    diskOnlySessions = diskOnlySessions.filter((s) => s.id !== payload.id);
    hookIngest?.dropPty(payload.id); // M1: ...and the dedup ledger / hook authority
    // Transcript projection: the pane is gone, so its watch has no reader left…
    chatSessions?.drop(payload.id);
    chatSubscribers.delete(payload.id);
    transcriptProjector?.dropPty(payload.id);
    transcriptActivity?.dropSession(payload.id);
    stallWatch?.dropSession(payload.id);
    apiErrorTurnEnds?.dropSession(payload.id);
    teammateWakes?.dropSession(payload.id);
    terminalChat?.dropPty(payload.id);
    hermesChat?.dropPty(payload.id);
    // …and nothing left to discover a transcript FOR.
    transcriptDiscovery?.cancel(payload.id);
    codexCwdBinder?.reset(payload.id);
    codexProcessStart.delete(payload.id);
    const event: DaemonEvent = {
      type: 'session.destroyed',
      sessionId: payload.id,
      data: null,
    };
    pipeServer.broadcast(event);
  });
}

// === X1 workspace-context watchers (schema-freeze §2) ===

/**
 * Wire the per-session git-branch watcher (fs.watch on .git/HEAD, no
 * polling) and the PID-tree→listening-port watcher (10 s interval) to the
 * DaemonEvent broadcast channel. Returns a dispose function consumed by
 * shutdown().
 *
 * Lifecycle:
 *  - session:created → start tracking the session's cwd + pid
 *  - session:cwd     → re-resolve the repo for the new cwd
 *  - session:died / session:destroyed → drop the session's watcher state
 *    (PortWatcher self-prunes via the listLiveSessions provider)
 */
function wireContextWatchers(
  sessionManager: DaemonSessionManager,
  pipeServer: DaemonPipeServer,
  makeCommitOrigins?: (read: (probe: Probe) => Promise<ProbeAnswer>) => CommitOriginCapture,
): () => void {
  // offLoop: a pane's cwd is read and watched only after a reader process
  // opened it. On macOS the daemon is its own responsible process for the
  // privacy check, and an open() under ~/Desktop it has no grant for blocked
  // this loop until main force-respawned the daemon (health pings failing).
  const gitWatcher = new GitContextWatcher(undefined, { offLoop: true });
  // Reads the reflogs through the git watcher's own reader (never this thread).
  const commitOrigins = makeCommitOrigins?.((probe) => gitWatcher.readThroughReader(probe));
  const portWatcher = new PortWatcher(() =>
    sessionManager.listLiveSessions().map((s) => ({ sessionId: s.id, pid: s.pid })),
  );

  // Commit origins: the panes in a locally watched worktree, with their
  // branch as last emitted. Synced on every answer and every pane gone, and
  // on a slow timer for a move the watcher answers with no new value.
  const branches = new Map<string, string | null>();
  const syncCommitOrigins = (): void => {
    if (!commitOrigins) return;
    try {
      commitOrigins.sync(gitWatcher.localRepos().map((r) => ({ ...r, branch: branches.get(r.sessionId) ?? null })));
    } catch (err) {
      log('warn', '[commitOrigin] sync failed:', err);
    }
  };
  const commitOriginTimer = commitOrigins ? setInterval(syncCommitOrigins, COMMIT_ORIGIN_SYNC_MS) : null;
  commitOriginTimer?.unref?.();

  gitWatcher.on('git', (payload: { sessionId: string; branch: string | null; isWorktree: boolean; absent?: true }) => {
    branches.set(payload.sessionId, payload.branch);
    syncCommitOrigins();
    try {
      const event: DaemonEvent = {
        type: 'context.git',
        sessionId: payload.sessionId,
        data: payload.absent
          ? { branch: payload.branch, isWorktree: payload.isWorktree, absent: true }
          : { branch: payload.branch, isWorktree: payload.isWorktree },
      };
      pipeServer.broadcast(event);
    } catch (err) {
      log('warn', `context.git broadcast failed for ${payload.sessionId}:`, err);
    }
  });

  portWatcher.on('ports', (payload: { sessionId: string; ports: Array<{ port: number; pid: number }> }) => {
    try {
      const event: DaemonEvent = {
        type: 'context.ports',
        sessionId: payload.sessionId,
        data: { ports: payload.ports },
      };
      pipeServer.broadcast(event);
    } catch (err) {
      log('warn', `context.ports broadcast failed for ${payload.sessionId}:`, err);
    }
  });

  // #2407: a WSL pane reports a Linux cwd; the watcher reads with Windows fs,
  // so it is handed the Windows name of that directory (gitWatchCwdFor), and
  // a way to read a worktree's Linux gitdir the same way (gitDirMapperFor).
  const onCreated = (payload: { session: { id: string; cwd: string; cmd?: string; wslTarget?: { distribution?: unknown } } }) => {
    gitWatcher.update(payload.session.id, gitWatchCwdFor(payload.session), gitDirMapperFor(payload.session));
  };
  const onCwd = (payload: { sessionId: string; cwd: string }) => {
    const meta = sessionManager.getSession(payload.sessionId)?.meta;
    // Only a live session is watched. A WSL pane's share is polled, and its own
    // wsl.exe is what keeps the distro running; a cwd adopted for a pane that
    // has exited (adoptAgentCwd) must not start a poll that would wake it.
    if (meta?.state !== 'attached' && meta?.state !== 'detached') return;
    const session = { cwd: payload.cwd, cmd: meta?.cmd, wslTarget: meta?.wslTarget };
    gitWatcher.update(payload.sessionId, gitWatchCwdFor(session), gitDirMapperFor(session));
  };
  const onGone = (payload: { id: string }) => {
    gitWatcher.remove(payload.id);
    branches.delete(payload.id);
    syncCommitOrigins();
  };
  sessionManager.on('session:created', onCreated);
  sessionManager.on('session:cwd', onCwd);
  sessionManager.on('session:died', onGone);
  // An involuntary exit leaves the session suspended, not died: its watch
  // (and any share poll) goes too.
  sessionManager.on('session:interrupted', onGone);
  sessionManager.on('session:destroyed', onGone);

  portWatcher.start();

  // Seed git context for sessions recovered before this wiring ran.
  for (const s of sessionManager.listLiveSessions()) {
    gitWatcher.update(s.id, gitWatchCwdFor(s), gitDirMapperFor(s));
  }

  resyncContextWatchers = () => { portWatcher.resync(); gitWatcher.resync(); };

  return () => {
    sessionManager.off('session:created', onCreated);
    sessionManager.off('session:cwd', onCwd);
    sessionManager.off('session:died', onGone);
    sessionManager.off('session:interrupted', onGone);
    sessionManager.off('session:destroyed', onGone);
    portWatcher.stop();
    gitWatcher.dispose();
    if (commitOriginTimer) clearInterval(commitOriginTimer);
    commitOrigins?.dispose();
    resyncContextWatchers = null;
  };
}

/** How often the commit-origin capture re-reads the watched worktrees (ms). */
const COMMIT_ORIGIN_SYNC_MS = 15_000;
/** Rows of a pane's recent output searched for a new commit's short SHA. */
const COMMIT_ORIGIN_SCROLLBACK = 200;

/**
 * Where each commit made in a pane came from (daemon/commitOrigin). Each pane
 * is read the moment its worktree's reflog line lands: its workspace, the
 * agent it runs and that agent's own session (its bound Claude transcript).
 */
function createCommitOriginCapture(
  sessionManager: DaemonSessionManager,
  store: CommitOriginStore,
  taskAt: (cwd: string) => string | null,
  read: (probe: Probe) => Promise<ProbeAnswer>,
): CommitOriginCapture {
  return new CommitOriginCapture({
    store,
    read,
    livePanes: () => sessionManager.listLiveSessions().map((s) => s.id),
    // Soft-wrapped rows joined back, so a long summary line still matches.
    paneText: async (id) => {
      const outcome = await queuedTextSnapshot(sessionManager, id, COMMIT_ORIGIN_SCROLLBACK);
      return outcome?.ok ? joinWrappedRows(outcome.rows).join('\n') : null;
    },
    outputBytes: (id) => sessionManager.getSession(id)?.ringBuffer.totalBytesWritten ?? null,
    pane: (id) => {
      const meta = sessionManager.getSession(id)?.meta;
      const ws = meta?.env?.[ENV_KEYS.WORKSPACE_ID];
      // registerRpcHandlers' agent-state reader (readDaemonAgentState).
      const agentName = readAgentStateForWeb?.(id).agentName;
      const agent = agentName ? agentDisplayToSlug(agentName) ?? null : null;
      // The agent's own session, only while its binding names the agent the
      // pane runs now: none while a /clear or a new agent has not bound yet
      // (the binding still names the previous conversation), none for a shell.
      const binding = agent ? transcriptProjector?.sentFileBinding(id) ?? null : null;
      return {
        ptyId: id,
        workspaceId: typeof ws === 'string' && ws.trim() ? ws.trim() : null,
        agent,
        agentSessionId: binding && binding.agent === agent ? binding.agentSessionId : null,
      };
    },
    taskOf: (id) => {
      const cwd = sessionManager.getSession(id)?.meta.cwd;
      return cwd ? taskAt(cwd) : null;
    },
    log: (line) => log('warn', line),
  });
}

/**
 * Pane tree usage (health/paneTreeHealth.ts): while memory pressure is
 * warning or worse, each pane's process tree with its memory, broadcast as
 * `health.paneTrees` (sessionId '') and answered by the `health.paneTrees`
 * RPC, read-only, for Fleet's Details and `wmux doctor`. macOS and Linux;
 * Windows with the native tree table (paneTreeHealthSupported). Exec runs and
 * WSL panes are not attributed.
 * Returns the stop, consumed by shutdown().
 */
function wirePaneTreeHealth(sessionManager: DaemonSessionManager, pipeServer: DaemonPipeServer): () => void {
  const supported = paneTreeHealthSupported();
  const fake = fakeReadingPath(process.env);
  const health = new PaneTreeHealth({
    pressure: async () => fakePressure(fake) ?? memoryPressureLevel(),
    roots: () => sessionManager.listLiveSessions()
      .filter((s) => !s.exec && !s.wslTarget && s.pid > 0)
      .map((s) => ({ sessionId: s.id, pid: s.pid, ...(s.pidStartKernel ? { startKernel: s.pidStartKernel } : {}) })),
    readTable: readTreeTable,
    startOf: kernelStartOf,
    selfPid: process.pid,
    ownUid: typeof process.getuid === 'function' ? process.getuid() : null,
    ...(process.platform === 'linux' ? { uidOf: procUid } : {}),
    broadcast: (snapshot) => {
      const event: DaemonEvent = { type: 'health.paneTrees', sessionId: '', data: snapshot };
      pipeServer.broadcast(event);
    },
    onTrees: (snapshot, trees) => autoPause(snapshot, trees),
  });

  // Auto-pause (health/autoPausePolicy.ts): off unless machine-health.json
  // says 'pause-top'. The size floor can be lowered only in an isolated
  // instance or under tests, the gate the fake reading uses.
  const testFloor = process.env.WMUX_DATA_SUFFIX || process.env.VITEST ? Number(process.env.WMUX_AUTO_PAUSE_MIN_BYTES) : NaN;
  const minBytes = Number.isFinite(testFloor) && testFloor > 0 ? testFloor : AUTO_PAUSE_MIN_BYTES;
  let autoState = INITIAL_AUTO_PAUSE_STATE;
  let autoInFlight = false;
  // Candidates the machine check or the pause turned down: not checked again
  // (no ps, no log line) until the critical run ends.
  const declined = new Set<string>();
  const autoPause = (snapshot: PaneTreeUsageSnapshot, trees: PaneTree[]): void => {
    const decision = evaluateAutoPause(autoState, {
      at: snapshot.sampledAt,
      pressure: snapshot.pressure,
      panes: trees.map((t) => ({ sessionId: t.usage.sessionId, bytes: t.usage.bytes })),
    }, {
      enabled: snapshot.pressure === 'critical' && loadMachineHealthAutoPause() === 'pause-top',
      minBytes,
      // Never a pane someone typed into in the last minute (they are watching
      // it), one whose tree is unproven, or one already paused.
      exempt: (id) => trees.find((t) => t.usage.sessionId === id)?.usage.unverifiedRoot !== undefined
        || treePaused(id)
        || (sessionManager.getSession(id)?.bridge.keyInputIdleMs() ?? 0) < 60_000
        || declined.has(id),
      paused: treePaused,
    });
    autoState = decision.state;
    if (autoState.criticalSince === null) declined.clear();
    const candidate = decision.candidate;
    if (!candidate || autoInFlight) return;
    const tree = trees.find((t) => t.usage.sessionId === candidate.sessionId);
    if (!tree) return;
    autoInFlight = true;
    void (async () => {
      try {
        const cmp = await compareWithMachine(tree.pids, new Set(trees.flatMap((t) => t.pids)), isSystemDaemonHog);
        if (!confirmCandidate(cmp)) {
          log('info', `[paneTree] auto-pause: ${candidate.sessionId} is not the largest holder on this machine; warning only`);
          declined.add(candidate.sessionId);
          return;
        }
        // Checked again after the wait: the setting, someone typing, a pause,
        // a critical run that ended or an episode that already has its pause.
        if (loadMachineHealthAutoPause() !== 'pause-top' || treePaused(candidate.sessionId)
          || (sessionManager.getSession(candidate.sessionId)?.bridge.keyInputIdleMs() ?? 0) < 60_000
          || autoState.criticalSince === null || autoState.pausedInEpisode !== null) return;
        const result = await paneTreePausesRef?.pause(candidate.sessionId, 'auto');
        if (!result?.ok) {
          log('warn', `[paneTree] auto-pause of ${candidate.sessionId} refused: ${result ? result.code : 'not ready'}`);
          declined.add(candidate.sessionId);
          // A pause whose undo could not continue everything leaves the pane
          // paused: that spends the episode, so no second tree is paused in it.
          if (treePaused(candidate.sessionId)) autoState = markPaused(autoState, candidate.sessionId);
          return;
        }
        autoState = markPaused(autoState, candidate.sessionId);
        const size = formatMemoryBytes(candidate.bytes);
        log('warn', `[paneTree] auto-paused ${candidate.sessionId} (${size}) at critical memory pressure`);
        pipeServer.broadcast({ type: 'notification.event', sessionId: candidate.sessionId, data: {
          source: 'security',
          title: 'Paused a pane at critical memory pressure',
          body: `Its processes held ${size}. Resume or stop it in the pane.`,
          ts: Date.now(),
        } });
      } catch (err) {
        log('warn', `[paneTree] auto-pause failed: ${String(err)}`);
      } finally {
        autoInFlight = false;
      }
    })();
  };
  pipeServer.onRpc('health.paneTrees', async () => {
    if (!supported) return { ok: false, code: 'unsupported' };
    try {
      return { ok: true, snapshot: await health.sampleNow() };
    } catch {
      return { ok: false, code: 'unreadable' };
    }
  });
  if (supported) health.start();
  return () => health.stop();
}

/**
 * Pause, resume and stop of one pane's process tree (health/paneTreePauses.ts),
 * through PANE_TREE_RPC. First-party only: the wmux app, never MCP, the CLI,
 * the phone or a remote PC. macOS and Linux; Windows answers
 * `unsupported_platform`. While a pane is paused every write to it is dropped
 * (DaemonSessionManager.setWriteHeld) and the writers that tell their sender
 * why check treePaused first. A pane that closes or whose shell dies while
 * paused has what its pause stopped killed.
 */
function wirePaneTreePauses(sessionManager: DaemonSessionManager, pipeServer: DaemonPipeServer, dir: string): PaneTreePauses {
  const leasesAtPause = new Map<string, string[]>();
  const pauses = new PaneTreePauses({
    signal: {
      readTable: async () => (await readTreeTable())?.rows ?? null,
      startOf: kernelStartOf,
      state: processState,
      kill: (pid, signal) => { process.kill(pid, signal); },
      selfPid: process.pid,
      ownUid: typeof process.getuid === 'function' ? process.getuid() : null,
      ...(process.platform === 'linux' ? { uidOf: procUid } : {}),
      sleep: (ms) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); }),
      now: Date.now,
    },
    pane: (id) => {
      const managed = sessionManager.getSession(id);
      if (!managed || (managed.meta.state !== 'attached' && managed.meta.state !== 'detached')) return undefined;
      const { meta } = managed;
      return {
        sessionId: id,
        pid: meta.pid,
        ...(meta.pidStartKernel ? { startKernel: meta.pidStartKernel } : {}),
        unsupported: !!meta.exec || !!meta.wslTarget,
      };
    },
    store: pausedTreeFileStore(dir),
    platform: process.platform,
    onChange: (id, paused, reason) => {
      if (paused) {
        leasesAtPause.set(id, leasePauseHooks?.held(id) ?? []);
      } else {
        const before = leasesAtPause.get(id) ?? [];
        leasesAtPause.delete(id);
        if (reason === 'resumed' && leasePauseHooks) {
          const now = new Set(leasePauseHooks.held(id));
          for (const name of before) if (!now.has(name)) leasePauseHooks.tellLapsed(id, name);
        }
      }
      const data: PaneTreePausedEvent = paused ? { paused } : { paused: null, reason: reason ?? 'ended' };
      pipeServer.broadcast({ type: 'session.treePaused', sessionId: id, data });
    },
    log: (line) => log('info', `[paneTree] ${line}`),
  });
  sessionManager.setWriteHeld((id) => pauses.isPaused(id));
  const end = (payload: { id: string }): void => pauses.forceEnd(payload.id);
  sessionManager.on('session:destroying', end);
  sessionManager.on('session:died', end);
  sessionManager.on('session:interrupted', end);
  const action = (run: (id: string) => Promise<PaneTreeActionResult>): Parameters<typeof pipeServer.onRpc>[1] => async (params, ctx) => {
    if (!pipeServer.isFirstParty(ctx.clientId)) return { ok: false, code: 'not_authorized' };
    const id = typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
    if (!id) return { ok: false, code: 'no_session' };
    try {
      return await run(id);
    } catch {
      return { ok: false, code: 'unknown' };
    }
  };
  pipeServer.onRpc(PANE_TREE_RPC.pause, action((id) => pauses.pause(id)));
  pipeServer.onRpc(PANE_TREE_RPC.resume, action((id) => pauses.resume(id)));
  pipeServer.onRpc(PANE_TREE_RPC.stop, action((id) => pauses.stop(id)));
  pipeServer.onRpc(PANE_TREE_RPC.list, async (_params, ctx) => (
    pipeServer.isFirstParty(ctx.clientId) ? { ok: true, paused: pauses.list() } : { ok: false, code: 'not_authorized' }
  ));
  return pauses;
}

/**
 * #1135 — re-emit the current per-session port sets and git answers. Set by
 * wireContextWatchers, called when an app subscribes to the event stream: the
 * daemon survives app restarts, so a new app's empty port map has to be
 * refilled from the watcher rather than from whatever the last app persisted.
 */
let resyncContextWatchers: (() => void) | null = null;

/** Set in main(); consumed by shutdown(). */
let disposeContextWatchers: (() => void) | null = null;
/** Set in main(); consumed by shutdown(). */
let disposePaneTreeHealth: (() => void) | null = null;
/** Set in main(); flushed by shutdown(). */
let commitOriginStore: CommitOriginStore | null = null;

/** X8: set in main(); shutdown() cancels pending supervised restarts through it. */
let paneSupervisorRef: PaneSupervisor | null = null;
/** #3049 — set in registerRpcHandlers; main() fires it once the pipe has been open a while. */
let heldStartFallback: HeldStartFallback | null = null;
// Whether the background recovery pass after boot has settled
// (startupRecovery.ts); `daemon.listSessions` says it when asked.
const startupRecovery = createStartupRecovery({ log: (line) => log('info', line) });
// Module-level so the standalone shutdown() can dispose the LanLink listener
// (close the net.Server, drop live connections).
let lanLinkServerRef: LanLinkServer | null = null;
// Same for the cross-host A2A listener.
let a2aServerRef: A2aServer | null = null;
let a2aDiscoverRef: DiscoverClient | null = null;
let a2aDeliveryRef: A2aRemoteDelivery | null = null;

/**
 * One retention sweep (#3068): with Settings' number of days set, close each
 * workspace's own tasks still `submitted` after that long, one log line per
 * sweep. Off (no file, or no days) does nothing and logs nothing.
 */
async function sweepA2aRetention(svc: A2aTaskService): Promise<void> {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(getWmuxDir(), A2A_TASK_RETENTION_FILE), 'utf-8');
  } catch {
    return;
  }
  const days = parseRetentionFile(raw);
  if (days === null) return;
  const { closed, refused, seen, skipped } = await svc.sweepStaleSubmitted(retentionMs(days));
  for (const taskId of closed) {
    if (isRemoteTaskId(taskId)) await a2aDeliveryRef?.syncTask(taskId);
  }
  log('info', `A2A retention sweep: closed ${closed.length} of ${seen} task(s) submitted over ${days} day(s)${refused > 0 ? `, ${refused} refused` : ''}${skipped > 0 ? `, ${skipped} changed meanwhile` : ''}`);
}

// Channels v2 — wake worker handle for shutdown + the emit fast path.
let channelWakeWorkerRef: ChannelWakeWorker | null = null;

// 이벤트로그(PR3) — projection 스냅샷 스토어. shutdown 경로가 pending 스냅샷을
// durable로 flush(dispose)할 수 있도록 모듈 레벨 핸들 유지(§6.4b).
let channelSnapshotStoreRef: SnapshotStore | null = null;
// §6.4a: 활성 이벤트로그 formatVersion. manifest durable 활성(로그 모드) 시에만
// main()이 세팅 — 레거시 폴백/마이그레이션 미완(channelEventLogDeps null 경로)이면
// undefined로 남아 daemon.ping이 필드를 뺀다(부재 = pre-envelope 데몬 = 레거시
// 세대). ping 핸들러(registerRpcHandlers 클로저)는 이 모듈 변수의 live binding을
// 캡처하므로 값을 **호출 시점**에 읽는다 — 실제 ping RPC는 부트 완료 후에나 도착하니
// 마이그레이션 세팅과 핸들러 등록의 상대 순서는 무관하다(등록이 앞서도 안전).
let activeEventLogFormatVersion: number | undefined = undefined;

// === State builder ===

/** Cached boot ID — populated at startup via initBootId() */
let cachedBootId: string | undefined;
/** Records recovery left on disk without managing them (see diskOnlySessions.ts). */
let diskOnlySessions: DaemonSession[] = [];
/** Recovery's stops of the shells a previous daemon left, by session: none is started before its own has settled. */
let leftoverShellStops: ReadonlyMap<string, Promise<void>> = new Map();

/** What every save writes: the managed sessions, then the disk-only records they have not taken. */
/** Why a daemon writer must not type into `id` now (folderTrustState.ts):
 *  'trust' always, 'unknown' when `refuseUnknown` (an automated writer),
 *  'dialog' when `refuseDialog` (a writer that presses Enter on its own).
 *  `budgetMs`: the read budget, for a writer no person waits on. */
function trustRefusal<D extends boolean = false>(
  sessionManager: DaemonSessionManager, id: string, writer: string, refuseUnknown: boolean,
  opts: { once?: boolean; budgetMs?: number; refuseDialog?: D } = {},
): Promise<'trust' | 'unknown' | (D extends true ? 'dialog' : never) | null> {
  return folderTrustRefusal<D>(sessionManager, id, writer, {
    refuseUnknown,
    ...(opts.refuseDialog !== undefined ? { refuseDialog: opts.refuseDialog } : {}),
    ...(opts.budgetMs !== undefined ? { budgetMs: opts.budgetMs } : {}),
    log: (message) => {
      // A writer that tries again (`once`) logs a refusal once per pane while it holds.
      if (opts.once && trustRefusalLogged.get(id) === message) return;
      if (opts.once) trustRefusalLogged.set(id, message);
      log('warn', message);
    },
  }).then((refused) => {
    if (!refused && opts.once) trustRefusalLogged.delete(id);
    return refused;
  });
}

/** The last refusal logged per pane for a writer that retries; dropped with the session. */
const trustRefusalLogged = new Map<string, string>();

/** A pane runs nothing, so a writer may type into it (chat v2's launch, the
 *  Continue on another account resume line). See paneFree.ts. */
async function sessionPaneFree(sessionManager: DaemonSessionManager, agentProcessTracker: AgentProcessTracker, id: string): Promise<boolean> {
  const pane = sessionManager.getSession(id);
  if (!pane || treePaused(id)) return false;
  return paneFree({
    shellIdle: async () => (await agentProcessTracker.idleShellState(pane.meta.pid, pane.meta.env, true)).ok,
    trackedAgentPid: () => agentProcessTracker.pidFor(id),
    isDefinitelyDead: (pid) => ProcessMonitor.isDefinitelyDead(pid),
    isRunning: (pid) => ProcessMonitor.isRunning(pid),
  });
}

/** Whether a busy pane runs an agent, or a runner that may be starting one:
 *  false only when it is known to run other programs (a dev server). A WSL
 *  pane's own processes are not in this table, so it always may. */
async function sessionPaneRunsAgent(sessionManager: DaemonSessionManager, agentProcessTracker: AgentProcessTracker, id: string): Promise<boolean> {
  const pane = sessionManager.getSession(id);
  if (!pane || treePaused(id) || pane.meta.wslTarget || pane.meta.pid === undefined) return true;
  if (agentProcessTracker.identityFor(id)?.alive || agentProcessTracker.customAgentPidFor(id) !== undefined) return true;
  return agentProcessTracker.treeRunsAgent(pane.meta.pid);
}

/** The pane's agent as the canonical tiers name it; none once the shell is
 *  back at its prompt with no live agent process (#1392). */
function paneLiveAgent(sessionManager: DaemonSessionManager, agentProcessTracker: AgentProcessTracker, id: string): string | undefined {
  const pane = sessionManager.getSession(id);
  if (!pane) return undefined;
  const rawName = pane.bridge.getLastAgent();
  const canonical = canonicalIdentityFor(agentProcessTracker, id, rawName ? agentDisplayToSlug(rawName) : undefined);
  if (!canonical) return undefined;
  const live = provesLiveAgent(agentProcessTracker.identityFor(id), canonical.slug);
  return pane.promptLog.commandRunningIfKnown() === false && !live ? undefined : canonical.slug;
}

function toRecord(s: DaemonSession, sessionManager: DaemonSessionManager): DaemonSession {
  const pane = s.state === 'dead' ? undefined : sessionManager.getSession(s.id);
  let modes: string | undefined;
  try { modes = pane?.bridge.outputModes?.preamble(pane.ringBuffer.totalBytesWritten - pane.ringBuffer.size); } catch { /* no memory for it now: the next save has it */ }
  const usageLimit = usageLimits?.saved(s.id);
  const wslAgent = s.wslTarget ? wslAgentFor?.(s.id) : undefined;
  const runsOn = { ...(modes ? { modes } : {}), ...(usageLimit ? { usageLimit } : {}), ...(wslAgent ? { wslAgent } : {}), ...(pane?.bridge.commandRuns ? { commandRuns: true as const } : {}) };
  return {
    ...s,
    ...(recoveredAgentShellIds.has(s.id) || recoveredCustomAgents.has(s.id) ? { resumeOffered: true as const } : {}),
    ...(Object.keys(runsOn).length > 0 ? { runsOn } : {}),
  };
}

function sessionsToSave(sessionManager: DaemonSessionManager): DaemonSession[] {
  const managed = sessionManager.listSessions().map((s) => toRecord(s, sessionManager));
  diskOnlySessions = retireAdopted(managed, diskOnlySessions);
  return withDiskOnlySessions(managed, diskOnlySessions);
}

/** Initialize the cached boot ID (call once at startup). */
async function initBootId(): Promise<void> {
  cachedBootId = await getBootId();
}

function captureLiveCodexResumes(sessionManager: DaemonSessionManager): void {
  for (const managed of sessionManager.listManagedSessions()) {
    if (!['attached','detached'].includes(managed.meta.state)) continue;
    // liveSelection, not selection: a pane whose relay is already gone keeps the
    // hint captured while that relay was live instead of being wiped here.
    captureCodexRelayResume(managed.meta,codexPaneRelays.liveSelection(managed.meta.id,managed));
  }
}

function buildState(sessionManager: DaemonSessionManager): DaemonState {
  captureLiveCodexResumes(sessionManager);
  // cachedBootId is initialized in main() before any calls to buildState.
  // Fallback to sync version only if somehow not initialized.
  if (!cachedBootId) cachedBootId = getBootIdSync();
  return {
    version: 1,
    sessions: sessionsToSave(sessionManager),
    bootId: cachedBootId,
  };
}

// Phase A — A1b snapshot runner lives in ./snapshotRunner so the unit tests
// can import it without triggering main() at the bottom of this file.

// === Graceful shutdown ===

let shuttingDown = false;
// Phase A — A4. Flipped to true once the async shutdown body has resolved
// every Promise from ringBuffer.dumpToFile(). The Windows process.on('exit')
// sync fallback consults this flag: if dumps already completed it skips
// (avoiding duplicate writes), otherwise it runs dumpToFileSyncAtomic for
// every live session as a last-resort save. Replaces a broader
// `if (shuttingDown) return` guard that would have skipped the sync save
// even when the async path was interrupted mid-dump.
let dumpsCompleted = false;

// Pending shutdown-kill reclassification timers, keyed by session id (see the
// session:interrupted listener in wireEvents). Module-level so shutdown() can
// cancel them — a reclassify-to-dead firing mid-graceful-shutdown would race
// the suspend loop's own state save.
const interruptedTimers = new Map<string, NodeJS.Timeout>();

/**
 * What a pane nobody has opened since the last start printed is held beside the
 * ring. A pane left for the next daemon runs on, so nothing prints that again.
 */
function keepHeldOutput({ meta, bridge }: ManagedSession): void {
  if (!bridge.isMuted) return;
  try { bridge.setMuted(false, { replayHeld: true }); } catch (err) { log('warn', `[handover] pane ${meta.id} goes on without what it held:`, err); }
}

async function shutdown(
  signal: string,
  sessionManager: DaemonSessionManager,
  pipeServer: DaemonPipeServer,
  stateWriter: StateWriter,
  channelStateWriter: ChannelStateWriter,
  principalStateWriter: PrincipalStateWriter,
  sessionPipes: Map<string, SessionPipe>,
  processMonitor: ProcessMonitor,
  watchdog: Watchdog,
  /** `letGo`: the panes were left for the next daemon, so nothing here may end them. `keepLock`: that is this process.
   *  `late`: what to do instead of giving up when this takes too long. */
  opts: { skipPipeStop?: boolean; skipExit?: boolean; letGo?: () => void; keepLock?: boolean; late?: () => void } = {},
): Promise<{ stateSaved: boolean }> {
  if (shuttingDown) return { stateSaved: false };
  shuttingDown = true;
  // #2398: a clean exit keeps what panes started on purpose (paneJob.ts).
  // Disarmed here, where the exit is decided: every caller's kill budget (the
  // tray's full shutdown, Quit and Stop Sessions, an update, the 10s guard
  // below) can end the phases that follow, and a kill-on-close job still armed
  // then would take every pane's tree with it.
  paneJob.disarm();
  // #3768: each Windows pane's own job too, and from here a pane's stop ends
  // only its shell (nativePaneStop.ts). Panes left for the next daemon keep
  // theirs, and the reaper that holds them.
  if (!opts.letGo) nativePaneStop.disarm();
  // A stopped process ignores the hangup the closing terminals send: every
  // paused tree is continued first, so it ends or lives on like any pane's.
  // Panes this process keeps as the next daemon stay paused.
  try {
    if (opts.letGo && opts.keepLock) paneTreePausesRef?.leaveForNext();
    else paneTreePausesRef?.resumeAllForShutdown();
  } catch { /* best effort */ }
  noteExitReason(`shutdown (${signal})`);
  gateFlag?.stop();
  stopPushRecovery?.();
  sessionManager.cancelPendingCreates();
  log('info', `Received ${signal} — shutting down gracefully`);

  // Tear down the wmux web server first (best-effort) so its HTTP listener +
  // SSE streams release before the session pipes do. The OS would reclaim the
  // port on exit anyway; this just makes a graceful shutdown clean.
  if (webTerminalServer) await stopWebServer(webTerminalServer);

  // Stop the hook flood logger. Its timer is unref'd so it never held the
  // process open; clearing it just keeps a shutdown from logging one last
  // rolling summary on the way out.
  hookIngest?.dispose();
  externalSessions?.dispose();
  // #783 — defer every pending gate waiter so the exit is clean. Each held RPC
  // response gets a 'defer', and the bridge falls back to the local permission
  // flow instead of dying with a broken pipe.
  gateBroker?.cancelAll('daemon-restart');
  // Chat v2 drivers are agent processes the daemon owns: tree-kill them, but
  // never let them hold the shutdown past their own budget.
  if (chatV2Host) {
    await Promise.race([
      chatV2Host.dispose().catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, CHATV2_DISPOSE_TIMEOUT_MS).unref()),
    ]);
  }
  // Close every transcript fs.watch and poll timer. All of them are unref'd so
  // none held the process open; this just avoids a read firing mid-shutdown.
  chatSessions?.dispose();
  for (const timer of chatPushTimers.values()) clearTimeout(timer);
  chatPushTimers.clear(); chatSubscribers.clear();
  transcriptProjector?.dispose();
  transcriptActivity?.dispose();
  stallWatch?.dispose();
  terminalChat?.dispose();
  hermesChat?.dispose();
  // Same for the discovery searches — unref'd watch handles and poll timers.
  transcriptDiscovery?.dispose();
  codexCwdBinder?.dispose();

  // Cancel pending shutdown-kill reclassifications — the suspend loop below is
  // now the single owner of every non-dead session's persisted state.
  for (const t of interruptedTimers.values()) clearTimeout(t);
  interruptedTimers.clear();

  // Hard timeout guard — force exit if shutdown hangs. Saving many panes can
  // take longer than that, and a handover that is cut short would end them.
  const limitMs = opts.letGo ? HANDOVER_SHUTDOWN_LIMIT_MS : 10_000;
  const shutdownTimeout = setTimeout(() => {
    log('error', `Shutdown timed out after ${limitMs / 1000}s — forcing exit`);
    noteExitReason(`shutdown timed out after ${limitMs / 1000}s`);
    if (opts.late) opts.late();
    releaseLock();
    process.exit(1);
  }, limitMs);
  shutdownTimeout.unref();

  // Phase-level latency instrumentation. The 4 s race budget on the main
  // side (BEFORE_QUIT_TIMEOUT_MS) is regularly exceeded on a 48-PTY daemon
  // (user dogfood 2026-05-16/17). Without per-phase timing we can only
  // guess at which step dominates: pipe drain, buffer dump fanout,
  // state save, or serial PTY kill. These logs make the budget call
  // empirical instead of a guess.
  const shutdownStartedAt = Date.now();
  const phaseStartedAt = (): number => Date.now();
  const phaseLog = (name: string, startedAt: number, extra?: Record<string, unknown>): void => {
    const elapsedMs = Date.now() - startedAt;
    const totalMs = Date.now() - shutdownStartedAt;
    const extraStr = extra ? ' ' + JSON.stringify(extra) : '';
    log('info', `[shutdown.phase] ${name} elapsed=${elapsedMs}ms total=${totalMs}ms${extraStr}`);
  };

  // Stop watchdog
  watchdog.stop();

  // Channels v2 — stop the wake worker BEFORE sessions are torn down so a
  // pending Enter timer can never write into a disposed PTY.
  try { channelWakeWorkerRef?.stop(); } catch { /* best effort */ }
  channelWakeWorkerRef = null;

  // X8: cancel pending supervised restarts FIRST — a backoff timer firing
  // mid-shutdown would spawn a fresh PTY between the buffer dump and
  // disposeAll. Policies stay persisted on the session meta; recovery
  // re-arms them on the next boot.
  try { paneSupervisorRef?.dispose(); } catch { /* best effort */ }

  // This run's headless starts end here, while the links can still tell their asking PCs why (bounded).
  await endHeadlessOnStop(headlessDeliveryRef, a2aDeliveryRef, (level, msg) => log(level, msg));
  // LanLink PR-4: close the listener and drop live AEAD connections.
  // Best-effort — must never block the shutdown path.
  try { lanLinkServerRef?.dispose(); } catch { /* best effort */ }
  try { void a2aDeliveryRef?.stop(); } catch { /* best effort */ }
  // No headless start begins while the daemon goes down (its retries would only fail), nor any task is typed in.
  headlessStarterRef?.stop();
  headlessPruneRef?.stop();
  headlessDeliveryRef?.stop();
  linkedTaskTurnsRef?.stop();
  remoteApprovalsRef?.stop();
  try { a2aServerRef?.dispose(); } catch { /* best effort */ }
  try { a2aDiscoverRef?.dispose(); } catch { /* best effort */ }
  paneSupervisorRef = null;

  // Stop X1 context watchers (port poll timer + git fs.watch handles)
  try { disposeContextWatchers?.(); } catch { /* best effort */ }
  disposeContextWatchers = null;
  try { disposePaneTreeHealth?.(); } catch { /* best effort */ }
  disposePaneTreeHealth = null;
  try { commitOriginStore?.flushSync(); } catch { /* best effort */ }

  // Stop process monitor
  processMonitor.unwatchAll();

  // Clean up all session pipes
  const pipeStopsStart = phaseStartedAt();
  const pipeStops = Array.from(sessionPipes.values()).map((pipe) =>
    pipe.stop().catch(() => undefined),
  );
  await Promise.all(pipeStops);
  sessionPipes.clear();
  phaseLog('pipeStops', pipeStopsStart, { count: pipeStops.length });

  captureLiveCodexResumes(sessionManager);

  // Dump scrollback buffers and mark live sessions as suspended for recovery
  const managedSessions = sessionManager.listManagedSessions();
  stateWriter.ensureBufferDir();

  const dumpsStart = phaseStartedAt();
  const dumpPromises: Promise<void>[] = [];
  for (const managed of managedSessions) {
    if (managed.meta.state === 'dead') continue;

    if (opts.letGo) keepHeldOutput(managed);
    const dumpPath = stateWriter.getBufferDumpPath(managed.meta.id);
    const sizeAtDump = managed.ringBuffer.size;
    dumpPromises.push(
      managed.ringBuffer.dumpToFile(dumpPath).then(() => {
        managed.meta.state = 'suspended';
        managed.meta.bufferDumpPath = dumpPath;
        log('info', `Suspended session ${managed.meta.id} (buffer: ${sizeAtDump} bytes)`);
      }).catch((err) => {
        log('warn', `Failed to dump buffer for ${managed.meta.id}:`, err);
        // A pane left for the next daemon still runs: it goes on there without its scrollback.
        managed.meta.state = opts.letGo ? 'suspended' : 'dead';
      }),
    );
  }
  await Promise.all(dumpPromises);
  // A4 — async dumps are durable. Sync exit handler will short-circuit.
  dumpsCompleted = true;
  phaseLog('bufferDumps', dumpsStart, { count: dumpPromises.length });

  // Save suspended state BEFORE disposing
  if (!cachedBootId) cachedBootId = await getBootId();
  const stateSaveStart = phaseStartedAt();
  const suspendState: DaemonState = {
    version: 1,
    sessions: sessionsToSave(sessionManager),
    bootId: cachedBootId,
  };
  // saveImmediate is non-throwing (returns false on write failure). Capture
  // the outcome so daemon.shutdown can report it (`stateSaved` additive) —
  // a false here means the suspended records did NOT land and the next boot
  // degrades to the 30s-snapshot recovery path (Codex review B′ #2).
  const stateSaved = stateWriter.saveImmediate(suspendState);
  if (!stateSaved) {
    log('error', 'Shutdown state save FAILED — suspended records not durable; next boot falls back to periodic snapshots');
  }
  phaseLog('stateSave', stateSaveStart, { sessions: managedSessions.length, stateSaved });

  // Dispose all sessions (kills PTYs, clears map)
  const disposeStart = phaseStartedAt();
  const disposedCount = sessionManager.listManagedSessions().length;
  if (opts.letGo) opts.letGo(); else sessionManager.disposeAll();
  await codexPaneRelays.shutdown();
  phaseLog('disposeAll', disposeStart, { count: disposedCount });

  stateWriter.dispose();
  channelStateWriter.dispose();
  principalStateWriter.dispose();
  // 이벤트로그 스냅샷 flush(§6.4b) — pending projection 스냅샷을 durable로 소진.
  try {
    channelSnapshotStoreRef?.dispose();
  } catch (err) {
    log('warn', 'channel snapshot store dispose failed:', err);
  }

  // Stop IPC server — skipped when the caller (e.g., daemon.shutdown RPC)
  // still needs the pipe to flush its ack.
  if (!opts.skipPipeStop) {
    const pipeServerStopStart = phaseStartedAt();
    await pipeServer.stop().catch(() => undefined);
    phaseLog('pipeServerStop', pipeServerStopStart);
  }

  if (!opts.keepLock) releaseLock();
  else keepLockForNext();
  log('info', `Daemon stopped (total shutdown ${Date.now() - shutdownStartedAt}ms)`);

  // Clear the hard-timeout guard now that shutdown has reached its end.
  // Without this, the timer would still fire after a skipExit deferral if
  // the macrotask was delayed under load.
  clearTimeout(shutdownTimeout);

  if (opts.skipExit) {
    // Caller (RPC handler) will fire setImmediate(() => process.exit(0))
    // after returning so the ack flushes back to the client first.
    return { stateSaved };
  }
  logExitHandoff('shutdown');
  process.exit(0);
}

/**
 * Issue #545 — stamp the moment control leaves our code for `process.exit(0)`.
 *
 * The report was "the daemon lingers ~5 s in the process table after acking
 * shutdown". Measured on the bundled daemon under both node and Electron, at 10
 * and 35 live ConPTY sessions, the gap is 7-12 ms, so it did not reproduce. If
 * it recurs in the field, this line is what tells the two candidate stories
 * apart: a late timestamp means OUR path was slow, an on-time timestamp with a
 * late process-table disappearance means the OS/native teardown held the
 * process after we asked it to die.
 *
 * Deliberately not "fixed" with a hard `TerminateProcess` self-kill: that would
 * bound the exit but truncate any disk write still in flight (channel snapshot,
 * principal state), trading a real data-loss risk on every shutdown against a
 * latency symptom we cannot reproduce. No JS timer can bound a stalled
 * `process.exit` either — the loop is already gone — so the honest fix is the
 * datum, not a guess.
 */
function logExitHandoff(via: string): void {
  log('info', `[shutdown.phase] exit via=${via} at=${Date.now()} — calling process.exit(0)`);
}

// === Main entry point ===

async function main(): Promise<void> {
  terminalCoreSelection((line) => log('info', line));
  labsSettingsAtStartup();
  const startTime = Date.now();
  markDaemonBoot('main-start');
  log('info', `wmux-daemon starting (PID ${process.pid})`);
  setNativeProcessReadWarn((message) => log('warn', message));

  // 1. Single-instance check
  if (!(await acquireLock())) {
    noteExitReason(lockHeldByLiveDaemon ? 'a live daemon holds the lock' : 'lock acquisition failed');
    // Under a service manager, a live daemon already running is not a crash:
    // DAEMON_EXIT_ALREADY_RUNNING is the code the unit's restart policy skips.
    // The desktop launcher's path keeps exit 1 here.
    process.exit(lockHeldByLiveDaemon && process.env[DAEMON_SUPERVISED_ENV] === '1' ? DAEMON_EXIT_ALREADY_RUNNING : 1);
  }
  markDaemonBoot('lock-acquired');
  // #2398: the daemon joins its kill-on-close job before it spawns anything,
  // so every process it creates, pane shells first, is in the job from
  // CreateProcess (paneJob.ts). After the lock: a daemon that lost it exits
  // without shutdown(), and must not take what it spawned with it.
  paneJob.enter();
  // Before the first pane: the setting pane-close.json held at start.
  nativePaneStop.setKeep(paneCloseStopper.keepBackgroundProcesses());
  // #3776: the process that holds each pane's job past a daemon crash.
  nativePaneStop.startReaper();

  // Cache boot ID early (async) so buildState() never needs to block
  await initBootId();
  markDaemonBoot('bootid-done');

  // 2. Load configuration
  const config = loadConfig();
  markDaemonBoot('config-loaded');
  log('info', `Config loaded (logLevel=${config.daemon.logLevel})`);

  // 3. Initialize modules
  // Thread the configured suspended-tombstone TTL into the authoritative
  // StateWriter (codex #2). The acquireLock() one-shot above runs pre-config
  // and only reads bootId, so the default there is harmless.
  // persistHealedOnLoad=true: this is the authoritative recovery StateWriter, so
  // when load() restamps a corrupt lastActivity it may write the healed state
  // back to disk. The acquireLock() one-shot writer above leaves it off (default
  // false) so the two paths never race over sessions.json.
  const stateWriter = new StateWriter(
    wmuxDir, config.session.suspendedTtlHours, config.session.detachedTtlHours, true,
    (msg) => log('warn', msg),
  );
  // LanLink PR-2 — durable inbound inbox (remote peer messages). Daemon-owned
  // so it survives main/renderer death (C3). Lives next to sessions.json under
  // the same suffix-aware wmuxDir; every append is synchronous + fsync'd.
  const lanLinkInbox = new LanLinkInbox(wmuxDir);
  // LanLink PR-3 — control-plane state (enable toggle + NIC selection). Mutates
  // config.lanlink IN PLACE on the boot `config` object (so every holder of that
  // reference sees it) + persists via saveConfig, and emits 'changed' — the seam
  // a future in-daemon LAN listener (PR-4) subscribes to. PR-3 builds no listener.
  const lanLinkController = new LanLinkController({ config, persist: saveConfig });
  // A4 — sweep tmp dumps left behind by a previous crash. They are safe to
  // delete: tmp files only exist between the write and rename steps of an
  // atomic dump, so any tmp on disk now is from a daemon that died before
  // the rename completed. The .buf at the same path is either intact (old
  // good dump) or absent (first dump never finished, scrollback lost for
  // that session, which we cannot recover anyway).
  RingBuffer.cleanupStaleTmpFiles(stateWriter.getBufferDir());

  const sessionManager = new DaemonSessionManager();
  sessionManager.setConfig(config);
  // #2398: pane shells end with the daemon when it crashes or is killed.
  sessionManager.setPaneJob(paneJob);
  // Opt-in, local-only detection agreement log — see
  // daemon/diagnostics/detectionAgreementLog.ts. Built before any session can
  // emit; the hook authority is read lazily because HookIngest is created later
  // (registerRpcHandlers).
  if (config.diagnostics?.detectionAgreement === true) {
    try {
      const diagnosticsDir = path.join(wmuxDir, 'diagnostics');
      fs.mkdirSync(diagnosticsDir, { recursive: true });
      const writer = createDaemonLogWriter({
        path: path.join(diagnosticsDir, 'detection.ndjson'),
        maxBytes: 8 * 1024 * 1024,
        flushMs: 1000,
        bufferMaxBytes: 64 * 1024,
      });
      process.once('exit', () => writer.flush());
      detectionAgreementLog = new DetectionAgreementLog({
        write: (line) => writer.write('info', line),
        authorityFor: (id) => hookIngest?.authorityAgentFor(id),
        isBrain: (id) => {
          const session = sessionManager.getSession(id);
          return session !== undefined && isBrainPty({ id, env: session.meta.env });
        },
        app: SPAWNED_BY_VERSION,
        os: process.platform,
      });
      sessionManager.on('session:died', (payload: { id: string }) => detectionAgreementLog?.dropSession(payload.id));
      sessionManager.on('session:destroyed', (payload: { id: string }) => detectionAgreementLog?.dropSession(payload.id));
      log('info', '[diagnostics] detection agreement log enabled');
    } catch (err) {
      log('warn', '[diagnostics] detection agreement log could not start:', err);
    }
  }
  // Shutdown-kill classification (reboot-reattach RCA 2026-07-02): a PTY exit
  // with the Windows console-teardown code, or ANY exit while our own graceful
  // shutdown is in flight, is an involuntary kill — suspend for recovery
  // instead of persisting a dead tombstone. See shutdownKill.ts for the RCA.
  sessionManager.setInvoluntaryExitClassifier((exitCode) =>
    isShutdownKillExit(exitCode, { platform: process.platform, shuttingDown }),
  );
  // M2 — approvals. Constructed HERE, before recoverSessions and before either
  // path that can build the web server, for two reasons: every consumer reads
  // the module-scoped handle rather than taking it as a parameter, and the
  // constructor's load INVALIDATES every pending request that survived to disk.
  // That invalidation has to happen before recovery re-spawns the panes — a
  // recovered session is a new PTY running a new agent process, so a remembered
  // approval would press a key into a program that never asked the question.
  approvalRegistry = createApprovalRegistry(sessionManager);

  // #783 — construct the gate broker BEFORE the registry's first mutation, so
  // the notifyGateResolved/notifyGateDropped callbacks resolve to a live broker.
  // #1730 — keep the WSL gate hint in step with "a gate could be answered".
  gateFlag = new GateFlagFile(path.join(getWmuxDir(), WSL_GATE_FLAG_FILE), gateAnswerable,
    (message) => log('warn', `[gate] ${message}`));
  gateFlag.start();
  gateBroker = new GateBroker({
    log: (level, msg) => log(level, msg),
    // A deferred gate must also stop being answerable: the tool has already
    // fallen through to the local prompt, so a card left pending would hand a
    // late tap a receipt for nothing (review: 3-MODEL).
    expireRecord: (gateId) => {
      void approvalRegistry?.expireById(gateId, 'gate-timed-out');
    },
    // The broker owns the clock, so it reports the deadline instead of the
    // registry guessing one from createdAt (orchestrator wave 2 review).
    noteDeadline: (gateId, deadlineAt) => {
      void approvalRegistry?.noteGateDeadline(gateId, deadlineAt);
    },
  });

  // Push. Inert unless a relay is configured, which is the normal state until
  // a person enters their own — an unconfigured install must not log a failure
  // per notification. `WMUX_PUSH=0` turns it off outright.
  //
  // Subscribed to the registry rather than called from the hook path: the
  // bridge runs on a 2s budget inside the agent's process and must never wait
  // on us, and `notify` is fire-and-forget by construction.
  const pushRelayState = new PushRelayState({ dir: getWmuxDir(), log: (level, msg) => log(level, msg) });
  const relaySettings = new RelaySettings({ dir: getWmuxDir(), env: process.env, log: (level, msg) => log(level, msg) });
  const pushSender = new PushSender({
    relay: () => relaySettings.current(),
    state: pushRelayState,
    // Most approvals end without a push that says so. By the pane too: a record
    // replaced within its episode is pushed once, under the first one's id.
    stillWanted: (payload) => typeof payload.approvalId !== 'string'
      || approvalRegistry?.list().pending.some((r) => r.id === payload.approvalId || r.sessionId === payload.sessionId) === true,
    targets: () => getDeviceStore().pushTargets(),
    forgetPush: (deviceId) => getDeviceStore().forgetPush(deviceId),
    log: (level, msg) => log(level, msg),
  });
  pushSenderEnabled = () => pushSender.enabled;
  warnUnusedPhone = (deviceId, days) => void sendUnusedWarning({
    sender: pushSender,
    note: (id) => getDeviceStore().noteUnusedWarning(id),
    computer: () => os.hostname(),
    log: (level, msg) => log(level, msg),
  }, deviceId, days);
  // The phone-less path, alongside push rather than instead of it. Inert until
  // the operator puts a URL in `config.notifySinks`; `WMUX_NOTIFY_SINKS=0`
  // turns it off outright. Outbound only — no new listening surface.
  //
  // `sinks()` re-reads config so an edit takes effect without a daemon restart,
  // matching how `gateConfig` is wired above — but through `readNotifySinks`,
  // NOT `loadConfig`. loadConfig repairs a bad file by overwriting it with
  // defaults, which is correct at boot and unacceptable on a per-notification
  // path: one transient read error while an approval fires would replace the
  // operator's entire config. readNotifySinks only ever reads, and caches on
  // mtime so the steady state is a stat rather than a parse.
  webhookSink = new WebhookSink({
    sinks: () => readNotifySinks((level, msg) => log(level, msg)),
    log: (level, msg) => log(level, msg),
  });
  // Presence-based suppression. The predicate lives in `push/presence.ts` and
  // is consulted HERE rather than inside PushSender: the answer is about the
  // human, not the transport, so every notification sink can ask the same
  // question. `desktopPresence` is fed by the `daemon.presence.desktop` RPC
  // registered below.
  const desktopPresence = new DesktopPresenceTracker();
  // A read that never repairs the file. `loadConfig` rewrites config.json with
  // defaults when it cannot parse it, which is right at boot and catastrophic
  // on a per-approval path — see `readPushPresenceSuppression`.
  const presenceConfig = (): PushPresenceSuppressionConfig => readPushPresenceSuppression();
  const desktopIsPresent = (): boolean =>
    isDesktopPresent(desktopPresence.snapshot(), Date.now(), presenceConfig().staleAfterMs);
  // Suppression must not be loss. A held push is delivered as soon as presence
  // ends — by a reported transition, or by the freshness window expiring with
  // nobody there to report anything. Same collapseId, so the phone replaces
  // the pane's banner rather than stacking a second one.
  const deferredPush = new DeferredPushQueue({
    // A held browser help push goes only to the devices that may still answer
    // it, and never costs an approval its place in the relay queue.
    send: (payload, opts) => {
      if (opts.requires !== BROWSER_HELP_PUSH_CAPABILITY || !opts.deviceIds) return pushSender.notify(payload, opts);
      const deviceIds = browserHelpPushRouter.narrowRelease(String(payload.browserHelpId), opts.deviceIds);
      return deviceIds.length > 0 && pushSender.notify(payload, { ...opts, deviceIds, yields: true });
    },
    // Whether a held push went out or was evicted unsent decides whether its
    // record may later retract it. Only called on a release or an eviction,
    // both of which happen after the router below exists.
    onOutcome: (id, outcome, collapseId) => {
      if (botApprovalPushRouter.owns(id)) botApprovalPushRouter.onParkedOutcome(id, outcome);
      else if (botPromptPushRouter.owns(id)) botPromptPushRouter.onParkedOutcome(id, outcome);
      else if (browserHelpPushRouter.owns(id)) browserHelpPushRouter.onParkedOutcome(id, outcome);
      else approvalPushRouter.onParkedOutcome(id, outcome, collapseId);
    },
    yields: (key) => browserHelpPushRouter.owns(key),
    isPresent: desktopIsPresent,
    staleAfterMs: () => presenceConfig().staleAfterMs,
    log: (level, msg) => log(level, msg),
  });
  // What the lock screen shows, judged HERE rather than on the phone. The
  // phone's own heuristics cannot see the approval registry, and the registry
  // is the only authority on what is actually blocking somebody.
  //
  // The denominator matches the app's: `runningAgents` is every LIVE agent pane
  // (a plain shell is not an agent, and an agent that finished or died is not
  // running), and `working`/`idle` split the ones that are not blocked — so
  //
  //     runningAgents == workingAgents + idleAgents + awaiting_input panes
  //
  // which is the arithmetic the Fleet header already assumes.
  //
  // `blockedPanes` IS NOT THAT THIRD TERM. It is a different source: the
  // approval registry, which is the only authority on what is blocking somebody
  // right now. `awaiting_input` is the pane's own reading of its screen, and the
  // two disagree routinely — a y/N prompt with no approval record raises
  // awaiting_input and no blockedPane. Never fold one into the other.
  const liveActivityCounts = (): LiveActivityCounts => {
    const pending = approvalRegistry?.list().pending ?? [];
    const blockedPanes = new Set(pending.map((r) => r.sessionId)).size;
    const oldestCreatedAt = pending.length > 0 ? Math.min(...pending.map((r) => r.createdAt)) : null;
    let runningAgents = 0;
    let workingAgents = 0;
    let awaitingInput = 0;
    for (const session of sessionManager.listLiveSessions()) {
      const state = readAgentStateForWeb?.(session.id);
      // No agent name means a shell, and a shell is nobody's agent count.
      if (!state?.agentName) continue;
      // A finished or failed agent is not a running one. Counting it would make
      // `runningAgents` a census of panes that once held an agent, and the
      // number the lock screen shows is meant to be "how much is live here".
      if (state.agentStatus === 'complete' || state.agentStatus === 'error') continue;
      runningAgents += 1;
      if (state.agentStatus === 'running') workingAgents += 1;
      else if (state.agentStatus === 'awaiting_input') awaitingInput += 1;
    }
    const idleAgents = runningAgents - workingAgents - awaitingInput;
    return {
      pendingApprovals: pending.length,
      runningAgents,
      workingAgents,
      idleAgents,
      blockedPanes,
      oldestBlockedMinutes:
        oldestCreatedAt === null
          ? null
          : Math.max(0, Math.floor((Date.now() - oldestCreatedAt) / 60_000)),
    };
  };
  // Live Activity. Same relay, same secret, a different route — and a strictly
  // narrower payload: six integers, no sealed envelope, because a Live Activity
  // push does not run the Notification Service Extension and has nowhere to
  // decrypt one. Inert on the same terms push is.
  liveActivityPusher = new LiveActivityPusher({
    transport: new RelayTransport({
      relay: () => relaySettings.current(),
      state: pushRelayState,
      log: (level, msg) => log(level, msg),
      tag: '[live-activity]',
      noun: 'update',
    }),
    targets: () => getDeviceStore().liveActivityTargets(),
    counts: () => liveActivityCounts(),
    forgetLiveActivityToken: (deviceId, token) => {
      getDeviceStore().forgetLiveActivityToken(deviceId, token);
    },
    forgetPushToStartToken: (deviceId, token) => {
      getDeviceStore().forgetPushToStartToken(deviceId, token);
    },
    daemonName: () => os.hostname() || undefined,
    log: (level, msg) => log(level, msg),
  });
  // One push per awaiting episode: send or park on `create`, drop a parked one
  // once its approval is moot, and carry it over when a record is replaced
  // within the same episode (see ApprovalPushRouter). A `terminal_prompt`
  // waits out a grace period first and is retracted if it ends after its push
  // went out.
  const approvalPushRouter = new ApprovalPushRouter({
    build: (r) => buildApprovalPushPayload(r),
    buildRetraction: (r, deliveredId) => buildApprovalRetractionPayload(r, deliveredId),
    collapseId: (r) => approvalPushCollapseId(r),
    suppress: (payload) => shouldSuppressPush({
      state: desktopPresence.snapshot(),
      now: Date.now(),
      config: presenceConfig(),
      ...(payload.risk !== undefined ? { risk: payload.risk } : {}),
    }),
    send: (payload, opts) => pushSender.notify(payload, opts),
    park: (id, payload, collapseId) => deferredPush.park(id, payload, collapseId),
    forget: (id) => deferredPush.forget(id),
    log: (level, msg) => log(level, msg),
  });
  approvalRegistry.onEvent((event) => {
    // Every transition moves at least one of the three numbers the lock screen
    // fires on, so this is subscribed to all of them, not just `create`.
    liveActivityPusher?.onApprovalsChanged();
    // The outbound sink is a separate channel from the phone, and presence says
    // nothing about it: an operator who put a URL in `notifySinks` asked for
    // every approval, focused desktop or not. A record that replaces another in
    // the same episode is not a new approval to it.
    if (event.type === 'create' && event.replaces === undefined) {
      webhookSink?.notify(
        buildApprovalNotifyPayload(event.request, { id: randomUUID(), now: Date.now() }),
      );
    }
    approvalPushRouter.onEvent(event);
  });
  // Anything that became pending before the subscription above: a
  // `terminal_prompt` gets its grace re-armed from `createdAt`. At boot the
  // registry has already expired every persisted pending record, so this is
  // normally empty — and a banner delivered before a restart is not retracted,
  // because which pushes were delivered is not persisted.
  approvalPushRouter.adopt(approvalRegistry.list().pending);
  // A bot's approval requests live in main, which pushes the table of those
  // waiting on the owner (shared/botApprovalPush.ts). Same presence rules and
  // park queue as a pane approval; only devices that registered the
  // capability receive them.
  //
  // A bot's open prompts (question / login_request / secret_request cards)
  // ride the same plumbing under their own capability (shared/botPromptPush.ts).
  const botPushTableDeps: PushTableRouterDeps = {
    suppress: (payload) => shouldSuppressPush({
      state: desktopPresence.snapshot(),
      now: Date.now(),
      config: presenceConfig(),
      ...(payload.risk !== undefined ? { risk: payload.risk } : {}),
    }),
    send: (payload, opts) => pushSender.notify(payload, opts),
    park: (key, payload, collapseId, requires) => deferredPush.park(key, payload, collapseId, requires),
    forget: (key) => deferredPush.forget(key),
    log: (level, msg) => log(level, msg),
  };
  const botApprovalPushRouter = new BotApprovalPushRouter(botPushTableDeps);
  const botPromptPushRouter = new BotPromptPushRouter(botPushTableDeps);
  pushBotApprovals = (rows) => botApprovalPushRouter.set(rows);
  pushBotPrompts = (rows) => botPromptPushRouter.set(rows);
  // A browser help request (phone/BrowserHelpTable.ts), pushed only to the
  // devices that may answer it (push/browserHelpPush.ts). Same presence rules
  // and park queue; the retraction goes to the devices the push went to.
  const browserHelpPushRouter = new BrowserHelpPushRouter({
    audience: () => {
      const store = getDeviceStore();
      return browserHelpPushAudience({
        server: webTerminalServer?.currentStartState,
        desktopDecides: desktopPhoneBridge?.supports(PHONE_BROWSER_HELP_DECIDE_COMMAND) === true,
        targets: store.pushTargets(),
        hasExplicitInputGrant: (deviceId) => store.hasExplicitInputGrant(deviceId),
      });
    },
    isBrainPane: (ptyId) => isBrainPty({ id: ptyId, env: sessionManager.getSession(ptyId)?.meta.env }),
    suppress: botPushTableDeps.suppress,
    send: (payload, opts) => pushSender.notify(payload, opts),
    park: (key, payload, collapseId, requires, deviceIds) => deferredPush.park(key, payload, collapseId, requires, deviceIds),
    forget: (key) => deferredPush.forget(key),
    log: (level, msg) => log(level, msg),
  });
  pushBrowserHelp = (rows, closed) => browserHelpPushRouter.set(rows, closed);
  // Contract §7 `turn_failed`: one push per failed turn (serveTurnFailure only
  // calls this for a failure it had not held). Presence is consulted like an
  // approval's, but a suppressed one is DROPPED, not parked: someone at the
  // desk sees the pane, and a failure is not a question waiting on them.
  pushTurnFailed = (sessionId, failure) => {
    if (shouldSuppressPush({ state: desktopPresence.snapshot(), now: Date.now(), config: presenceConfig() })) return;
    pushSender.notify(buildTurnFailedPushPayload(sessionId, failure), { collapseId: turnFailedPushCollapseId(sessionId) });
  };
  const pipeServer = new DaemonPipeServer(config.daemon.pipeName);
  applyAppHostAtBoot(pipeServer, wmuxDir, APP_SPAWNED);
  registerPushRelayRpc({
    onRpc: (method, handler) => pipeServer.onRpc(method, handler),
    settings: relaySettings,
    sender: pushSender,
    phones: () => getDeviceStore().pushTargets().map(({ deviceId, name }) => ({ deviceId, name })),
    // The lock screen missed what happened while there was no relay.
    onChanged: () => liveActivityPusher?.onApprovalsChanged(),
  });
  // N4 — main folds these into one notice per agent and account, and drops it
  // when any pane or run of that account is seen to work. Nothing about the
  // account beyond its folder is sent. A loss makes the login gate forget the
  // account and a working turn records it as signed in; either way an answer
  // still in flight from before is not used.
  // `wsl`: the WSL home the signal is evidence about (wslAuthEvidence.ts).
  noteAuthLost = (sessionId, agent, env, origin, providerCode, wsl) => {
    const configDir = authConfigDir(agent, env);
    agentLoginGate.forget(agent, configDir);
    signedOutPanes.note(sessionId, agent, configDir);
    if (origin === 'turn' && continuesAfterSignIn(agent) && sessionId && sessionManager.getSession(sessionId)?.meta.signInEnv !== true) authResume?.noteLost(sessionId, authLostKey(agent, configDir));
    const lost: AgentAuthLost = { agent, configDir, origin, ...(providerCode ? { providerCode } : {}), at: Date.now() };
    log('info', `[auth] ${sessionId || (origin === 'schedule' ? 'scheduled run' : 'new pane')}: ${agent} is signed out (${origin}${providerCode ? `, ${providerCode}` : ''})`);
    pipeServer.broadcast({ type: 'agent.auth_lost', sessionId, data: { lost, ...(wsl ? { wsl } : {}) } });
  };
  noteAuthWorks = (agent, env, wsl) => {
    const configDir = authConfigDir(agent, env);
    agentLoginGate.markWorks(agent, configDir);
    signedOutPanes.works(agent, configDir);
    pipeServer.broadcast({ type: 'agent.auth_lost', sessionId: '', data: { works: { agent, configDir }, ...(wsl ? { wsl } : {}) } });
  };
  // The app's [Sign in again] saw the agent's own status say signed in. App
  // only: an agent must not be able to release what waits for a sign-in.
  pipeServer.onRpc('daemon.agentAuth.signedIn', async (params, ctx) => {
    const account = pipeServer.isFirstParty(ctx.clientId) ? parseAuthAccount(params) : null;
    if (!account) return { ok: false };
    agentLoginGate.markWorks(account.agent, account.configDir);
    signedOutPanes.works(account.agent, account.configDir);
    authResume?.noteSignedIn(authLostKey(account.agent, account.configDir));
    // The worker watch drops its reason on this, as after a finished turn.
    pipeServer.broadcast({ type: 'agent.auth_lost', sessionId: '', data: { works: account } });
    return { ok: true };
  });
  // The panes still signed out, for an app that started after they were reported.
  // App only (AGENT_AUTH_METHODS): it names account folders.
  pipeServer.onRpc('daemon.agentAuth.list', async () => ({ accounts: signedOutPanes.list() }));
  // A re-list nudge for main's HQ approval lane (deck/hqApprovalLane.ts).
  // Subscribed here, not above: that listener runs before `pipeServer` exists.
  // No record field rides along — every subscribed client gets broadcasts.
  approvalRegistry.onEvent((event) => {
    pipeServer.broadcast({ type: 'approvals.changed', sessionId: '', data: { change: event.type } });
  });
  // Desktop presence, reported by the Electron main process on every
  // focus/blur transition. Registered here rather than in `registerRpcHandlers`
  // so the wiring stays additive — the tracker is a boot-scope value and
  // threading it through that function's parameter list would touch a
  // signature many call sites share.
  //
  // Transitions only, no heartbeat: a blur retracts presence immediately, and a
  // focus that is never followed by anything simply ages out of the freshness
  // window. That keeps the RPC silent while the user works, which is the whole
  // point of not running a timer.
  //
  // First-party only — the gate and its reasoning live in
  // `createPresenceRpcHandler`, which is where the test for the spoofed-report
  // case can reach it.
  const presenceRpc = createPresenceRpcHandler({
    isFirstParty: (clientId) => pipeServer.isFirstParty(clientId),
    tracker: desktopPresence,
    // A blur is the main release signal for a held push — check immediately
    // rather than waiting for the expiry timer.
    onPresenceChanged: () => deferredPush.onPresenceChanged(),
    log: (level, msg) => log(level, msg),
  });
  pipeServer.onRpc('daemon.presence.desktop', async (params, ctx) =>
    presenceRpc(params, ctx.clientId),
  );
  // The window that owns every pane's console window (Windows sign-in pickers).
  const hostWindowRpc = createHostWindowRpc({
    isFirstParty: (clientId) => pipeServer.isFirstParty(clientId),
    setHostWindow: (handle) => sessionManager.setHostWindow(handle),
    log: (level, msg) => log(level, msg),
  });
  pipeServer.onRpc(HOST_WINDOW_RPC, async (params, ctx) => hostWindowRpc.handle(params, ctx.clientId));
  pipeServer.onClientClose((clientId) => hostWindowRpc.onClientClose(clientId));
  // A desktop that went away is not present, whatever it last reported. Without
  // this, killing the app mid-focus would leave a fresh report standing for the
  // rest of the freshness window and swallow the pushes it was meant to hand off.
  pipeServer.onClientClose((clientId) => {
    // Before presence drops below: a bot table's publisher took the only way
    // to answer its rows with it, so its held pushes go first.
    if (botApprovalsPublisher !== null && botApprovalsPublisher === clientId) {
      botApprovalPushRouter.forgetParked();
      botApprovalsPublisher = null;
    }
    if (botPromptsPublisher !== null && botPromptsPublisher === clientId) {
      botPromptPushRouter.forgetParked();
      botPromptsPublisher = null;
    }
    if (browserHelpPublisher !== null && browserHelpPublisher === clientId) {
      browserHelpPushRouter.publisherGone();
      browserHelpPublisher = null;
    }
    desktopPresence.forget(clientId);
    deferredPush.onPresenceChanged();
    // Same for the Moa pane: nobody is vouching for it any more, so the phone
    // loses it until a main process publishes again.
    moaPaneRpc?.onClientClose(clientId);
  });
  // Channels (a2a-channels U3). Channels live in their own file
  // (`channels.json`, see ChannelStateWriter doc) so a channel-loss event
  // cannot cascade into session-state failure. The service receives
  // `pipeServer.broadcast` as its emit sink so a successful post is
  // fanned out to every connected client before the next RPC turn.
  // Company id is the shared `DEFAULT_COMPANY_ID` until the company-mode
  // config key lands; the channel state format already supports
  // multi-company, so this is a single line to swap. The renderer uses the
  // SAME constant when it has no in-app Company, so optimistic rows and the
  // daemon's authoritative rows share one companyId.
  const channelStateWriter = new ChannelStateWriter(wmuxDir);
  // ── 이벤트로그 부트 게이트 (envelope-design §6.1·§6.4 — PR3 배선) ──────────
  // 순서: 마이그레이션 감지→변환→검증→활성(runMigration, §6.1) → 로그 open(스캔
  // 복구+hwm 복원, §3) → 워터마크 판정(+필요 시 reseed, §6.4c) → dual-write
  // 스탬프/durable 활성(§6.4b·c). 이후 ChannelService가 로그 커밋 경로로 구동된다.
  const eventsDir = path.join(wmuxDir, 'events');
  const channelsJsonPath = path.join(wmuxDir, 'channels.json');
  let channelEventLogDeps: ChannelServiceEventLog | undefined;
  // 로그 정본 플래그(패널 CL-1): manifest가 durable 활성인 순간부터 레거시
  // channels.json 폴백은 로그-only 커밋을 유기하는 split-brain이다. fail-open은
  // manifest 생성 "전"의 마이그레이션 실패(레거시 무손상·§6.1-3)에만 허용한다.
  let logCanonical = false;
  try {
    // 기존 부트에서 이미 활성이면(runMigration 자체가 던져도) fail-closed 대상.
    // 파일 실존 기준(파싱 무관) — 손상 manifest도 로그-모드 물증이다(패널 델타).
    logCanonical = manifestFileExists(eventsDir);
    const migration = runMigration({
      eventsDir,
      // 레거시 부재(진짜 first-boot)는 null. 존재 시 기존 로더(리퍼·프로토타입
      // 가드 포함)로 READ만 한다 — 변환은 레거시를 절대 쓰지 않는다(§6.1-2).
      readLegacyState: () => {
        if (!fs.existsSync(channelsJsonPath)) return null;
        const loaded = channelStateWriter.loadWithStatus();
        // #3247: an unreadable channels.json must not become an empty genesis.
        // Throwing aborts the migration with the legacy file untouched; the
        // next boot retries.
        if (loaded.status === 'unreadable') {
          throw new Error(`${channelsJsonPath} and its backups could not be read`);
        }
        return loaded.state;
      },
      validateProjection: (d) => ChannelStateWriter.isChannelState(d),
      // 완결 직후 워터마크 스탬프 되쓰기(§6.4c pristine 창 봉합) — durable(§2.3).
      writeLegacyStamped: (stamped) => {
        channelStateWriter.saveImmediate(stamped, { durable: true });
      },
    });
    // runMigration 반환 = manifest durable 활성(신규·기존 불문). 이 지점부터 실패는
    // 레거시로 계속할 수 없다(위 플래그 주석).
    logCanonical = true;
    let manifest = migration.manifest;
    const channelEventLog = new AppendOnlyLog({
      dir: eventsDir,
      // §3-4 하한 클램프(PR2 배선 계약): 컴팩션-전소 부트에서도 스냅샷 좌표가
      // lamport/seq 재사용을 차단한다.
      hwmFloor: { lamport: manifest.snapshotLamport, seq: manifest.snapshotLamport },
    });
    channelEventLog.open();
    const channelSnapshots = new SnapshotStore(path.join(eventsDir, SNAPSHOT_DIRNAME));
    channelSnapshotStoreRef = channelSnapshots;
    // 워터마크 부트 판정(§6.4c) — 기존 로그-활성 부트에서만. 신규 마이그레이션은
    // 방금 genesis를 떴으므로 다운그레이드 창이 없고, 파일 부재는 reseed 대상이 아니다.
    if (migration.detection === 'active' && fs.existsSync(channelsJsonPath)) {
      const loaded = channelStateWriter.loadWithStatus();
      const raw = loaded.state;
      // #3247: unreadable reads as empty with no watermark, which evaluates as a
      // downgrade and would reseed the active snapshot with nothing. The log is
      // canonical, so skip the reseed and leave channels.json as it is.
      const verdict = loaded.status === 'unreadable' ? null : evaluateWatermark(raw);
      if (verdict === null) {
        log('warn', `${channelsJsonPath} and its backups could not be read — skipping the legacy-reseed check, file left as it is`);
      } else if (verdict.kind === 'downgrade-write') {
        log('warn', `channels.json 구-데몬 쓰기 감지(${verdict.reason}) — legacy-reseed 수행(§6.4c)`);
        const reseed = await performReseed({
          eventsDir,
          manifest,
          downgradeState: raw,
          append: (draft) => channelEventLog.append(draft),
          lamportHwm: () => channelEventLog.lamportHwm,
          origin: { machineId: migration.machineId, daemonEpoch: CHANNELS_EPOCH },
          // 데몬 자체 발행 감사 마커 — authz 비관여(§7 스탬핑 완전형은 PR5).
          authContext: { principalId: 'daemon', verifiedWorkspaceId: 'daemon', trustTier: 'trusted' },
          validateProjection: (d) => ChannelStateWriter.isChannelState(d),
          writeLegacyStamped: (stamped) => {
            channelStateWriter.saveImmediate(stamped, { durable: true });
          },
        });
        if (reseed.ok) {
          manifest = reseed.manifest;
        } else {
          // fail-closed (패널 CL-1): 다운그레이드(구-데몬이 channels.json에 직접 쓴 상태)를
          // 감지했으나 reseed가 완결되지 못했다 — 그 상태는 정본인 로그에 실리지 못했다.
          // 여기서 그대로 enableEventLogDualWrite로 진행하면 두 가지가 동시에 터진다:
          //   (1) 데몬이 다운그레이드 데이터가 빠진 로그 projection 위에서 구동되고
          //       (ChannelService는 channels.json이 아니라 로그에서 시드한다),
          //   (2) 직후 첫 dual-write가 channels.json을 fresh 워터마크로 되쓰며 그 안의
          //       다운그레이드 데이터까지 로그-파생 상태로 덮어써, "다음 부트 재시도"가
          //       의존하는 downgrade 신호(stale 워터마크)를 소거한다 — 조용한 split-brain
          //       + 데이터 유실. 부트를 실패시키면 channels.json은 stale 워터마크·데이터가
          //       무손상으로 남아 다음 부트가 downgrade를 재감지·reseed 재시도한다.
          //   append-failed는 디스크 결함이라 삼킬 수 없고, lamport-race는 single-instance
          //   부트 락 하에서 발생 불가하다. logCanonical=true이므로 아래 catch가 fail-closed
          //   재-throw한다(§6.1-4 활성 이후 실패 = 부트 중단).
          throw new Error(
            `legacy-reseed incomplete (${reseed.failReason ?? 'unknown'}) — fail-closed: ` +
              `log is canonical but downgrade state was not committed to the log ` +
              `(channels.json left untouched for next-boot retry)`,
          );
        }
      }
    }
    // 이후 모든 dual-write가 write-시점 워터마크(lamport+stateHash)를 싣고(§6.4c),
    // shutdown flush는 durable로 승격된다(§6.4b).
    channelStateWriter.enableEventLogDualWrite({
      stamp: (s) => stampWatermark(s, channelEventLog.lamportHwm),
      durableFlush: true,
    });
    channelEventLogDeps = {
      log: channelEventLog,
      snapshots: channelSnapshots,
      genesisRef: manifest.genesisRef,
      reseedRefs: manifest.reseedRefs,
      machineId: migration.machineId,
    };
    // §6.4a: 활성 formatVersion을 노출값으로 확정(로그 모드 활성 지점). fail-open
    // 경로(catch)는 이 줄에 도달하지 않으므로 undefined로 남아 ping이 필드를 뺀다.
    activeEventLogFormatVersion = manifest.formatVersion;
    log('info', `event log active (detection=${migration.detection}, lamport hwm=${channelEventLog.lamportHwm}, seg=${manifest.activeSegment})`);
  } catch (err) {
    if (logCanonical) {
      // fail-closed(패널 CL-1, 2-MODEL): 로그가 정본으로 활성된 뒤의 실패(open 절단
      // 실패·스냅샷 스토어 등)에서 레거시 커밋 경로로 계속하면, 로그에만 커밋된
      // 최신 채널 상태를 버리고 stale channels.json 위에 새 mutation을 쌓는
      // split-brain이 된다. 데몬 부트를 실패시키는 것이 조용한 데이터 유실보다 낫다.
      log('error', 'event log boot gate failed AFTER manifest activation — fail-closed:', err);
      throw err;
    }
    // fail-open: 마이그레이션 중단(§6.1-3)은 레거시 무손상·manifest 미기록이므로,
    // 이번 부트는 레거시 커밋 경로로 계속하고 다음 부트가 재시도한다(가용성 우선).
    // 조용히 로그 모드로 진행하는 것(§6.1-1 (c) fail-safe 위반)이 아니라 그 반대다.
    log('error', 'event log boot gate failed — legacy channels.json commit path for this boot:', err);
    channelSnapshotStoreRef = null;
  }
  // Principal registry (R2). Like channels, it writes its own file
  // (principals.json), so registry corruption does not spill into
  // session/channel state. The constructor backfills every pane-agent to stale
  // + seeds human:me (on restart the daemon cannot prove pane liveness, so only
  // a renderer re-registration brings it back to live). Constructed BEFORE the
  // channel service since 1b injects its display lookup below.
  const principalStateWriter = new PrincipalStateWriter(wmuxDir);
  const principalService = new PrincipalService({ writer: principalStateWriter });
  // Declared here (not at its construction site further down) so the channel
  // service's retention-anchor closure below can read it late-bound: the
  // channel service is built first, but the boot retention sweep also runs
  // before WorkTaskService exists, and a `let` in the temporal dead zone would
  // throw inside that sweep instead of reading `null`.
  let workTaskService: WorkTaskService | null = null;
  const channelService = new ChannelService({
    writer: channelStateWriter,
    // 이벤트로그 커밋 경로(§5) — 부트 게이트 성공 시에만. 실패 시 레거시 경로 유지.
    ...(channelEventLogDeps ? { eventLog: channelEventLogDeps } : {}),
    companyId: DEFAULT_COMPANY_ID,
    // 1b (server-owned roster identity): member rows derive their display
    // name from the principal registry at create/join/invite time.
    resolvePrincipalDisplay: (principalId) => principalService.find(principalId)?.display,
    // 1b/1d bridge (review F1/F2): CLI self-joins resolve their pane
    // principal from the verified pty so the seat gets the registry
    // display / canonical auto-name instead of an opaque ptyId. O(n) over
    // a small registry, called once per join.
    resolvePrincipalByPtyId: (ptyId) => {
      const rec = principalService.list().find((r) => r.ptyId === ptyId);
      return rec
        ? {
            id: rec.id,
            ...(rec.display ? { display: rec.display } : {}),
            ...(rec.memberId ? { memberId: rec.memberId } : {}),
          }
        : undefined;
    },
    // A1 (pane-pinned mentions): prove a mention's paneId is a pane OF the
    // mentioned workspace, and hand back the pty that would act on it. The
    // rules — and why ownership and liveness come from different authorities —
    // live in `resolvePanePin`, which is pure so they are testable without a
    // daemon. This is only the wiring.
    //
    // Liveness comes from the session table rather than the registry's
    // `liveness` field on purpose: the daemon backfills every pane-agent to
    // `stale` on its own restart, and only a renderer can undo that. An IDLE
    // agent never emits, so nothing re-registers it — reading that field made
    // a pin aimed at an idle agent refused forever after a restart.
    resolvePanePrincipal: (workspaceId, paneId) =>
      resolvePanePin(
        {
          findPrincipal: (id) => principalService.find(id),
          sessionState: (ptyId) => sessionManager.getSession(ptyId)?.meta.state,
        },
        workspaceId,
        paneId,
      ),
    // U5 archive-authz (KTD-F): the CEO override is gated on this field.
    // Nothing sets a CEO workspace yet, so we pass `undefined`
    // (creator-only archive) until the company-mode config key lands. The gate in
    // `ChannelService.archive()` is already wired and will activate
    // automatically once a real value is plumbed in.
    ceoWorkspaceId: undefined,
    // Channel retention policy (config.json → channels). Absent slice falls
    // back to the shared defaults inside the service.
    ...(config.channels
      ? {
          trashTtlHours: config.channels.trashTtlHours,
          autoTrashArchivedHours: config.channels.autoTrashArchivedHours,
        }
      : {}),
    // Retention anchor — the purge pass must not destroy a channel an OPEN
    // mission still links to (the mission row's `#` would die with
    // CHANNEL_NOT_FOUND). Late-bound on purpose: WorkTaskService is built after
    // this service, so the closure reads the binding at sweep time and treats
    // "not built yet / log unavailable" as "nothing anchored".
    isChannelRetained: (channelId) => workTaskService?.hasOpenTaskForChannel(channelId) === true,
    // #1920 — a fan-out worker may join its own mission channel. Late-bound
    // for the same reason as the anchor above; before WorkTaskService is up
    // (or on a legacy boot) nobody holds such a seat.
    isMissionTaskSeat: (channelId, workspaceId) =>
      workTaskService?.isMissionTaskSeat(channelId, workspaceId) === true,
    emit: (event) => {
      // Wrap the ChannelMessageEvent in the canonical DaemonEvent envelope
      // before broadcasting on the control pipe. The helper lives in
      // `src/daemon/channels/channelEventEnvelope.ts` and is unit tested
      // for shape stability — the prior producer emitted a raw event,
      // which the main-side consumer never matched, silently dropping
      // every channel.message fan-out (plan R2).
      try {
        if (event.type === 'channel.catalog') {
          // A1 — catalog/membership lifecycle rides the same bridge as a posted
          // message; the main-side DaemonClient switch routes each by `type`.
          pipeServer.broadcast(wrapChannelCatalogEnvelope(event));
        } else {
          pipeServer.broadcast(wrapChannelMessageEnvelope(event));
          // Channels v2 wake fast-path: a fresh post means someone may owe a
          // read — sweep soon instead of waiting for the next 15 s tick.
          // Correctness never depends on this (pull path owns it).
          channelWakeWorkerRef?.notifyChannelActivity();
        }
      } catch (err) {
        const ref = event.type === 'channel.catalog' ? event.channelId : `${event.channelId}#${event.seq}`;
        log('warn', `channel emit failed for ${ref}:`, err);
      }
    },
  });

  // Phone channel Inbox (contract §9) — the web server's channels seam. Always
  // filled here: this runs before registerRpcHandlers (one of the two web
  // server construction sites) and before the boot restore, so both production
  // sites are always wired.
  channelPhoneApi = makeChannelPhoneApi(channelService);

  // Channel retention sweep — auto-trash (off unless configured) + trash purge.
  // Boot pass plus an hourly timer (same shape as the A2A/WorkTask projection
  // GC below): the pre-existing empty-channel reaper only runs at `load()`,
  // which never fires on a daemon that stays up for weeks. `unref` so the sweep
  // can't hold the event loop open. Failures are logged, never fatal —
  // retention is housekeeping, and the next tick retries.
  const runChannelRetentionSweep = (): void => {
    void channelService
      .sweepRetention()
      .then(({ trashed, destroyed, failed }) => {
        if (trashed.length > 0 || destroyed.length > 0) {
          log(
            'info',
            `channel retention sweep: ${trashed.length} auto-trashed, ${destroyed.length} destroyed`,
          );
        }
        // A refusal the sweep swallows silently would repeat every hour with no
        // trace, so a stuck channel stays invisible forever. Warn, never throw.
        if (failed.length > 0) {
          log(
            'warn',
            `channel retention sweep: ${failed.length} op(s) failed — ` +
              failed.map((f) => `${f.op} ${f.id}: ${f.code}`).join(', '),
          );
        }
      })
      .catch((err) => log('warn', 'channel retention sweep failed:', err));
  };
  // NOTE: the sweep is DEFINED here (it closes over channelService) but ARMED
  // below, after WorkTaskService boot. `isChannelRetained` reads the
  // `workTaskService` binding, which is still null at this point — arming here
  // would run the boot sweep with every mission anchor reporting "not
  // retained", so the very protection it adds would be off for the one sweep
  // most likely to find expired trash. Legacy boots (no event log, service
  // never created) reach the arming site too, where null then correctly means
  // "no missions exist this boot".

  // ── A2A 태스크 데몬 정본 (envelope PR4 §5 D11 — 공유 로그) ──────────────
  // 채널과 **단일 AppendOnlyLog 인스턴스를 공유**한다(§2.1 단일 논리 스트림 —
  // lamport는 데몬 전역 단일 시계. 같은 events/에 인스턴스를 둘 열면 hwm이
  // 갈라져 lamport가 중복 발급된다). machineId도 게이트 산출물 재사용. 양쪽
  // replay는 각자 domain 필터로 자기 레코드만 소비한다(ChannelService :2560,
  // A2aTaskService.restoreFromLog). 부트 게이트가 비활성(레거시 fail-open)이면
  // A2A도 렌더러-only degrade — a2aSlice 30분 GC의 역사적 best-effort와 동형.
  let a2aTaskService: A2aTaskService | null = null;
  if (channelEventLogDeps) {
    try {
      const svc = new A2aTaskService({
        log: channelEventLogDeps.log,
        origin: { machineId: channelEventLogDeps.machineId, daemonEpoch: CHANNELS_EPOCH },
        supervisorGrant: () => a2aSupervisorGrant.get(),
      });
      svc.restoreFromLog(); // 크로스-재시작: 태스크 projection 복원(비내구→내구 전환의 핵심 가치)
      a2aTaskService = svc;
      // A(패널): projection GC 주기 배선 — 렌더러 a2aSlice(useRpcBridge 5분 타이머)와
      // 동형. 이게 없으면 종단 태스크가 projection Map에 영구 적재된다(부트 GC는
      // restoreFromLog가 1회 수행하나 런타임 누적은 주기 GC 몫). unref로 이벤트
      // 루프를 붙잡지 않는다. 로그 상주분 절단은 §9 컴팩션 소관(별도).
      const a2aGcInterval = setInterval(() => {
        svc.gcTerminalTasks();
      }, 5 * 60 * 1000);
      a2aGcInterval.unref();
      // Retention (#3068): off unless Settings wrote a number of days. Read on
      // every sweep, so a change applies without a daemon restart.
      const a2aRetentionInterval = setInterval(() => {
        void sweepA2aRetention(svc).catch((err) => log('warn', 'A2A retention sweep failed:', err));
      }, A2A_TASK_RETENTION_SWEEP_MS);
      a2aRetentionInterval.unref();
      log('info', `A2A task service active (shared log, tasks=${svc.taskCount})`);
    } catch (err) {
      // 서비스 복원 실패는 파국이 아니다 — A2A는 역사적으로 best-effort 비내구.
      // 렌더러-only로 degrade한다(a2aTaskService=null → 핸들러가 폴백 응답).
      log('warn', 'A2A task service unavailable — degrading to renderer-only A2A:', err);
    }
  } else {
    log('warn', 'A2A task service skipped — event log inactive this boot (legacy path)');
  }

  // ── WorkTask 미션 채널 데몬 정본 (J0 — 공유 로그) ─────────────────────
  // A2aTaskService와 동일하게 채널·A2A와 단일 AppendOnlyLog 인스턴스를 공유한다
  // (§2.1 단일 논리 스트림). replay는 domain:'task' 필터로 자기 레코드만 소비.
  // 부트 순서 고정(§1): replay → reconcile(양방향) → closed GC. 로그 미가용이면
  // 미션 RPC는 fail-closed(null → 핸들러가 명시 에러). await 부트는 register
  // 배선 전에 완료돼야 reconcile이 채널 상태를 정리한 뒤 첫 RPC를 받는다.
  // (The declaration is hoisted above the channelService construction — the
  // retention-anchor closure dereferences it lazily.)
  if (channelEventLogDeps) {
    try {
      const svc = new WorkTaskService({
        log: channelEventLogDeps.log,
        channels: channelService,
        origin: { machineId: channelEventLogDeps.machineId, daemonEpoch: CHANNELS_EPOCH },
        // 데몬은 오늘 ceoWorkspaceId를 알지 못한다(ChannelService.archive와 동일).
        // CEO 예외 활성은 배선 후속.
        ceoWorkspaceId: undefined,
        // §5 배타 불변식의 realpath 해석기. 경로가 디스크에 실존하면 심링크를 풀고,
        // 부재면(fs 예외) 원본을 반환해 순수 문자열 정규화로 폴백한다.
        realpath: (p: string): string => {
          try {
            return fs.realpathSync(p);
          } catch {
            return p;
          }
        },
      });
      await svc.boot();
      workTaskService = svc;
      // closed GC 주기 배선(A2A projection GC와 동형). 부트 GC는 boot()가 1회 수행,
      // 런타임 누적은 주기 GC 몫. unref로 이벤트 루프를 붙잡지 않는다.
      const workTaskGcInterval = setInterval(() => {
        svc.gcClosedTasks();
      }, 60 * 60 * 1000);
      workTaskGcInterval.unref();
      log('info', `WorkTask mission service active (shared log, tasks=${svc.taskCount})`);
    } catch (err) {
      log('warn', 'WorkTask mission service unavailable — mission RPCs will fail closed:', err);
    }
  } else {
    log('warn', 'WorkTask mission service skipped — event log inactive this boot (legacy path)');
  }

  // Arm the channel retention sweep (defined above). Both branches of the
  // WorkTaskService gate have run, so `workTaskService` is either the live
  // service or definitively null — either way `isChannelRetained` now answers
  // truthfully, and the boot sweep cannot destroy a channel an open mission
  // still anchors.
  runChannelRetentionSweep();
  const channelRetentionInterval = setInterval(runChannelRetentionSweep, 60 * 60 * 1000);
  channelRetentionInterval.unref();

  // Channels v2 Step 3a — the wake worker (see channelWakeWorker.ts for the
  // full strategy stack + safety rules). Adapters keep it decoupled: session
  // views come from the manager's live list, the workspace binding is the
  // SAME env-record read the Step 0 stamping uses, and writes go through the
  // session's PTY exactly like client keystrokes.
  channelWakeWorkerRef = new ChannelWakeWorker({
    memberWorkspaces: () => channelService.memberWorkspaces(),
    // One delivery at a time into a pane (paneDeliveryLock.ts): a nudge does
    // not wait for it; a held pane is tried again on a later tick.
    paneLock: async (id) => {
      const token = await paneLocks.acquire(id, { key: 'daemon:channel wake' }, 0);
      if (!token) return null;
      await unsentPasteHolds?.free(id).catch(() => false);
      return () => paneLocks.release(id, token);
    },
    // #3393 — a pane holding an earlier paste left unsubmitted gets no nudge; a nudge left in the box records one.
    unsentPaste: { held: (id) => unsentPasteHolds?.heldFor(id, 'channel wake nudge') === true, wrote: (id) => unsentPasteHolds?.wrote(id), record: recordUnsent },
    unreadFor: (ws) => channelService.unreadFor(ws),
    // A nudge that never landed must not leave the message it announced sitting
    // at 'pending' forever — the push half used to drop that outcome on the
    // floor. Fire-and-forget by contract: the wake tick must not wait on a
    // channel lock, and a failure here is bookkeeping, never delivery.
    onNudgeOutcome: (outcome) => {
      void channelService
        .noteNudgeOutcome({
          channelId: outcome.channelId,
          workspaceId: outcome.workspaceId,
          memberId: outcome.memberId,
          fromSeqExclusive: outcome.fromSeqExclusive,
          toSeqInclusive: outcome.toSeqInclusive,
          ok: outcome.ok,
        })
        .catch(() => undefined);
    },
    // R2: the registry supplies the member's last PTY coordinate even after
    // restart backfill marks it stale. listLiveSessions below is the daemon-
    // owned liveness authority: only attached/detached sessions enter the
    // target snapshot, so a genuinely dead coordinate still falls back.
    principalPtyIdOf: (principalId) => principalService.ptyIdOf(principalId),
    listLiveSessions: () =>
      sessionManager.listLiveSessions().map((meta) => ({
        id: meta.id,
        // A pane whose agent returned to the shell is a shell, whatever it
        // last ran — see wakeAgentSlug for the marker/process precedence.
        ...(() => {
          const agent = wakeAgentSlug(
            meta.lastDetectedAgent as string | undefined,
            sessionManager.getSession(meta.id)?.promptLog.commandRunningIfKnown(),
            agentProcessTracker.identityFor(meta.id),
          );
          return agent !== undefined ? { lastDetectedAgent: agent } : {};
        })(),
        // Fail SAFE on a broken/missing timestamp (GLM review): a NaN getTime()
        // must not become 0, which reads as "quiet since the epoch" and makes
        // the pane permanently pass the quiet gate (perpetual nudge candidate).
        // Unknown last-activity ⇒ treat as JUST active ⇒ the quiet gate holds
        // off — the accelerator stays silent, the pull path still owns delivery.
        lastActivityMs: (() => {
          const t = new Date(meta.lastActivity).getTime();
          return Number.isFinite(t) ? t : Date.now();
        })(),
        // Same env-record binding the Step 0 stamping reads (main stamps
        // WMUX_WORKSPACE_ID into the session env at spawn; the daemon
        // persists it) — meta already carries env, no getSession round-trip.
        workspaceId: (meta.env?.[ENV_KEYS.WORKSPACE_ID] ?? '').trim(),
        // Dogfood G5: a recovered session still in deferred-output mode is
        // bookkept live but renders nothing and holds no agent — the worker
        // must never spend nudges on it.
        deferred: sessionManager.getSession(meta.id)?.deferred === true,
        // Activating the output (a web stream can do it) is not the agent
        // coming back: the pane stays excluded until its agent is seen.
        recoveredAgentUnconfirmed: sessionManager.getSession(meta.id)?.recoveredAgentUnconfirmed === true,
        // Attached ⇔ a renderer holds this session ⇔ the Stop-hook mention
        // path can deliver to Claude panes. Detached (headless) Claude panes
        // are the worker's job (Codex round-3).
        attached: meta.state === 'attached',
      })),
    // Contract: this MAY throw (a pane can die between target selection and
    // the write; writing a destroyed PTY stream throws synchronously — and a
    // session GONE from the manager throws here explicitly, because a silent
    // no-op would let inject() report success and burn the nudge budget with
    // zero bytes delivered, Codex re-review). Do NOT swallow either case —
    // the worker catches the throw itself, treats it as failed delivery, and
    // PRESERVES the budget for a retry (G5: never spend nudges into a void).
    // Its timer entry points are also guarded, so a throw can never escape
    // into the event loop.
    write: (sessionId, data) => {
      const managed = sessionManager.getSession(sessionId);
      if (!managed) throw new Error(`session ${sessionId} is gone`);
      managed.ptyProcess.write(data);
      // ChannelWakeWorker sends text and Enter separately. The text write is a
      // draft; its later CR is the submitted turn boundary noteInput detects.
      managed.bridge.noteInput(data);
    },
    // Envelope discipline (channelEventEnvelope.ts, plan R2 lesson): the
    // control pipe carries DaemonEvent {type, sessionId, data} — a raw
    // payload broadcast would be silently unmatched by DaemonClient's
    // switch, which is exactly how channel.message was once lost. The
    // worker's one broadcast today is nudge exhaustion (human handoff).
    broadcast: (event) => {
      if (event['type'] === 'channel.nudgeExhausted') {
        pipeServer.broadcast({ type: 'channel.nudgeExhausted', sessionId: '', data: event });
      }
    },
    log: (level, message) => log(level, message),
    now: () => Date.now(),
    // A nudge ends with an Enter; an approval waiting on a human is quiet, so
    // the quiet gate alone would press it. Hold on a pending approval record,
    // a pane blocked on a human, or a dialog on the visible screen.
    usageLimited: (id) => usageLimits?.holds(id) === true,
    approvalBlocked: (id) =>
      sessionManager.getSession(id)?.bridge.isAwaitingHuman() === true
      || approvalRegistry?.list().pending.some((request) => request.sessionId === id) === true,
    // The worker logs a held nudge once per pane while the verdict holds. No
    // person waits on a nudge, so the read may take longer.
    folderTrustVerdict: (id) => folderTrustState({ getSession: (sid) => sessionManager.getSession(sid), timeoutMs: FOLDER_TRUST_DELIVERY_BUDGET_MS }, id),
    screenShowsApproval: async (id) => {
      const frame = await renderPaneScreen(() => sessionManager.getSession(id), generateTextSnapshot, { reuse: true });
      if (!frame || frame.rows.every((row) => !row.trim())) return null;
      return screenShowsAgentDialog(frame.rows);
    },
    // Deliveries wait for a verified agent process, the same check main runs.
    // Unanswerable (the RPC scope not set up yet) holds the nudge.
    agentPresent: async (id, check) => {
      const p = deliveryPresenceRef ? await deliveryPresenceRef(id, check) : null;
      if (!p) return { present: false };
      return p.tier === 'none' ? { present: false, ...(p.pasteShown ? { pasteShown: true } : {}) } : { present: true, full: p.input === 'full' };
    },
  });
  // app-weight P1-1: cadence from config (default 15 s; clamped 5–120 s), or
  // 3 s (clamped 2–120 s) while the native process table serves the sweep.
  const processMonitor = new ProcessMonitor(
    (config.daemon.livenessIntervalSec ?? 15) * 1000,
    (config.daemon.nativeLivenessIntervalSec ?? 3) * 1000,
  );
  // An agent's watch has a key of its own, which is no session's.
  processMonitor.holdBack((id) => (sessionManager.getSession(id)?.ptyProcess as TerminalPty | undefined)?.handover?.isLeft() ?? false);
  // Resume-chip edge trigger: watches the agent process (claude/codex) inside
  // interactive panes so the chip can gate on process truth instead of the
  // decaying activity heuristic. Rides processMonitor's existing batch.
  const agentProcessTracker = new AgentProcessTracker(processMonitor, undefined, undefined, undefined, {
    // #1727 — a WSL pane's agent is a Linux process: attributed from its own
    // hook's report (onAuthorityTouched), watched from inside the distro.
    isWslSession: (id) => !!sessionManager.getSession(id)?.meta.wslTarget,
    watcher: new WslPidWatcher(),
    isRunning: (agent) => checkWslAgentRunning(agent),
  });
  claudePid = (id) => (agentProcessTracker.identityFor(id)?.slug === 'claude'
    ? identifiedAgentPid(agentProcessTracker.identityFor(id), agentProcessTracker.pidFor(id)) : undefined);
  wslAgentFor = (id) => {
    const agent = agentProcessTracker.wslAgentFor(id);
    const slug = agentProcessTracker.identityFor(id)?.slug;
    return agent && slug ? { pid: agent.pid, start: agent.start, bootId: agent.bootId, slug, ancestors: [] } : undefined;
  };
  // The operator's custom agents (Settings → Roles & fan-out): a pane running
  // one is labelled with its name. Read from main's file, never written here.
  const customAgentNames = new CustomAgentNames(getWmuxDir());
  agentProcessTracker.setCustomAgentNames(() => customAgentNames.names());
  agentProcessTracker.setCustomAgentSpecs(() => customAgentNames.specs());
  // Each pane's bridge reads the custom agent the tracker watches alive in it
  // (its OSC 7501 reports and, when its definition says so, its title spinner).
  const installCustomAgentSource = (id: string): void => {
    sessionManager.getSession(id)?.bridge.setCustomAgentSource(() => agentProcessTracker.customAgentFor(id));
  };
  for (const session of sessionManager.listSessions()) installCustomAgentSource(session.id);
  agentProcessTracker.setCustomAgentExitListener((id) => {
    sessionManager.getSession(id)?.bridge.noteCustomAgentEnded();
    selfReportGate?.forgetSession(id);
  });
  agentProcessTracker.setCustomAgentStartListener((id) => {
    const managed = sessionManager.getSession(id);
    managed?.bridge.noteCustomAgentStarted();
    // Live again: the recovered pane's offer is spent, and this start is the
    // one a later restart offers to resume.
    recoveredCustomAgents.delete(id);
    const spec = agentProcessTracker.customAgentFor(id);
    if (managed && spec) {
      managed.meta.lastCustomAgent = { stem: spec.stem, name: spec.name, at: Date.now() };
      stateWriter.saveImmediate(buildState(sessionManager));
    }
  });
  sessionManager.on('session:created', (payload: { session: { id: string } }) => installCustomAgentSource(payload.session.id));
  // Agent self-report (experimental): main forwards a report with the pane it
  // resolved from the caller's pid and how it checked that pid. Applied only
  // while a custom agent is live in the pane and the caller is that agent or
  // runs under it (shared/agentSelfReport.ts lists every check).
  const reportGate = new SelfReportGate({
    pane: (id) => {
      const managed = sessionManager.getSession(id);
      return managed && (managed.meta.state === 'attached' || managed.meta.state === 'detached') ? managed.bridge : undefined;
    },
    registryAgentAlive: (id) => {
      const identity = agentProcessTracker.identityFor(id);
      return identity?.alive === true && identity.slug !== undefined;
    },
    customAgentPid: (id) => agentProcessTracker.customAgentPidFor(id),
    // A process table that cannot be read does not tell: refused, never applied.
    ancestry: (callerPid, agentPid) => agentProcessTracker.ancestryOf(callerPid, agentPid).catch(() => 'uncertain' as const),
  });
  selfReportGate = reportGate;
  pipeServer.onRpc(DAEMON_AGENT_REPORT_METHOD, async (params) => reportGate.handle(params));
  // Whether a session is a WSL pane whose agent is live right now, for main's
  // browser-identity check of a WSL pane (Windows cannot walk Linux processes,
  // so main asks the daemon, which follows that agent from inside the distro).
  pipeServer.onRpc('session.wslAgentLive', async (rawParams) => {
    const id = typeof (rawParams as { sessionId?: unknown }).sessionId === 'string'
      ? (rawParams as { sessionId: string }).sessionId
      : '';
    const live = id.length > 0
      && !!sessionManager.getSession(id)?.meta.wslTarget
      && agentProcessTracker.hasLiveWslAgent(id);
    return { live };
  });
  // main's stop of a factory worker whose task ended: the pane's verified
  // claude and everything below it stop; the shell, the session and its
  // resume binding stay (agentStop.ts). The app's own process only.
  pipeServer.onRpc('session.stopAgent', async (rawParams, ctx) => {
    if (!pipeServer.isFirstParty(ctx.clientId)) return { ok: false, code: 'not_authorized' };
    const id = typeof (rawParams as { sessionId?: unknown }).sessionId === 'string'
      ? (rawParams as { sessionId: string }).sessionId
      : '';
    const managed = id ? sessionManager.getSession(id) : undefined;
    if (!managed) return { ok: false, code: 'no_session' };
    if (managed.meta.exec) return { ok: false, code: 'unsupported' };
    // Additive: main's idle stop of a reported worker stops only while the
    // pane's turn is over by the daemon's own state, checked right before the
    // first signal; otherwise `turn_open` and nothing is signalled.
    const stillIdle = (rawParams as { ifTurnClosed?: unknown }).ifTurnClosed === true
      ? () => {
        const bridge = sessionManager.getSession(id)?.bridge;
        return !!bridge && paneTurnClosed({ agentStatus: bridge.getAgentStatus(), turnOpen: bridge.isTurnOpen() });
      }
      : undefined;
    if (managed.meta.wslTarget) {
      // #2261 — a WSL agent attributed from its own hook is stopped inside the
      // distro; one never attributed stays unsupported (main closes its pane).
      const wslAgent = agentProcessTracker.wslAgentFor(id);
      if (!wslAgent) return { ok: false, code: 'unsupported' };
      if (stillIdle && !stillIdle()) return { ok: false, code: 'turn_open' };
      try {
        const r = await stopWslAgent(wslAgent);
        // Gone (stopped now, or before the stop found it): the next session
        // list reports it so, not the WSL watcher's next poll.
        if (r.ok) agentProcessTracker.noteWslAgentGone(id, wslAgent);
        return r;
      } catch {
        return { ok: false, code: 'unknown' };
      }
    }
    try {
      return await stopAgentTree({
        tree: () => agentProcessTracker.agentProcessTree(id, 'claude'),
        stillRunning: (entries) => agentProcessTracker.liveness(entries),
        kill: (pid, signal) => process.kill(pid, signal),
        ...(stillIdle ? { stillIdle } : {}),
      });
    } catch {
      return { ok: false, code: 'unknown' };
    }
  });
  // The user's "Continue on <account>": the pane's own Claude conversation is
  // copied to the account's config dir and resumed there in the same pane
  // (continueOnAccount.ts). main resolves the account to its directory.
  // `copyOnly` (a pane that cannot switch in place): only the copy; main opens the new pane.
  const continueOnAccountRpc = (copyOnly: boolean): Parameters<typeof pipeServer.onRpc>[1] => async (rawParams, ctx) => {
    if (!pipeServer.isFirstParty(ctx.clientId)) return { ok: false, code: 'not_authorized' };
    const p = rawParams as { sessionId?: unknown; configDir?: unknown; wslNewPane?: unknown };
    const id = typeof p.sessionId === 'string' ? p.sessionId : '';
    const configDir = typeof p.configDir === 'string' ? p.configDir : '';
    if (!id || !sessionManager.getSession(id)) return { ok: false, code: 'no_session' };
    // A sign-in variable the pane spawned with (or one not known either way)
    // stays its sign-in over a folder move: never moved in place. main then
    // copies only and opens a new pane on the account.
    if (!copyOnly && sessionManager.getSession(id)?.meta.signInEnv !== false) return { ok: false, code: 'env_sign_in' };
    try {
      const result = await continueOnAccount({
        pane: (sid) => sessionManager.getSession(sid)?.meta,
        liveAgent: (sid) => paneLiveAgent(sessionManager, agentProcessTracker, sid),
        turnClosed: (sid) => {
          const bridge = sessionManager.getSession(sid)?.bridge;
          if (!bridge) return false;
          const status = bridge.getAgentStatus();
          return bridge.isTurnOpen() !== true && status !== 'running' && status !== 'awaiting_input';
        },
        shellKind: (sid) => {
          const pane = sessionManager.getSession(sid);
          if (!pane || pane.meta.wslTarget) return null;
          const shell = classifyShell(pane.meta.cmd ?? '');
          if (shell === 'pwsh') return 'pwsh';
          if (shell === 'bash' || shell === 'zsh') return 'posix';
          return process.platform === 'win32' ? null : 'posix';
        },
        stopClaude: async (sid, stillIdle) => {
          if (!sessionManager.getSession(sid)?.meta.wslTarget) {
            return stopAgentTree({
              tree: () => agentProcessTracker.agentProcessTree(sid, 'claude'),
              stillRunning: (entries) => agentProcessTracker.liveness(entries),
              kill: (pid, signal) => process.kill(pid, signal),
              stillIdle,
            });
          }
          // #2261 — the Claude the pane's own hook reported, stopped inside the distro.
          const wslAgent = agentProcessTracker.wslAgentFor(sid);
          if (!wslAgent) return { ok: true, stopped: false };
          if (!stillIdle()) return { ok: false, code: 'turn_open' };
          const r = await stopWslAgent(wslAgent);
          if (r.ok) agentProcessTracker.noteWslAgentGone(sid, wslAgent);
          return r;
        },
        atFolderTrust: async (sid) =>
          (await trustRefusal(sessionManager, sid, 'continue on account', false)) !== null,
        // A WSL pane's wsl.exe has no Windows children to read: its shell runs
        // nothing once its tracked Claude is gone and its prompt (OSC 133,
        // promptRevision) says no command runs.
        paneFree: async (sid) => sessionManager.getSession(sid)?.meta.wslTarget
          ? !agentProcessTracker.wslAgentFor(sid)
          : sessionPaneFree(sessionManager, agentProcessTracker, sid),
        wsl: {
          agentTracked: (sid) => !!agentProcessTracker.wslAgentFor(sid),
          sourceReady: async (sid, binding) => {
            const meta = sessionManager.getSession(sid)?.meta;
            if (!meta?.wslTarget || !binding.wslTranscriptPath) return false;
            // The share is read only while the pane's wsl.exe runs: reading it starts a stopped distro.
            if (typeof meta.pid !== 'number' || !windowsPidAlive(meta.pid)) return false;
            const at = wslTranscriptSharePath(binding.wslTranscriptPath, binding.sessionId, meta.wslTarget, { env: meta.env });
            if (!at.ok) return false;
            const proof = await proveWslTranscriptPath(at);
            // A transcript Claude has not written yet has nothing to continue.
            return proof.ok && !proof.pending;
          },
          copy: async (sid, { configDir, plan, sessionId }) => {
            const meta = sessionManager.getSession(sid)?.meta;
            if (!meta?.wslTarget || !meta.cmd || typeof meta.pid !== 'number') return { result: 'failed', reason: 'not a WSL pane' };
            let share = false;
            try { share = accountFolderShares(configDir, 'claude'); } catch { /* unreadable: no mirror */ }
            return runWslAccountCopy({
              shell: meta.cmd,
              target: meta.wslTarget,
              hostPid: meta.pid,
              key: wslAccountHomeKey(configDir),
              share,
              suffix: meta.env?.WMUX_DATA_SUFFIX ?? '',
              accountScript: ensureWslAccountScript(getWmuxDir()),
              source: plan.source,
              project: plan.project,
              sessionId,
            });
          },
        },
        chatOwnsPane: (sid) => chatV2Host?.ownsPane(sid) === true,
        ...paneShellDeps((sid) => sessionManager.getSession(sid)),
        rebind: (sid, dir, binding) => {
          const meta = sessionManager.getSession(sid)?.meta;
          if (!meta) return null;
          const before = { env: meta.env, paneAccount: meta.paneAccount, resumeBinding: meta.resumeBinding };
          const restore = () => {
            meta.env = before.env;
            meta.paneAccount = before.paneAccount;
            meta.resumeBinding = before.resumeBinding;
          };
          // A WSL pane keeps the Windows folder too, marked, so its next spawn runs the account's home in the distro.
          meta.env = meta.wslTarget ? wslAccountEnv(meta.env, dir, meta.wslTarget) : { ...meta.env, CLAUDE_CONFIG_DIR: dir };
          // Not for a WSL pane: a chosen account is typed as its folder (withChosenAccountEnv), a Windows path there.
          if (!meta.wslTarget) meta.paneAccount = { vendor: 'claude' };
          meta.resumeBinding = { ...binding, ts: Date.now() };
          // Unpersisted, a restart would recover the pane on the old account.
          if (!stateWriter.saveImmediate(buildState(sessionManager))) { restore(); return null; }
          return () => { restore(); stateWriter.saveImmediate(buildState(sessionManager)); };
        },
        write: (sid, data) => {
          const pane = sessionManager.getSession(sid);
          if (!pane) return false;
          pane.ptyProcess.write(data);
          pane.bridge.noteInput(data);
          return true;
        },
      }, id, configDir, { copyOnly, wslNewPane: p.wslNewPane === true });
      // Copied for a new pane (`cwd` is what that pane needs): this one's work goes on there.
      if (result.ok && 'cwd' in result) authResume?.noteCopied(id);
      return result;
    } catch {
      return { ok: false, code: 'unknown' };
    }
  };
  pipeServer.onRpc('session.continueOnAccount', continueOnAccountRpc(false));
  // The same move, named apart so a main that relies on the sign-in check
  // above gets Unknown method from a daemon without it, never a move in place.
  pipeServer.onRpc('session.continueOnAccountV2', continueOnAccountRpc(false));
  // A method of its own, so a daemon without it answers Unknown method and
  // never moves the pane in place.
  pipeServer.onRpc('session.copyToAccountV1', continueOnAccountRpc(true));
  // #919 — re-evaluate canonical identity OUTSIDE `session:agent`: the tier
  // inputs change (attribution completes; a watched process dies) while no
  // detector event is in flight, and a wrong label would otherwise sit in
  // lastDetectedAgent until the next unrelated event. On the death edge the
  // pane's hook authority ALSO expires — the 30-min detector veto belongs to
  // the dead launch's generation, and left alone it would keep suppressing
  // every completion of a relaunched same-slug agent whose hooks are broken
  // (Codex #12). No identity-flip agent.event is fabricated (its lifecycle
  // status semantics would invent completions); the label self-heals through
  // activity.active / getAgentName on the next output burst.
  agentProcessTracker.setIdentityProbeGuard((sessionId) => {
    const managed = sessionManager.getSession(sessionId);
    const guard = managed?.bridge.captureIdentityProbe();
    if (!managed || !guard) return undefined;
    return { epoch: guard.epoch, isCurrent: () => sessionManager.getSession(sessionId) === managed && guard.isCurrent() };
  });
  // #2673 — a watched agent's death is checked for a relaunch only after the
  // pane's shell started a command since that agent was picked.
  agentProcessTracker.setLaunchCounter((sessionId) => sessionManager.getSession(sessionId)?.bridge.getCommandStarts());
  agentProcessTracker.setStateChangeListener((sessionId, state) => {
    // #3393 — the death edge, or a launch of a different process, clears a held pane.
    unsentPasteHolds?.agentState(sessionId, state.alive);
    if (!state.alive) hookIngest?.expireAuthorityFor(sessionId, state.slug);
    // #2673 — a launch edge that replaced a live process (the tracker found a
    // relaunch where its watched agent died) carries no death edge, so the
    // dead launch is retired here. Its hook authority expires, except an
    // entry the relaunch's own hooks touched since its command start.
    if (state.alive && state.replacedLive) {
      const launchAt = sessionManager.getSession(sessionId)?.promptLog.recent(256).filter((e) => e.type === 'command_start').pop()?.ts;
      hookIngest?.expireAuthorityFor(sessionId, undefined, launchAt);
    }
    if (!state.alive) automationEngine?.onAgentProcessExit(sessionId);
    // The agent that hit the limit is gone; a relaunch is a new agent.
    if (!state.alive || state.replacedLive) usageLimits?.drop(sessionId);
    if (!state.alive || state.replacedLive) signedOutPanes.drop(sessionId);
    if (!state.alive || state.replacedLive) authResume?.agentGone(sessionId);
    const resumablePid = state.alive && continuesAfterSignIn(state.slug) ? agentProcessTracker.pidFor(sessionId) : undefined;
    if (resumablePid !== undefined) authResume?.noteAgent(sessionId, resumablePid);
    // A lease belongs to the agent that claimed it: an exit or a relaunch ends it.
    leaseService?.agentState(sessionId, state);
    // A question its agent can no longer be waiting on stops holding the pane.
    if (!state.alive || state.replacedLive) reverifyAwaiting?.(sessionId);
    // An agent whose command line names its conversation (`--resume <id>`,
    // `resume <id>`, a pinned `--session-id <id>`) binds the pane to exactly that.
    if (state.alive && state.slug && resumeGrammarFor(state.slug)) {
      const pid = agentProcessTracker.pidFor(sessionId);
      if (pid !== undefined) bindFromAgentCommandLine?.(sessionId, state.slug, pid);
    }
    if (state.alive && state.slug && !resumeGrammarFor(state.slug)) {
      // No line to read, but its launch time still matters (Hermes binds the
      // conversation started after it).
      const pid = agentProcessTracker.pidFor(sessionId);
      if (pid !== undefined && agentProcessStart.get(sessionId)?.pid !== pid) {
        void readProcessStartMs(pid).then((startedAt) => {
          if (startedAt !== undefined && agentProcessTracker.pidFor(sessionId) === pid) agentProcessStart.set(sessionId, { pid, startedAt });
        }).catch(() => undefined);
      }
    }
    if (!state.alive) { agentCommandLineRead.delete(sessionId); agentLaunchFacts.delete(sessionId); agentProcessStart.delete(sessionId); }
    // A new agent in the pane counts its conversation starts from 0.
    if (!state.alive || state.replacedLive) { heldAgentStamps.delete(sessionId); heldSessionStarts.delete(sessionId); }
    // N4 — an agent that starts in a pane whose account is signed out gets
    // the notice now, not after its first turn fails. It still runs: the pane
    // is the user's own. Once per agent process (the tracker re-emits alive);
    // a scheduled run was already checked before its launch, and a WSL pane's
    // agent signs in inside Linux, which a host probe cannot see.
    if (!state.alive) loginCheckedProcess.delete(sessionId);
    if (state.alive && isAuthLostAgent(state.slug)) {
      const managed = sessionManager.getSession(sessionId);
      const pid = agentProcessTracker.pidFor(sessionId);
      if (managed && pid !== undefined && loginCheckedProcess.get(sessionId) !== pid && !managed.meta.wslTarget && !isWslShell(managed.meta.cmd)
        && automationEngine?.ownsPane(sessionId) !== true && !isBrainPty({ id: sessionId, env: managed.meta.env })) {
        loginCheckedProcess.set(sessionId, pid);
        const agent = state.slug;
        void agentLoginGate.check(agent, managed.meta.env).then((signedIn) => {
          if (signedIn === true) noteAuthWorks?.(agent, managed.meta.env);
          else if (signedIn === false && sessionManager.getSession(sessionId) === managed && agentProcessTracker.pidFor(sessionId) === pid) noteAuthLost?.(sessionId, agent, managed.meta.env, 'start');
        });
      }
    }
    // A Codex launch edge opens a fresh cwd-bind window; a death edge closes it.
    codexCwdBinder?.reset(sessionId);
    codexProcessStart.delete(sessionId);
    if (state.alive && state.slug === 'codex') {
      codexCwdBinder?.arm(sessionId);
      const pid = agentProcessTracker.pidFor(sessionId);
      if (pid !== undefined) {
        void readProcessStartMs(pid).then((startedAt) => {
          if (startedAt !== undefined && agentProcessTracker.pidFor(sessionId) === pid) codexProcessStart.set(sessionId, startedAt);
        });
      }
    }
    // A pane whose status the HOOK owns has exactly two settle paths: the Stop
    // hook, and this edge. An agent killed mid-turn (double Ctrl+C, /exit, a
    // crash) sends no Stop, and byte silence no longer clears a hook-governed
    // pane — so without this broadcast the dot would stay lit until the
    // authority TTL. Sent on the death edge only; `alive:true` is the launch
    // edge and settles nothing. The renderer also drops the pane's agent row
    // on it.
    const exitEvent = agentProcessExitEvent(sessionId, state);
    if (exitEvent) pipeServer.broadcast(exitEvent);
    // A named agent's launch edge is the process evidence that consumes a
    // recovered pane's resume offer (the banner path leaves it to the process
    // or hook tier). Done here, not left to liveRecoveryHint's next read: an
    // agent launched and exited between two reads would leave the old offer
    // and binding standing for the next reconnect.
    if (state.alive && state.slug) {
      recoveredAgentShellIds.delete(sessionId);
      recoveredResumeBindings.delete(sessionId);
      spendContinue(sessionManager, stateWriter, sessionId);
      recoveredCustomAgents.delete(sessionId);
    }
    const managed = sessionManager.getSession(sessionId);
    if (!managed) return;
    // A registry agent started after the pane's custom one: a restart offers
    // that agent, not the custom one's picker.
    if (state.alive && state.slug && forgetCustomAgentOnRegistryStart(managed.meta)) {
      stateWriter.saveImmediate(buildState(sessionManager));
    }
    if (state.alive) sessionManager.confirmAgent(sessionId);
    // A slugless pick (a `tail -f`, an unknown child) that dies while the
    // screen names an agent: arm() skipped probing while that pick read
    // alive, so an agent launched in the meantime was never attributed.
    // Probe again, or the launch edge that consumes the recovery offer and
    // names the pane never comes.
    if (!state.alive && state.slug === undefined && managed.bridge.getLastAgent()) {
      agentProcessTracker.arm(sessionId, managed.meta.pid);
    }
    // A death edge, or a launch edge for a different agent than the last one
    // seen here, ends the previous agent's running episode.
    // The bridge validates the observation before retiring a previous owner,
    // so a stale async probe cannot invalidate the replacement launch.
    // The process truth the bridge's running-title path reads.
    managed.bridge.noteAgentProcess({ ...state, pid: agentProcessTracker.pidFor(sessionId) });
    const screenSlug = managed.bridge.getLastAgent();
    const canonical = canonicalIdentityFor(
      agentProcessTracker,
      sessionId,
      screenSlug ? agentDisplayToSlug(screenSlug) : undefined,
    );
    // Same rule as the live banner site: on the exit edge the dead process
    // no longer counts, so the screen's last guess would otherwise rename the
    // pane to whatever row scrolled by last.
    if (recordPaneIdentity(managed.meta, canonical, Date.now())) {
      stateWriter.saveImmediate(buildState(sessionManager));
    }
  });

  // LanLink PR-4 — the network surface. An ISOLATED net.Server (its OWN admission
  // counters, never the control pipe's = G1) bound to the configured NIC, with
  // PIN-EKE pairing + AEAD + an allow-list router. `enabled` defaults OFF, so a
  // listener exists only after the user opts in via Settings. Inbound messages
  // decode -> sanitize -> LanLinkInbox.append (the PR-2 durable inbox) -> the SAME
  // `lanlink.remote.received` nudge the dev __lanlink.inject fires. execute is
  // physically impossible — the daemon imports 0 of the execute machinery
  // (daemonExecuteWall.test.ts). The peer store's live-eviction guard reads back
  // through the server lazily, to break the construction cycle.
  const lanLinkPeers = new PeerStore(wmuxDir, {
    isLive: (uuid) => lanLinkServerRef?.hasLiveConn(uuid) ?? false,
  });
  const lanLinkServer = new LanLinkServer({
    inbox: lanLinkInbox,
    controller: lanLinkController,
    peers: lanLinkPeers,
    selfName: os.hostname(),
    nudge: (seq) =>
      pipeServer.broadcast({
        type: 'lanlink.remote.received',
        sessionId: LANLINK_SENTINEL_SESSION_ID,
        data: { seq },
      }),
    // A nudge only: the UI re-reads `lanlink.status`.
    onStatusChange: () =>
      pipeServer.broadcast({
        type: 'lanlink.status.changed',
        sessionId: LANLINK_SENTINEL_SESSION_ID,
        data: {},
      }),
  });
  lanLinkServerRef = lanLinkServer;

  // Cross-host A2A — a DEDICATED HTTPS listener (not the phone web server),
  // OFF until enabled in Settings. Its stores live under <wmux dir>/a2a. A
  // failure here must not take the daemon down: the `a2a.remote.*` RPCs then
  // stay unregistered and Settings shows the section as unavailable.
  try {
    const a2aDir = path.join(wmuxDir, 'a2a');
    const a2aLog = (level: 'info' | 'warn' | 'error', msg: string): void => log(level, msg);
    const a2aPeers = new A2aPeerStore({ dir: a2aDir, log: a2aLog });
    // The delivery layer (below) ends a link's tasks on every link transition.
    let a2aDelivery: A2aRemoteDelivery | null = null;
    // Share offers settle with the links they make (built below, once the stores exist).
    let a2aOffers: A2aOffers | null = null;
    // A link a remote start made puts back the pane it showed when it ends (built below).
    let a2aSpawnStarter: A2aSpawnStarter | null = null;
    // On a host the app has never used, once its owner opted in: the daemon starts remote agents itself (built below).
    let a2aHeadless: A2aHeadlessStarter | null = null;
    const headlessMode = new HeadlessMode({
      a2aDir,
      // The app's launcher started this daemon, or the app attached here before (applyAppHostAtBoot marked the pipe).
      appHostAtBoot: pipeServer.appAttached(),
      // The app in this run: an identify (even one whose `app-attached` write failed), the
      // file an earlier identify wrote, or a reconciled pane snapshot (only the app publishes one).
      appSeen: () => pipeServer.appAttached() || fs.existsSync(path.join(wmuxDir, APP_ATTACHED_FILE)) || a2aExposedPanes.isReconciled(),
    });
    // In effect: opted in, the app never seen here, and the starter built this run (below).
    const headlessInEffect = (): boolean => headlessMode.active() && a2aHeadless !== null;
    // A host in headless mode waits for other PCs, with no client and no session of its own:
    // the idle timeout does not stop it. Off for good once the app is seen here (a desktop install).
    idleHoldForRemoteStarts = headlessInEffect;
    // Read-only, for `wmux daemon headless status|on` (not an a2a.* method, so
    // also answered on a host without the app): what this daemon decides from.
    // Registered before anything else of the a2a stack can fail, so the app
    // check is answered even when the starter is not built this run.
    pipeServer.onRpc('daemon.headless.status', async () => ({
      appAttached: !headlessMode.appStillAbsent(),
      optedIn: headlessMode.optedIn(),
      inEffect: headlessInEffect(),
    }));
    const a2aLinks = new LinkStore({
      dir: a2aDir,
      log: a2aLog,
      onTransition: (l) => {
        a2aDelivery?.onLinkTransition(l);
        a2aOffers?.onLinkTransition(l);
        a2aSpawnStarter?.onLinkTransition(l);
        a2aHeadless?.onLinkTransition(l);
      },
    });
    const a2aExposures = new ExposureStore({ dir: a2aDir, log: a2aLog });
    const a2aExposedPanes = new ExposedPaneCache();
    const a2aRemoteHosts = new RemoteHostStore({ dir: a2aDir, log: a2aLog });
    const a2aOffersRef = new A2aOffers({
      store: new OfferStore({ dir: a2aDir, log: a2aLog }),
      links: a2aLinks,
      exposures: a2aExposures,
      isPeer: (hostId) => a2aPeers.list().some((p) => p.hostId === hostId && !p.revokedAt),
      isJoined: (hostId) => a2aRemoteHosts.get(hostId) !== undefined,
      // No share is accepted before the app has ended the shares of panes that closed while it was away.
      appReady: () => a2aExposedPanes.isReconciled(),
      features: shareOfferFeatures(() => a2aDelivery),
      enqueue: (hostId, envelope) => {
        if (!a2aDelivery) throw new Error('messages between PCs are not carried this run');
        a2aDelivery.outbox.enqueue(hostId, envelope);
      },
      notifyLinkChange: (...args) => a2aDelivery?.notifyLinkChange(...args),
      broadcast: (event) => pipeServer.broadcast({ type: event.type, sessionId: '', data: event }),
      log: a2aLog,
    });
    a2aOffers = a2aOffersRef;
    // Remote spawn (receiver side): off until this PC's human opts a PC in.
    const a2aSpawnPolicy = new SpawnPolicyStore({ dir: a2aDir, log: a2aLog });
    // Whether a menu's labels leave this PC in a worker's status (`wmux remote status-labels`).
    const a2aStatusLabels = new StatusLabelsStore({ dir: a2aDir, log: a2aLog });
    // Whether another PC's answer is typed into a headless worker's question (`wmux remote answers`).
    const a2aAnswers = new AnswersStore({ dir: a2aDir, log: a2aLog });
    // Which PCs may allow or deny prompts in the tasks they sent to a linked pane here (`wmux remote approvals`): none without the file.
    const a2aApprovalSwitch = new ApprovalSwitchStore({
      dir: a2aDir,
      log: a2aLog,
      // A new pairing has new peer records, so an entry set before it reads as off.
      pairing: (hostId) => approvalPairingOf(hostId, a2aPeers.list(), a2aRemoteHosts.get(hostId)),
    });
    const a2aSpawnRequests = new SpawnRequestStore({ dir: a2aDir, log: a2aLog });
    // Continuing a conversation from another PC: off until this PC's human opts in.
    const a2aContinuePolicy = new ContinuePolicyStore({ dir: a2aDir, log: a2aLog });
    const a2aContinueRequests = new ContinueRequestStore({ dir: a2aDir, log: a2aLog });
    // A PC removed while a write failed is dropped again on start; only when
    // both pairing files read, so an unreadable one never clears the opt-ins.
    if (a2aPeers.usable && a2aRemoteHosts.usable) {
      const a2aPaired = (hostId: string): boolean =>
        a2aPeers.list().some((p) => p.hostId === hostId && !p.revokedAt) || a2aRemoteHosts.get(hostId) !== undefined;
      a2aSpawnPolicy.retainHosts(a2aPaired);
      a2aSpawnRequests.retainHosts(a2aPaired);
      try {
        a2aContinuePolicy.retainHosts(a2aPaired);
      } catch (err) {
        a2aLog('error', `[a2a-remote] ${err instanceof Error ? err.message : String(err)}`);
      }
      a2aContinueRequests.retainHosts(a2aPaired);
      a2aApprovalSwitch.retainHosts(a2aPaired);
    }
    const a2aHostName = (hostId: string): string | undefined =>
      a2aRemoteHosts.get(hostId)?.name ?? a2aPeers.list().find((p) => p.hostId === hostId && !p.revokedAt)?.name;
    // Starting needs the task ledger (the prompt is the link's first task).
    const a2aSpawnLinks = new SpawnLinkStore({ dir: a2aDir, log: a2aLog });
    if (a2aTaskService) {
      a2aSpawnStarter = new A2aSpawnStarter({
        links: a2aLinks,
        spawnLinks: a2aSpawnLinks,
        exposures: a2aExposures,
        taskService: a2aTaskService,
        policy: a2aSpawnPolicy,
        hostName: a2aHostName,
        aliasFor: (l) => linkAlias(l, a2aHostName(l.remote.hostId)),
        broadcast: (event) => pipeServer.broadcast({ type: event.type, sessionId: '', data: event }),
        log: a2aLog,
      });
    }
    const a2aStarter = a2aSpawnStarter;
    // Remote spawn (asking side): this PC's requests to other PCs, and their answers.
    const a2aAsks = a2aTaskService
      ? new A2aSpawnRequester({
        store: new SpawnOutgoingStore({ dir: a2aDir, log: a2aLog }),
        links: a2aLinks,
        taskService: a2aTaskService,
        enqueue: (hostId, envelope) => {
          if (!a2aDelivery) throw new Error('messages between PCs are not carried this run');
          a2aDelivery.outbox.enqueue(hostId, envelope);
        },
        hosts: () => (a2aDelivery?.status() ?? []).map((h) => ({ hostId: h.hostId, name: h.name, online: h.state === 'connected' })),
        features: (hostId) => a2aDelivery?.peerFeatures(hostId),
        aliasFor: (l) => linkAlias(l, a2aHostName(l.remote.hostId)),
        broadcast: (event) => pipeServer.broadcast({ type: event.type, sessionId: '', data: event }),
        log: a2aLog,
      })
      : null;
    // Each allowed folder's origin, read at start, on a save and on each sweep: a PC that places tasks
    // across PCs finds the same repository by it (sent as a tag keyed per requester).
    const a2aRootKeys = new SpawnRootKeys(() => a2aSpawnPolicy.get());
    const a2aRootKeysRead = a2aRootKeys.refresh();
    const a2aSpawn = new A2aSpawnReceiver({
      policy: a2aSpawnPolicy,
      requests: a2aSpawnRequests,
      rootHash: (requester, rootPath) => a2aRootKeys.hashFor(requester, rootPath),
      enqueue: (hostId, envelope) => {
        if (!a2aDelivery) throw new Error('messages between PCs are not carried this run');
        a2aDelivery.outbox.enqueue(hostId, envelope);
      },
      // Nothing is shown or started before the app has caught up with its panes (headless mode does not wait for it).
      appReady: () => a2aExposedPanes.isReconciled(),
      headless: () => headlessMode.active(),
      liveSpawns: (hostId) => a2aStarter?.liveCount(hostId) ?? 0,
      onChange: (hostId, spawnId, state) => {
        const event: A2aSpawnEvent = { type: A2A_SPAWN_EVENT, hostId, spawnId, state };
        pipeServer.broadcast({ type: event.type, sessionId: '', data: event });
        if (state === 'approved') void a2aHeadless?.start(hostId, spawnId);
      },
      hostName: a2aHostName,
      // A start for another PC refuses an agent whose own status (the probe a
      // phone pane and an automation run get) says the account the daemon runs
      // as is signed out. Only an agent whose status was measured to answer
      // with no network connection (`offlineEnv` on its row: Claude) is
      // asked, and with that env, so the check never contacts the vendor. Only
      // a definite "signed out" refuses; no answer within the wait is "cannot
      // tell", and the start goes on.
      // Its own gate: an answer taken with offlineEnv is never shared with,
      // or taken from, a probe that ran without it. The PATH is the agent's
      // login PATH, as for a phone pane; the owner here gets the same
      // sign-in notice as for a refused phone pane.
      agentSignedOut: async (agent) => {
        const status = agentRow(agent)?.setup?.loginStatus;
        const offlineEnv = status && status.read !== 'none' ? status.offlineEnv : undefined;
        if (!offlineEnv || !isAuthLostAgent(agent)) return false;
        const env = { ...process.env, PATH: (await agentExecEnv(process.env)).PATH ?? process.env.PATH, ...offlineEnv };
        if ((await boxLoginGate.check(agent, env, { waitMs: SESSION_LOGIN_WAIT_MS })) !== false) return false;
        noteAuthLost?.('', agent, env as Record<string, string>, 'start');
        return true;
      },
      peerFeatures: (hostId) => a2aDelivery?.peerFeatures(hostId),
      ...(a2aStarter
        ? { start: a2aStarter, abandon: (hostId, spawnId) => a2aStarter.abandon(hostId, spawnId) }
        : {}),
      ...(a2aAsks
        ? {
          isOutstanding: (hostId, spawnId) => a2aAsks.isOutstanding(hostId, spawnId),
          onResult: (hostId, result) => a2aAsks.onResult(hostId, result),
          onTargets: (hostId, targets) => a2aAsks.onTargets(hostId, targets),
        }
        : {}),
      targetsQueued: (hostId) =>
        a2aDelivery?.outbox.pending(hostId).some((r) => r.envelope.kind === 'link' && r.envelope.link?.state === 'spawn-targets') === true,
      log: a2aLog,
    });
    // A conversation another PC continues here (receiver side): off until this
    // PC's human opts in, and not advertised to any PC yet.
    // One git runner per spawn root (read-only git, the worker hardening).
    const a2aRootGits = new Map<string, ReturnType<typeof gitRunner>>();
    const a2aRootGit = (rootPath: string): ReturnType<typeof gitRunner> => {
      let git = a2aRootGits.get(rootPath);
      if (!git) a2aRootGits.set(rootPath, (git = gitRunner(rootPath, {})));
      return git;
    };
    // The bytes of such a conversation land in `continue-in/` under the a2a
    // dir: uploaded by a PC that joined this one, pulled from one this PC joined.
    const a2aContinueBytes: ContinueBundle = new ContinueBundle({
      a2aDir,
      requests: a2aContinueRequests,
      policy: a2aContinuePolicy,
      received: (hostId, continueId) => a2aContinue.received(hostId, continueId),
      receiveFailed: (hostId, continueId) => a2aContinue.receiveFailed(hostId, continueId),
      fetchFrom: (hostId) => a2aDelivery?.continueFetch(hostId) ?? null,
      log: a2aLog,
    });
    const a2aContinue = new A2aContinueReceiver({
      policy: a2aContinuePolicy,
      spawnPolicy: a2aSpawnPolicy,
      requests: a2aContinueRequests,
      enqueue: (hostId, envelope) => {
        if (!a2aDelivery) throw new Error('messages between PCs are not carried this run');
        a2aDelivery.outbox.enqueue(hostId, envelope);
        // Each step's answer to the asker also tells main, which starts a request once it is received.
        const result = envelope.continueResult;
        if (result) {
          const event: A2aContinueEvent = { type: A2A_CONTINUE_EVENT, hostId, continueId: result.continueId, code: result.code };
          pipeServer.broadcast({ type: event.type, sessionId: '', data: event });
        }
      },
      // The root's own origin, keyed as the asker keys its own; a git that could not be read throws (checked again later).
      originKeyOf: (rootPath) => rootOriginKey(a2aRootGit(rootPath), rootPath),
      isRepoTop: (rootPath) => rootIsRepoTop(a2aRootGit(rootPath), rootPath),
      // The staging volume: the bytes land under the a2a dir.
      freeBytes: () => fs.promises.statfs(a2aDir).then((s) => s.bavail * s.bsize),
      sessionLive: (sessionId) => sessionManager.listLiveSessions().some((m) => paneHoldsSession(
        m,
        () => paneLiveAgent(sessionManager, agentProcessTracker, m.id),
        () => transcriptProjector?.transcriptPath(m.id) ?? null,
        sessionId,
      )),
      bytes: a2aContinueBytes,
      log: a2aLog,
    });
    // Bringing back an agent's work (the asking side, shared/a2aBundleAsk.ts): off unless `a2aRemote.bundles`
    // is set in config.json. The bundle lands in `bundle-in/` under the a2a dir, pulled from a PC this one
    // joined or put here by one that joined this one; main imports it.
    const a2aBundlesOn = (): boolean => config.a2aRemote?.bundles === true;
    const a2aBundleIntake = new BundleIntake({
      a2aDir,
      enabled: a2aBundlesOn,
      fetchFrom: (hostId) => a2aDelivery?.continueFetch(hostId) ?? null,
      maxBytes: () => bundleBytesMax(config.a2aRemote?.bundleBytes),
      log: a2aLog,
    });
    const a2aBundleAsker = new BundleAsker({
      a2aDir,
      intake: a2aBundleIntake,
      enabled: a2aBundlesOn,
      peerTakes: (hostId) => a2aDelivery?.peerFeatures(hostId)?.has(A2A_FEATURE_BUNDLE) === true,
      peerTakesImported: (hostId) => a2aDelivery?.peerFeatures(hostId)?.has(A2A_FEATURE_BUNDLE_IMPORTED) === true,
      selfHostId: () => a2aServerRef?.status().hostId ?? null,
      maxBytes: () => bundleBytesMax(config.a2aRemote?.bundleBytes),
      enqueue: (hostId, envelope) => {
        if (!a2aDelivery) throw new Error('messages between PCs are not carried this run');
        a2aDelivery.outbox.enqueue(hostId, envelope);
      },
      log: a2aLog,
    });
    // The box's side: bundles made here of the work of agents other PCs started headless here, offered to them
    // (fetched with a GET, or put there when this PC joined that one). The box is made below, with the headless starts.
    const a2aBundleOutbox = new BundleOutbox({
      enabled: a2aBundlesOn,
      putTo: (hostId) => a2aDelivery?.bundlePut(hostId) ?? null,
      log: a2aLog,
    });
    let a2aBundleBox: BundleBox | null = null;
    const a2aForgetHost = forgetHostCascade({ links: a2aLinks, exposures: a2aExposures, offers: a2aOffersRef }, a2aLog);
    const a2aCascade = (hostId: string): void => {
      a2aForgetHost(hostId);
      // A re-paired PC starts from nothing: no opt-in, no rules, no requests.
      // Each store on its own, so one failing does not keep the other.
      try {
        a2aSpawnPolicy.forgetHost(hostId);
      } catch (err) {
        a2aLog('error', `[a2a-remote] revoke cascade: spawn policy for ${hostId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        a2aSpawnRequests.forgetHost(hostId);
      } catch (err) {
        a2aLog('error', `[a2a-remote] revoke cascade: spawn requests for ${hostId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        a2aSpawn.forgetHost(hostId);
      } catch (err) {
        a2aLog('error', `[a2a-remote] revoke cascade: spawn receiver for ${hostId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        a2aAsks?.forgetHost(hostId);
      } catch (err) {
        a2aLog('error', `[a2a-remote] revoke cascade: spawn requests sent to ${hostId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        // Off, and still off if that PC is paired again under the same host id.
        if (a2aApprovalSwitch.forgetHost(hostId)) a2aDelivery?.readvertise(hostId);
        remoteApprovalsRef?.wake();
      } catch (err) {
        a2aLog('error', `[a2a-remote] revoke cascade: approvals setting for ${hostId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        a2aContinuePolicy.forgetHost(hostId);
      } catch (err) {
        a2aLog('error', `[a2a-remote] revoke cascade: continue policy for ${hostId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        a2aContinueRequests.forgetHost(hostId);
      } catch (err) {
        a2aLog('error', `[a2a-remote] revoke cascade: continue requests from ${hostId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        a2aContinue.forgetHost(hostId);
      } catch (err) {
        a2aLog('error', `[a2a-remote] revoke cascade: continue receiver for ${hostId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (isHostId(hostId)) {
        a2aBundleBox?.forgetHost(hostId);
        a2aBundleOutbox.forgetHost(hostId);
        void a2aBundleAsker.forgetHost(hostId).catch((err: unknown) => {
          a2aLog('error', `[a2a-remote] revoke cascade: bundles asked of ${hostId}: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      a2aDelivery?.onPeerRevoked(hostId);
    };
    // Link nudges for the app (a proposal to accept, a state change to show).
    const a2aBroadcast = (event: A2aRemoteLinkEvent): void =>
      pipeServer.broadcast({ type: event.type, sessionId: '', data: event });
    const a2aRemoteController = new A2aRemoteController({ config, persist: saveConfigOrThrow });
    const a2aRoutes = createA2aRoutes({
        exposures: a2aExposures,
        panes: a2aExposedPanes,
        links: a2aLinks,
        broadcast: a2aBroadcast,
        offers: a2aOffersRef,
        expireProposals: () => {
          for (const l of a2aLinks.expireProposals()) a2aBroadcast({ type: 'a2a.remote.link.changed', linkId: l.linkId, state: l.state });
        },
        log: a2aLog,
      });
    // `a2aRemote.bindHost` in config.json: unset binds every interface; a value
    // that cannot be used keeps the listener down.
    const a2aBind = a2aRemoteBindHost(a2aRemoteController.current(), a2aLog);
    const a2aServer = new A2aServer({
      controller: a2aRemoteController,
      ...('error' in a2aBind ? { bindError: a2aBind.error } : { bindAddress: a2aBind.host }),
      identityDir: a2aDir,
      peers: a2aPeers,
      onPeerRevoked: a2aCascade,
      routes: a2aRoutes,
      log: a2aLog,
      // The tailnet discovery probe tells other PCs this build's version.
      discoverVersion: () => SPAWNED_BY_VERSION,
    });
    a2aServerRef = a2aServer;
    // A discovery window ends with the app connection that opened it.
    pipeServer.onClientClose((clientId) => a2aServer.discovery.clientGone(clientId));
    const onA2aRpc = (method: string, handler: (params: Record<string, unknown>, ctx: { clientId: string }) => Promise<unknown>): void =>
      pipeServer.onRpc(method, handler);
    const a2aRemoteRpc = registerA2aRemoteRpc(onA2aRpc, {
      controller: a2aRemoteController,
      server: a2aServer,
      peers: a2aPeers,
      remoteHosts: a2aRemoteHosts,
      cascade: a2aCascade,
      log: a2aLog,
    });
    // An outgoing discovery request ends with the app connection that made it, or with the daemon.
    a2aDiscoverRef = a2aRemoteRpc.discover;
    pipeServer.onClientClose((clientId) => a2aRemoteRpc.discover.clientGone(clientId));
    onA2aRpc(A2A_STATUS_LABELS_RPC.get, async () => ({ labels: a2aStatusLabels.get() }));
    onA2aRpc(A2A_STATUS_LABELS_RPC.set, async (params) => {
      const labels = params['labels'];
      if (!isA2aStatusLabels(labels)) return { ok: false, error: "labels must be 'send' or 'keep'" };
      const res = a2aStatusLabels.set(labels);
      if (res.ok) log('info', `[a2a-remote] status labels: ${labels}`);
      return res;
    });
    onA2aRpc(A2A_ANSWER_RPC.get, async () => ({
      ...a2aAnswers.get(),
      effective: a2aAnswers.effective(a2aSpawnPolicy.get().followUps === 'direct'),
    }));
    onA2aRpc(A2A_ANSWER_RPC.set, async (params) => {
      const answers = params['answers'];
      if (!isA2aAnswersSetting(answers)) return { ok: false, error: "answers must be 'on', 'off' or 'default'" };
      const res = a2aAnswers.set(answers);
      if (res.ok) log('info', `[a2a-remote] answers: ${answers}`);
      return res;
    });
    onA2aRpc(A2A_APPROVALS_RPC.get, async () => a2aApprovalSwitch.get());
    onA2aRpc(A2A_APPROVALS_RPC.set, async (params) => {
      const res = setApprovals(a2aApprovalSwitch, params, {
        log: a2aLog,
        // Only a PC paired now may be turned on (a revoke during the CLI's confirmation leaves it off).
        paired: (hostId) => a2aPeers.list().some((p) => p.hostId === hostId && !p.revokedAt) || a2aRemoteHosts.get(hostId) !== undefined,
        // `approval.1` is advertised only while it is on: the streams with that PC open again when that changes.
        changed: (hostId) => a2aDelivery?.readvertise(hostId),
      });
      remoteApprovalsRef?.wake();
      return res;
    });
    registerSpawnRpc(onA2aRpc, {
      policy: a2aSpawnPolicy,
      requests: a2aSpawnRequests,
      onSaved: (previous) => void a2aRootKeys.refresh().then(() => a2aSpawn.sendTargets(previous)),
      outsideApp: {
        isApp: (clientId) => pipeServer.isFirstParty(clientId),
        isPaired: (hostId) => (isHostId(hostId) && a2aRemoteHosts.get(hostId) !== undefined)
          || a2aPeers.list().some((p) => p.hostId === hostId && !p.revokedAt),
      },
    });
    // Starting a conversation this PC received: main makes the worktree and the pane, the daemon places the files.
    registerContinueRpc(onA2aRpc, {
      receiver: a2aContinue,
      requests: a2aContinueRequests,
      placer: new ContinuePlacer({ a2aDir, worktreesRoot: path.join(wmuxDir, 'worktrees'), requests: a2aContinueRequests, log: a2aLog }),
      hostName: a2aHostName,
      paneTranscript: (ptyId) => {
        const bound = sessionManager.getSession(ptyId)?.meta.resumeBinding;
        return bound && isContinueAgent(bound.agent) && bound.transcriptPath ? bound.transcriptPath : null;
      },
    });
    // Link control RPCs. Their handlers are also kept here: the delivery
    // layer's link reconcile reuses `a2a.remote.links.refresh` as is.
    const a2aLinkHandlers = new Map<string, (params: Record<string, unknown>) => Promise<unknown>>();
    registerA2aLinkRpc(
      (method, handler) => {
        a2aLinkHandlers.set(method, handler);
        onA2aRpc(method, handler);
      },
      {
        links: a2aLinks,
        exposures: a2aExposures,
        panes: a2aExposedPanes,
        remoteHosts: a2aRemoteHosts,
        broadcast: a2aBroadcast,
        // Accept / reject / revoke / broken reach the other PC through the outbox.
        notifyLinkChange: (...args) => a2aDelivery?.notifyLinkChange(...args),
        offers: a2aOffersRef,
        log: a2aLog,
      },
    );
    // Delivery (layer 4) needs the task ledger; without it links still work
    // but nothing is carried, and the delivery RPCs stay unregistered.
    if (a2aTaskService) {
      const refresh = a2aLinkHandlers.get('a2a.remote.links.refresh');
      a2aDelivery = new A2aRemoteDelivery({
        dir: a2aDir,
        // A PC that now reads folder origin tags gets its targets again, with them (the policy version unchanged).
        onPeerFeatures: (hostId, before, after) => {
          if (!before?.has(A2A_FEATURE_SPAWN_ROOT_HASH) && after?.has(A2A_FEATURE_SPAWN_ROOT_HASH)) {
            void a2aRootKeysRead.then(() => a2aSpawn.sendRootHashes(hostId));
          }
        },
        links: a2aLinks,
        taskService: a2aTaskService,
        peers: a2aPeers,
        remoteHosts: a2aRemoteHosts,
        broadcast: (event) => pipeServer.broadcast(event),
        refreshLink: (linkId) => (refresh ? refresh({ linkId }) : Promise.resolve(null)),
        offers: a2aOffersRef,
        spawn: a2aSpawn,
        continue: a2aContinue,
        continueBytes: a2aContinueBytes,
        ...(a2aStarter ? { spawnLinks: a2aStarter } : {}),
        ...(a2aAsks ? { spawnAsks: a2aAsks } : {}),
        // Typed (or refused) by the headless delivery; how it went goes back in the task's status.
        answers: {
          take: (taskId, messageId, answer) => {
            const delivery = headlessDeliveryRef;
            // No headless delivery this run: no agent here was started for that PC, and no status goes back.
            if (!delivery) {
              // Once a minute at most: a peer that keeps sending does not fill the log.
              const now = Date.now();
              if (now - answersDroppedLoggedAt >= 60_000) {
                answersDroppedLoggedAt = now;
                log('info', `[headless] task ${taskId}: answer ${messageId} dropped: this PC runs no headless agents`);
              }
              return;
            }
            void delivery.answer(taskId, messageId, answer).then((res) => {
              if (res !== 'duplicate') log('info', `[headless] task ${taskId}: answer ${messageId}: ${res.outcome}${res.outcome === 'not-answered' ? ` (${res.reason})` : ''}`);
            }).catch((err: unknown) => log('warn', `[headless] task ${taskId}: answer ${messageId} failed: ${String(err)}`));
          },
        },
        // Carried out by the remote approvals (linked panes); refused as `approvals-off` for a PC the setting is off for.
        approvals: {
          on: (hostId) => remoteApprovalsRef !== null && a2aApprovalSwitch.exposure(hostId) !== null,
          // No producer (a start that failed): past nothing, refused as approvals-off above.
          admit: (hostId, messageId) => remoteApprovalsRef?.admit(hostId, messageId) ?? { ok: false, retryAfterMs: 0 },
          limited: async (hostId, taskId, messageId, approval, retryAfterMs) => {
            await remoteApprovalsRef?.limited(hostId, taskId, messageId, approval, retryAfterMs);
          },
          take: (hostId, taskId, messageId, approval) => {
            const approvals = remoteApprovalsRef;
            if (!approvals) return;
            void approvals.take(hostId, taskId, messageId, approval);
          },
        },
        // `approval.1` only to a PC the approvals setting is on for.
        hostFeatures: (hostId) => (a2aApprovalSwitch.exposure(hostId) !== null ? [A2A_FEATURE_APPROVAL] : []),
        approvalExposure: (hostId) => a2aApprovalSwitch.exposure(hostId),
        bundleAsks: a2aBundleAsker,
        // No box this run (no headless starts kept here): an ask is taken and dropped, as by a box that is off.
        bundles: { applyInbound: (env, peer) => a2aBundleBox?.applyInbound(env, peer) ?? { ok: true, duplicate: false } },
        // This build shows and accepts share offers, takes images on
        // messages and pings its streams: tell the servers it joins, and the
        // joiners in its hello.
        // `bundle.1` only while bundles are on (read at start: a change takes effect on the next one).
        features: [A2A_FEATURE_LINK_OFFER, A2A_FEATURE_IMAGES, A2A_FEATURE_STREAM_PING, A2A_FEATURE_SPAWN, A2A_FEATURE_SPAWN_SIGNED_OUT, A2A_FEATURE_SPAWN_ROOT_HASH, A2A_FEATURE_SPAWN_BASE, A2A_FEATURE_STATUS, A2A_FEATURE_HELD_NOTICE, A2A_FEATURE_ANSWER, ...(a2aBundlesOn() ? [A2A_FEATURE_BUNDLE, A2A_FEATURE_BUNDLE_IMPORTED] : [])],
        uploadsRoot: path.join(wmuxDir, 'uploads'),
        // A live terminal of the sender's workspace (stamped at spawn by main), else none.
        spawnCwdOf: (ptyId, workspaceId) => {
          const meta = sessionManager.listLiveSessions().find((m) => m.id === ptyId);
          return workspaceId && meta?.env?.[ENV_KEYS.WORKSPACE_ID] === workspaceId ? meta.spawnCwd : undefined;
        },
        log: a2aLog,
      });
      a2aDelivery.registerRoutes(a2aRoutes);
      // Their routes exist only while bundles are on.
      a2aBundleIntake.registerRoutes(a2aRoutes);
      a2aBundleOutbox.registerRoutes(a2aRoutes);
      // Kept too: the headless delivery calls them in-process, as main does over the pipe.
      const a2aDeliveryHandlers = new Map<string, (params: Record<string, unknown>) => Promise<unknown>>();
      a2aDelivery.registerRpc((method, handler) => {
        // A delivered mark that carries a submit proof: the linked-pane turns have something to follow.
        const wrapped: typeof handler = method === A2A_REMOTE_RPC.mark
          ? async (params) => {
            const res = await handler(params);
            if (params['submit'] !== undefined) linkedTaskTurnsRef?.wake();
            return res;
          }
          : handler;
        a2aDeliveryHandlers.set(method, wrapped);
        onA2aRpc(method, wrapped);
      });
      a2aDelivery.start();
      a2aDeliveryRef = a2aDelivery;
      // Followed from the submit main recorded on each delivered remote task; recorded only.
      const turnsTaskSvc = a2aTaskService;
      linkedTaskTurnsRef = new LinkedTaskTurns({
        tasks: () => turnsTaskSvc.listRemote(),
        transcriptPath: (sessionId) => transcriptProjector?.transcriptPath(sessionId) ?? null,
        session: (sessionId) => {
          const managed = sessionManager.getSession(sessionId);
          if (!managed) return null;
          const agentName = readAgentStateForWeb?.(sessionId).agentName ?? null;
          return { incarnationId: managed.meta.incarnationId ?? null, keyEpoch: managed.bridge.getKeyEpoch(), agent: agentName ? agentDisplayToSlug(agentName) ?? null : null };
        },
        log: a2aLog,
      });
      linkedTaskTurnsRef.start();
      // Its receipts: a file there that cannot be read leaves them null, and every approval is then refused.
      const approvalReceipts = openApprovalReceipts(a2aDir, a2aLog);
      const approvalTurns = linkedTaskTurnsRef;
      const approvalTaskSvc = a2aTaskService;
      remoteApprovalsRef = new RemoteApprovals({
        exposure: (hostId) => a2aApprovalSwitch.exposure(hostId),
        anyOn: () => a2aApprovalSwitch.anyOn(),
        tasks: { get: (taskId) => approvalTaskSvc.getTask(taskId), remote: () => approvalTaskSvc.listRemote() },
        // A pane end of a link a person made: not a headless start's, not one a remote start made.
        linkedPane: (task) => {
          const marker = task.metadata.remote as A2aRemoteTaskState | undefined;
          return marker?.kind === 'pane' && a2aLinks.get(marker.linkId)?.spawned !== true && a2aStarter?.isSpawnLink(marker.linkId) !== true;
        },
        linkActive: (linkId) => a2aLinks.get(linkId)?.state === 'active',
        hostName: (hostId) => a2aHostName(hostId),
        turn: (taskId) => approvalTurns.latestTurn(taskId),
        session: (ptyId) => {
          const managed = sessionManager.getSession(ptyId);
          return managed ? { incarnation: managed.meta.incarnationId ?? null, keyEpoch: managed.bridge.getKeyEpoch() } : null;
        },
        registry: {
          pendingPrompts: (sessionId) => (approvalRegistry?.list().pending ?? [])
            .filter((r) => r.kind === 'terminal_prompt' && r.sessionId === sessionId)
            .map((r) => r.id),
          facts: (id) => approvalRegistry?.remoteApprovalFacts(id) ?? null,
          resolve: (params) => (approvalRegistry ? approvalRegistry.resolve(params) : Promise.resolve({ ok: false, reason: 'not-found' as const })),
        },
        lock: (sid) => paneLocks.acquire(sid, { key: 'remote-approval' }, PANE_LOCK_DAEMON_WAIT_MS),
        unlock: (sid, token) => paneLocks.release(sid, token),
        receipts: approvalReceipts,
        // Behind its own reporter (one status per prompt and one per outcome, the same floor).
        status: {
          peer: (taskId) => a2aDeliveryRef?.statusPeer(taskId) ?? null,
          send: (taskId, status) => a2aDeliveryRef?.sendStatus(taskId, status, 'approvals') ?? { ok: false, error: 'unavailable' },
        },
        log: a2aLog,
        // A notification in the app and a line in the task's history; neither carries the command.
        carriedOut: (e) => void noteRemoteApproval({
          tasks: approvalTaskSvc,
          hostName: (hostId) => a2aHostName(hostId),
          paneLabel: (workspaceId, paneId) => {
            const pane = a2aExposedPanes.all().find((p) => p.kind === 'pane' && p.workspaceId === workspaceId && p.paneId === paneId);
            return pane ? (pane.label ? `${pane.workspaceName} / ${pane.label}` : pane.workspaceName) : undefined;
          },
          broadcast: (event) => pipeServer.broadcast(event),
          log: a2aLog,
        }, e).catch((err: unknown) => a2aLog('warn', `[a2a-remote] approval task=${e.taskId}: its notice failed: ${String(err)}`)),
      });
      remoteApprovalsRef.start();
      // main asks for a bundle and releases it once imported; open asks are asked again and staging is swept.
      // Main's asks are taken once the asks kept from before a restart have gone on.
      void a2aBundleIntake.sweepParts().catch(() => undefined).then(() => {
        a2aBundleAsker.start();
        registerBundleAskRpc(onA2aRpc, a2aBundleAsker);
      });
      // A share that was mid-accept when the daemon stopped is settled by links.json.
      a2aOffersRef.recover();
      // A spawn request still pending from before a restart is decided now.
      a2aStarter?.reconcile();
      a2aSpawn.recover();
      a2aContinue.recover();
      // Each PC allowed to ask learns what it may ask for (unless that is still queued for it), with the origins read.
      void a2aRootKeysRead.then(() => a2aSpawn.sendTargets());
      // Cards and approved starts past their expiry end `expired` even with nobody looking.
      // Put-backs of ended spawn links that could not be done yet are retried here too.
      // A removed PC's send allow whose write failed is written here once it can be, before a restart could read it back.
      const spawnSweep = setInterval(() => {
        a2aSpawn.sweep();
        // A folder whose origin changed (or can no longer be read) is sent again to the PCs that read origin tags.
        void a2aRootKeys.refresh().then((changed) => { if (changed) a2aSpawn.sendRootHashes(); });
        a2aContinue.sweep();
        try {
          a2aContinuePolicy.retainHosts(() => true, 'an earlier removal');
        } catch (err) {
          a2aLog('error', `[a2a-remote] ${err instanceof Error ? err.message : String(err)}`);
        }
        a2aStarter?.reconcile();
        void a2aHeadless?.reconcile();
        a2aAsks?.expire();
      }, 60_000);
      spawnSweep.unref?.();
      if (a2aStarter) registerSpawnStartRpc(onA2aRpc, { receiver: a2aSpawn, starter: a2aStarter });
      if (a2aStarter) {
        const paneGone = a2aLinkHandlers.get('a2a.remote.local.paneGone');
        const starter = a2aStarter;
        const headlessStarts = new HeadlessStartStore({ dir: a2aDir, log: a2aLog });
        isHeadlessPane = (id) => headlessStarts.list().some((r) => r.sessionId === id);
        // The box makes bundles only of starts recorded here, keyed by the asking PC's id and the spawn id.
        a2aBundleBox = new BundleBox({
          a2aDir,
          enabled: a2aBundlesOn,
          peerTakes: (hostId) => a2aDeliveryRef?.peerFeatures(hostId)?.has(A2A_FEATURE_BUNDLE) === true,
          startOf: (hostId, spawnId) => headlessStarts.get(hostId, spawnId),
          starts: () => headlessStarts.list(),
          outbox: a2aBundleOutbox,
          enqueue: (hostId, envelope) => {
            if (!a2aDeliveryRef) throw new Error('messages between PCs are not carried this run');
            a2aDeliveryRef.outbox.enqueue(hostId, envelope);
          },
          taken: (hostId, spawnId, head) => {
            if (headlessStarts.get(hostId, spawnId)) headlessStarts.update(hostId, spawnId, { fetchedHead: head });
          },
          limits: () => (config.a2aRemote?.bundleBytes !== undefined ? { bundleBytes: config.a2aRemote.bundleBytes } : {}),
          log: a2aLog,
        });
        void a2aBundleBox.start();
        const headlessRunId = randomUUID();
        const taskSvc = a2aTaskService;
        const deliveryCall = async (method: string, params: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> => {
          const handler = a2aDeliveryHandlers.get(method);
          if (!handler) return { ok: false, error: `${method} is not available` };
          const res = (await handler(params)) as { ok?: unknown; error?: unknown };
          return { ok: res?.ok === true, ...(typeof res?.error === 'string' ? { error: res.error } : {}) };
        };
        // What each of those agents is doing, for the PC that asked (a2aRemote/headlessStatus.ts).
        const headlessStatus = new HeadlessStatusReporter({
          peer: (taskId) => a2aDeliveryRef?.statusPeer(taskId) ?? null,
          send: (taskId, status) => a2aDeliveryRef?.sendStatus(taskId, status) ?? { ok: false, error: 'unavailable' },
          labels: () => a2aStatusLabels.get(),
          log: a2aLog,
        });
        // The tasks paired PCs send with their requests, typed into the agents started for them (a2aRemote/headlessDelivery.ts).
        const headlessDelivery = new HeadlessDelivery({
          mode: headlessMode,
          starts: headlessStarts,
          runId: headlessRunId,
          tasks: {
            pending: () => taskSvc.listRemotePending(),
            remote: () => taskSvc.listRemote(),
            held: () => taskSvc.listRemoteHeld(),
            get: (taskId) => taskSvc.getTask(taskId),
          },
          mark: (input) => deliveryCall(A2A_REMOTE_RPC.mark, input),
          rejectHeld: (input) => deliveryCall(A2A_REMOTE_RPC.rejectHeld, input),
          followUpsDirect: () => a2aSpawnPolicy.get().followUps === 'direct',
          // Read as the delivery guard reads it (folderTrustState): the folder-trust prompt (also one whose
          // choices are cut off on a small screen) or another dialog is a question.
          questionOnScreen: async (sessionId) => {
            const seen = await readFolderTrust({ getSession: (sid) => sessionManager.getSession(sid), timeoutMs: FOLDER_TRUST_DELIVERY_BUDGET_MS }, sessionId);
            if (seen.state === 'trust' || seen.dialog || seen.reason === 'cut-choices') return 'dialog';
            return seen.state === 'clear' ? 'clear' : 'unknown';
          },
          limitHeld: (sessionId) => usageLimits?.holds(sessionId) === true,
          // Which question, for the asking PC's status only: the transcript's open AskUserQuestion stands in for
          // the hook record a headless session never gets.
          questionKind: async (sessionId, asking) => {
            const seen = await readFolderTrust({ getSession: (sid) => sessionManager.getSession(sid), timeoutMs: FOLDER_TRUST_DELIVERY_BUDGET_MS }, sessionId);
            const outcome = await queuedScreenText(sessionManager, sessionId);
            const kind = screenQuestionOf({
              trust: seen.state,
              ...(seen.reason ? { trustReason: seen.reason } : {}),
              recordKind: asking ? QUESTION_RECORD_KIND : null,
              screen: outcome?.ok ? outcome.rows.map((r) => r.text).join('\n') : null,
              usageLimited: false,
            });
            return kind === 'none' || kind === 'unknown' || kind === 'unattended' ? 'dialog' : kind;
          },
          // The picker an answer from the asking PC is typed into, read as the answer reads it (headlessAnswer.ts).
          pickerOnScreen: async (sessionId) => {
            const screen = await readPromptScreenOf(sessionManager, sessionId);
            if (!screen) return null;
            const found = screenPicker(sessionId, screen.rows);
            return 'refused' in found ? null : { pickerId: found.pickerId, optionCount: found.optionCount };
          },
          answers: () => a2aAnswers.effective(a2aSpawnPolicy.get().followUps === 'direct'),
          // One digit, under the pane's delivery lock and the stepwise answer's fences.
          answerOnScreen: (sessionId, answer, stillAllowed) => answerPicker({
            readPromptScreen: (sid) => readPromptScreenOf(sessionManager, sid),
            promptScreenMark: (sid) => promptScreenMarkOf(sessionManager, sid),
            // The answer types only while askPicker reads a picker on screen, and a picker
            // replaces the input box: its digit cannot submit a paste waiting there. So it is
            // not refused by an unsent-paste hold, and writeStepKeyOf keeps one (#3393).
            writeStepKey: (sid, data) => writeStepKeyOf(sessionManager, sid, data),
            lock: (sid) => paneLocks.acquire(sid, { key: 'headless-answer' }, PANE_LOCK_DAEMON_WAIT_MS),
            unlock: (sid, token) => paneLocks.release(sid, token),
            stillAllowed,
          }, sessionId, answer),
          status: headlessStatus,
          // The hold from the transcript's own limit line: a headless session has no hook, and its
          // bridge may not count the turn as open, which the API-error stand-in needs.
          noteLimit: (sessionId, message, at) => usageLimits?.noteTranscriptLimit(sessionId, message, at),
          limitScreen: async (sessionId) => {
            const outcome = await queuedScreenText(sessionManager, sessionId);
            if (!outcome?.ok) return 'other';
            const rows = outcome.rows.map((r) => r.text);
            if (usageLimitMenuOnScreen(rows)) return 'menu';
            // Claude Code waits and goes on by itself: no key (Escape there cancels its wait).
            if (usageLimitWaitOnScreen(rows)) return 'other';
            const seen = await readFolderTrust({ getSession: (sid) => sessionManager.getSession(sid), timeoutMs: FOLDER_TRUST_DELIVERY_BUDGET_MS }, sessionId);
            return seen.state === 'clear' && !seen.dialog ? 'clear' : 'other';
          },
          // Escape on the limit menu only: the screen is read again right before the key.
          pressEscape: async (sessionId) => {
            const outcome = await queuedScreenText(sessionManager, sessionId);
            if (!outcome?.ok || !usageLimitMenuOnScreen(outcome.rows.map((r) => r.text))) return false;
            const refused = await trustRefusal(sessionManager, sessionId, 'usage-limit menu key', false, { once: true, budgetMs: FOLDER_TRUST_DELIVERY_BUDGET_MS });
            const managed = sessionManager.getSession(sessionId);
            if (refused || !managed || (managed.meta.state !== 'attached' && managed.meta.state !== 'detached')) return false;
            managed.ptyProcess.write('\x1b');
            // The daemon's own key: no submit, so no turn is opened for it.
            passedOverByDialogKey(sessionId, managed.bridge.noteInput('\x1b', { selfWrite: true }), 'the usage-limit menu key');
            return true;
          },
          deliver: (sessionId, agent, prompt, authorized, onWrite) => (headlessDeliverRef ? headlessDeliverRef(sessionId, agent, prompt, authorized, onWrite) : Promise.resolve('unavailable')),
          // Its own sessions only (the delivery asks for no other): a no-op once the agent is tracked.
          armAgent: (sessionId) => {
            const managed = sessionManager.getSession(sessionId);
            if (managed && managed.meta.pid > 0) agentProcessTracker.arm(sessionId, managed.meta.pid);
          },
          transcriptPath: (sessionId) => transcriptProjector?.transcriptPath(sessionId) ?? null,
          transcriptSize: (file) => {
            try {
              return fs.statSync(file).size;
            } catch {
              return 0;
            }
          },
          reply: (input) => deliveryCall(A2A_REMOTE_RPC.reply, input),
          // As `a2a.task.update` does for the receiver: the ledger first, then the peer hears it (the reason as its summary).
          transition: async ({ taskId, workspaceId, to, summary }) => {
            const moved = await taskSvc.transition({ taskId, to, callerWorkspaceId: workspaceId, ...(summary ? { evidence: { summary, items: [] } } : {}) });
            if (moved.ok) await a2aDeliveryRef?.syncTask(taskId);
            return moved.ok ? { ok: true } : { ok: false, error: moved.error };
          },
          // Read once per turn end (headlessDelivery.readFacts), never on a timer: briefly, without the
          // optional index lock the agent's own git may be holding, and in git's own words (any locale).
          progressOf: (rec) => (rec.worktreePath && rec.baseCommit
            ? worktreeProgress(gitRunner(rec.worktreePath, { timeoutMs: HEADLESS_PROGRESS_GIT_TIMEOUT_MS, env: { GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } }), rec.baseCommit)
            : Promise.resolve(null)),
          log: a2aLog,
        });
        headlessDeliveryRef = headlessDelivery;
        a2aHeadless = new A2aHeadlessStarter({
          mode: headlessMode,
          receiver: a2aSpawn,
          requests: a2aSpawnRequests,
          links: a2aLinks,
          activationOwed: (linkId) => a2aSpawnLinks.get(linkId)?.phase === 'committed',
          starts: headlessStarts,
          sessions: () => headlessSessionsRef,
          worktrees: {
            create: (input) => createSpawnWorktree(input),
            remove: (input) => removeSpawnWorktree(input),
            exists: (worktreePath) => fs.existsSync(worktreePath),
            // As createSpawnWorktree names it: `<wmux home>/worktrees/remote-<spawnId>` (the root resolved).
            pathFor: (spawnId) => {
              const root = path.join(getWmuxHomeDir(), 'worktrees');
              let real = root;
              try { real = fs.realpathSync.native(root); } catch { /* not made yet: the plain path */ }
              return path.join(real, `remote-${spawnId}`);
            },
            baseOf: async (worktreePath) => {
              const out = await gitRunner(worktreePath, {})(['rev-parse', 'HEAD']);
              const sha = out.stdout.trim();
              return out.code === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
            },
            pristine: (worktreePath, base, branch) => worktreeUnchanged(gitRunner(worktreePath, {}), base, branch),
          },
          releases: headlessReleases(a2aDir),
          paneGone: async (workspaceId, paneId) => {
            if (paneGone) await paneGone({ workspaceId, paneId, reason: 'pane-closed' });
          },
          abandon: (hostId, spawnId) => starter.abandon(hostId, spawnId),
          startEnding: (rec, why) => {
            headlessPruneRef?.noteStartEnded();
            return headlessDelivery.startEnding(rec, why);
          },
          runId: headlessRunId,
          log: a2aLog,
        });
        headlessStarterRef = a2aHeadless;
        // Ended starts' worktrees whose work is merged go by themselves (a2aRemote/headlessPruneScheduler.ts);
        // the records are dropped by the starter's reconcile, which owns the store.
        const pruneGit = (at: string) => gitRunner(at, { env: { GIT_TERMINAL_PROMPT: '0' } });
        headlessPruneRef = new HeadlessPruneScheduler({
          active: () => headlessMode.active(),
          prune: () => pruneHeadless(wmuxDir, { dryRun: false, daemonRunning: async () => true, policy: 'merged' },
            { git: pruneGit, store: headlessStarts, merged: mergedChecks({ git: pruneGit }) }),
          log: a2aLog,
        });
        headlessPruneRef.start();
        headlessDelivery.start();
        const headless = a2aHeadless;
        sessionManager.on('session:died', (payload: { id: string }) => headless.onSessionGone(payload.id));
        sessionManager.on('session:destroyed', (payload: { id: string }) => headless.onSessionGone(payload.id));
        // The app took over: no headless start stays (it has no pane for them).
        headlessMode.onAppAttached(() => void headless.reconcile());
        void headless.reconcile();
        // Approved before a restart: started now (recover announced them before this existed).
        for (const item of a2aSpawn.work().approved) void headless.start(item.hostId, item.spawnId);
      }
      if (a2aAsks) registerSpawnAskRpc(onA2aRpc, a2aAsks);
    } else {
      log('warn', '[a2a-remote] task ledger unavailable: messages between PCs are not carried this run');
    }
  } catch (err) {
    log('error', `[a2a-remote] disabled for this run: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Idle-shutdown config. Defaults: 5 min idle window + 60 s grace.
  // `WMUX_IDLE_SHUTDOWN_MS` and `WMUX_IDLE_GRACE_MS` env vars override
  // both — the dynamic test (scripts/daemon-idle-shutdown-dynamic.mjs)
  // uses them to verify the self-terminate path in seconds instead of
  // waiting the production 6 minutes. Env overrides only apply when the
  // value parses to a finite positive number.
  const parsePositiveMs = (raw: string | undefined): number | null => {
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const idleEnvMs = parsePositiveMs(process.env.WMUX_IDLE_SHUTDOWN_MS);
  const graceEnvMs = parsePositiveMs(process.env.WMUX_IDLE_GRACE_MS);
  const configuredIdleMinutes = config.daemon.idleShutdownMinutes ?? 5;
  // Negative or non-finite config falls back to defaults; 0 = disabled.
  const safeConfigIdleMs = Number.isFinite(configuredIdleMinutes) && configuredIdleMinutes >= 0
    ? configuredIdleMinutes * 60_000
    : 5 * 60_000;
  const idleConfig = {
    // 0 = disabled: a supervised daemon (`wmux daemon run`) stays up for its service manager.
    idleTimeoutMs: process.env[DAEMON_SUPERVISED_ENV] === '1' ? 0 : idleEnvMs ?? safeConfigIdleMs,
    graceMs: graceEnvMs ?? 60_000,
    startTime,
  };
  // Watchdog tick interval — production stays at 30s. The dynamic test
  // (scripts/daemon-idle-shutdown-dynamic.mjs) drops this so it doesn't
  // have to wait a full tick after the idle window elapses.
  const watchdogTickMs = parsePositiveMs(process.env.WMUX_WATCHDOG_TICK_MS) ?? 30000;
  const watchdog = new Watchdog(watchdogTickMs, idleConfig, {
    warnMb: config.daemon.memWarnMb,
    reapMb: config.daemon.memReapMb,
    blockMb: config.daemon.memBlockMb,
  });
  const sessionPipes = new Map<string, SessionPipe>();
  const sessionDataListeners = new Map<string, { bridge: import('./DaemonPTYBridge').DaemonPTYBridge; listener: (data: Buffer) => void }>();
  // #1965: a pipe past its initial flush delivers PTY output live, so its
  // renderer answers the startup DA1 itself; before that the bytes only reach
  // it through the (query-stripped) ring replay, and the daemon answers.
  // A pipe that fell behind delivers nothing live until its re-flush, and the
  // re-flush strips queries: the daemon answers them meanwhile.
  sessionManager.setLiveRendererProbe((id) => {
    const pipe = sessionPipes.get(id);
    return pipe?.isFlushed === true && !pipe.isBehind;
  });
  sessionManager.setReplayPendingProbe((id) => attachesInFlight.has(id) || sessionPipes.get(id)?.awaitingReplay === true);
  // #2388: a task folder whose removal did not finish takes no new pane,
  // whoever asks (the desktop, a phone, an automation, a recovery).
  sessionManager.setSpawnCwdRefusal((cwd, session) => pendingRemovalRefusalAt(getWmuxDir(), cwd, session));
  sessionManager.setClaudeFileSend(() => readClaudeFileSend(getWmuxDir()));

  // Forward reference — initialised at step 8c after the snapshot runner is
  // wired. RPC handlers that fire before initialisation simply skip the
  // immediate snapshot; the 30 s interval will still cover them.
  let runSnapshotOnceRef: (() => Promise<void>) | null = null;

  // 4. Recover previous sessions. Derive the recovery soft cap from the
  // configured session ceiling: min(maxSessions, 40). Capping at maxSessions
  // guarantees recovery never trips the createSession limit and dead-marks
  // the overflow — a freshly lowered maxSessions keeps the excess SUSPENDED
  // instead of destroying it (codex #4).
  // X8 pane supervisor — the daemon-side init system for supervised exec
  // panes. Created before recovery so recovered sessions can be re-armed.
  const paneSupervisor = new PaneSupervisor({
    restartSession: (id) => restartSupervisedSession(id, sessionManager, stateWriter, processMonitor),
    isSessionDead: (id) => {
      const m = sessionManager.getSession(id);
      return !m || m.meta.state === 'dead';
    },
    broadcast: (event) => {
      // A supervised restart replaces the pane's process: its hold is void.
      if (event.type === 'session.restarted') { usageLimits?.drop(event.sessionId); signedOutPanes.drop(event.sessionId); authResume?.drop(event.sessionId); }
      try {
        pipeServer.broadcast(event);
      } catch (err) {
        log('warn', `supervision broadcast failed for ${event.sessionId}:`, err);
      }
    },
    persistStatus: (id, status) => {
      const m = sessionManager.getSession(id);
      if (m?.meta.supervision) m.meta.supervision.status = status;
      try {
        stateWriter.saveImmediate(buildState(sessionManager));
      } catch (err) {
        log('warn', `supervision status persist failed for ${id}:`, err);
      }
    },
    log: (level, msg) => log(level, msg),
  });
  paneSupervisorRef = paneSupervisor;

  // PR2 레거시 마이그레이션: recovery(load) 전에 기존 sessions.json 주 파일 + 모든
  // .bak 슬롯에서 자격증명 값을 1회 스크럽. PR1이 사용자 셸 자격증명 투과를 열며 그
  // 값이 평문으로 영속되기 시작했으므로, 재기동 시 at-rest 자격증명을 제거한다.
  // (이후 정상 write는 StateWriter의 toPersistable로 자동 clean 유지.)
  scrubPersistedCredentials(wmuxDir);
  // Before any session is recovered: end what a crashed daemon left paused.
  paneTreePausesRef = wirePaneTreePauses(sessionManager, pipeServer, wmuxDir);
  await paneTreePausesRef.endLeftovers();
  const maxRecover = Math.min(config.session.maxSessions, MAX_RECOVER_SESSIONS);
  await recoverSessions(stateWriter, sessionManager, processMonitor, maxRecover);
  await paneTreePausesRef.takeOver();
  if (process.platform === 'win32') {
    try {
      standByForCrash({ native: loadNativeTerminalCore('pane-handover-v1'), file: HANDOVER_FILE, daemonJob: () => paneJob.daemonJob(), afterCrash: tookFromCrash, log });
    } catch { /* no such core: panes end with a crash */ }
  }
  // Install only after the complete recovery pass; an early partial manager
  // snapshot must not overwrite sessions still waiting to be recovered.
  persistCodexRelayState = (id,owner) => {
    if (shuttingDown || sessionManager.getSession(id) !== owner || !['attached','detached'].includes(owner.meta.state)) return;
    const before = JSON.stringify(owner.meta.codexRelayResume);
    const observed = codexPaneRelays.liveSelection(id,owner);
    // #2730: the pane's terminal Codex selected this thread; a chat in another
    // pane on it gives way (chat v2 host terminalHolds, never throws).
    const selectedThread = observed.live ? observed.selection?.threadId : undefined;
    if (selectedThread) chatV2Host?.terminalHolds(id, 'codex', selectedThread, true);
    const codeHome = codexPaneRelays.accountHome(id,owner);
    if (codeHome) persistCodexThreadOwner(owner.meta, observed, codeHome);
    captureCodexRelayResume(owner.meta, observed);
    if (before !== JSON.stringify(owner.meta.codexRelayResume) && !stateWriter.saveImmediate(buildState(sessionManager))) {
      throw new Error('Codex recovery selection could not be persisted');
    }
  };
  // #1671 — the account server under this pane's Codex is gone: a turn it
  // was running is over, and no Stop hook or transcript end will say so.
  noteCodexServerLost = (id) => {
    sessionManager.getSession(id)?.bridge.noteServerLost();
  };
  // Contract v-next item 1, Codex half: `turn/completed {status:'failed'}` on
  // the pane's own relay. The relay is the proof the turn ended, so it also
  // closes the episode (as a recorded transcript end does) and settles the
  // phone header with the failure on it.
  noteCodexTurnFailed = (id, threadId, turn) => {
    const session = sessionManager.getSession(id);
    if (!session) return;
    const now = Date.now();
    const classified = classifyCodexTurnCompleted(turn, now);
    if (!classified) return;
    // The thread id is the conversation id `/turns` resolves for a Codex pane,
    // so a pane that moved to another thread does not show this failure.
    // A scheduled run's turn: the relay is the proof it ended, so the engine
    // hears of it here, whether or not the phone push below goes out. A
    // transient failure arms the run's one continue (and then is not final,
    // so nothing is pushed); any failure of the turn that continue started
    // ends the run. A pane the usage-limit registry holds is that registry's.
    const automationPane = automationEngine?.ownsPane(id) === true;
    const transient = automationPane && isTransientTurnFailure(classified, usageLimits?.holds(id) === true);
    let armed = false;
    if (automationPane && classified.reason !== 'auth') {
      armed = !shouldPushTurnFailure(transient, () => automationEngine?.armTransientRetry(id) === true);
      if (!armed && automationEngine?.continuedRunPane(id)) {
        automationEngine.onAgentEvent(id, { kind: 'agent.stop_failure', status: 'error' })
          .catch((err) => log('warn', `[automation] agent event handling failed for ${id}:`, err));
      }
    }
    const served = serveTurnFailure(session.bridge, classified, { ts: now, agentSessionId: threadId, push: (f) => {
      if (armed) return;
      pushTurnFailed?.(id, f);
      if (f.reason !== 'auth') return;
      noteAuthLost?.(id, 'codex', session.meta.env, 'turn', f.providerCode);
      // A scheduled run's Codex turn failed on sign-in: the relay is the proof
      // the turn ended, so the run ends now, as login_needed (Claude's comes
      // through its StopFailure hook).
      if (automationEngine?.ownsPane(id)) {
        automationEngine.onAgentEvent(id, { kind: 'agent.stop_failure', status: 'error', authFailure: true })
          .catch((err) => log('warn', `[automation] agent event handling failed for ${id}:`, err));
      }
    } });
    if (!served) return;
    const { failure } = served;
    session.bridge.noteTranscriptTurnEnd(now);
    // History records Codex turns too (the notify hook's Stop): the failed
    // turn gets its own entry, and a Stop for that same turn is not recorded
    // as completed.
    const nativeTurnId = (turn as { id?: unknown }).id;
    if (typeof nativeTurnId === 'string' && automationEngine?.ownsPane(id) !== true) {
      recordHistory(store => store.codexTurnFailed(id, session.meta.env, agentSlugToDisplay('codex'), nativeTurnId, failure, session.meta.handoffFrom));
    }
    if (served.current) {
      webTerminalServer?.emitAgentLiveness({ sessionId: id, state: 'idle', agent: agentSlugToDisplay('codex'), at: failure.at, failure });
    }
    // The turn is over: a send queued behind it goes now, as on any turn end.
    nativeChatBridge?.nudgeQueue(id);
  };

  recordHistory(store => store.reconcileLiveSessions(new Set(sessionManager.listLiveSessions().map(s => s.id))));
  markDaemonBoot('recovery-done');

  // X6 ③ (Rung 3): recoverSessions drains the hook spool once at boot (the reboot
  // headline). Also drain on a low-frequency timer so a capture spooled while the
  // MAIN process was restarting — but the daemon stayed alive (dev HMR, a main
  // crash) — is reconciled within the interval instead of waiting for the next
  // reboot. ingestResumeSpool is a no-op (single readdir, no write) when the spool
  // dir is empty, so the steady-state cost is negligible. Unref'd: never holds the
  // process open.
  const RESUME_SPOOL_DRAIN_INTERVAL_MS = 60_000;
  const resumeSpoolTimer = setInterval(() => {
    try {
      ingestResumeSpool(sessionManager, stateWriter);
    } catch (err) {
      log('warn', 'resume-spool drain failed:', err);
    }
  }, RESUME_SPOOL_DRAIN_INTERVAL_MS);
  resumeSpoolTimer.unref?.();

  // X8: re-arm supervision for recovered sessions. The policy + sticky
  // status live on the persisted meta, so this is a pure replay — a
  // runaway-guard 'stopped' comes back stopped (badge + manual rearm only),
  // an 'armed' loop resumes supervision exactly where the reboot cut it.
  for (const s of sessionManager.listLiveSessions()) {
    if (s.supervision) {
      paneSupervisor.arm(
        s.id,
        { restart: s.supervision.restart, limit: s.supervision.limit },
        s.supervision.status,
      );
    }
  }

  // 5. Register RPC handlers
  registerRpcHandlers(
    pipeServer,
    sessionManager,
    stateWriter,
    lanLinkInbox,
    lanLinkController,
    lanLinkServer,
    channelStateWriter,
    sessionPipes,
    processMonitor,
    agentProcessTracker,
    startTime,
    sessionDataListeners,
    watchdog,
    paneSupervisor,
    () => {
      if (runSnapshotOnceRef) void runSnapshotOnceRef();
    },
    channelService,
    principalService,
    principalStateWriter,
    a2aTaskService,
    workTaskService,
  );

  // 6. Wire events
  wireEvents(sessionManager, pipeServer, stateWriter, sessionPipes, processMonitor, agentProcessTracker, sessionDataListeners);
  // An agent that ran before this daemon gives no launch to go by, and a quiet one no hook either.
  for (const [id, wslAgent] of panesTakenOver) {
    const meta = sessionManager.getSession(id)?.meta;
    if (!meta) continue;
    if (!meta.wslTarget) agentProcessTracker.armIfAgent(id, meta.pid);
    else if (wslAgent) agentProcessTracker.armWsl(id, { shell: meta.cmd, target: meta.wslTarget, hostPid: meta.pid }, wslAgent);
  }
  panesTakenOver.clear();

  // 6b-X8. Supervisor lifecycle hooks. `session:died` = the PTY exited on
  // its own → policy evaluation. `session:destroyed` = the USER closed the
  // pane (destroySession disposes the exit listener before killing, so died
  // never fires for it) → disarm, cancelling any backoff-pending restart.
  // The supervisor's own restarts bypass destroySession (removeTombstone),
  // so neither hook ever fires for a supervised restart itself.
  sessionManager.on('session:died', (payload: { id: string; exitCode: number | null; signal?: number }) => {
    void automationEngine?.onSessionDied(payload.id, payload.exitCode)
      .catch((err) => log('warn', `[automation] session-died handling failed for ${payload.id}:`, err));
    try {
      paneSupervisor.onSessionDied({ id: payload.id, exitCode: payload.exitCode, signal: payload.signal });
    } catch (err) {
      log('error', `supervisor onSessionDied failed for ${payload.id}:`, err);
    }
    // R2: reflect the dead session immediately in registry/UI liveness. Wake
    // targeting separately validates the stored coordinate against
    // listLiveSessions(), whose attached/detached filter is the safety gate.
    try {
      principalService.markStaleByPtyId(payload.id);
    } catch (err) {
      log('warn', `principal stale-mark failed for ${payload.id}:`, err);
    }
  });
  sessionManager.on('session:destroyed', (payload: { id: string }) => {
    try {
      paneSupervisor.disarm(payload.id);
    } catch (err) {
      log('warn', `supervisor disarm failed for ${payload.id}:`, err);
    }
    // R2: the user-closed-pane path — the renderer's purge does the canonical
    // cleanup, but stale must still be guaranteed even in a window where the
    // renderer is dead (headless destroy).
    try {
      principalService.markStaleByPtyId(payload.id);
    } catch (err) {
      log('warn', `principal stale-mark failed for ${payload.id}:`, err);
    }
  });

  // 6b. X1 workspace-context watchers (git HEAD fs.watch + PID-tree ports)
  commitOriginStore = new CommitOriginStore(getWmuxDir(), Date.now, (line) => log('warn', line));
  const commitOriginsStore = commitOriginStore;
  pipeServer.onRpc('daemon.commitOrigin.lookup', async (params, ctx) => {
    if (!pipeServer.isFirstParty(ctx.clientId)) return { ok: false };
    const sha = typeof params['sha'] === 'string' ? params['sha'].toLowerCase() : '';
    if (!SHA_RE.test(sha)) return { ok: false };
    return { ok: true, origin: commitOriginsStore.get(sha) };
  });
  disposePaneTreeHealth = wirePaneTreeHealth(sessionManager, pipeServer);
  disposeContextWatchers = wireContextWatchers(
    sessionManager,
    pipeServer,
    (read) => createCommitOriginCapture(sessionManager, commitOriginsStore, (cwd) => workTaskService?.openTaskAt(cwd)?.id ?? null, read),
  );

  // 7a. #596 — bring `wmux web` back if the operator had it on. Kicked off
  // BEFORE the control pipe starts listening, so `webRestore` is already
  // non-null for every RPC that can arrive: an operator `daemon.web.start`
  // racing the restore would otherwise double-bind, or let the restore stomp
  // the fresh options with the persisted ones. Not awaited — a slow or failing
  // bind must not delay the daemon's primary job. No state file → no-op, so
  // "nothing listens until asked" is unchanged for anyone who never ran
  // `wmux web`.
  webRestore = restoreWebServer(sessionManager).finally(() => gateFlag?.sync());

  // 7. Start control pipe
  markDaemonBoot('pre-pipe-start');
  await pipeServer.start();
  markDaemonBoot('pipe-listening');
  // #3049 — fixed and uncancellable (heldUserShellStart.ts).
  setTimeout(() => { void heldStartFallback?.fire(); }, HELD_START_FALLBACK_MS).unref?.();

  // Write active pipe name so clients know which pipe to connect to
  const activePipeName = pipeServer.getActivePipeName();
  const pipeNameFile = path.join(wmuxDir, 'daemon-pipe');
  // Renamed into place: a client that reads it empty falls back to the
  // default pipe name, which is not ours when we bound a fallback pipe.
  if (replaceFileOrWrite(pipeNameFile, activePipeName, (msg) => log('warn', msg))) {
    writtenPipeName = activePipeName;
  }
  markDaemonBoot('pipe-file-written');
  // Issue #546 — we can answer pings from here on, so the "still booting" grace
  // the launcher grants us is no longer needed. Dropped AFTER the pipe file so
  // the two states never both look false to a launcher reading mid-write.
  clearBootMarker();

  // doShutdown is hoisted ahead of `setCallbacks` so the idle-shutdown
  // callback can route through the same termination path used by
  // SIGTERM/SIGINT/daemon.shutdown — referenced from within the
  // Watchdog tick (always runs after this point in the boot order).
  const doShutdown = async (sig: string): Promise<void> => {
    await shutdown(sig, sessionManager, pipeServer, stateWriter, channelStateWriter, principalStateWriter, sessionPipes, processMonitor, watchdog);
  };

  // 8. Start watchdog with escalation callbacks
  watchdog.setCallbacks({
    onReapDeadSessions: () => {
      let reaped = 0;
      for (const managed of sessionManager.listManagedSessions()) {
        if (managed.meta.state !== 'dead') continue;
        const bufPath = stateWriter.getBufferDumpPath(managed.meta.id);
        removeBufferDump(bufPath);
        sessionManager.destroySession(managed.meta.id);
        reaped++;
      }
      if (reaped > 0) {
        const state = buildState(sessionManager);
        stateWriter.saveImmediate(state);
      }
      return reaped;
    },
    onBlockNewSessions: (blocked) => {
      log(blocked ? 'warn' : 'info',
        blocked ? 'New session creation blocked due to memory pressure'
                : 'New session creation unblocked — memory recovered');
    },
    // Idle snapshot: how Watchdog sees the daemon's "is anyone using me?"
    // signals. connections is the live wmux main + any MCP clients that
    // sit directly on the daemon pipe (currently none — MCP routes via
    // main). sessions = LIVE PTY count only — listLiveSessions() filters
    // out `dead` (PTY exited, retained for scrollback until the 24h
    // reap fires) and `suspended` (recovery cap-skipped, no PTY behind
    // the metadata). Without that filter, a daemon whose only remaining
    // sessions are tombstones would stay alive for up to 24 hours past
    // the user closing every pane. lastDisconnectAt anchors the idle
    // window; see DaemonPipeServer.getLastDisconnectAt for the 0-edge
    // stamping rule.
    //
    // pendingApprovals makes the native-app decision explicit: a pending
    // approval keeps the daemon alive, a read-only SSE viewer does not.
    // Today this is belt-and-braces rather than a reachable fix — an
    // approval is only ever minted for a live pane, and `dropPty` expires
    // it when that pane dies, so `sessions` already covers every steady
    // state. It is wired anyway so the invariant is enforced here instead
    // of being an accident of who happens to expire what, and so the phone
    // surface cannot regress it later.
    //
    // #1316 — the idle anchor is the NEWER of "the last pipe client let go"
    // and "an authenticated phone request last landed". The pipe alone was
    // wrong for phone-only use: wmux-ios holds no pipe connection, so a
    // person answering approvals and reading channels from it for an hour
    // was indistinguishable from an abandoned daemon, and the five-minute
    // timer shut the server out from under them. Both are "when was somebody
    // last here", so they belong in the same max, not in two clocks.
    onIdleCheck: () => ({
      connections: pipeServer.getConnectionCount(),
      sessions: sessionManager.listLiveSessions().length,
      lastDisconnectAt: newerTimestamp(
        pipeServer.getLastDisconnectAt(),
        webTerminalServer?.getLastActivityAt() ?? null,
      ),
      pendingApprovals: approvalRegistry?.pendingCount() ?? 0,
      automations: automationEngine?.holdsDaemon() ? 1 : 0,
      remoteStarts: idleHoldForRemoteStarts() ? 1 : 0,
    }),
    // Idle self-terminate. Routes through the same shutdown() path used
    // by SIGTERM / SIGINT / daemon.shutdown RPC — the `shuttingDown`
    // re-entry guard at index.ts top-level protects against a racing
    // signal arriving while we're already on our way out.
    onIdleShutdown: (idleMs) => {
      log('info', `[shutdown.phase] idle.timeout idleMs=${idleMs} cfgMs=${idleConfig.idleTimeoutMs}`);
      void doShutdown('idle.timeout');
    },
  });

  watchdog.start(() => ({
    sessions: sessionManager.listSessions().length,
    memory: process.memoryUsage().rss,
    uptime: Math.floor((Date.now() - startTime) / 1000),
  }));

  // Channels v2 — start the wake worker sweep (15 s tick + post fast-path).
  channelWakeWorkerRef?.start();
  sessionManager.on('session:died', (payload: { id: string }) => channelWakeWorkerRef?.forgetSession(payload.id));
  sessionManager.on('session:destroyed', (payload: { id: string }) => channelWakeWorkerRef?.forgetSession(payload.id));

  // 8b. Reap dead sessions that exceeded their TTL (hourly)
  const reapInterval = setInterval(() => {
    let reaped = 0;
    for (const managed of sessionManager.listManagedSessions()) {
      if (managed.meta.state === 'dead') {
        const deadSince = new Date(managed.meta.lastActivity).getTime();
        const ttlMs = managed.meta.deadTtlHours * 60 * 60 * 1000;
        if (Date.now() - deadSince >= ttlMs) {
          const bufPath = stateWriter.getBufferDumpPath(managed.meta.id);
          removeBufferDump(bufPath);
          sessionManager.destroySession(managed.meta.id);
          reaped++;
        }
        continue;
      }
      // #557: also reap idle DETACHED sessions (no client attached, shell still
      // alive) past config.session.detachedTtlHours, or a week for one a pane
      // of the layout holds (heldSessions.ts). lastActivity is bumped on
      // PTY output, so this only catches shells that have gone silent while
      // detached — an active detached session (running build) is never touched.
      // `attached` is never reaped here: a client is connected and in use.
      if (managed.meta.state === 'detached') {
        // #557: exec/supervised units (X8 reboot-survival) are intentionally
        // long-lived unattached sessions that may sit silent for >8 h. Reaping
        // them would defeat supervision, so skip them here (mirrors the
        // StateWriter.load exemption). exec and supervision are independent
        // optional fields, so exempt on either.
        if (managed.meta.exec || managed.meta.supervision) continue;
        if (detachedExpired(managed.meta, config.session.detachedTtlHours, Date.now())) {
          // Mirror the dead branch: drop any leftover buffer dump from a prior
          // suspend cycle before destroying, or it leaks until the next boot.
          const bufPath = stateWriter.getBufferDumpPath(managed.meta.id);
          removeBufferDump(bufPath);
          sessionManager.destroySession(managed.meta.id);
          reaped++;
        }
      }
    }
    if (reaped > 0) {
      log('info', `Reaped ${reaped} expired session(s)`);
      const state = buildState(sessionManager);
      stateWriter.saveImmediate(state);
    }
  }, 60 * 60 * 1000); // Every hour
  reapInterval.unref();

  // 8c. Periodic buffer snapshots (every 30s) — survives forced kills / power loss
  // Also save sessions.json so recovery has up-to-date session metadata.
  // Sequential dumps to avoid simultaneous memory peaks from all buffers at once.
  // The runner is also invoked once immediately below (A1b) to close the
  // 30 s window where no .buf exists yet on disk.
  const runSnapshotOnce = createSnapshotRunner(sessionManager, stateWriter, {
    getBootId: () => {
      if (!cachedBootId) cachedBootId = getBootIdSync();
      return cachedBootId;
    },
    toRecord: (s) => toRecord(s, sessionManager),
  });
  runSnapshotOnceRef = runSnapshotOnce;
  // Idle-pane buffer hibernation rides the same tick, after the dumps (it
  // reuses a dump that is still current instead of writing again).
  const bufferHibernation = createBufferHibernation({
    sessions: () => sessionManager.listManagedSessions(),
    bufferPath: (id) => stateWriter.getBufferDumpPath(id),
    ensureBufferDir: () => stateWriter.ensureBufferDir(),
    idleHours: () => config.session.hibernateIdleHours ?? 0,
    agentProcessAlive: (id) => agentProcessTracker.statusFor(id),
    remoteViewer: (id) => webTerminalServer?.hasPaneViewer(id) === true,
    log: (level, msg) => log(level, msg),
  });
  const snapshotInterval = setInterval(() => {
    void runSnapshotOnce()
      .then(() => bufferHibernation.sweep())
      .catch((err) => log('warn', '[hibernate] sweep failed:', err));
  }, (config.daemon.snapshotIntervalSec ?? 30) * 1000); // app-weight P1 knob (clamped 10–600 s)
  snapshotInterval.unref();

  // A1b — fire an initial snapshot at spawn so a crash within the first
  // 30 s leaves a recoverable .buf trace rather than nothing.
  void runSnapshotOnce();

  // 9. Signal handlers — doShutdown was hoisted above setCallbacks so
  // the idle-shutdown callback can reuse it.
  // Each one says so first, synchronously: the graceful path can still die
  // before it writes anything (the hard timeout, or a native fault mid-dump).
  const onExitSignal = (sig: string): void => {
    noteExitReason(`signal ${sig}`);
    log('warn', `[exit] received ${sig} — shutting down`);
  };
  process.on('SIGTERM', () => { onExitSignal('SIGTERM'); void doShutdown('SIGTERM'); });
  process.on('SIGINT', () => { onExitSignal('SIGINT'); void doShutdown('SIGINT'); });
  if (process.platform === 'win32') {
    // Ctrl+Break. With no listener Windows ends the process with
    // STATUS_CONTROL_C_EXIT; a listener suppresses that, so it takes the same
    // clean exit as Ctrl+C, which disarms the pane job first (#2398): a plain
    // process.exit here would end everything the panes started. Only a daemon
    // run in a console (a foreground `wmux daemon`) can receive it — the
    // launcher's is detached.
    process.on('SIGBREAK', () => { onExitSignal('SIGBREAK'); void doShutdown('SIGBREAK'); });
  }

  // Last-resort synchronous save on process exit — registered on ALL platforms.
  //
  // Windows: detached Node processes don't receive SIGTERM on OS shutdown and
  // 'beforeExit' won't fire, so 'exit' is the ONLY hook that runs; it is the
  // primary shutdown-save path there.
  //
  // macOS/Linux: the SIGTERM handler above runs the async shutdown() (demote to
  // suspended + fresh scrollback dump), and the 30s snapshot persists the
  // session list continuously. This 'exit' handler is a backstop for the paths
  // that DO reach a clean exit with dumps unfinished (process.exit() from the
  // shutdown timeout / uncaughtException, or an event-loop drain) — it does NOT
  // fire on an uncatchable SIGKILL, so on a hard reboot the async SIGTERM path
  // and the periodic snapshot remain the real durability guarantees. The
  // dumpsCompleted guard makes it a no-op when the async path already finished.
  {
    process.on('exit', () => {
      // Phase A — A4. Precise guard: skip the sync save only if the async
      // shutdown body actually finished its dumps. If the async path was
      // interrupted mid-dump (process about to die), fall through and run
      // the sync atomic save as a last-resort.
      if (dumpsCompleted) return;
      // Synchronous-only — dump what we can before process dies.
      try {
        const managed = sessionManager.listManagedSessions();
        stateWriter.ensureBufferDir();
        for (const m of managed) {
          if (m.meta.state === 'dead') continue;
          const dumpPath = stateWriter.getBufferDumpPath(m.meta.id);
          try {
            // A4 — atomic sync write: tmp + renameSync so a reader can
            // never observe a half-written .buf, even if the OS pulls the
            // plug mid-write. Replaces the bare writeFileSync that left a
            // partial file behind on power loss.
            m.ringBuffer.dumpToFileSyncAtomic(dumpPath);
            m.meta.state = 'suspended';
            m.meta.bufferDumpPath = dumpPath;
          } catch { /* best effort */ }
        }
        if (!cachedBootId) cachedBootId = getBootIdSync();
        const suspendState: DaemonState = {
          version: 1,
          sessions: sessionsToSave(sessionManager),
          bootId: cachedBootId,
        };
        stateWriter.saveImmediate(suspendState);
      } catch { /* best effort */ }
    });
  }

  // 10. Uncaught error handlers — with resilience for recoverable errors
  const FATAL_CODES = new Set(['ENOMEM', 'ENOSPC', 'ERR_OUT_OF_RANGE']);
  const uncaughtErrorCounts = new Map<string, number[]>();
  const UNCAUGHT_WINDOW_MS = 30_000;
  const UNCAUGHT_THRESHOLD = 3;
  const MAX_TRACKED_ERRORS = 50;

  process.on('uncaughtException', (err) => {
    // Never report a broken inherited stdio pipe: log() writes via console,
    // which is the pipe that just failed. Only before initDaemonLogSink()
    // installs its listeners — after that the tee consumes those errors, so a
    // broken-pipe code arriving here belongs to some other stream and must take
    // the normal path (including the repeated-exception shutdown below).
    if (!stdioErrorsConsumed() && isBrokenPipeError(err)) return;
    log('error', 'Uncaught exception:', err);

    // Fatal system errors — shutdown immediately
    const code = (err as NodeJS.ErrnoException).code;
    if (code && FATAL_CODES.has(code)) {
      log('error', `Fatal error code ${code} — shutting down immediately`);
      noteExitReason(`uncaught ${code}`);
      doShutdown('uncaughtException');
      return;
    }

    const now = Date.now();
    const errKey = (err.message || String(err)).slice(0, 200);

    let timestamps = uncaughtErrorCounts.get(errKey);
    if (!timestamps) {
      if (uncaughtErrorCounts.size >= MAX_TRACKED_ERRORS) {
        const oldest = uncaughtErrorCounts.keys().next().value!;
        uncaughtErrorCounts.delete(oldest);
      }
      timestamps = [];
      uncaughtErrorCounts.set(errKey, timestamps);
    }
    timestamps.push(now);

    // Prune old timestamps for this error
    while (timestamps.length > 0 && timestamps[0] < now - UNCAUGHT_WINDOW_MS) {
      timestamps.shift();
    }

    if (timestamps.length >= UNCAUGHT_THRESHOLD) {
      log('error', `Same uncaught exception repeated ${timestamps.length} times in ${UNCAUGHT_WINDOW_MS / 1000}s — shutting down`);
      noteExitReason(`uncaught exception repeated: ${errKey.slice(0, 80)}`);
      doShutdown('uncaughtException');
    }
  });
  process.on('unhandledRejection', (reason) => {
    if (!stdioErrorsConsumed() && isBrokenPipeError(reason)) return;
    log('error', 'Unhandled rejection:', reason);
  });

  markDaemonBoot('ready');
  log('info', `Daemon ready — pipe: ${activePipeName}`);
  // The native snapshot parser's one fixed allocation, taken now rather than
  // under the memory pressure a busy pane brings (#3440).
  warmRustSnapshot();
  void selfCheckPeerPid().then((verdict) => { if (verdict) log('info', `[peer-pid] daemon: ${verdict}`); });
  // Boot summary for postmortems. nodeTiming gives the Node/V8 startup split
  // for free (all values are ms relative to nodeTiming's own timeOrigin).
  try {
    const nt = nodePerformance.nodeTiming;
    log('info', `[boot-trace] summary=${JSON.stringify({
      jsStartEpochMs: DAEMON_BOOT.jsStartEpochMs,
      marks: DAEMON_BOOT.marks,
      nodeTiming: { nodeStart: nt.nodeStart, v8Start: nt.v8Start, bootstrapComplete: nt.bootstrapComplete, environment: nt.environment },
    })}`);
  } catch { /* tracing must never break boot */ }
}

main().catch((err) => {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'EDAEMON_ALREADY_RUNNING') {
    // Another LIVE daemon already owns the canonical control pipe — we are a
    // redundant second daemon the launcher spawned over a daemon it failed to
    // detect (split-brain Defect 3 / Step ③). Exit with a DISTINCT code so the
    // launcher reconnects to the existing daemon instead of treating this as a
    // generic startup failure. releaseLock() clears the daemon.pid and lock
    // that acquireLock() wrote for us, and keeps the live daemon's daemon-pipe
    // (we never wrote one); the launcher reconnects via the canonical pipe
    // name and restores daemon.pid from the ping.
    log('warn', 'another live daemon owns the control pipe — exiting cleanly (EDAEMON_ALREADY_RUNNING)');
    noteExitReason('another live daemon owns the control pipe');
    releaseLock();
    process.exit(DAEMON_EXIT_ALREADY_RUNNING);
  }
  log('error', 'Fatal error during startup:', err);
  noteExitReason('startup failed');
  releaseLock();
  process.exit(1);
});
