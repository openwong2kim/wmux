import { applyWmuxToolsToCommand, isWmuxToolsHint, locateWmuxMcpEntry } from '../../agents/toolSurfaceLaunch';
import { codexConfigPath, codexHasWmuxServer, codexWmuxLauncher } from '../../../shared/mcpRegistration';
import { customAgentLaunchCheck, launchLineStem } from '../../worktask/customAgentApprovals';
import { WSL_RPC_TIMEOUT_MS } from '../../../shared/wsl';
import { heldReconnectAnswer, promoteOutcome, promoteStartedSession, suspendedReconnectAction } from '../../../shared/suspendedSession';
import { app, ipcMain, BrowserWindow } from 'electron';
import path from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { PTYManager } from '../../pty/PTYManager';
import { PTYBridge } from '../../pty/PTYBridge';
import { ShellDetector } from '../../../shared/ShellDetector';
import { DaemonClient } from '../../DaemonClient';
import { IPC, ENV_KEYS, isBrainPty } from '../../../shared/constants';
import { DAEMON_RESYNC_RPC_TIMEOUT_MS } from '../../../shared/timeouts';
import { writePidMap, removePidMapByPtyId } from '../../pty/pidMap';
import { Utf8ChunkDecoder } from '../../pty/utf8ChunkDecoder';
import { DaemonDataBatcher } from '../../pty/DaemonDataBatcher';
import { stripPassiveInput } from '../../../shared/terminal/passiveInput';
import { sanitizePtyText } from '../../../shared/types';
import { isShadowWorkspaceId } from '../../../shared/pcRail/shadowId';
import { resolveSpawnEnv } from '../../pty/resolveSpawnEnv';
import { idleRiseTracker, paneUsageAccount } from '../../usage/idleRise';
import { launchInlineEnvKeys } from '../../../shared/accountQuota';
import { accountSourcedKeys, setWslAccountKeys } from '../../../shared/wslAccountHome';
import { paneAccountKeys, requestedAccountRefusal, wslSignInTarget } from '../../account/wslAccountSpawn';
import { withFreshWindowsPath } from '../../../shared/windowsPathEnv';
import { getAccountStore, type Account } from '../../account/accountStore';
import { appAccountVault, createAccountOverride, mergeVaultSecretEnv, noteVaultSignInPane, vaultAccountsForCreate, vaultOnlyClaudeAccount, withAccountFolderEnv } from '../../account/accountVault';
import { loadClaudeCredential } from '../../claude/claudeCredential';
import { BOT_SECRET_LIMITS } from '../../../shared/botSecret';
import { withAccountQuota } from '../../account/accountQuotaGate';
import { poolAccountForCreate, poolAccountOfLivePane, poolCreateReserveRefusal } from '../../worktask/fanoutAccountPool';
import { usageReserveHoldForWorkspace, usageReserveRefusalText } from '../../usage/usageReserve';
import { botWorkerForCreate, botWorkerLaunchTask, botWorkerSessionRecord, noteGuardedLaunchTyped, clearedLaunchLine, forgetBotWorkerSession, guardedClaudeCwdRefusal, guardedCodexCwdRefusal, guardedCodexLaunch, guardedLaunchOf, isBotWorkerSession, noteBotWorkerSession, paneLaunchFolders, setWorkerMcpResolvers, taskConnectors, taskGatewayNames, withBotWorkerMergeGuard, type BotWorkerCreate, type WorkerGatewayLaunch } from '../../agents/botWorkerMergeGuard';
import { isPlainCmdLaunchLine, namesClaude } from '../../../shared/botWorkerGuard';
import { namesCodex } from '../../../shared/codexWorkerGuard';
import { getMcpTarget } from '../../../shared/mcpTargets';
import { readTargetStatus } from '../../../shared/mcpRegistration';
import { revokeSecretGrant, secretEnvForCreate } from '../../factory/secretGrants';
import { LOCKED_MEANWHILE } from '../../factory/vaultAccess';
import { vaultLockGeneration } from '../../factory/vaultLock';
import { noteSessionAgentLaunched, noteSessionInput, noteTaskWorkerLaunched } from '../../factory/agentGoneFacts';
import { beginPaneRelaunch, getWorkerSlots, launchStillCurrent, startsAgent } from '../../factory/workerSlots';
import { withLaunchSessionPin } from '../../agents/launchSessionPin';
import { withScreenReaderFlag } from '../../../shared/screenReaderLaunch';
import { isScreenReaderOn, launcherVersionsIn } from '../../screenReaderService';
import { guardBotWorkerSessionText, guardCodexBotWorker } from '../../agents/codexWorkerGuard';
import { workerFenceSupport, workerFenceSupportFor } from '../../agents/botWorkerFence';
import { paneFenceCwdRefusal, paneFenceLaunch, paneLineStartsAgent, type PaneFenceLaunchRecord } from '../../agents/paneFence';
import { forgetPaneFenceSession, getPaneFenceSession, notePaneFenceLaunch, setPaneFenceOn, type PaneFenceSession } from '../../agents/paneFenceSessions';
import type { PaneFenceState } from '../../../shared/paneFence';
import { resolveEnvPolicy, type SpawnKind } from '../../../shared/spawnKind';
import { withholdCredentialsFromAgents } from '../../pty/credentialEnvPrefs';
import { withheldCredentialNames } from '../../../shared/envFilter';
import { getUserShellRecord, promoteRecoveredSession } from '../../pty/userShellRecord';
import { getShellUtf8Locale } from '../../pty/shellLocale';
import { forgetPtyShell, getPtyShell, recordPtyShell } from '../../pty/ptyShellRegistry';
import { cmdLaunchPathRefusal, isCmdShellPath, promptFileArgumentForShell } from '../../../shared/promptFileArgument';
import { resolvesToBatch } from '../../pty/batchLauncher';
import { withLaunchEnv } from '../../pty/launchEnv';
import { resolveWslWorkerGit, withWslWorkerGit } from '../../agents/wslWorkerGit';
import { withDaemonCreateRollback } from './daemonCreateRollback';
import { getWorkspaceMirror } from '../../workspace/WorkspaceMirror';
import { getWmuxDir } from '../../../daemon/config';
import { everyConnectedFolder } from '../../factory/botStore';
import { noteAppPane } from '../../connectors/appPanes';
import { getWorkerGateways, watchWorkerGatewaySessions, workerGatewaySandbox, type WorkerGatewayOpen } from '../../connectors/workerGateway';
import { probeBotExecSupport } from '../../factory/botExecSandbox';
import { resolveClaudeExecutable } from '../../claude/resolveClaudeExecutable';
import { scheduleInitialCommand } from './scheduleInitialCommand';
import { reconnectSessionPipe } from './reconnectSessionPipe';
import { RendererOutputFlow } from './rendererOutputFlow';
import { SessionDeathDrain } from './sessionDeathDrain';
import { createReplayResetGate } from './replayResetGate';
import { createResyncNeededHandler, createSessionResync, type SessionResync } from './sessionResync';
import { verifyLaunchLine, type LaunchLineRead } from './verifyLaunchLine';
import { LAUNCH_PROBE_CONFIRM_TIMEOUT_MS } from '../../worktask/fanoutLaunchProbe';
import { launchPresenceAllowsResend, type LaunchPresenceVerdict } from '../../../daemon/launchPresence';
import {
  createSessionDataDispatcher,
  type SessionDataDispatcher,
  type SessionDataHandler,
} from './sessionDataDispatcher';
import {
  updateCwd,
} from './metadata.handler';
import { markResize } from '../../notification/idleSuppression';
import { wrapHandler } from '../wrapHandler';
import { dispatchNotification } from '../../notification/dispatchNotification';
import {
  PROJECT_SUPERVISION_DEFAULT_BURST,
  PROJECT_SUPERVISION_DEFAULT_HEALTHY_UPTIME_SEC,
  PROJECT_SUPERVISION_BURST_MIN,
  PROJECT_SUPERVISION_BURST_MAX,
  PROJECT_SUPERVISION_HEALTHY_UPTIME_SEC_MIN,
  PROJECT_SUPERVISION_HEALTHY_UPTIME_SEC_MAX,
} from '../../../shared/wmuxProjectConfig';
import type { DaemonSupervisionPolicy } from '../../../shared/rpc';
import { launchedConversation, type ResumeBinding } from '../../../shared/agentResume';
import { splitModelEnvMarker } from '../../../shared/workerLaunch';
import type { AgentSlug } from '../../../shared/events';
import { createDeadPaneRecovery, type DeadPaneRecovery } from '../../../shared/ptyRecovery';
import { isWslShell, type WslTarget } from '../../../shared/wsl';
import { validWslTarget } from '../../../shared/wslTarget';
import { getWslAccountState, type WslAccountState } from '../../account/wslAccountState';
import type { LaunchPlace } from '../../account/AccountRotationService';
import { resolvePtyCreateCwdForShell, type PtyCwdSource, type ResolvedPtyCwd } from '../../pty/resolvePtyCwd';
import { FANOUT_TASK_PORT_ENV } from '../../worktask/fanoutEnvironment';
import { agentDisplayToSlug } from '../../../shared/agentIdentity';
import { wslShareToLinux } from '../../../shared/wslPaths';
import { applyWslShareCwd, defaultWslShellPath } from '../../../shared/wslShareSpawn';
import { wslDistroArgs, isWslDistroSpawnArgs, isValidWslDistroName, isWslShellPath } from '../../../shared/wslDistro';
import { getDefaultWslDistro, getKnownWslDistros, enumerateWslDistros } from '../../pty/defaultWslDistro';
import { SessionPromptScheduler } from '../../pty/SessionPromptScheduler';
import { recordFanoutTaskPane, stampFanoutTaskPane, stampRemoteSpawnPane, taskOfWorkspace } from '../../worktask/fanoutGuards';
import type { FanoutOrigin } from '../../../shared/fanoutOrigin';
import {
  removeSessionPromptSchedulesForPty,
} from '../../pty/sessionPromptScheduleStore';
import { createSessionPromptScheduleHandlers } from '../../pty/sessionPromptScheduleHandlers';
import { localReconnectAnswer } from './localPtyReconnect';
import { pendingRemovalRefusal } from '../../worktask/pendingWorktreeRemovals';
import { launchAllowedByChat } from './chatLaunchGuard';
import { folderTrustLaunchHold, folderTrustLaunchRefusal, forgetFolderTrustPane } from '../../folderTrustCheck';
import { FOLDER_TRUST_DELIVERY_BUDGET_MS } from '../../../shared/folderTrustWording';
import { attachScrollback } from '../../session/rendererScrollback';

/**
 * Allowed shell basenames (compared case-insensitively).
 * Only these executables may be spawned via IPC.
 * Windows entries keep `.exe`; Unix entries (mac/linux) are bare basenames
 * so that detector paths like `/bin/zsh` or `/opt/homebrew/bin/pwsh` resolve.
 */
const ALLOWED_SHELLS = new Set([
  // Windows
  'powershell.exe',
  'pwsh.exe',
  'cmd.exe',
  'bash.exe',
  'wsl.exe',
  'git-bash.exe',
  'sh.exe',
  // Unix (mac/linux)
  'zsh',
  'bash',
  'fish',
  'pwsh',
  'sh',
]);

function isAllowedShell(shell: string): boolean {
  const basename = path.basename(shell).toLowerCase();
  return ALLOWED_SHELLS.has(basename);
}

/**
 * X8 — the renderer's pty.create payload optionally carries an exec command and
 * a supervision policy (set by the AppLayout funnel for a supervised wmux.json
 * leaf). `exec` is the raw command string run as the pane's ROOT process; the
 * supervision `limit` fields are optional and filled from the SSOT defaults
 * here. Both are honored in daemon mode only — the local branch ignores them
 * (decision ②) since the supervisor lives inside the daemon.
 */
interface PtyCreateSupervisionInput {
  restart: 'on-failure' | 'always';
  limit?: { burst?: number; healthyUptimeSec?: number };
  /** U-PERM: the consent-gated permission-restore bit computed by the layout
   * funnel. Forwarded to the daemon so a reboot replay can restore the pane's
   * captured permission mode. Daemon-only (like the rest of supervision). */
  restorePermissionMode?: boolean;
}

type PtyCreateOptions = {
  wslAccountLoginEnvKey?: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME';
  /**
   * A re-sign-in tab for an account a WSL pane reported signed out: in WSL,
   * this variable (its folder in `env`) runs as that account, on its own home
   * in the distro. Honoured only for a registered account's folder.
   */
  wslAccountHomeKey?: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME';
  /**
   * With `wslAccountHomeKey` and `wslDistro`: the Linux user whose home the
   * re-sign-in is for (#3549). Honoured only for a user this run has seen in
   * that distro (wslSignInTarget); the tab then runs as that user. Daemon
   * mode only.
   */
  wslUser?: string;
  /**
   * Agent-setup panes (first-run "Agent ready" cards) only: spawn without the
   * workspace's bound-account env, so an install or sign-in targets the same
   * default config dir the card's detection reads.
   */
  ignoreAccountBinding?: boolean;
  /**
   * This pane runs on this registered account instead of the workspace's
   * bound one of its vendor: its folder env and its vault (a pane continued
   * on a token account, a rotated launch). Main resolves the id; an unknown
   * one refuses the create (createAccountOverride). Daemon mode only.
   */
  accountId?: string;
  shell?: string;
  cwd?: string;
  /**
   * A WSL pane's distribution, for a pane opened where a session started in
   * WSL outside wmux runs (the external session's "open a pane here"). Used
   * only with a WSL shell and a valid distro name; otherwise the settings
   * picker's distro, as for any new pane.
   */
  wslDistro?: string;
  /** The live WSL pane whose distro and user this one runs as: a
   *  conversation continued from it on a token account. Main reads both from
   *  the daemon; an id that is not a live WSL pane refuses the create. */
  wslFrom?: string;
  /** Dead-session replacement candidates. WSL validates inside its distro;
   * neither value is trusted merely because it came from the renderer. */
  recoveryCwds?: Pick<DeadPaneRecovery, 'spawnCwd' | 'cwd' | 'wslTarget' | 'args' | 'sourceSessionId'>;
  cols?: number;
  rows?: number;
  workspaceId?: string;
  surfaceId?: string;
  env?: Record<string, string>;
  initialCommand?: string;
  /** The custom agent definition `initialCommand` was built from (the
   *  renderer's copy): checked against the allowed one, then dropped. */
  customAgent?: unknown;
  /** `initialCommand` opens `customAgent`'s session picker (a recovered pane's
   *  resume): main allows only the exact line (customAgentApprovals.ts). */
  customAgentResume?: boolean;
  /** Env for the typed launch line's command only, never the pane's (launchEnv.ts). */
  launchEnv?: Record<string, string>;
  exec?: string;
  supervision?: PtyCreateSupervisionInput;
  /** The person opted this pane into the worker fence (paneFence.ts): its
   *  claude launches start fenced or not at all. Ignored for a bot worker. */
  workerFence?: boolean;
  /** 스폰 출처 (실행 컨텍스트 정책). 'user-shell'만 env 투과; exec/supervision이
   * 있으면 스탬프와 무관하게 gated. 미지정은 fail-closed gated. */
  spawnKind?: SpawnKind;
  /** Fan-out task pane: the owner workspace this one's lineage stamp names. */
  fanoutTaskOf?: string;
  /** Fan-out task pane: who asked, stamped with the owner (sanitized there). */
  fanoutOrigin?: FanoutOrigin;
  /** Role binding's wmux MCP tool level (main/agents/toolSurfaceLaunch). */
  wmuxTools?: unknown;
  /** A bot worker's single-use secret grant (main/factory/secretGrants). */
  secretGrant?: string;
  /** Fan-out task pane: the task launch it is for (main/factory/workerSlots). */
  fanoutLaunch?: unknown;
  /** A pane another PC started (remote spawn): that PC's id, stamped as its lineage before the PTY exists. */
  remoteSpawnOf?: string;
};


/** The MCP bundle this app would register (packaged stable copy or dev dist). */
function currentMcpEntry(): string | null {
  try {
    return locateWmuxMcpEntry({
      home: app.getPath('home'),
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath(),
    });
  } catch {
    return null;
  }
}

/** Splice a role binding's wmux tool level into the typed launch line, then
 *  drop the hint so it never reaches a spawn API. Invalid hints are ignored. */
function withWmuxTools(options: PtyCreateOptions | undefined): PtyCreateOptions | undefined {
  if (!options || options.wmuxTools === undefined) return options;
  const { wmuxTools, ...rest } = options;
  if (!rest.initialCommand || !isWmuxToolsHint(wmuxTools)) return rest;
  const initialCommand = applyWmuxToolsToCommand(rest.initialCommand, wmuxTools, {
    entry: currentMcpEntry(),
    codexHasWmuxServer: () => codexHasWmuxServer(codexConfigPath(rest.env)),
    codexLauncher: (entry) => codexWmuxLauncher(codexConfigPath(rest.env), entry),
  });
  if (initialCommand !== rest.initialCommand) console.log('[pty:create] wmux tool level applied', { tools: wmuxTools.tools, role: wmuxTools.role });
  return { ...rest, initialCommand };
}

const WSL_FROM_GONE = 'PTY_CREATE: the WSL pane this conversation was continued from has closed, so the new pane was not opened. The copy is kept on the account; resume it from a WSL pane.';
const WSL_FROM_NOT_WSL = 'PTY_CREATE: a conversation continued from a WSL pane opens only in a WSL shell, so the new pane was not opened.';
const WSL_USER_NO_DAEMON = 'PTY_CREATE: the wmux background service is not connected, so the WSL sign-in tab was not opened. Try again once it reconnects.';
const WSL_FROM_NO_DAEMON = 'PTY_CREATE: the wmux background service is not connected, so the new WSL pane for this conversation was not opened. Try again once it reconnects.';

/** The distro and user of a live WSL pane in the daemon's list, or undefined. */
export function liveWslTarget(
  sessions: ReadonlyArray<{ id: string; state: string; cmd: string; wslTarget?: unknown }>,
  id: string,
): WslTarget | undefined {
  const s = sessions.find((x) => x.id === id);
  return s && (s.state === 'attached' || s.state === 'detached') && isWslShellPath(s.cmd) && validWslTarget(s.wslTarget) ? s.wslTarget : undefined;
}

/** The distro a new WSL pane boots: the caller's, when it names a valid one, else the settings picker's. */
export function requestedWslDistro(options: Pick<PtyCreateOptions, 'wslDistro'> | undefined): string | null {
  const requested = options?.wslDistro;
  return isValidWslDistroName(requested) ? requested : getDefaultWslDistro();
}

/**
 * Where a create's launch runs, for the quota gate (AccountRotationService
 * LaunchPlace): absent for a native shell. In WSL: the target already known
 * (the live source pane of a continued conversation, or a recovered pane's
 * own), else where a plain pane asking for the same distro last started, else
 * null (unknown: the launch is kept as it is).
 */
export function launchPlace(
  wsl: boolean,
  requestedDistro: string | null,
  known: WslTarget | undefined,
  state: Pick<WslAccountState, 'defaultPlace'> = getWslAccountState(),
): LaunchPlace | undefined {
  if (!wsl) return undefined;
  if (known) return { wsl: known };
  return { wsl: state.defaultPlace(requestedDistro) ?? null };
}

/** The shell a create will spawn (the same default both modes use). */
function createShell(options: PtyCreateOptions | undefined): string {
  return options?.shell || (process.platform === 'win32' ? new ShellDetector().getDefault() : (process.env.SHELL || '/bin/bash'));
}

/** The owner's registered claude wmux server level (`core`, `full`, ...). */
function registeredClaudeLevel(): string | null {
  try {
    const target = getMcpTarget('claude');
    return target ? readTargetStatus(target, app.getPath('home')).wmux.profile ?? null : null;
  } catch {
    return null;
  }
}

/**
 * pty:create's launch stages, in order: the account quota, the wmux tool
 * level, the codex worker guard, the merge-lane guard (botWorkerMergeGuard)
 * and the session pin. A bot worker's claude line loads only the MCP servers
 * main writes for it, so a role binding's tool level goes to that guard (as
 * its wmux level) instead of being spliced on its own, and the hint is
 * dropped. Returns what the guarded launch carried, for its session record.
 */
/** A WSL re-sign-in tab's refusal, from what it supplied (both create modes). */
function wslAccountTabRefusal(shell: string, options: PtyCreateOptions | undefined): string | null {
  if (!isWslShell(shell) || options?.wslAccountHomeKey === undefined) return null;
  const supplied = options.env ?? {};
  return requestedAccountRefusal(options.wslAccountHomeKey, paneAccountKeys(supplied, {
    requested: options.wslAccountHomeKey, supplied, accounts: () => getAccountStore().listAccounts(),
  }));
}

/** The pool account a live pane's env runs on, for a relaunch typed into it. */
async function poolPaneAccount(sessionId: string, dc: DaemonClient): Promise<{ paneAccount?: string }> {
  const paneAccount = await poolAccountOfLivePane(sessionId, (m, p) => dc.rpc(m, p));
  return paneAccount ? { paneAccount } : {};
}

/**
 * A fan-out task pane's account from the account pool (fanoutAccountPool.ts),
 * read from its launch record once its launch was claimed
 * (stampFanoutTaskPane): a picked account comes in as a rotated launch's
 * does, its id and its folder in the pane env, so every later stage reads
 * that folder; a missing folder refuses the create. The default login keeps
 * the pane env, and `pinned` keeps quota rotation from moving it. A line that
 * launches no Claude drops the record's account, and so does a pane that
 * does not run where it was picked for (`place`: a WSL home's distro and
 * user). The renderer's own `accountId` is never taken for it (a different
 * one refuses the create).
 */
function withPoolAccount(options: PtyCreateOptions | undefined, daemon: boolean, place: LaunchPlace | undefined): { options: PtyCreateOptions | undefined; pinned: boolean; wslTarget?: WslTarget } {
  const slots = getWorkerSlots();
  // `place`: the create's own (launchPlace), so a pick for a WSL home runs
  // only in that home's distro as that user.
  const decision = poolAccountForCreate(options, (id) => slots.launchOf(id), place ? { wsl: true, wslPlace: place.wsl } : { wsl: false });
  if (decision.kind === 'none') return { options, pinned: false };
  if (decision.kind === 'release') {
    const owner = slots.launchOf(decision.taskId)?.ownerWorkspaceId;
    slots.setLaunchAccount(decision.taskId, decision.gen, undefined, { unpool: decision.wsl === true });
    // A Claude worker on a pane its pick did not read (a WSL pane with no
    // matching home, or a native pane picked for one) runs as before the
    // pool, so the usage reserve checks its caller's account, as the fan-out
    // did before the pool; a stop is held through the fan-out, so a bot's
    // request is kept for the reset.
    const hold = decision.wsl && owner ? usageReserveHoldForWorkspace(owner) : null;
    if (hold) {
      const refusal = poolCreateReserveRefusal(decision.taskId, hold) ?? usageReserveRefusalText(hold.untilMs, Date.now(), false);
      throw new Error(`PTY_CREATE: ${refusal}`);
    }
    return { options, pinned: false };
  }
  if (decision.kind === 'default') return { options, pinned: true };
  if (!daemon) throw new Error('PTY_CREATE: a fan-out worker on a pool account needs the wmux daemon');
  const named = { ...options, accountId: decision.accountId };
  const account = createAccountOverride(named, { missingFolder: 'refuse' });
  if (!account) throw new Error('PTY_CREATE: unknown account');
  const pinned = { options: { ...named, env: withAccountFolderEnv(named.env, account) }, pinned: true };
  // A WSL pick spawns as the user whose home it checked (`-u`), never as
  // whoever the distro starts as now: its sign-in and usage are that home's.
  return decision.wslPlace ? { ...pinned, wslTarget: { distribution: decision.wslPlace.distribution, user: decision.wslPlace.user } } : pinned;
}

/** Throws when the create's line or supervised unit starts a custom agent
 *  that is not allowed to start (customAgentLaunchCheck). */
export function customAgentCreateRefusal(options: Pick<PtyCreateOptions, 'initialCommand' | 'exec' | 'customAgent' | 'customAgentResume'> | undefined): void {
  const line = options?.initialCommand;
  const lineStem = launchLineStem(line);
  const definition = options?.customAgent;
  const resume = options?.customAgentResume === true;
  if (definition !== undefined && !lineStem) throw new Error('PTY_CREATE: a custom agent definition came with no launch line');
  if (resume && (definition === undefined || !lineStem)) throw new Error('PTY_CREATE: a custom agent resume came without its definition and line');
  if (lineStem) {
    const verdict = customAgentLaunchCheck(lineStem, { line, ...(definition !== undefined ? { definition } : {}), ...(resume ? { resume } : {}) });
    if (!verdict.ok) throw new Error(`PTY_CREATE: ${verdict.error}`);
  }
  // A supervised unit is restarted by the daemon on its own, with no check
  // here: a custom agent starts only as a typed line.
  const unitStem = launchLineStem(typeof options?.exec === 'string' ? options.exec : undefined);
  if (unitStem) {
    const verdict = customAgentLaunchCheck(unitStem);
    if (!verdict.ok) throw new Error(`PTY_CREATE: ${verdict.error}`);
    if (verdict.agent) throw new Error(`PTY_CREATE: the custom agent "${verdict.agent.name}" starts as a typed line, not as a supervised unit`);
  }
}

/** What the typed-line check repeats when the line is written: the
 *  definition, and for a resume the exact line it must still be. */
function customRecheckOptions(options: Pick<PtyCreateOptions, 'initialCommand' | 'customAgent' | 'customAgentResume'> | undefined): { definition?: unknown; line?: string; resume?: boolean } {
  if (options?.customAgent === undefined) return {};
  return options.customAgentResume === true
    ? { definition: options.customAgent, line: options.initialCommand, resume: true }
    : { definition: options.customAgent };
}

async function stageCreate(options: PtyCreateOptions | undefined, botWorker: BotWorkerCreate | null, gateway?: WorkerGatewayLaunch, poolPinned = false, place?: LaunchPlace): Promise<{ options: PtyCreateOptions | undefined; launch: ReturnType<typeof guardedLaunchOf> & ReturnType<typeof launchOfCodex> & { conversation?: ReturnType<typeof launchedConversation> } }> {
  // A custom agent starts only once the person allowed its exact definition
  // (customAgentApprovals.ts). Every line a pane is created with comes here,
  // whoever built it: a role binding, a fan-out row, a respawn or a relaunch.
  customAgentCreateRefusal(options);
  if (options && ('customAgent' in options || 'customAgentResume' in options)) {
    options = { ...options };
    delete options.customAgent;
    delete options.customAgentResume;
  }
  // A person's pane opted into the worker fence (paneFence.ts). Never a bot
  // worker's, which has its own; the flag itself goes no further.
  const paneFenced = !botWorker && options?.workerFence === true;
  if (options && 'workerFence' in options) {
    options = { ...options };
    delete options.workerFence;
  }
  // A fan-out line's prompt argument was built for the platform; the pane's
  // shell decides its form (a WSL pane runs bash).
  const shellPath = createShell(options);
  const wsl = isWslShell(shellPath);
  const line0 = options?.initialCommand;
  // #2256: a path cmd cannot carry is refused by its own cause, before the
  // merge-lane guard would refuse the line as one it cannot guard.
  if (botWorker && line0 && process.platform === 'win32' && isCmdShellPath(shellPath)) {
    const refusal = cmdLaunchPathRefusal(line0, getWmuxDir(), namesClaude(line0) && !namesCodex(line0));
    if (refusal) throw new Error(`PTY_CREATE: ${refusal}`);
  }
  if (options && line0) {
    const rewritten = promptFileArgumentForShell(line0, { wsl, cmd: process.platform === 'win32' && isCmdShellPath(shellPath), resolvesToBatch });
    if (rewritten !== line0) options = { ...options, initialCommand: rewritten };
  }
  // A pool worker's account was picked for it (withPoolAccount): no rotation.
  let staged = poolPinned ? options : await withAccountQuota(options, { wsl, place: place ?? launchPlace(wsl, requestedWslDistro(options), undefined) });
  let level: string | undefined;
  const line = staged?.initialCommand;
  if (botWorker && staged && line && namesClaude(line) && !namesCodex(line)) {
    const { wmuxTools, ...rest } = staged;
    if (isWmuxToolsHint(wmuxTools)) level = wmuxTools.tools;
    staged = rest;
  } else {
    staged = withWmuxTools(staged);
  }
  // A person's opted-in pane: its agent line starts inside the worker fence
  // or the create fails (paneFence.ts). Never a bot worker's (paneFenced).
  let paneFence: { record?: PaneFenceLaunchRecord } | undefined;
  if (paneFenced) {
    paneFence = {};
    // A supervised unit runs as the pane's root process, with no line the
    // fence can be attached to: an agent one is refused, not run unfenced.
    const unit = typeof staged?.exec === 'string' ? staged.exec : '';
    if (unit && paneLineStartsAgent(unit)) {
      throw new Error('PTY_CREATE: worker fence: a supervised agent unit cannot run inside the fence yet');
    }
    const paneLine = staged?.initialCommand;
    if (staged && paneLine) {
      const support = namesClaude(paneLine) ? await workerFenceSupport() : undefined;
      let fenced: ReturnType<typeof paneFenceLaunch>;
      try {
        // The pane's env as the spawn resolves it (the workspace's bound
        // account, then the pane's own env with a named account's folder):
        // its CLAUDE_CONFIG_DIR is the config folder the fence reads and denies.
        const fence = { env: paneFenceSpawnEnv(staged) };
        // The folder the create resolves to (a dead pane's respawn included),
        // which paneFenceCwdRefusal checks again once the create runs.
        const folder = resolvePtyCreateCwdForShell(typeof staged.cwd === 'string' ? staged.cwd : undefined, staged.recoveryCwds, shellPath).safeCwd;
        fenced = paneFenceLaunch(paneLine, folder ? path.resolve(folder) : undefined, { wsl }, { fence, ...(support !== undefined ? { support } : {}) });
      } catch (err) {
        throw new Error(`PTY_CREATE: ${(err as Error).message}`);
      }
      if (fenced) {
        staged = { ...staged, initialCommand: fenced.line };
        paneFence.record = fenced.record;
      }
    }
  }
  // The guard decides whether the line is fenced (botWorkerFence.ts); the
  // fence support (and its self-test) is settled before it runs.
  const fenceSupport = botWorker && line ? await workerFenceSupportFor(line, typeof staged?.cwd === 'string' ? staged.cwd : undefined) : undefined;
  const guarded = withBotWorkerMergeGuard(await guardCodexBotWorker(staged, botWorker), botWorker, fenceSupport ? { fenceSupport } : {}, { wsl, ...(level ? { level } : {}), ...(gateway ? { gateway } : {}) });
  // A bot worker's line in a cmd.exe pane is read by cmd's own rules.
  if (botWorker && process.platform === 'win32' && isCmdShellPath(shellPath) && guarded?.initialCommand && !isPlainCmdLaunchLine(guarded.initialCommand)) {
    throw new Error('PTY_CREATE: a bot\'s worker line for a Command Prompt pane holds characters cmd would read as more than one command');
  }
  const pinned = withLaunchSessionPin(guarded);
  // A bot worker's record keeps the conversation its line pinned and the mode
  // that line starts it in (workerReclaim.ts: a resume with no hook-recorded mode).
  const conversation = botWorker && pinned?.initialCommand ? launchedConversation(splitModelEnvMarker(pinned.initialCommand).command) : null;
  if (pinned && paneFence) paneFenceOfCreate.set(pinned, paneFence);
  return { options: pinned, launch: { ...launchOfCodex(guarded), ...guardedLaunchOf(guarded), ...(conversation ? { conversation } : {}) } };
}

/** The env a create's pane is spawned with, as far as the fence reads it:
 *  the app's env, the workspace's bound account, then the pane's own env
 *  with a named account's folder over it (resolveSpawnEnv's order). */
export function paneFenceSpawnEnv(
  options: PtyCreateOptions,
  deps: { account?: (id: string) => Account | undefined; bound?: (workspaceId: string) => Record<string, string> | undefined; base?: NodeJS.ProcessEnv } = {},
): Record<string, string | undefined> {
  let named: ReturnType<typeof createAccountOverride>;
  try {
    named = createAccountOverride(options, { missingFolder: 'skip', ...(deps.account ? { account: deps.account, dirOk: () => true } : {}) });
  } catch {
    named = undefined; // the create refuses it itself, later
  }
  const bound = options.workspaceId && options.ignoreAccountBinding !== true
    ? (deps.bound ?? ((ws: string) => getAccountStore().resolveWorkspaceAccountEnv(ws, () => undefined)))(options.workspaceId)
    : undefined;
  return { ...(deps.base ?? process.env), ...(bound ?? {}), ...((named ? withAccountFolderEnv(options.env, named) : options.env) ?? {}) };
}

/** The folder a line typed into pane `sessionId` starts in (the shell's live
 *  folder; null when the daemon knows none: a fenced launch is refused then,
 *  never fenced for the folder the pane was spawned in) and the env the pane
 *  was spawned with (credential values stripped). */
export async function paneLiveFolder(sessionId: string, rpc: (method: string, params: Record<string, unknown>) => Promise<unknown>): Promise<{ folder: string | null; env: Record<string, string> }> {
  const sessions = await rpc('daemon.listSessions', {}) as Array<{ id?: unknown; cwd?: unknown; env?: unknown }>;
  const s = Array.isArray(sessions) ? sessions.find((x) => x?.id === sessionId) : undefined;
  const folder = typeof s?.cwd === 'string' && s.cwd.length > 0 && path.isAbsolute(s.cwd) ? s.cwd : undefined;
  const env: Record<string, string> = {};
  if (s?.env && typeof s.env === 'object') for (const [k, v] of Object.entries(s.env)) if (typeof v === 'string') env[k] = v;
  return { folder: folder ?? null, env };
}

/** What stageCreate put a person's fenced pane's create through (per staged
 *  options object): read once, right after the stage. */
const paneFenceOfCreate = new WeakMap<object, { record?: PaneFenceLaunchRecord }>();
function paneFenceOf(options: object | undefined): { record?: PaneFenceLaunchRecord } | undefined {
  return options ? paneFenceOfCreate.get(options) : undefined;
}

/** pty:write-launch in a person's pane: when the session is opted in, an
 *  agent line comes back fenced, in the folder the pane's shell is in, or
 *  this throws (nothing is typed). Any other line comes back as given. */
async function fencePaneLaunchText(sessionId: string, text: string, dc: DaemonClient | null): Promise<{ paneFence: PaneFenceSession | null; paneLaunch?: PaneFenceLaunchRecord; line: string }> {
  const paneFence = getPaneFenceSession(sessionId);
  if (!paneFence?.on || !paneLineStartsAgent(text)) return { paneFence, line: text };
  if (!dc) throw new Error('PTY_WRITE_LAUNCH: worker fence: a fenced pane\'s agent starts again only with the wmux daemon');
  const { folder, env } = await paneLiveFolder(sessionId, (m, p) => dc.rpc(m, p));
  const support = namesClaude(text) ? await workerFenceSupport() : undefined;
  let fenced: ReturnType<typeof paneFenceLaunch>;
  try {
    // A resume takes the temp folder the last fenced launch used.
    const fence = { env: { ...process.env, ...env }, ...(paneFence.tempDir ? { paneTempDir: paneFence.tempDir } : {}) };
    fenced = paneFenceLaunch(text, folder ?? undefined, { wsl: isWslShell(getPtyShell(sessionId)) }, { fence, ...(support !== undefined ? { support } : {}) });
  } catch (err) {
    throw new Error(`PTY_WRITE_LAUNCH: ${(err as Error).message}`);
  }
  return fenced ? { paneFence, paneLaunch: fenced.record, line: fenced.line } : { paneFence, line: text };
}

/** A person's fenced pane, once its session exists: a fenced launch is
 *  recorded, and a pane that launched nothing yet is on for its next one. */
function notePaneFenceCreate(sessionId: string, paneFence: { record?: PaneFenceLaunchRecord } | undefined): void {
  if (!paneFence) return;
  if (paneFence.record) notePaneFenceLaunch(sessionId, paneFence.record);
  else setPaneFenceOn(sessionId, true);
}

/** What pty:create tells the renderer about a fenced pane: the switch is on,
 *  and whether an agent launch was fenced now. */
function paneFenceResult(paneFence: { record?: PaneFenceLaunchRecord } | undefined): { fence?: PaneFenceState } {
  return paneFence ? { fence: { on: true, launched: paneFence.record !== undefined } } : {};
}

/** A bot worker create's signed-in connections (main/connectors/
 *  workerGateway.ts): one gateway lease each, opened before the launch files
 *  are written (they name the leases' URLs), with the worker's sandbox block.
 *  Null for a create that carries none; throws (nothing opened) when they
 *  cannot all be opened. */
async function openCreateGateway(botWorker: BotWorkerCreate | null, options: PtyCreateOptions | undefined): Promise<{ open: WorkerGatewayOpen; launch: WorkerGatewayLaunch } | null> {
  const names = botWorker ? taskGatewayNames(botWorker) : [];
  if (!botWorker || names.length === 0) return null;
  const connectors = taskConnectors(botWorker).filter((c) => names.includes(c.name));
  const spawn = botWorker.spawns?.[0];
  if (!spawn || connectors.length !== names.length) throw new Error('PTY_CREATE: a signed-in connection of the task is not among its connections');
  const cwd = typeof options?.cwd === 'string' && options.cwd ? options.cwd : '';
  if (!cwd) throw new Error('PTY_CREATE: no folder for a worker with a signed-in connection');
  const registry = getWorkerGateways();
  if (!registry) throw new Error('PTY_CREATE: signed-in connections are not running');
  // The worker runs exactly the claude its command sandbox is checked on.
  const claudeExe = resolveClaudeExecutable();
  const support = await probeBotExecSupport(claudeExe);
  if (!claudeExe || !support.ok) throw new Error(`PTY_CREATE: a worker with a signed-in connection runs only in the command sandbox, which is not available (${support.ok ? 'no claude executable' : support.reason})`);
  const open = await registry.open({ botId: spawn.botId, taskId: spawn.taskId, connectors });
  try {
    // Every name the pane's env may hold: unset for the worker's commands.
    const names = [
      ...Object.keys(open.env), ...Object.values(ENV_KEYS), FANOUT_TASK_PORT_ENV, 'WMUX_PTY_ID', 'CLAUDE_CONFIG_DIR',
      ...taskConnectors(botWorker).flatMap((c) => c.secrets.map((s) => s.secret)),
    ];
    const env: Record<string, string | undefined> = { ...globalThis.process.env, ...(options?.env ?? {}) };
    for (const n of names) if (typeof n === 'string' && !(n in env)) env[n] = '';
    const tmpDir = options?.env?.TMPDIR;
    const sandbox = workerGatewaySandbox({ cwd, tmpDir, closed: everyConnectedFolder(), wmuxDir: getWmuxDir(), env });
    return { open, launch: { routes: open.routes, sandbox, runtime: process.execPath, claudeExe } };
  } catch (err) {
    open.close();
    throw err;
  }
}

/** A startup line as it is typed: a screen reader's agent flag, read at the
 *  write (the line is scheduled before the shell's first output), its launch
 *  env, then a bot worker's clear. Nothing stored for a resume carries either. */
function typedStartupLine(line: string, shell: string, botWorker: boolean, launchEnv: Record<string, string> | undefined): string {
  const flagged = withLaunchEnv(withScreenReaderFlag(line, isScreenReaderOn(), launcherVersionsIn(shell)), launchEnv, shell);
  return (botWorker && !isWslShell(shell) ? clearedLaunchLine(flagged, shell) : undefined) ?? flagged;
}

/** A guarded codex launch's folder and repository, for its session record. */
function launchOfCodex(options: PtyCreateOptions | undefined): { agent?: string; cwd?: string; repoKey?: string; codexHome?: string } {
  return guardedCodexLaunch(options) ?? {};
}

/** Clamp one runaway-guard bound to its cap; falls back to `def` when absent.
 * Defense-in-depth — the schema already clamps wmux.json values, but the funnel
 * payload is re-validated here so a non-schema caller can't exceed the caps. */
function clampBound(value: number | undefined, def: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return def;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** Build the fully-defaulted, cap-clamped DaemonSupervisionPolicy from the
 * renderer's (possibly partial) supervision input. */
function resolveSupervisionPolicy(input: PtyCreateSupervisionInput): DaemonSupervisionPolicy {
  return {
    restart: input.restart,
    limit: {
      burst: clampBound(
        input.limit?.burst,
        PROJECT_SUPERVISION_DEFAULT_BURST,
        PROJECT_SUPERVISION_BURST_MIN,
        PROJECT_SUPERVISION_BURST_MAX,
      ),
      healthyUptimeSec: clampBound(
        input.limit?.healthyUptimeSec,
        PROJECT_SUPERVISION_DEFAULT_HEALTHY_UPTIME_SEC,
        PROJECT_SUPERVISION_HEALTHY_UPTIME_SEC_MIN,
        PROJECT_SUPERVISION_HEALTHY_UPTIME_SEC_MAX,
      ),
    },
    // U-PERM: forward the consent-gated restore bit (strict opt-in). Dropping it
    // here would silently disable reboot permission restore end-to-end.
    ...(input.restorePermissionMode === true ? { restorePermissionMode: true } : {}),
  };
}

/** One-time-per-app-run guard for the "supervision needs daemon mode" warning
 * toast. A wmux.json with many supervised leaves would otherwise fire one toast
 * per pane in local mode (decision ②: warn, don't spam). */
let localSupervisionWarned = false;

/** Workspaces already told their WSL share folder could not be opened (one toast each per app run). */
const wslShareToasted = new Set<string>();

/**
 * A create whose cwd is a WSL share folder becomes a WSL shell in that
 * distro at the Linux path. Runs first in both create paths (daemon and
 * local), so everything after (shell allow-list, cwd validation, distro args,
 * the daemon forward) sees the rewritten options. A distro that is not
 * installed opens the pane in the default WSL shell at its home and toasts
 * once per workspace, so a restore that respawns every pane does not repeat it.
 */
async function withWslShareCwd(
  options: PtyCreateOptions | undefined,
  getWindow: (() => BrowserWindow | null) | undefined,
): Promise<PtyCreateOptions | undefined> {
  if (!options || process.platform !== 'win32' || typeof options.cwd !== 'string' || !wslShareToLinux(options.cwd)) return options;
  // The known-distro cache answers the common case; only a miss (a distro
  // installed since the last enumeration, or no enumeration yet) pays for
  // `wsl.exe --list`.
  const share = wslShareToLinux(options.cwd)!;
  const cached = getKnownWslDistros();
  const hit = cached?.some((d) => d.toLowerCase() === share.distro.toLowerCase()) ?? false;
  // A hit is trusted for this create and refreshed behind it, so a distro
  // unregistered since then is caught by the next one.
  if (hit) void enumerateWslDistros();
  const known = hit && cached ? [...cached] : await enumerateWslDistros();
  const result = applyWslShareCwd(options, process.platform, known);
  if ('options' in result) return result.options;
  const { cwd: _dropped, wslDistro: _unused, ...rest } = options;
  const key = options.workspaceId ?? '';
  const toastOnce = (title: string, body: string): void => {
    if (wslShareToasted.has(key)) return;
    wslShareToasted.add(key);
    dispatchNotification(
      getWindow?.() ?? null,
      null,
      { type: 'warning', title, body, workspaceId: options.workspaceId, category: 'system' },
      { workspaceId: options.workspaceId ?? null },
    );
  };
  if ('needsWslShell' in result) {
    // A named PowerShell or cmd keeps its shell, in its usual folder: the
    // share is not a folder it can start in.
    toastOnce('WSL folder needs a WSL shell', `${share.linuxPath} in ${share.distro} opens in a WSL shell; this pane's shell started in its usual folder instead.`);
    return rest as PtyCreateOptions;
  }
  toastOnce('WSL folder unavailable', `${result.error} - opened the default WSL shell in its home instead.`);
  return { ...rest, shell: defaultWslShellPath() };
}

/**
 * Recovery PTY mute race retry (v2.9.0-rc.2 fix for the symptom reported
 * during v2.9.0-rc.1 dogfood).
 *
 * After a reboot, recovery sessions spawn with `deferOutput=true` so the
 * bridge starts muted. `DaemonSessionManager.resizeSession` is what
 * unmutes the bridge (Line 290-298) — but only after `attachSession`
 * has registered the session. If useTerminal's first `pty:resize` RPC
 * lands before `daemon.attachSession` completes, the daemon throws
 * "Session 'X' not found", and a one-shot swallow would leave the
 * bridge muted forever. Symptom to the user: input reaches the PTY,
 * PowerShell processes it, but every echo and command output gets
 * dropped. Looks like "input doesn't work" on every recovered pane.
 *
 * The retry rides out the attach race without reordering daemon-side
 * attach/resize. That ordering reorder (commit 7d5fee3) was reverted
 * in e032ae3 because it hit an OSC 7 ConPTY interaction — see the
 * e032ae3 revert message for the v2.9.1 fix plan; this is the
 * "retry-on-not-found in pty.handler.ts pty:resize" option.
 *
 * Retry budget: 50 attempts * 20ms = up to ~1s total. The initial
 * v2.9.0-rc.2 try (5 * 20 = 80ms) was empirically too short during
 * dogfood — daemon attach can stretch into hundreds of ms or more
 * on a cold-restart, especially if multiple panes mass-mount and
 * each invokes attach back-to-back. 1s gives real headroom while
 * staying well under any human-perceptible delay.
 *
 * Cost in steady state: zero. Retry only fires on "not found",
 * which only happens during the attach window. A normal resize
 * (drag, splitter move, font change) returns on attempt 0.
 *
 * The final attempt's not-found is still swallowed gracefully so
 * post-dispose / reconciliation races keep the prior behavior
 * (the silent return existed for a reason — see git blame).
 *
 * A diagnostic console line fires whenever the retry actually rode
 * out >=1 attempt, so we can measure real-world attach latency from
 * dogfood logs and decide whether the budget needs further tuning
 * or whether option (2) — renderer-side attach-await-then-fit — is
 * worth the larger blast radius.
 */
const RESIZE_RETRY_ATTEMPTS = 50;
const RESIZE_RETRY_DELAY_MS = 20;

/**
 * Startup-command scheduling lives in ./scheduleInitialCommand (electron-free,
 * unit-tested). The wiring below supplies the per-mode writer + an exhaustion
 * log so a command that never gets delivered leaves a diagnostic trail.
 */

/**
 * Diagnostic one-liner for the cwd a create request resolved to (issue #515).
 * `why` is: valid (used as-is) | dropped (cwd validation rejected — missing/UNC/
 * not-a-dir) | absent (caller sent no cwd). When dropped/absent the spawn layer
 * falls back to homedir, which is exactly the "panes land in home" symptom, so
 * this makes future reports diagnosable straight from the log.
 */
/**
 * A create carrying secrets starts in the folder its grant was checked
 * against, or not at all: never a recovery folder, and never the home
 * fallback of a folder that is gone. Null when it may start. Pure.
 */
export function secretCreateCwdRefusal(granted: unknown, resolution: ResolvedPtyCwd): string | null {
  if (resolution.source !== 'requested' || !resolution.safeCwd || typeof granted !== 'string' || !granted
    || path.resolve(resolution.safeCwd) !== path.resolve(granted)) {
    return 'PTY_CREATE: a worker with secrets starts only in the folder its grant names';
  }
  return null;
}

/**
 * `secretEnv` plus the vault values of the workspace's bound Claude and Codex
 * accounts (or the account the create names, for its vendor), for a create
 * that may have them (vaultEligibleCreate). Logs the names of values left out
 * over the daemon's limit, never a value.
 */
function withAccountVaultEnv(
  sessionId: string,
  options: PtyCreateOptions | undefined,
  botWorker: unknown,
  secretEnv: Record<string, string> | undefined,
  execUnit: boolean,
  override: Account | undefined,
): Record<string, string> | undefined {
  if (execUnit || !options?.workspaceId) return secretEnv;
  // A task or remote-spawn workspace is known here, whatever the create says.
  if (taskOfWorkspace(options.workspaceId)) return secretEnv;
  const store = getAccountStore();
  const accounts = vaultAccountsForCreate(options, botWorker, (ws, vendor) => store.getBinding(ws, vendor), override);
  if (accounts.length === 0) return secretEnv;
  const vaultEnv = appAccountVault().envFor(accounts);
  const { env, dropped } = mergeVaultSecretEnv(secretEnv, vaultEnv);
  // A pane signed in from a vault cannot switch accounts in place (continueOnAccount.handler.ts).
  noteVaultSignInPane(sessionId, Object.keys(vaultEnv).filter((name) => !dropped.includes(name) && !(name in (secretEnv ?? {}))));
  if (dropped.length > 0) {
    console.warn(`[account] pane ${sessionId}: vault value(s) ${dropped.join(', ')} left out, over the ${BOT_SECRET_LIMITS.NAMES_PER_FANOUT}-name spawn limit`);
  }
  return env ?? undefined;
}

function logCwdResolution(
  sessionId: string,
  incoming: string | undefined,
  safe: string | undefined,
  source: PtyCwdSource,
): void {
  const why = incoming ? (safe ? 'valid' : 'dropped') : 'absent';
  const effective = safe ?? '(home-fallback)';
  console.log(`[pty:create] ${sessionId} cwd in=${incoming ?? '-'} → ${effective} (${why}, source=${source})`);
}

/**
 * #3443 — a create whose folder is gone names it on its result, so the pane
 * can say once that it opened in home instead. Absent otherwise.
 */
export function missingCwdResult(resolution: ResolvedPtyCwd): { missingCwd?: string } {
  return resolution.missingCwd && !resolution.safeCwd ? { missingCwd: resolution.missingCwd } : {};
}

/** How long an exit waits for the output still in the session's pipe. The daemon closes it right after. */
const EXIT_OUTPUT_DRAIN_MS = 1_000;

// Per main process, across handler registrations (daemon generations): a
// second ring flush of a session reaches the renderer reset-led, so it
// repaints the pane instead of repeating it (replayResetGate.ts).
const replayResetGate = createReplayResetGate();

export function registerPTYHandlers(
  ptyManager: PTYManager,
  ptyBridge: PTYBridge,
  daemonClient?: DaemonClient,
  getWindow?: () => BrowserWindow | null,
  opts: {
    /**
     * #2398 — whether a daemon may still come (back) while these are local
     * handlers (DaemonRespawnController.daemonMayReturn). Absent = it may not.
     */
    daemonMayReturn?: () => boolean;
  } = {},
): () => void {
  const useDaemon = daemonClient?.isConnected ?? false;
  // A bot worker's launch writes its own wmux server entry (botWorkerMcp.ts).
  setWorkerMcpResolvers({ entry: currentMcpEntry, registeredLevel: registeredClaudeLevel });

  // Per-session data dispatch. DaemonClient emits a SINGLE 'session:data' event
  // for ALL sessions; the O(N)-listeners-per-chunk fan-out (and its
  // MaxListenersExceededWarning storm past the 11th session) is collapsed into
  // ONE shared listener + a per-id handler map by createSessionDataDispatcher.
  // Installed once per DaemonClient generation below and disposed in cleanup, so
  // a daemon respawn (new DaemonClient) rewires a fresh dispatcher and old
  // generations never cross-wire. See sessionDataDispatcher.ts for the
  // single-slot-Map-vs-Set rationale. Null until the daemon-mode wiring below.
  let sessionDataDispatcher: SessionDataDispatcher | null = null;

  // Sessions whose main-side pipe is still the one this registration's
  // pty:create attached, with the create-time data listener on it (the one
  // that tells the startup line the shell spoke). The first pty:reconnect —
  // the adopting Terminal's mount — keeps that pipe instead of replacing it
  // (reconnectSessionPipe.ts). Per registration, so a new daemon generation
  // starts empty; a death, a supervised restart or a dispose drops the id.
  const createAttachedPipes = new Set<string>();

  // The startup line's "the shell spoke" signal (scheduleInitialCommand's
  // onFirstData), per session until it fires. Whichever data listener the
  // session has (the create's, or a reconnect's after it) delivers it, so a
  // reconnect can replace the create-time listener — and release the create's
  // scope with it — without the startup line missing the shell's first output.
  const firstOutputHooks = new Map<string, () => void>();
  function noteFirstOutput(sessionId: string): void {
    const hook = firstOutputHooks.get(sessionId);
    if (!hook) return;
    firstOutputHooks.delete(sessionId);
    hook();
  }
  /** Drop what a daemon create left for its session's first reconnect. */
  function forgetCreateState(sessionId: string): void {
    createAttachedPipes.delete(sessionId);
    firstOutputHooks.delete(sessionId);
    replayResetGate.forget(sessionId);
  }

  // One live-pipe re-flush per session, shared by pty:resync and pty:reconnect
  // (sessionResync.ts). Per registration, like the stream scanners it arms;
  // made on first use, by the daemon-mode paths that hold the client.
  let sessionResync: SessionResync | null = null;
  const resyncOf = (client: DaemonClient): SessionResync => (sessionResync ??= createSessionResync(client));

  /** Register (or replace) the per-session data handler for `sessionId`. */
  function setSessionDataListener(sessionId: string, handler: SessionDataHandler): void {
    if (!sessionDataDispatcher) return;
    // P1-3: deliver anything the OLD handler generation buffered before the
    // swap — identical ordering to the pre-batching path, and no old-generation
    // bytes can interleave into the new stream.
    if (sessionDataDispatcher.has(sessionId)) dataBatcher.flushSession(sessionId);
    sessionDataDispatcher.set(sessionId, handler);
  }

  /** Remove the per-session data handler for `sessionId`, if any. */
  function clearSessionDataListener(sessionId: string): void {
    if (!sessionDataDispatcher) return;
    if (!sessionDataDispatcher.has(sessionId)) return;
    dataBatcher.finishSession(sessionId); // Preserve final output, release its timestamp too.
    sessionDataDispatcher.delete(sessionId);
  }

  // Per-session decoder to handle UTF-8 multi-byte sequences split across
  // chunks. Frames split exactly as StringDecoder's (utf8ChunkDecoder.ts).
  const sessionDecoders = new Map<string, Utf8ChunkDecoder>();
  function decodeSessionData(sessionId: string, data: Buffer): string {
    let decoder = sessionDecoders.get(sessionId);
    if (!decoder) {
      decoder = new Utf8ChunkDecoder();
      sessionDecoders.set(sessionId, decoder);
    }
    return decoder.write(data);
  }

  // The decoder intentionally spans replay/live provenance boundaries so a
  // UTF-8 code point split at FLUSH_DONE remains intact. A completed code point
  // is attributed to the frame carrying its final bytes; terminal control
  // introducers and terminators are ASCII and never depend on this buffering.

  // app-weight P1-3: 8 ms micro-batching for daemon-mode PTY data (parity
  // with local-mode PTYBridge). One batcher per handler registration = per
  // daemon generation; the cleanup below disposes it, so old-generation bytes
  // can never leak into a re-registered handler's stream. Decoding happens
  // BEFORE push() (see decodeSessionData above), so batching can't split a
  // multi-byte sequence. Ordering markers (flushComplete/exit/restarted)
  // flush the session first — see each forwarder.
  const dataBatcher = new DaemonDataBatcher((sessionId, text, replay) => {
    const win = getWindow?.();
    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC.PTY_DATA, sessionId, text, replay);
      if (!replay) outputFlow?.sent(sessionId, text.length);
    }
  });

  // Live output the renderer has not finished with: past a bound, main stops
  // reading the session's pipe, and the daemon's own hold stops the PTY.
  const outputFlow = useDaemon && daemonClient
    ? new RendererOutputFlow({
      setReadPaused: (sessionId, paused) => daemonClient.setSessionReadPaused(sessionId, paused),
      log: (line) => console.warn(line),
    })
    : null;
  const onSessionPipeOpen = (sessionId: string): void => outputFlow?.reset(sessionId);
  daemonClient?.on('session-pipe:open', onSessionPipeOpen);
  ipcMain.removeAllListeners(IPC.PTY_OUTPUT_ACK);
  ipcMain.on(IPC.PTY_OUTPUT_ACK, (_event: Electron.IpcMainEvent, id: unknown, chars: unknown) => {
    if (typeof id !== 'string' || typeof chars !== 'number') return;
    if (id === '') outputFlow?.pageReady();
    else outputFlow?.acked(id, chars);
  });

  // Forward daemon flush-complete events to the renderer so useTerminal can
  // decide whether to wipe its .txt-cache replay. recoveredBytes>0 means the
  // daemon has authoritative scrollback that supersedes the cache;
  // recoveredBytes=0 (cap-skipped session or fresh create) means the cache
  // is the best approximation and must be kept.
  // Single broadcast listener; the renderer filters by ptyId.
  // Stored in a named variable (not an anonymous closure) so the cleanup function below
  // can removeListener it, mirroring session:data / session:died. Without this, repeated
  // handler swaps on the same surviving daemonClient (renderer-crash / unresponsive-reload
  // recovery) accumulate flushComplete listeners → MaxListenersExceededWarning + duplicate
  // PTY_FLUSH_COMPLETE sends.
  let onDaemonFlushComplete:
    | ((payload: { sessionId: string; recoveredBytes: number }) => void)
    | null = null;
  // The daemon stopped writing a pane's live output because main fell behind
  // reading its session pipe, and asks for a re-flush once main has drained.
  let onDaemonResyncNeeded: ((payload: { sessionId: string }) => void) | null = null;
  // Daemon-mode cwd forwarder. Same named-variable/cleanup discipline as
  // flushComplete: the daemon detects cwd (OSC 7 / prompt) and emits
  // session:cwd; we relay it to the renderer as IPC.CWD_CHANGED and refresh
  // the main-side cwd cache, matching what local-mode PTYBridge does inline.
  let onDaemonCwd: ((payload: { sessionId: string; cwd: string }) => void) | null = null;
  // Daemon-mode title forwarder. The daemon detects OSC 0/2 and emits
  // session:title; we relay it to the renderer as IPC.TERMINAL_TITLE_CHANGED,
  // matching what local-mode PTYBridge does inline.
  let onDaemonTitle: ((payload: { sessionId: string; title: string }) => void) | null = null;
  if (useDaemon && daemonClient) {
    // Install the single shared 'session:data' listener for this generation.
    sessionDataDispatcher = createSessionDataDispatcher(daemonClient);

    onDaemonFlushComplete = (payload: { sessionId: string; recoveredBytes: number }) => {
      // A re-flush whose FLUSH_DONE is in has painted: a caller from here on
      // needs a re-flush of its own, not this one (sessionResync.ts).
      sessionResync?.flushCompleted(payload.sessionId);
      // P1-3 ordering rule: the flush-complete marker must never overtake
      // batched data — the renderer resets + settles its resync on this
      // marker, and a late chunk would parse as live output onto the fresh
      // buffer (partial-replay corruption).
      dataBatcher.flushSession(payload.sessionId);
      const win = getWindow?.();
      if (win && !win.isDestroyed()) {
        win.webContents.send(
          IPC.PTY_FLUSH_COMPLETE,
          payload.sessionId,
          payload.recoveredBytes,
        );
        replayResetGate.flushed(payload.sessionId);
      }
    };
    daemonClient.on('session:flushComplete', onDaemonFlushComplete);

    // The renderer arms for the replay before any of it can arrive: the notice
    // goes after the output already batched, and before the RPC.
    const resyncNeeded = createResyncNeededHandler({
      resync: () => resyncOf(daemonClient),
      ownsPipe: (id) => daemonClient.isSessionPipeWritable(id),
      flushBatch: (id) => dataBatcher.flushSession(id),
      notify: (notice, id, code) => {
        const win = getWindow?.();
        if (!win || win.isDestroyed()) return;
        if (notice === 'starting') win.webContents.send(IPC.PTY_RESYNC_STARTING, id);
        else win.webContents.send(IPC.PTY_RESYNC_FAILED, id, code);
      },
      log: (line) => console.warn(line),
    });
    onDaemonResyncNeeded = ({ sessionId }) => resyncNeeded(sessionId);
    daemonClient.on('session:resyncNeeded', onDaemonResyncNeeded);

    onDaemonCwd = (payload: { sessionId: string; cwd: string }) => {
      updateCwd(payload.sessionId, payload.cwd);
      const win = getWindow?.();
      if (win && !win.isDestroyed()) {
        win.webContents.send(IPC.CWD_CHANGED, payload.sessionId, payload.cwd);
      }
    };
    daemonClient.on('session:cwd', onDaemonCwd);

    onDaemonTitle = (payload: { sessionId: string; title: string }) => {
      const win = getWindow?.();
      if (win && !win.isDestroyed()) {
        win.webContents.send(IPC.TERMINAL_TITLE_CHANGED, payload.sessionId, payload.title);
      }
    };
    daemonClient.on('session:title', onDaemonTitle);
  }

  // pty:create
  ipcMain.removeHandler(IPC.PTY_CREATE);
  if (useDaemon && daemonClient) {
    ipcMain.handle(IPC.PTY_CREATE, wrapHandler(IPC.PTY_CREATE, async (_event: Electron.IpcMainInvokeEvent, options?: PtyCreateOptions) => {
      options = await withWslShareCwd(options, getWindow);
      if (options?.shell !== undefined && !isAllowedShell(options.shell)) {
        throw new Error(`PTY_CREATE: shell not allowed: ${options.shell}`);
      }
      // A shadow workspace shows another computer's panes: no local shell, ever.
      if (isShadowWorkspaceId(options?.workspaceId)) {
        throw new Error('PTY_CREATE: no local shell in another computer\'s workspace');
      }
      // Depth-1 lineage for a fan-out task pane: stamped here, inside the
      // create and before the PTY (and the agent) exists. A failed stamp fails
      // the create; the renderer rolls the workspace back.
      stampFanoutTaskPane(options);
      // A pane another PC started: the same stamp, under that PC (depth 1).
      stampRemoteSpawnPane(options);
      // A bot's fan-out worker launches with the merge-lane guard or not at
      // all (botWorkerMergeGuard.ts); a throw fails the create.
      const botWorker = botWorkerForCreate(options);
      // A bot worker's named secrets, from its single-use grant: they go to
      // the daemon apart from `env` (DaemonCreateSessionParams.secretEnv).
      const lockGeneration = vaultLockGeneration();
      const grantEnv = secretEnvForCreate(options, botWorker);
      const grantedCwd = options?.cwd;
      // Its signed-in connections' gateway leases: their bearers join the
      // same spawn-only field; they close if this create does not finish.
      const gateway = await openCreateGateway(botWorker, options);
      const secretEnv = gateway ? { ...(grantEnv ?? {}), ...gateway.open.env } : grantEnv;
      const failCreate = (message: string): Error => {
        gateway?.open.close();
        return new Error(message);
      };
      // A step before the daemon create that throws closes the leases too.
      const closingLeases = <T>(step: () => T): T => {
        try {
          return step();
        } catch (err) {
          gateway?.open.close();
          throw err;
        }
      };
      // Daemon-mode default shell. On Windows prefer PowerShell 7 over 5.1 via
      // ShellDetector (issue #176) — mirrors PTYManager.getDefaultShell() so
      // both modes pick the same default.
      const shell = options?.shell || (process.platform === 'win32' ? new ShellDetector().getDefault() : (process.env.SHELL || '/bin/bash'));
      // #1103 — the renderer's WSL distro choice, applied at the one place
      // the effective shell is known. Non-wsl shells and no-choice both yield
      // undefined (today's behaviour).
      // A renderer may name a dead session, but cannot supply its distro/user.
      // Ordinary new panes always use the settings picker.
      const recoveryId = options?.recoveryCwds?.sourceSessionId;
      // WSL-only: non-WSL replacements never read distro/user from the dead
      // session, so they must not pay for (or fail on) this lookup.
      // A conversation continued from a WSL pane on a token account: the new
      // pane runs in that pane's distro as its user, so it opens the account
      // home the copy went to (daemon/continueOnAccount.ts). Taken from the
      // live session only, whose wsl.exe keeps the distro up: never booted.
      // Resolved before stageCreate: the quota gate decides by where it runs.
      const wslFromId = options?.wslFrom === undefined ? undefined : String(options.wslFrom);
      if (wslFromId !== undefined && !isWslShell(shell)) throw failCreate(WSL_FROM_NOT_WSL);
      // A WSL re-sign-in tab that names a Linux user is checked against the live panes too.
      const signInUser = isWslShell(shell) && options?.wslUser !== undefined;
      let recoverySessions: Array<{ id: string; state: string; cmd: string; args?: string[]; wslTarget?: WslTarget }>;
      try {
        recoverySessions = (recoveryId || wslFromId || signInUser) && isWslShell(shell)
          ? await daemonClient.rpc('daemon.listSessions', {}) as Array<{ id: string; state: string; cmd: string; args?: string[]; wslTarget?: WslTarget }>
          : [];
      } catch (err) {
        gateway?.open.close();
        throw err;
      }
      const trustedRecovery = recoveryId ? recoverySessions.find(s => s.id === recoveryId && s.state === 'dead' && isWslShell(s.cmd)) : undefined;
      const wslFromTarget = wslFromId ? liveWslTarget(recoverySessions, wslFromId) : undefined;
      if (wslFromId !== undefined && !wslFromTarget) throw failCreate(WSL_FROM_GONE);
      // #3549: a re-sign-in tab for a WSL home runs as the Linux user whose
      // home reported signed out, never as whoever the distro starts as now.
      const signIn = signInUser
        ? wslSignInTarget({ user: options?.wslUser, distro: options?.wslDistro, homeKey: options?.wslAccountHomeKey }, [
          ...getWslAccountState().statuses().map((st) => ({ distribution: st.distribution, user: st.user })),
          ...recoverySessions.filter((x) => (x.state === 'attached' || x.state === 'detached') && validWslTarget(x.wslTarget)).map((x) => x.wslTarget as WslTarget),
        ])
        : null;
      if (signIn && 'refusal' in signIn) throw failCreate(signIn.refusal);
      const signInTarget = signIn?.target;
      const knownTarget = wslFromTarget ?? signInTarget ?? (validWslTarget(trustedRecovery?.wslTarget) ? trustedRecovery.wslTarget : undefined);
      // The distro a plain pane asks for, read once: the gate, the spawn and
      // the place recorded after it agree even if the setting changes meanwhile.
      const requestedDistro = requestedWslDistro(options);
      // A recovered pane without a valid target of its own runs as whoever its
      // distro starts as: no place is known, and none is recorded from it.
      const createPlace: LaunchPlace | undefined = trustedRecovery && !knownTarget && isWslShell(shell)
        ? { wsl: null }
        : launchPlace(isWslShell(shell), requestedDistro, knownTarget);
      // A task pane's pool account, from its launch record (never the
      // renderer), kept only where it was picked for (createPlace).
      let poolPinned: boolean;
      let poolTarget: WslTarget | undefined;
      try {
        ({ options, pinned: poolPinned, wslTarget: poolTarget } = withPoolAccount(options, true, createPlace));
      } catch (err) {
        gateway?.open.close();
        throw err;
      }
      // Named by the caller or the pool, not by a rotated launch (which stageCreate may add).
      const namedAccount = options?.accountId;
      // The launcher as the caller gave it (staging may wrap the line): the
      // startup write checks it again, as the line is typed later.
      const customLaunchStem = launchLineStem(options?.initialCommand);
      const customLaunchRecheck = customRecheckOptions(options);
      let staged: Awaited<ReturnType<typeof stageCreate>>;
      try {
        staged = await stageCreate(options, botWorker, gateway?.launch, poolPinned, createPlace);
      } catch (err) {
        gateway?.open.close();
        throw err;
      }
      options = staged.options;
      // A quota switch on a plain WSL pane picked its account by the readings
      // of its home at the place this run last saw the distro start: the pane
      // spawns there (-d/-u), not as whoever the distro starts as now, so it
      // runs on the home that was evaluated. No switch, it starts as before.
      const switchTarget = namedAccount === undefined && options?.accountId !== undefined
        && isWslShell(shell) && !knownTarget && !trustedRecovery && !poolTarget && createPlace?.wsl
        ? createPlace.wsl
        : undefined;
      const paneFence = paneFenceOf(options);
      // The account this create names for itself, resolved by main; an
      // unknown one refuses the create. Its folder goes into the pane env, as
      // a rotated launch's does, so a profile's own folder cannot win over it.
      const accountOverride = closingLeases(() => createAccountOverride(options, { missingFolder: namedAccount === undefined ? 'skip' : 'refuse' }));
      if (accountOverride) options = { ...options, env: withAccountFolderEnv(options?.env, accountOverride) };

      // X8 exec-style unit: a supervised wmux.json leaf runs its command as the
      // pane's root process under a daemon-chosen wrapper shell (the daemon
      // synthesizes the wrapper args; we pass the trust-approved bytes). Present
      // only when the funnel set a restart policy.
      const execCommand =
        typeof options?.exec === 'string' && options.exec.trim().length > 0 ? options.exec : undefined;
      const supervisionPolicy =
        execCommand !== undefined && options?.supervision
          ? resolveSupervisionPolicy(options.supervision)
          : undefined;

      const cwdResolution = resolvePtyCreateCwdForShell(options?.cwd, options?.recoveryCwds, shell);
      // A bot's worker starts in the folder its rules or settings were checked in.
      const codexCwdRefusal = guardedCodexCwdRefusal(options, cwdResolution) ?? guardedClaudeCwdRefusal(staged.launch, cwdResolution) ?? paneFenceCwdRefusal(paneFence?.record, cwdResolution);
      if (codexCwdRefusal) throw failCreate(codexCwdRefusal);
      // #2388: a task folder whose removal did not finish is locked.
      const pendingRefusal = pendingRemovalRefusal(cwdResolution.safeCwd);
      if (pendingRefusal) throw failCreate(pendingRefusal);
      // A re-sign-in tab whose account can no longer run on its own WSL home,
      // refused before anything is recorded (wslAccountSpawn.ts).
      const accountRefusal = wslAccountTabRefusal(shell, options);
      if (accountRefusal) throw failCreate(accountRefusal);
      if (secretEnv) {
        const refusal = secretCreateCwdRefusal(grantedCwd, cwdResolution);
        if (refusal) throw failCreate(refusal);
      }
      const safeCwd = cwdResolution.safeCwd;
      let effectiveCwd = safeCwd ?? (isWslShell(shell) ? '~' : homedir());
      // The distro booted is the one the gate read: a continued pane's, else a
      // recovered pane's own args, else its recorded target's, else the request.
      const wslArgs = !wslFromTarget && isWslDistroSpawnArgs(shell, trustedRecovery?.args)
        ? [...trustedRecovery.args]
        : wslDistroArgs(shell, knownTarget?.distribution ?? requestedDistro);

      // Generate a unique session ID
      const sessionId = `daemon-${randomUUID().slice(0, 8)}`;
      // The leases are this pane's: they end with its session.
      gateway?.open.bind(sessionId);
      // Those it reaches with a key of the store.
      if (botWorker) noteAppPane(sessionId, taskConnectors(botWorker).filter((c) => c.secrets.length > 0));
      logCwdResolution(sessionId, cwdResolution.incomingCwd, safeCwd, cwdResolution.source);
      // The bound accounts' vault values (accountVault.ts): spawn-only like
      // `secretEnv`, joined after the grant's folder check, which binds only a
      // bot worker. Never for a bot, a fan-out task, another PC's pane or a
      // wmux.json exec unit.
      const createSecretEnv = closingLeases(() => withAccountVaultEnv(
        sessionId, options, botWorker, secretEnv, execCommand !== undefined || supervisionPolicy !== undefined, accountOverride));
      // Recorded before the session exists, so a restart always knows it.
      closingLeases(() => {
        if (botWorker) {
          const launchTask = botWorkerLaunchTask(botWorker);
          noteBotWorkerSession(sessionId, botWorker.workspaceId, undefined, { ...staged.launch, ...launchTask });
          // A new worker session for the task (a respawn or a resume): its agent runs again.
          if (launchTask.taskId) noteTaskWorkerLaunched(launchTask.taskId);
        }
        // A fan-out task pane's task and launch generation, bot or owner.
        recordFanoutTaskPane(options, sessionId);
      });
      // A person's fenced pane: its later launches are fenced too.
      closingLeases(() => notePaneFenceCreate(sessionId, paneFence));

      // Identity env vars for the spawned shell. The daemon's
      // `buildSafeChildEnv` passes WMUX_WORKSPACE_ID / WMUX_SURFACE_ID
      // through (only WMUX_AUTH* is stripped), so PTY children — and
      // any tooling that spawns from them like the Claude Code hook
      // bridge — can use the env for deterministic routing instead of
      // ambiguous cwd matching. (User dogfood 2026-05-24: workspace 4
      // turn-end was landing on workspace 2's toast because both had
      // cwd C:\Users\rizz. Env-first now resolves it.)
      //
      // Without this, daemon-mode sessions get a bare `globalThis.process.env`
      // baseline that has no wmux identity at all — main process never had
      // WMUX_WORKSPACE_ID/SURFACE_ID in its own env (those are PTY-level).
      //
      // Env resolution happens HERE in main (the trusted control process),
      // symmetric with local-mode PTYManager.create, so the daemon stays
      // profile-agnostic and replays the persisted env verbatim on recovery:
      //   1. buildSafeChildEnv(process.env) — strip the main process's own
      //      inherited secrets/build-tooling vars from the child baseline.
      //   2. applyProfileEnv(...) — overlay the workspace profile AFTER the
      //      denylist (so an intentional *_KEY/*_TOKEN survives) and skip
      //      reserved WMUX_* keys.
      //   3. force WMUX identity LAST so a profile can never spoof it.
      // The daemon receives this as the complete `env`; it no longer needs a
      // separate `profileEnv` field, and recovery (which replays session.env)
      // reproduces the exact create-time environment without re-filtering.
      const identity: Record<string, string> = {};
      if (options?.workspaceId) {
        identity[ENV_KEYS.WORKSPACE_ID] = options.workspaceId;
        // Display-only companion to the id (see ENV_KEYS.WORKSPACE_NAME). The
        // daemon persists `env` verbatim, so this is how a daemon-side surface
        // that never sees the renderer's workspace tree — wmux web — can label a
        // pane by workspace instead of by cwd. Read from the main-side
        // WorkspaceMirror, which the renderer re-pushes on every structural tree
        // change. Best-effort by design: a workspace whose very first pane spawns
        // before the mirror push lands has no name yet, and a LATER rename is
        // never re-stamped. Both cases stay honest by omission/staleness rather
        // than fabricating a label — consumers fall back to the cwd.
        const mirroredName = getWorkspaceMirror()
          .getEntries()
          ?.find((w) => w.id === options.workspaceId)?.name;
        if (typeof mirroredName === 'string' && mirroredName.trim()) {
          identity[ENV_KEYS.WORKSPACE_NAME] = mirroredName.trim();
        }
      }
      if (options?.surfaceId) identity[ENV_KEYS.SURFACE_ID] = options.surfaceId;
      // T2 — the fan-out task port has to be FORCED here rather than ride the
      // caller's env overlay. `resolveSpawnEnv` clears the whole reserved
      // WMUX_* namespace and `applyOverlay` skips WMUX_* keys outright, which
      // is what makes "a profile can never spoof pane identity" unconditional.
      // A port handed in as `options.env` therefore never reached the child at
      // all: measured on a live fan-out, both task panes spawned with the port
      // assigned in the result payload and absent from their environment.
      //
      // Forcing it keeps the documented `WMUX_TASK_PORT` name and is the honest
      // description of what it is — something the app stamps, not something a
      // caller supplies. Digits only, so this narrow exception to the reserved
      // prefix cannot be used to smuggle an arbitrary value through.
      const requestedTaskPort = options?.env?.[FANOUT_TASK_PORT_ENV];
      if (typeof requestedTaskPort === 'string' && /^\d{1,5}$/.test(requestedTaskPort)) {
        identity[FANOUT_TASK_PORT_ENV] = requestedTaskPort;
      }
      // 1d: default channel member id = the pane's session id (mirrors the
      // daemon's WMUX_PTY_ID stamp). Forced identity, so a profile cannot
      // spoof another pane's member id.
      identity[ENV_KEYS.MEMBER_ID] = sessionId;
      // 실행 컨텍스트 정책. exec/supervision이 있으면 감독 리프(자동화)라 스탬프와
      // 무관하게 gated; 그 외엔 'user-shell' 스탬프만 passthrough, 나머지는
      // fail-closed gated. 정책은 baseline 빌더만 바꾼다 — WMUX_* clear·identity
      // 강제·프로필 overlay 순서는 불변(resolveSpawnEnv).
      const envPolicy = resolveEnvPolicy({
        spawnKind: options?.spawnKind,
        hasExec: execCommand !== undefined,
        hasSupervision: supervisionPolicy !== undefined,
        isAutomation: !!botWorker || !!options?.fanoutTaskOf,
        withholdFromAgents: withholdCredentialsFromAgents(),
      });
      // Multi-account (M0): resolve the workspace's bound-account env in MAIN
      // and layer it between baseline and profile. A manual profile
      // CLAUDE_CONFIG_DIR still wins (see resolveSpawnEnv). A bound dir that was
      // deleted on disk falls back to the default credential + a one-line warn.
      const accountEnv = options?.workspaceId && options.ignoreAccountBinding !== true
        ? getAccountStore().resolveWorkspaceAccountEnv(options.workspaceId, (acc) =>
            console.warn(
              `[account] pane ${sessionId}: bound account "${acc.name}" (${acc.vendor}) configDir missing on disk ` +
              `(${acc.configDir}) — falling back to the default credential.`,
            ),
          )
        : undefined;
      // Refresh PATH from the live registry (win32) so a daemon-mode pane, whose
      // env is assembled HERE in main, finds tools installed after main started —
      // native-terminal freshness. No-op off win32 / on failure. (Recovery replays
      // the persisted create-time env verbatim; refreshing that is a follow-up.)
      const resolvedEnv = closingLeases(() => resolveSpawnEnv(withFreshWindowsPath(globalThis.process.env), options?.env, identity, getShellUtf8Locale(), envPolicy, accountEnv));
      // A bound account gets its own home in the distro (shared/wslAccountHome.ts),
      // only for the variables the binding still decides (a profile's own wins).
      // It rides in the env the daemon persists, so a recovered pane keeps it.
      if (isWslShell(shell)) {
        const paneKeys = paneAccountKeys(resolvedEnv, {
          override: accountOverride, requested: options?.wslAccountHomeKey, supplied: options?.env,
          accounts: () => getAccountStore().listAccounts(),
        });
        // Backstop: the profile-free env the tab asked for no longer names its account.
        const refusal = requestedAccountRefusal(options?.wslAccountHomeKey, paneKeys);
        if (refusal) throw failCreate(refusal);
        setWslAccountKeys(resolvedEnv, [...accountSourcedKeys(resolvedEnv, accountEnv), ...paneKeys]);
      }
      // #2231 — a fan-out task pane in WSL on a Windows-drive worktree: Linux
      // git gets the worktree's gitdir by its Linux path (wslWorkerGit.ts).
      if ((botWorker || options?.fanoutTaskOf) && isWslShell(shell) && safeCwd) {
        await withWslWorkerGit(resolvedEnv, safeCwd, wslArgs?.[1] ?? null).catch((err) => {
          console.warn(`[pty:create] ${sessionId}: WSL task git location not set: ${String(err)}`);
        });
      }
      // 관측 floor: gated pane에서 자격증명을 withheld하면 로컬 로그 1줄.
      if (envPolicy === 'gated') {
        const withheld = withheldCredentialNames(globalThis.process.env);
        if (withheld.length > 0) {
          console.log(
            `[env] pane ${sessionId} gated (agent/automation): withheld ${withheld.length} credential-named var(s): ` +
            `${withheld.join(', ')} — a user-opened shell pane inherits these; set them in the workspace profile if this pane needs them.`,
          );
        }
      }

      // Create session via daemon RPC. `env` is the FULLY-RESOLVED child env;
      // the daemon replays it verbatim (see DaemonCreateSessionParams.env).
      // `exec`/`supervision` are present only for an X8 supervised leaf — the
      // daemon runs the command as the pane root and arms the PaneSupervisor.
      // A failure after the id exists rolls the daemon session back (it would
      // otherwise leak attached forever) and rethrows the original error.
      let result: unknown;
      await withDaemonCreateRollback(sessionId, {
        rpc: (method, params) => daemonClient.rpc(method, params),
        undoLocal: () => {
          daemonClient.disconnectSessionPipe(sessionId).catch(() => undefined);
          forgetPtyShell(sessionId);
          gateway?.open.close();
        },
      }, async () => {
        // The owner's Lock all since the keys were given out: they are not
        // sent. No await between this and the send.
        if ((grantEnv || gateway) && vaultLockGeneration() !== lockGeneration) throw new Error(`PTY_CREATE: ${LOCKED_MEANWHILE}`);
        result = await daemonClient.rpc('daemon.createSession', {
          id: sessionId,
          cmd: shell,
          ...(wslArgs ? { args: wslArgs } : {}),
          cwd: effectiveCwd,
          wslTarget: wslFromTarget ?? signInTarget ?? trustedRecovery?.wslTarget ?? poolTarget ?? switchTarget,
          cols: options?.cols || 80,
          rows: options?.rows || 24,
          env: resolvedEnv,
          wslAccountLoginEnvKey: options?.wslAccountLoginEnvKey,
          ...(createSecretEnv ? { secretEnv: createSecretEnv } : {}),
          ...(execCommand !== undefined ? { exec: { command: execCommand } } : {}),
          ...(supervisionPolicy !== undefined ? { supervision: supervisionPolicy } : {}),
        }, isWslShell(shell) ? { timeoutMs: WSL_RPC_TIMEOUT_MS } : undefined);

        // Where a plain WSL pane starts: the place the gate reads for the next plain launch.
        const createdTarget = (result as { wslTarget?: unknown })?.wslTarget;
        if (isWslShell(shell) && !wslFromTarget && !signInTarget && !trustedRecovery && !poolTarget && !switchTarget && validWslTarget(createdTarget)) {
          getWslAccountState().noteDefaultPlace(requestedDistro, createdTarget);
          // Kept so a restart can learn the place again from this same process.
          getWslAccountState().notePlainPane(sessionId, result as Record<string, unknown> | undefined, requestedDistro);
        }
        const createdCwd = (result as { cwd?: string })?.cwd;
        if (isWslShell(shell) && createdCwd) effectiveCwd = createdCwd;

        // Attach to the session (makes daemon start the SessionPipe server)
        await daemonClient.rpc('daemon.attachSession', { id: sessionId, scrollback: attachScrollback() });

        // Daemon sessions have no PTYInstance in this process, so the shell would
        // otherwise be unknowable to main — record it for the clipboard handler's
        // WSL path rewrite (#1196).
        recordPtyShell(sessionId, shell);

        // Connect session data pipe
        await daemonClient.connectSessionPipe(sessionId);
      });
      // Idle rise (usage/idleRise.ts): the account this pane runs Claude on.
      // A launch line that sets the folder itself runs elsewhere: unknown.
      const inlineConfigDir = [options?.initialCommand, execCommand]
        .some((line) => launchInlineEnvKeys(line).some((k) => k.toUpperCase() === 'CLAUDE_CONFIG_DIR'));
      idleRiseTracker.notePaneAccount(sessionId, inlineConfigDir ? null : paneUsageAccount(
        resolvedEnv, getAccountStore().listAccounts(), path.join(homedir(), '.claude'), isWslShell(shell)));

      // #3049 — a user shell is recorded (ids, never values) so main can start
      // it with its credentials after a restart; anything else is forgotten,
      // which covers a recreated id that is no longer a user shell.
      const created = result as { cmd?: unknown; incarnationId?: unknown } | undefined;
      if (envPolicy === 'passthrough' && typeof created?.cmd === 'string' && typeof created.incarnationId === 'string') {
        // #3050 — a pane that is passthrough only because the user turned off
        // "Withhold credentials from agent panes" is marked, so a restart asks
        // that setting again instead of restoring it as a user shell.
        getUserShellRecord(app.getPath('userData')).set(sessionId, {
          cmd: created.cmd,
          incarnationId: created.incarnationId,
          ...(options?.spawnKind !== 'user-shell' ? { viaSetting: true } : {}),
        });
      } else {
        getUserShellRecord(app.getPath('userData')).remove(sessionId);
      }

      // Workspace profile startup command. Written as shell INPUT (not spawned
      // as the executable) so the allowed-shell check and quoting behavior are
      // preserved. Gated on the session's first output (see
      // scheduleInitialCommand) and retried while the pipe reports "not
      // delivered", which fixes the intermittent never-ran-the-command race
      // the fixed-delay version had.
      //
      // X8: for an exec-style unit the command IS the pane's root process, so
      // there is nothing to type — pass `undefined` so scheduleInitialCommand
      // is a no-op (its onFirstData stays a harmless call below).
      // The line as typed: typedStartupLine (a screen reader's flag, a bot
      // worker's clear).
      const launchLine = execCommand !== undefined ? undefined : options?.initialCommand;
      const writeLaunchLine = (cmd: string): boolean => {
        // The task launch it is for was abandoned (its spawn timed out) or
        // replaced since the create: nothing is typed, and the pane goes.
        if (!launchStillCurrent(options?.fanoutLaunch)) {
          console.warn(`[pty:create] ${sessionId}: its task launch was abandoned; the launch line is not typed`);
          void daemonClient.rpc('daemon.destroySession', { id: sessionId }).catch(() => undefined);
          return true;
        }
        // A custom agent deleted, changed or no longer allowed since the
        // create: nothing is typed, and the pane goes.
        const still = customLaunchStem ? customAgentLaunchCheck(customLaunchStem, customLaunchRecheck) : undefined;
        if (still && !still.ok) {
          console.warn(`[pty:create] ${sessionId}: ${still.error}; the launch line is not typed`);
          void daemonClient.rpc('daemon.destroySession', { id: sessionId }).catch(() => undefined);
          return true;
        }
        return daemonClient.writeToSession(sessionId, sanitizePtyText(cmd) + '\r');
      };
      // F26 — a fan-out task pane's line is checked once written, and written
      // once more if the shell never read it (verifyLaunchLine.ts).
      const verifyTaskLine = !!botWorker || !!options?.fanoutTaskOf;
      let verifying = false;
      const initialCmd = scheduleInitialCommand(launchLine, {
        // A shell rc that starts an agent can put its folder-trust prompt
        // where the startup line would land. No person waits on the line.
        beforeWrite: () => folderTrustLaunchHold(daemonClient, sessionId, 'startup line', { refuseUnknown: true, once: true, budgetMs: FOLDER_TRUST_DELIVERY_BUDGET_MS }),
        write: (line) => {
          const cmd = typedStartupLine(line, shell, !!botWorker, options?.launchEnv);
          const delivered = writeLaunchLine(cmd);
          if (delivered && verifyTaskLine && !verifying) {
            verifying = true;
            verifyLaunchLine({
              // A slow read is skipped, not waited on (the default RPC bound is 10 s).
              read: async () => (await daemonClient.rpc('daemon.readPromptEvents', { sessionId, limit: 32 }, { timeoutMs: 2_000 })) as LaunchLineRead,
              // The same bytes the first write sent, compared and written in one
              // daemon step (daemon/writeIfUnchanged.ts).
              resendIfUnchanged: async (expect) => {
                // Not for a task launch abandoned or replaced since the first write.
                if (!launchStillCurrent(options?.fanoutLaunch)) return false;
                const res = (await daemonClient.rpc('daemon.writeIfUnchanged', { sessionId, data: sanitizePtyText(cmd) + '\r', expect }, { timeoutMs: 5_000 })) as { written?: unknown } | null;
                const written = res?.written === true;
                if (written) console.warn(`[pty:create] ${sessionId}: the shell never read the launch line; wrote it once more`);
                return written;
              },
              // The fan-out launch check's own question, process read included:
              // only its process-table `absent` is evidence that nothing runs
              // in the pane (never a WSL pane's; launchPresenceAllowsResend).
              nothingRunning: async () => {
                const res = (await daemonClient.rpc('daemon.getLaunchPresence', { id: sessionId, probeProcess: true }, { timeoutMs: LAUNCH_PROBE_CONFIRM_TIMEOUT_MS })) as { presence?: unknown; reason?: unknown } | null;
                return !!res && launchPresenceAllowsResend(res as Pick<LaunchPresenceVerdict, 'presence' | 'reason'>);
              },
              onDone: (outcome) => {
                if (outcome === 'gave-up') console.warn(`[pty:create] ${sessionId}: the shell did not read the launch line after a second write`);
                // No evidence either way: not re-sent; the fan-out launch check decides.
                if (outcome === 'unverified') console.warn(`[pty:create] ${sessionId}: launch line unverified (no sign the shell read it, and none that it did not)`);
              },
            });
          }
          return delivered;
        },
        onExhausted: (reason) => {
          console.warn(
            reason
              ? `[pty:create] startup command for ${sessionId} not typed: ${reason}`
              : `[pty:create] startup command for ${sessionId} not delivered after ` +
                `retries — session pipe never became writable (pane may be empty).`,
          );
          // J3 §3: 프롬프트 미발사를 렌더러에 통지(fan-out 토스트·재발사 소비 —
          // 사후 이벤트가 정본, 동기 리포트엔 싣지 못한다. 상태 영속 없음).
          const win = getWindow?.();
          if (win && !win.isDestroyed()) {
            win.webContents.send(IPC.PTY_INITIAL_CMD_EXHAUSTED, sessionId, reason);
          }
        },
      });

      // Forward session data to renderer. Routed through the per-id helper so
      // a stale listener (from a prior create with the same id, or a reconnect)
      // is removed before the new one is attached.
      firstOutputHooks.set(sessionId, initialCmd.onFirstData);
      const onSessionData = (payload: { sessionId: string; data: Buffer; replay: boolean }) => {
        if (payload.sessionId !== sessionId) return;
        noteFirstOutput(sessionId);
        // P1-3: decode (stateful, upstream of batching) then micro-batch —
        // the batcher's send does the window-alive check at flush time.
        const text = decodeSessionData(sessionId, payload.data);
        if (text) dataBatcher.push(sessionId, replayResetGate.outgoing(sessionId, text, payload.replay), payload.replay);
      };
      setSessionDataListener(sessionId, onSessionData);
      createAttachedPipes.add(sessionId);

      // Register initial CWD
      updateCwd(sessionId, effectiveCwd);

      // Anchor MCP workspace-identity resolution: map the shell PID → ptyId
      // (the session id). The owning workspace is resolved live downstream,
      // so this never goes stale when a workspace id is re-minted.
      const shellPid = (result as { pid?: number })?.pid;
      if (shellPid) {
        writePidMap(shellPid, sessionId);
      }

      return { id: sessionId, shell, cwd: effectiveCwd, ...missingCwdResult(cwdResolution), ...paneFenceResult(paneFence) };
    }));
  } else {
    ipcMain.handle(IPC.PTY_CREATE, wrapHandler(IPC.PTY_CREATE, async (_event: Electron.IpcMainInvokeEvent, options?: PtyCreateOptions) => {
      options = await withWslShareCwd(options, getWindow);
      if (options?.shell !== undefined && !isAllowedShell(options.shell)) {
        throw new Error(`PTY_CREATE: shell not allowed: ${options.shell}`);
      }
      // A shadow workspace shows another computer's panes: no local shell, ever.
      if (isShadowWorkspaceId(options?.workspaceId)) {
        throw new Error('PTY_CREATE: no local shell in another computer\'s workspace');
      }
      // Depth-1 lineage for a fan-out task pane: stamped here, inside the
      // create and before the PTY (and the agent) exists. A failed stamp fails
      // the create; the renderer rolls the workspace back.
      stampFanoutTaskPane(options);
      // A pane another PC started: the same stamp, under that PC (depth 1).
      stampRemoteSpawnPane(options);
      // A bot's fan-out worker launches with the merge-lane guard or not at
      // all (botWorkerMergeGuard.ts); a throw fails the create.
      const botWorker = botWorkerForCreate(options);
      // Secrets reach a worker only through the daemon's spawn-only field.
      if (options?.secretGrant !== undefined) {
        revokeSecretGrant(typeof options.secretGrant === 'string' ? options.secretGrant : null);
        throw new Error('PTY_CREATE: a worker with secrets needs the wmux daemon');
      }
      // A task's connections, like its secrets, need the daemon.
      if (botWorker?.spawns?.some((s) => (s.connectors?.length ?? 0) > 0)) {
        throw new Error('PTY_CREATE: a worker with connections needs the wmux daemon');
      }
      // A pool account needs the daemon (its folder env and spawn are the
      // daemon's); the default login launches here as it is.
      // Read once, as on the daemon path: the gate, the spawn and the place recorded agree.
      const localRequestedDistro = requestedWslDistro(options);
      const localPlace = launchPlace(isWslShell(createShell(options)), localRequestedDistro, undefined);
      const pool = withPoolAccount(options, false, localPlace);
      // Named by the caller or the pool, not by a rotated launch (which stageCreate may add).
      const namedAccount = pool.options?.accountId;
      const customLaunchStem = launchLineStem(pool.options?.initialCommand);
      const customLaunchRecheck = customRecheckOptions(pool.options);
      const staged = await stageCreate(pool.options, botWorker, undefined, pool.pinned, localPlace);
      options = staged.options;
      // #3266 — as on the daemon path: the account this create names, resolved
      // by main, and its folder in the pane env, so the account the spawn runs
      // on is the one the vault check below reads. A named account whose
      // folder is missing refuses the create.
      const accountOverride = createAccountOverride(options, { missingFolder: namedAccount === undefined ? 'skip' : 'refuse' });
      if (accountOverride) options = { ...options, env: withAccountFolderEnv(options?.env, accountOverride) };
      const paneFence = paneFenceOf(options);
      // An account's vault, too, reaches a pane only through the daemon: a
      // Claude launch on an account signed in only with a token would start
      // signed out. A plain shell is not refused (what it will run is unknown).
      const launchLine = options?.initialCommand;
      if (launchLine && namesClaude(launchLine) && !namesCodex(launchLine)) {
        const store = getAccountStore();
        // #3266 — the account the spawn runs on (its folder is in the pane env
        // above): a quota switch's pick, or one the create names, in place of
        // the bound one.
        const tokenOnly = await vaultOnlyClaudeAccount(
          vaultAccountsForCreate(options, botWorker, (ws, vendor) => store.getBinding(ws, vendor), accountOverride),
          {
            entries: (id) => appAccountVault().list(id),
            account: (id) => store.getAccount(id),
            folderSignedIn: async (dir) => (await loadClaudeCredential(dir)).ok,
          },
        );
        if (tokenOnly) throw new Error(`PTY_CREATE: "${tokenOnly}" signs in with a long-lived token, which reaches a pane only through the wmux daemon`);
      }

      // X8 — supervision lives inside the daemon (decision ②). In local mode it
      // can't be honored, but a silent drop would be a trust violation: the user
      // asked for auto-restart and got none. Warn + a single toast per app run.
      if (options?.exec !== undefined || options?.supervision !== undefined) {
        console.warn(
          '[pty:create] supervision/exec requested but daemon mode is off — ' +
          'running the pane without auto-restart (X8 supervision is daemon-only).',
        );
        if (!localSupervisionWarned) {
          localSupervisionWarned = true;
          const win = getWindow?.() ?? null;
          const title = 'Supervision unavailable';
          const body = 'Supervision requires daemon mode — running without auto-restart.';
          dispatchNotification(
            win,
            null,
            { type: 'warning', title, body, workspaceId: options?.workspaceId, category: 'system' },
            { workspaceId: options?.workspaceId ?? null },
          );
        }
      }

      // Same default-shell resolution as the daemon branch (issue #176), so
      // the distro injection below sees the shell PTYManager will actually
      // spawn even when the caller omitted one.
      const shell = options?.shell
        || (process.platform === 'win32' ? new ShellDetector().getDefault() : (process.env.SHELL || '/bin/bash'));
      const cwdResolution = resolvePtyCreateCwdForShell(options?.cwd, options?.recoveryCwds, shell);
      // A bot's worker starts in the folder its rules or settings were checked in.
      const codexCwdRefusal = guardedCodexCwdRefusal(options, cwdResolution) ?? guardedClaudeCwdRefusal(staged.launch, cwdResolution) ?? paneFenceCwdRefusal(paneFence?.record, cwdResolution);
      if (codexCwdRefusal) throw new Error(codexCwdRefusal);
      const pendingRefusal = pendingRemovalRefusal(cwdResolution.safeCwd);
      if (pendingRefusal) throw new Error(pendingRefusal);
      const accountRefusal = wslAccountTabRefusal(shell, options);
      if (accountRefusal) throw new Error(accountRefusal);
      // Only the daemon knows a live WSL pane's user (and continues a conversation).
      if (options?.wslFrom !== undefined) throw new Error(WSL_FROM_NO_DAEMON);
      // Nor which Linux user a WSL home was reported under (#3549).
      if (isWslShell(shell) && options?.wslUser !== undefined) throw new Error(WSL_USER_NO_DAEMON);
      const safeCwd = cwdResolution.safeCwd;
      const effectiveCwd = safeCwd ?? undefined;
      // Split off initialCommand — it's written into the shell post-create, not
      // a spawn option. exec/supervision are daemon-only (handled above) and
      // must not reach ptyManager.create, so build a clean spawn-options object
      // from only the local-relevant fields instead of spreading the payload.
      const { initialCommand, cols, rows, workspaceId, surfaceId, env, spawnKind, wslAccountLoginEnvKey, wslAccountHomeKey, ignoreAccountBinding, accountId } = options ?? {};
      // #1103 — same distro injection as the daemon branch, so both modes
      // boot the same WSL distro for the same setting.
      const wslArgs = wslDistroArgs(shell, localRequestedDistro);
      // #2231 — as the daemon branch: a WSL fan-out task pane's worktree git location.
      const wslTaskGit = (botWorker || options?.fanoutTaskOf) && isWslShell(shell) && safeCwd
        ? await resolveWslWorkerGit(safeCwd, wslArgs?.[1] ?? null).catch(() => null)
        : null;
      const instance = await ptyManager.createAsync({ shell, ...(wslArgs ? { shellArgs: wslArgs } : {}), cols, rows, workspaceId, surfaceId, env, cwd: effectiveCwd, spawnKind, ...(botWorker || options?.fanoutTaskOf ? { automation: true } : {}), wslAccountLoginEnvKey, wslAccountHomeKey, ...(typeof accountId === 'string' ? { accountId } : {}), ...(ignoreAccountBinding === true ? { ignoreAccountBinding: true } : {}), ...(wslTaskGit ? { wslTaskGit } : {}) });
      // Where a plain WSL pane starts in local mode: the place the gate reads for the next plain launch.
      // A local pane always starts plain (the recovery target is the daemon's).
      if (instance.wslAccount) getWslAccountState().noteDefaultPlace(localRequestedDistro, instance.wslAccount.target);
      logCwdResolution(instance.id, cwdResolution.incomingCwd, safeCwd, cwdResolution.source);
      notePaneFenceCreate(instance.id, paneFence);
      if (botWorker) {
        const launchTask = botWorkerLaunchTask(botWorker);
        try {
          noteBotWorkerSession(instance.id, botWorker.workspaceId, undefined, { ...staged.launch, ...launchTask });
        } catch (err) {
          ptyManager.dispose(instance.id);
          throw err;
        }
        if (launchTask.taskId) noteTaskWorkerLaunched(launchTask.taskId);
      }
      try {
        recordFanoutTaskPane(options, instance.id);
      } catch (err) {
        ptyManager.dispose(instance.id);
        throw err;
      }
      ptyBridge.setupDataForwarding(instance.id);
      const actualCwd = instance.cwd || effectiveCwd || homedir();
      updateCwd(instance.id, actualCwd);
      // Startup command: gate on the shell's first output (one-shot onData)
      // so it lands at a ready prompt, mirroring the daemon path. ptyManager
      // writes are always delivered locally, so the writer returns void.
      if (initialCommand && initialCommand.trim().length > 0) {
        const initialCmd = scheduleInitialCommand(initialCommand, {
          write: (line) => {
            // As the daemon path: an abandoned task launch types nothing.
            if (!launchStillCurrent(options?.fanoutLaunch)) {
              ptyManager.dispose(instance.id);
              return;
            }
            const still = customLaunchStem ? customAgentLaunchCheck(customLaunchStem, customLaunchRecheck) : undefined;
            if (still && !still.ok) {
              console.warn(`[pty:create] ${instance.id}: ${still.error}; the launch line is not typed`);
              ptyManager.dispose(instance.id);
              return;
            }
            ptyManager.write(instance.id, sanitizePtyText(typedStartupLine(line, shell, !!botWorker, options?.launchEnv)) + '\r');
          },
        });
        const disposable = instance.process.onData(() => {
          disposable.dispose();
          initialCmd.onFirstData();
        });
      }
      return { id: instance.id, shell: instance.shell, cwd: actualCwd, ...missingCwdResult(cwdResolution), ...paneFenceResult(paneFence) };
    }));
  }

  // pty:write
  //
  // Oversize backstop (defense-in-depth): the renderer chunks paste
  // payloads into PTY_WRITE_BACKSTOP_CHUNK_SIZE-byte segments before
  // sending (`src/renderer/utils/clipboardChunk.ts`), so normal callers
  // never exceed PTY_WRITE_BACKSTOP. If a future code path or external
  // tooling slips a larger write through, we now split it locally
  // rather than silently dropping — silent drops were the root cause
  // of the chronic "front of paste disappears" regression. The warn
  // log surfaces the caller so it can be fixed at the source.
  const PTY_WRITE_BACKSTOP = 100_000;
  const PTY_WRITE_BACKSTOP_CHUNK_SIZE = 8_192;
  const PTY_WRITE_HARD_LIMIT = 10_000_000; // 10 MB — true denial-of-service guard

  /** Split an oversize payload into safe segments without dropping any data. */
  function segmentOversize(data: string): string[] {
    if (data.length <= PTY_WRITE_BACKSTOP) return [data];
    const out: string[] = [];
    for (let i = 0; i < data.length; i += PTY_WRITE_BACKSTOP_CHUNK_SIZE) {
      // Avoid splitting a UTF-16 surrogate pair at the boundary so the
      // shell never sees a lone surrogate (would render as U+FFFD).
      let end = Math.min(i + PTY_WRITE_BACKSTOP_CHUNK_SIZE, data.length);
      if (end < data.length) {
        const last = data.charCodeAt(end - 1);
        if (last >= 0xd800 && last <= 0xdbff) end -= 1;
      }
      out.push(data.slice(i, end));
    }
    return out;
  }

  ipcMain.removeAllListeners(IPC.PTY_WRITE);
  // Tell the writing renderer its bytes were dropped, so the pane can say
  // that input may not have reached the shell (daemonLinkNotice.ts). A write
  // that is only passive input (a focus report, mouse motion, the terminal's
  // own reply to a query) is not something the user typed, and is not reported.
  const reportWriteDropped = (event: Electron.IpcMainEvent, id: string, data: string): void => {
    if (stripPassiveInput(data).length === 0) return;
    if (!event.sender.isDestroyed()) event.sender.send(IPC.PTY_WRITE_DROPPED, id);
  };
  if (useDaemon && daemonClient) {
    // Per-session diagnostic: log the first dropped write so silent
    // input-mute leaves a paper trail in main.log without spamming on
    // every keystroke if a pipe stays dead. Reset when a write succeeds
    // so future regressions still log their first occurrence.
    const writeDropLogged = new Set<string>();
    const onPtyWrite = (event: Electron.IpcMainEvent, id: string, data: string): void => {
      if (typeof data !== 'string') return;
      if (data.length > PTY_WRITE_HARD_LIMIT) {
        console.error(`[PTY_WRITE] refused payload exceeding hard limit: ${data.length} chars > ${PTY_WRITE_HARD_LIMIT}. Caller must fix.`);
        return;
      }
      if (data.length > PTY_WRITE_BACKSTOP) {
        console.warn(`[PTY_WRITE] oversize payload ${data.length} chars > ${PTY_WRITE_BACKSTOP}; segmenting locally. Renderer should chunk at the source.`);
      }
      // The interrupt edge: Ctrl+C / ESC ESC ends the agent's turn without any
      // Stop hook, and `claude` stays the foreground command so OSC 133 cannot
      // see it either. A lone ESC is recorded, and settles the turn once the
      // agent prints its "Interrupted" row. Runs before the write so the
      // settle is not gated on delivery — the operator's intent is the same
      // either way.
      ptyBridge.noteInterruptInput(id, data);
      // The Enter that submits a staged launch line (agentGoneFacts.ts).
      noteSessionInput(id, data);
      const segments = segmentOversize(data);
      let allDelivered = true;
      for (const segment of segments) {
        const delivered = daemonClient.writeToSession(id, sanitizePtyText(segment));
        if (!delivered) {
          allDelivered = false;
          break;
        }
      }
      if (!allDelivered) {
        reportWriteDropped(event, id, data);
        if (!writeDropLogged.has(id)) {
          writeDropLogged.add(id);
          console.warn(`[PTY_WRITE] drop sessionId=${id} reason=no-live-session-pipe (first occurrence; suppressing further logs for this id until next successful write)`);
        }
      } else if (writeDropLogged.has(id)) {
        writeDropLogged.delete(id);
      }
    };
    ipcMain.on(IPC.PTY_WRITE, onPtyWrite);
  } else {
    const onPtyWrite = (event: Electron.IpcMainEvent, id: string, data: string): void => {
      if (typeof data !== 'string') return;
      // While the daemon is down this handler stands in for it, and a daemon
      // pane's pty is not here: its input is dropped.
      if (!ptyManager.get(id)) {
        reportWriteDropped(event, id, data);
        return;
      }
      if (data.length > PTY_WRITE_HARD_LIMIT) {
        console.error(`[PTY_WRITE] refused payload exceeding hard limit: ${data.length} chars > ${PTY_WRITE_HARD_LIMIT}. Caller must fix.`);
        return;
      }
      if (data.length > PTY_WRITE_BACKSTOP) {
        console.warn(`[PTY_WRITE] oversize payload ${data.length} chars > ${PTY_WRITE_BACKSTOP}; segmenting locally. Renderer should chunk at the source.`);
      }
      // Interrupt edge — same reasoning as the daemon branch above.
      ptyBridge.noteInterruptInput(id, data);
      noteSessionInput(id, data);
      const segments = segmentOversize(data);
      for (const segment of segments) {
        ptyManager.write(id, sanitizePtyText(segment));
      }
      // Verdict-gate working feed (local mode's mirror of the daemon's
      // session:active → notePaneWorking): user keystrokes rebut a pending
      // completion window. Daemon mode needs no twin here — its own
      // session:active broadcast covers the same input. The terminal's own
      // replies and focus reports are not keystrokes.
      if (stripPassiveInput(data).length > 0) ptyBridge.noteUserInput(id);
    };
    ipcMain.on(IPC.PTY_WRITE, onPtyWrite);
  }

  // pty:write-launch — a whole launch line (a resume) typed into a pane, with
  // Enter when `submit`. In a bot worker's session the line carries the merge
  // guard or nothing is typed (botWorkerMergeGuard.ts); everywhere else it is
  // written as given.
  ipcMain.removeHandler(IPC.PTY_WRITE_LAUNCH);
  ipcMain.handle(IPC.PTY_WRITE_LAUNCH, wrapHandler(IPC.PTY_WRITE_LAUNCH, async (_event: Electron.IpcMainInvokeEvent, id: unknown, typedText: unknown, submit: unknown, origin: unknown) => {
    if (typeof id !== 'string' || typeof typedText !== 'string' || typedText.length > PTY_WRITE_BACKSTOP) {
      throw new Error('PTY_WRITE_LAUNCH: an id and a line are required');
    }
    // A bot's worker pane: the folders the line may start in are checked too.
    const dc = useDaemon ? daemonClient : null;
    const botPane = isBotWorkerSession(id);
    // Without the daemon the pane's folder is not known: a bot worker's
    // claude is not started again there.
    if (botPane && !dc && namesClaude(typedText)) throw new Error('PTY_WRITE_LAUNCH: a bot worker\'s claude starts again only with the wmux daemon');
    const folders = dc && botPane ? await paneLaunchFolders(id, (m, p) => dc.rpc(m, p)) : undefined;
    // A person's fenced pane (paneFence.ts): an agent line starts fenced or is not typed.
    const pane = botPane ? null : await fencePaneLaunchText(id, typedText, dc ?? null);
    const text = pane?.line ?? typedText;
    const shaped = promptFileArgumentForShell(text, { wsl: isWslShell(getPtyShell(id)), cmd: process.platform === 'win32' && isCmdShellPath(getPtyShell(id)), resolvesToBatch });
    const guardedText = await guardBotWorkerSessionText(id, shaped, 'write-launch', folders ? { folders } : {});
    if (botPane && process.platform === 'win32' && isCmdShellPath(getPtyShell(id)) && !isPlainCmdLaunchLine(guardedText)) {
      throw new Error('PTY_WRITE_LAUNCH: a bot worker\'s line for a Command Prompt pane holds characters cmd would read as more than one command');
    }
    const line = sanitizePtyText(guardedText) + (submit === true ? '\r' : '');
    // A screen reader's agent starts in its own screen-reader mode. The typed
    // line only: the guard's record keeps `guardedText`.
    const typed = withScreenReaderFlag(line, isScreenReaderOn(), launcherVersionsIn(getPtyShell(id)));
    // A line a person clicked to type stops only at a folder-trust prompt on
    // screen; one wmux types on its own (any caller that does not say
    // otherwise) also when the screen cannot rule one out.
    const human = origin === 'human';
    // No person waits on an automated line, so the daemon's read may take longer.
    const trustOpts = human ? { refuseUnknown: false } : { refuseUnknown: true, budgetMs: FOLDER_TRUST_DELIVERY_BUDGET_MS };
    const trustRefusal = await folderTrustLaunchRefusal(dc, id, human ? 'launch line' : 'automated launch line', trustOpts);
    if (trustRefusal) throw new Error(`PTY_WRITE_LAUNCH: ${trustRefusal}`);
    // Chat v2 owns the pane, or a move into chat holds it: a resume typed now
    // would put a second process on the conversation. The daemon decides.
    if (dc && startsAgent(text) && !(await launchAllowedByChat(dc, id, text))) {
      throw new Error('PTY_WRITE_LAUNCH: a chat owns this pane, so nothing was typed');
    }
    // A task's pane: a new launch of the task, on disk before the line is
    // typed (factory/workerSlots.ts); not recorded, not typed.
    let settleRelaunch: ((typed: boolean) => void) | null;
    try {
      settleRelaunch = startsAgent(text)
        ? beginPaneRelaunch(id, { line: text, byPerson: human, ...(dc ? await poolPaneAccount(id, dc) : {}) })
        : null;
    } catch (err) {
      throw new Error(`PTY_WRITE_LAUNCH: ${(err as Error).message}`);
    }
    try {
      if (useDaemon && daemonClient) {
        if (!daemonClient.writeToSession(id, typed)) throw new Error('PTY_WRITE_LAUNCH: the session is not live');
      } else {
        if (!ptyManager.get(id)) throw new Error('PTY_WRITE_LAUNCH: no such session');
        ptyManager.write(id, typed);
      }
    } catch (err) {
      settleRelaunch?.(false);
      throw err;
    }
    settleRelaunch?.(true);
    // The line is in the pane: a fence it put the session inside is recorded.
    if (botPane) noteGuardedLaunchTyped(id, guardedText);
    if (pane?.paneLaunch) notePaneFenceLaunch(id, pane.paneLaunch);
    // An agent starts again in this pane, now or at the owner's Enter: an
    // ended task it belongs to is not known gone any more (agentGoneFacts.ts).
    noteSessionAgentLaunched(id, submit === true, botPane ? botWorkerSessionRecord(id)?.taskId : undefined);
    return pane?.paneFence ? { fence: { on: pane.paneFence.on, launched: pane.paneLaunch !== undefined } satisfies PaneFenceState } : undefined;
  }));

  // paneFence:set — the pane menu's worker fence switch: the session's next
  // agent launch is fenced or not (a running agent is never changed).
  ipcMain.removeHandler(IPC.PANE_FENCE_SET);
  ipcMain.handle(IPC.PANE_FENCE_SET, wrapHandler(IPC.PANE_FENCE_SET, async (_event: Electron.IpcMainInvokeEvent, id: unknown, on: unknown) =>
    (typeof id === 'string' && isBotWorkerSession(id) ? false : setPaneFenceOn(id, on))));

  // Per-session scheduled prompts. Unlike Command Deck schedules, these
  // target one immutable daemon PTY. Local fallback mode intentionally refuses
  // unattended input: it has no canonical child-process identity proof, so a
  // sticky screen label could otherwise turn an old prompt into a shell command.
  const scheduledAgentState = async (ptyId: string) => {
    if (!useDaemon || !daemonClient) return null;
    const agent = await daemonClient.getAgentState(ptyId);
    const slug = agent?.agentName ? agentDisplayToSlug(agent.agentName) : undefined;
    return agent && slug
      ? { slug, incarnationId: agent.incarnationId, agentVerified: agent.agentVerified }
      : null;
  };

  const sessionPromptScheduler = new SessionPromptScheduler({
    deliver: (schedule) => !schedule.sessionIncarnationId
      ? Promise.resolve('session_changed')
      : useDaemon && daemonClient?.isConnected
      ? daemonClient.deliverScheduledPrompt({
        id: schedule.ptyId,
        agentSlug: schedule.agentSlug,
        incarnationId: schedule.sessionIncarnationId,
        prompt: schedule.prompt,
      })
      : Promise.resolve('unavailable'),
  });
  const scheduleHandlers = createSessionPromptScheduleHandlers({
    available: useDaemon && daemonClient !== undefined,
    getAgentState: scheduledAgentState,
  });
  const pruneSessionSchedules = async (ptyId: string): Promise<void> => {
    try {
      await removeSessionPromptSchedulesForPty(ptyId);
    } catch (err) {
      // The PTY is already gone. Do not turn a successful close into a false
      // failure; the global schedule list still lets the operator remove the
      // orphan if local storage was temporarily unavailable.
      console.warn(`[session-schedule] could not prune closed PTY ${ptyId}:`, err);
    }
  };

  ipcMain.removeHandler(IPC.SESSION_PROMPT_SCHEDULES_LIST);
  ipcMain.handle(
    IPC.SESSION_PROMPT_SCHEDULES_LIST,
    wrapHandler(IPC.SESSION_PROMPT_SCHEDULES_LIST, (
      _event: Electron.IpcMainInvokeEvent,
      raw: unknown,
    ) => scheduleHandlers.list(raw)),
  );

  ipcMain.removeHandler(IPC.SESSION_PROMPT_SCHEDULES_CREATE);
  ipcMain.handle(
    IPC.SESSION_PROMPT_SCHEDULES_CREATE,
    wrapHandler(IPC.SESSION_PROMPT_SCHEDULES_CREATE, (
      _event: Electron.IpcMainInvokeEvent,
      raw: unknown,
    ) => scheduleHandlers.create(raw)),
  );

  ipcMain.removeHandler(IPC.SESSION_PROMPT_SCHEDULES_UPDATE);
  ipcMain.handle(
    IPC.SESSION_PROMPT_SCHEDULES_UPDATE,
    wrapHandler(IPC.SESSION_PROMPT_SCHEDULES_UPDATE, (
      _event: Electron.IpcMainInvokeEvent,
      raw: unknown,
    ) => scheduleHandlers.update(raw)),
  );

  ipcMain.removeHandler(IPC.SESSION_PROMPT_SCHEDULES_DELETE);
  ipcMain.handle(
    IPC.SESSION_PROMPT_SCHEDULES_DELETE,
    wrapHandler(IPC.SESSION_PROMPT_SCHEDULES_DELETE, (
      _event: Electron.IpcMainInvokeEvent,
      raw: unknown,
    ) => scheduleHandlers.remove(raw)),
  );
  // A daemon reconnect re-registers these handlers and starts a fresh runner.
  // In local fallback there is no safe delivery path, so polling due rows
  // would only rewrite `unavailable` every 15 seconds with no chance to send.
  if (useDaemon) sessionPromptScheduler.start();

  // pty:resize
  // TUI agents (Claude, Codex, etc.) respond to SIGWINCH with a full-screen
  // redraw. Mark the resize timestamp so the AgentDetector emission-reset
  // guard can tell that repaint from a genuinely new turn — an unchanged idle
  // footer must not re-fire a stale "Ready for input" (see idleSuppression.ts).
  ipcMain.removeHandler(IPC.PTY_RESIZE);
  if (useDaemon && daemonClient) {
    ipcMain.handle(IPC.PTY_RESIZE, wrapHandler(IPC.PTY_RESIZE, async (_event: Electron.IpcMainInvokeEvent, id: string, cols: number, rows: number) => {
      if (!Number.isInteger(cols) || cols <= 0 || !Number.isInteger(rows) || rows <= 0) {
        throw new Error(`PTY_RESIZE: cols and rows must be positive integers (got cols=${cols}, rows=${rows})`);
      }
      markResize(id);

      // Retry on "not found" to ride out the recovery-PTY attach race
      // (see RESIZE_RETRY_ATTEMPTS doc block above for the full story).
      // Non-"not found" errors throw immediately. The final attempt's
      // not-found is swallowed gracefully to preserve the prior
      // reconciliation-destroyed-session behavior.
      for (let attempt = 0; attempt < RESIZE_RETRY_ATTEMPTS; attempt++) {
        try {
          await daemonClient.rpc('daemon.resizeSession', { id, cols, rows });
          if (attempt > 0) {
            // Diagnostic: log how many retries the attach race needed.
            // Stays cheap (one log line per recovery, not per resize).
            const elapsedMs = attempt * RESIZE_RETRY_DELAY_MS;
            // eslint-disable-next-line no-console
            console.log(
              `[pty:resize] attach race retry succeeded for ${id} ` +
              `after ${attempt + 1} attempts (~${elapsedMs}ms wait)`,
            );
          }
          return;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          // A daemon "rate limited" reply is NOT swallowed: it falls through to
          // the throw below so the renderer's sendResize sees the rejection and
          // re-sends the live geometry once the window clears. Swallowing it
          // reported success for a resize that never happened, and the last
          // resize of a burst (the one carrying the final size) could be lost.
          const isNotFound = msg.includes('not found') || msg.includes('not exist');
          if (!isNotFound) throw err;
          if (attempt === RESIZE_RETRY_ATTEMPTS - 1) {
            // Final attempt also failed with not-found: graceful return.
            // Session genuinely gone (destroyed during reconciliation,
            // or post-dispose race). Preserves prior swallow behavior.
            const elapsedMs = RESIZE_RETRY_ATTEMPTS * RESIZE_RETRY_DELAY_MS;
            // eslint-disable-next-line no-console
            console.warn(
              `[pty:resize] attach race retry exhausted for ${id} ` +
              `after ${RESIZE_RETRY_ATTEMPTS} attempts (~${elapsedMs}ms). ` +
              `Session may be genuinely gone, or attach is taking >${elapsedMs}ms.`,
            );
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, RESIZE_RETRY_DELAY_MS));
        }
      }
    }));
  } else {
    ipcMain.handle(IPC.PTY_RESIZE, wrapHandler(IPC.PTY_RESIZE, (_event: Electron.IpcMainInvokeEvent, id: string, cols: number, rows: number) => {
      if (!Number.isInteger(cols) || cols <= 0 || !Number.isInteger(rows) || rows <= 0) {
        throw new Error(`PTY_RESIZE: cols and rows must be positive integers (got cols=${cols}, rows=${rows})`);
      }
      if (!ptyManager.get(id)) return;
      markResize(id);
      ptyManager.resize(id, cols, rows);
    }));
  }

  // pty:setViewerVisibility (#766)
  // Fire-and-forget relay of the renderer's "is this pane actually on screen"
  // report. Daemon mode only — the flag exists solely so the phone resize
  // route (`POST /api/sessions/:id/resize`) can distinguish an attached pane
  // the desk is watching from one it merely holds; local mode has no phone.
  // Errors are swallowed: a not-found session means the report raced a
  // dispose, and a lost report self-heals on the next visibility flip (the
  // daemon also resets the flag to visible on detach).
  ipcMain.removeAllListeners(IPC.PTY_SET_VIEWER_VISIBILITY);
  if (useDaemon && daemonClient) {
    ipcMain.on(IPC.PTY_SET_VIEWER_VISIBILITY, (_event: Electron.IpcMainEvent, id: string, visible: boolean) => {
      if (typeof id !== 'string' || typeof visible !== 'boolean') return;
      daemonClient.setViewerVisibility(id, visible);
    });
  }

  // pty:dispose
  ipcMain.removeHandler(IPC.PTY_DISPOSE);
  if (useDaemon && daemonClient) {
    ipcMain.handle(IPC.PTY_DISPOSE, wrapHandler(IPC.PTY_DISPOSE, async (_event: Electron.IpcMainInvokeEvent, id: string) => {
      // A close: the daemon stops the processes the pane started unless its
      // "Keep background processes" setting is on (daemon/paneCloseStop.ts).
      await daemonClient.rpc('daemon.destroySession', { id, stopTree: true });
      await daemonClient.disconnectSessionPipe(id);
      forgetCreateState(id);
      sessionDecoders.delete(id);
      forgetPtyShell(id);
      forgetFolderTrustPane(id);
      forgetBotWorkerSession(id);
      forgetPaneFenceSession(id);
      // Drop the data forwarding listener for this session so a future
      // create or reconnect doesn't pile new listeners on top of dead ones.
      clearSessionDataListener(id);
      outputFlow?.reset(id);
      // Prune this session's pid-map anchor. destroySession emits
      // session:destroyed (not session:died), so onDaemonSessionDied never
      // fires for an explicit close — without this, every pane/workspace
      // close leaks its anchor for the OS to recycle into a ghost.
      removePidMapByPtyId(id);
      // #3049 — a closed pane is no user shell to start again.
      getUserShellRecord(app.getPath('userData')).remove(id);
      await pruneSessionSchedules(id);
    }));
  } else {
    ipcMain.handle(IPC.PTY_DISPOSE, wrapHandler(IPC.PTY_DISPOSE, async (_event: Electron.IpcMainInvokeEvent, id: string) => {
      ptyManager.dispose(id);
      forgetBotWorkerSession(id);
      forgetPaneFenceSession(id);
      await pruneSessionSchedules(id);
    }));
  }

  // pty:cancel-create (#1305) — registered in BOTH modes, because the renderer
  // closing a surface does not know which one it is in. In daemon mode nothing
  // local was ever reserved, so the manager simply answers false and the
  // daemon's own `pendingCreates` guard keeps covering that path.
  ipcMain.removeHandler(IPC.PTY_CANCEL_CREATE);
  ipcMain.handle(IPC.PTY_CANCEL_CREATE, wrapHandler(IPC.PTY_CANCEL_CREATE, async (_event: Electron.IpcMainInvokeEvent, surfaceId: string) =>
    typeof surfaceId === 'string' && surfaceId.length > 0 && ptyManager.cancelPendingCreate(surfaceId)));

  // pty:list
  ipcMain.removeHandler(IPC.PTY_LIST);
  if (useDaemon && daemonClient) {
    ipcMain.handle(IPC.PTY_LIST, wrapHandler(IPC.PTY_LIST, async (_event: Electron.IpcMainInvokeEvent, opts?: { includeSuspended?: boolean; includeDead?: boolean; replayPtyId?: string }) => {
      const includeSuspended = opts?.includeSuspended === true;
      const includeDead = opts?.includeDead === true;
      const sessions = await daemonClient.rpc('daemon.listSessions', {
        includeSuspended,
        ...(typeof opts?.replayPtyId === 'string' ? { replayPtyId: opts.replayPtyId } : {}),
      }) as Array<{
        id: string;
        cmd: string;
        state: string;
        cwd?: string;
        spawnCwd?: string;
        // v2 RCA fix (reboot-reattach, axis B-lite): the daemon's listSessions
        // returns the full session incl. `env`, which carries WMUX_SURFACE_ID on
        // Terminal-self-create-originated sessions. Surface it to the renderer so
        // reconcile can rebind-by-surfaceId before clearing a stale ptyId. Daemon
        // stays unchanged (it already returns env verbatim).
        env?: Record<string, string>;
        createdAt?: string;
        // X8 — supervised sessions carry the sticky policy/status on meta and an
        // additive volatile runtime joined by the daemon's listSessions handler.
        supervision?: { restart: string; limit: unknown; status: 'armed' | 'stopped' };
        supervisionRuntime?: { status: 'armed' | 'stopped'; restartCount: number };
        // An exec unit's command (#2398: read only for whether it is one).
        exec?: unknown;
        // R2 (a) — held because the terminal core is missing.
        holdReason?: 'terminal-core-missing';
        // #1101 — origin identity for the orphaned-session list: the workspace
        // the session was spawned in (env-stamped by main force-stamps) and
        // the agent identity the daemon already derives for /api/sessions.
        agent?: { displayName?: string };
        lastDetectedAgent?: string;
        // X6 ② — present only for an interactive agent pane recovered this boot.
        resumeAgent?: string;
        // #2408 — with resumeAgent, when the screen tier sighted an agent since
        // the restart: whether it is on screen now. Hides the pill only; the
        // offer stays.
        resumeAgentOnScreen?: boolean;
        // With resumeAgent: the agent was mid-turn when the previous daemon
        // died, so the automatic resume continues that turn. One-shot.
        resumeWasRunning?: boolean;
        // A pane recovered this boot whose last agent was a custom one (stem
        // and name only): its session picker may be offered.
        resumeCustomAgent?: { stem?: unknown; name?: unknown };
        // The custom agent running in the pane now (its stem).
        customAgentLive?: unknown;
        // X6 ③ — the captured resume binding (origin id + cwd + permission mode),
        // surfaced alongside resumeAgent (recovery-only, cwd-matched) for the pill.
        args?: string[];
        wslTarget?: WslTarget;
        resumeBinding?: ResumeBinding;
        // OSC 133 — true = a foreground command owns the PTY, false = at a shell
        // prompt, undefined = no shell integration. The resume chip's authoritative
        // gate (Pane.tsx / isPaneAgentBusy).
        commandRunning?: boolean;
        // Process-truth agent liveness (AgentProcessTracker) — true = the pane's
        // agent process is observed alive, false = it died (the edge the resume
        // chip waits for), undefined = never attributed. Only present alongside
        // resumeBinding.
        agentProcessAlive?: boolean;
        // The slug of the pane's live, process-attributed agent. Absent when
        // none is attributed or it died.
        liveAgent?: AgentSlug;
      }>;
      // Map to same shape as local PTYManager.getActiveInstances(), plus an
      // additive `supervision` summary for the renderer's supervision slice
      // hydration (X8). Status comes from the runtime when present (live
      // armed/stopped after a guard trip) and falls back to the persisted meta
      // status; restartCount is volatile (0 until the supervisor restarts once).
      const listed = sessions
        .filter(s => includeDead || s.state !== 'dead')
        // Orchestrator brain ptys (the `claude-pty` vendor) are deck-embedded,
        // not fleet panes: the renderer must never adopt one into a surface and
        // the orchestrator must never see itself in pane_list. This is the ONE
        // spot every pane/session listing the UI and MCP surface use is derived
        // from — the per-ptyId event lanes (agent status, activity) bypass it
        // and are guarded separately by the same `isBrainPty*` predicate.
        .filter(s => !isBrainPty(s))
        .map(s => ({
          id: s.id,
          shell: s.cmd,
          // A dropped file from Explorer's WSL folder is typed by its Linux path
          // only in a pane of the same distribution.
          ...(validWslTarget(s.wslTarget) ? { wslDistro: s.wslTarget.distribution } : {}),
          state: s.state,
          ...(s.cwd ? { cwd: s.cwd } : {}),
          ...(includeDead && s.state === 'dead' && s.spawnCwd ? { spawnCwd: s.spawnCwd } : {}),
          // v2 RCA fix (axis B-lite): expose WMUX_SURFACE_ID (env) so the
          // renderer's reconcile can rebind a stale ptyId to the live session on
          // the SAME surface instead of clearing → self-create. Present only on
          // Terminal-self-create-originated sessions (empty-pane funnel mints the
          // surface after pty.create, so those carry no surfaceId — axis A's
          // immediate save covers that path instead). `suspended` sessions are
          // excluded from rebind targets: they hold NO live PTY (recovery
          // tombstones), and actively binding a surface INTO one yields a blank,
          // inputless pane (adversarial review). Dead sessions are excluded for
          // the same reason when includeDead exposes their recovery metadata.
          // Both states stay in the id list so non-destructive guards see them.
          ...(s.env?.[ENV_KEYS.SURFACE_ID] && s.state !== 'suspended' && s.state !== 'dead'
            ? { surfaceId: s.env[ENV_KEYS.SURFACE_ID] }
            : {}),
          // v2 RCA fix (axis B-lite): create time for newest-wins duplicate
          // resolution in the renderer's rebind decision.
          ...(s.createdAt ? { createdAt: s.createdAt } : {}),
          ...(s.supervision
            ? {
                supervision: {
                  status: s.supervisionRuntime?.status ?? s.supervision.status,
                  restartCount: s.supervisionRuntime?.restartCount ?? 0,
                },
              }
            : {}),
          // #2398 — an exec unit, like a supervised session, starts whether
          // or not its pane is shown (recoversInBackground): the reconcile
          // must not hold a cap-skipped one as a plain shell.
          ...(s.exec ? { exec: true as const } : {}),
          // R2 (a) — a held session (no terminal core) starts by itself nowhere.
          ...(s.holdReason ? { holdReason: s.holdReason } : {}),
          // X6 ② — carry the resume hint (agent slug) for the renderer pill.
          ...(s.resumeAgent ? { resumeAgent: s.resumeAgent } : {}),
          ...(s.resumeAgent && typeof s.resumeAgentOnScreen === 'boolean' ? { resumeAgentOnScreen: s.resumeAgentOnScreen } : {}),
          ...(s.resumeAgent && s.resumeWasRunning === true ? { resumeWasRunning: true } : {}),
          ...(typeof s.customAgentLive === 'string' ? { customAgentLive: s.customAgentLive } : {}),
          ...(!s.resumeAgent && typeof s.resumeCustomAgent?.stem === 'string' && typeof s.resumeCustomAgent?.name === 'string'
            ? { resumeCustomAgent: { stem: s.resumeCustomAgent.stem, name: s.resumeCustomAgent.name } }
            : {}),
          // X6 ③ — carry the binding so the pill can build `--resume <id>`.
          ...(s.resumeBinding ? { resumeBinding: s.resumeBinding } : {}),
          ...(s.args ? { args: s.args } : {}),
          ...(s.wslTarget ? { wslTarget: s.wslTarget } : {}),
          // OSC 133 shell state — the resume chip's authoritative gate. Only
          // present when shell integration emits markers (else undefined → the
          // renderer falls back to its activity heuristic).
          ...(s.commandRunning !== undefined ? { commandRunning: s.commandRunning } : {}),
          // Process-truth agent liveness — the resume chip's edge-trigger gate.
          ...(s.agentProcessAlive !== undefined ? { agentProcessAlive: s.agentProcessAlive } : {}),
          // Process-truth identity — seeds the pane's agent row when no hook
          // or banner named it.
          ...(s.liveAgent ? { liveAgent: s.liveAgent } : {}),
          // #1101 — origin identity for the orphaned-session list. workspaceId
          // is the spawn-time env stamp (present for every pane-origin session;
          // absent for phone-created ones, which then adopt into the active
          // workspace). agentName mirrors /api/sessions' precedence.
          ...(s.env?.[ENV_KEYS.WORKSPACE_ID] ? { workspaceId: s.env[ENV_KEYS.WORKSPACE_ID] } : {}),
          ...(s.agent?.displayName ?? s.lastDetectedAgent
            ? { agentName: (s.agent?.displayName ?? s.lastDetectedAgent) as string }
            : {}),
        }));
      // RCA A8 — log the count the renderer's reconcile will act on. An empty
      // or short list here, correlated with a renderer ptyId-clear, is the
      // signature of the session-replacement bug. Without this line the
      // decision was invisible in the daemon/main logs.
      console.log(`[lifecycle] pty.list -> ${listed.length} session(s) of ${sessions.length} total (includeDead=${includeDead})`);
      return listed;
    }));
  } else {
    ipcMain.handle(IPC.PTY_LIST, wrapHandler(IPC.PTY_LIST, () => {
      return ptyManager.getActiveInstances();
    }));
  }

  // pty:reconnect
  ipcMain.removeHandler(IPC.PTY_RECONNECT);
  if (useDaemon && daemonClient) {
    // Fix B — pty:promote: on-demand recovery of a cap-skipped suspended session.
    ipcMain.removeHandler(IPC.PTY_PROMOTE);
    ipcMain.handle(IPC.PTY_PROMOTE, wrapHandler(IPC.PTY_PROMOTE, async (_event: Electron.IpcMainInvokeEvent, id: string, opts?: { fresh?: boolean }) => {
      if (!id) return { success: false, error: 'id is required' };
      // #1305 — `fresh` is the explicit way out of a pane whose WSL directory
      // is gone: home instead of the missing directory, the original command
      // instead of a resume. Only ever set by the user pressing that action.
      const fresh = opts?.fresh === true;
      // #3049 — with a restored user shell's credentials when main grants them.
      const res = await promoteRecoveredSession(daemonClient, getUserShellRecord(app.getPath('userData')), id, { fresh, timeoutMs: WSL_RPC_TIMEOUT_MS });
      if (res.ok) return { success: true };
      // The renderer branches on this: CWD_MISSING is the one failure Retry
      // cannot clear, so it is the one that offers starting fresh.
      return { success: false, error: res.error?.message ?? 'promote failed', cwdMissing: res.error?.code === 'CWD_MISSING' };
    }));

    // #2398 — pty:hold: the suspended sessions the renderer's panes hold
    // without promoting them. The daemon stamps each as in use so the
    // suspended TTL does not prune a session whose pane is merely unopened.
    ipcMain.removeHandler(IPC.PTY_HOLD);
    ipcMain.handle(IPC.PTY_HOLD, wrapHandler(IPC.PTY_HOLD, async (_event: Electron.IpcMainInvokeEvent, ids: unknown) => {
      const held = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
      if (held.length > 0) await daemonClient.rpc('daemon.holdSession', { ids: held });
    }));

    ipcMain.handle(IPC.PTY_RECONNECT, wrapHandler(IPC.PTY_RECONNECT, async (_event: Electron.IpcMainInvokeEvent, id: string, opts?: { promote?: boolean; joinOnly?: boolean }) => {
      // #2398 — whether this reconnect started the session (promoted a
      // suspended one) rather than attaching one that was running: a stop
      // key that joined it has nothing of its own to stop there. Carried on
      // every answer after the promote, a failed attach's included: the
      // renderer's retry then finds the session running and must still know.
      let promoted = false;
      const startedHere = () => (promoted ? { promoted: true } : {});
      try {
        // #2398 — a cap-skipped session lives only in sessions.json, which
        // includeSuspended parses on the daemon thread: only an id the live
        // list lacks pays for it, and then takes the promote branch below.
        let sessions = await daemonClient.rpc('daemon.listSessions', {}) as Array<{
          id: string;
          cmd: string;
          state: string;
          pid?: number;
          cols?: number;
          rows?: number;
          cwd?: string;
          spawnCwd?: string;
          resumeAgent?: string;
          args?: string[];
          wslTarget?: WslTarget;
          resumeBinding?: ResumeBinding;
          exec?: unknown;
          supervision?: unknown;
          holdReason?: 'terminal-core-missing';
          incarnationId?: string;
          startPending?: boolean;
          lostCwd?: string;
        }>;
        if (!sessions.some(s => s.id === id)) {
          sessions = await daemonClient.rpc('daemon.listSessions', { includeSuspended: true }) as typeof sessions;
        }
        let session = sessions.find(s => s.id === id);
        if (!session || session.state === 'dead') {
          // RCA A1 — permanent failure: the daemon authoritatively reports the
          // session as absent or dead. Safe for the renderer to clear the
          // ptyId and self-create. transient:false signals "do not retry".
          console.log(`[lifecycle] pty.reconnect id=${id} result=fail code=session-dead (transient=false)`);
          return {
            success: false,
            error: 'Session not found or dead',
            code: 'session-dead',
            transient: false,
            ...(session ? { recovery: createDeadPaneRecovery(session) } : {}),
          };
        }

        // #2398 — what this caller may do with the session if it is (or, after
        // a daemon restart since the list, is again) suspended; see below.
        const action = suspendedReconnectAction(session, opts);
        const listed = session;
        const held = (why: string) => {
          console.log(`[lifecycle] pty.reconnect id=${id} result=deferred (suspended, ${why})`);
          void daemonClient.rpc('daemon.holdSession', { ids: [id] }).catch((err: unknown) => {
            console.warn(`[lifecycle] daemon.holdSession ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
          });
          return heldReconnectAnswer(listed);
        };

        if (session.state === 'suspended') {
          // #2398 — a suspended session (cap-skipped, or a WSL placeholder)
          // is promoted only when the caller says so (a shown pane, a raw
          // write, a resume on start) or when the daemon starts it in the
          // background anyway (an exec unit or supervised session: the promote
          // below joins that start when one is in flight, or spawns the unit
          // when none is, and `promoted` then reports it started; either way
          // its pane attaches once it runs instead of staying deferred).
          // A join-only caller (a stop key, a repaint) only joins a start in
          // flight: it never spawns the unit, and finding none is held.
          // Otherwise it is held: the id is kept, the daemon
          // keeps the record from aging out, and the pane's first show
          // reattaches with promote.
          if (action === 'hold') return held('held');
          try {
            // #3049 — with a restored user shell's credentials when main grants them.
            const result = await promoteRecoveredSession(daemonClient, getUserShellRecord(app.getPath('userData')), session, { joinOnly: action === 'join-only', timeoutMs: WSL_RPC_TIMEOUT_MS });
            const outcome = promoteOutcome(result);
            if (outcome === 'held') return held('join-only, no start in flight');
            // #1305 — carry WHY it stayed pending, not just that it did. The
            // banner's Retry is the right and only offer for every other
            // failure; a missing directory additionally gets "start fresh".
            if (outcome === 'failed') return { success: false, recoveryPending: true, error: result.error?.message || 'WSL recovery failed. Check the target and retry.', cwdMissing: result.error?.code === 'CWD_MISSING' };
            // From what the daemon did, not why this call was made: a join of
            // the daemon's own background start did not start the unit (a
            // stop key to it is a real stop request and is delivered), but a
            // 'join' that found nothing in flight spawned it here.
            promoted = promoteStartedSession(result);
            const refreshed = await daemonClient.rpc('daemon.listSessions', {}) as typeof sessions;
            session = refreshed.find(s => s.id === id) ?? session;
          } catch (err) {
            return { success: false, recoveryPending: true, error: err instanceof Error ? err.message : String(err), ...startedHere() };
          }
        }

        // 재접속 시 cwd를 즉시 복원한다(owner-reported: 앱 재시작 후 워크스페이스
        // 사이드바에 이름만 뜨고 브랜치/포트/PR이 안 뜸). 메타데이터 폴은 cwdMap에
        // 들어온 pane만 처리하고 buildMetadataPayload도 cwd 없으면 즉시 null이라,
        // cwd가 없으면 그 pane의 컨텍스트 라인 전체가 사라진다. create 경로는 cwd를
        // seed하지만 reconnect는 안 했다 — 데몬은 meta.cwd를 listSessions 응답에
        // 이미 실어 보내는데 여기서 버려졌다. 프롬프트 스크레이프(detectPromptCwd)로
        // 사후 복구되는 경우가 있으나 그 정규식은 PowerShell(`PS C:\…>`)·
        // bash(`user@host:…$`)만 잡고 macOS 기본 zsh 프롬프트(`host%`)는 못 잡으며
        // zsh는 OSC 7도 안 쏘므로, mac에서는 영영 복구되지 않는다("win에선 되는데
        // mac만 안 됨"의 정체). 여기서 seed하면 전 플랫폼에서 즉시 복원된다.
        if (session.cwd) updateCwd(id, session.cwd);

        // This reconnect's session:data forwarder. Installed by
        // reconnectSessionPipe before the attach (the replay must land on a
        // registered handler); routed through the per-id helper so a stale
        // listener (from a prior create with the same id, or an earlier
        // reconnect) is swapped, not duplicated.
        const onSessionData = (payload: { sessionId: string; data: Buffer; replay: boolean }) => {
          if (payload.sessionId !== id) return;
          // A startup line still waiting for the shell's first output hears
          // it from live bytes only: a re-flush replay opens with a terminal
          // reset of its own (SessionPipe.reflushInSlot), so a replay here
          // is no evidence the shell has spoken.
          if (!payload.replay) noteFirstOutput(id);
          // P1-3: same decode-then-batch as the create path.
          const text = decodeSessionData(id, payload.data);
          if (text) dataBatcher.push(id, replayResetGate.outgoing(id, text, payload.replay), payload.replay);
        };
        // Consumed here: whatever this reconnect does, the pipe after it is
        // no longer one a later reconnect may keep unasked.
        const ownsCreatePipe = createAttachedPipes.delete(id);
        const pipe = await reconnectSessionPipe(daemonClient, id, {
          promote: action === 'promote' || action === 'join',
          ownsCreatePipe,
          resync: resyncOf(daemonClient),
          installListener: () => setSessionDataListener(id, onSessionData),
          // The old pipe's half code point would decode to U+FFFD at the start
          // of the new replay; its end went with the old socket.
          replacingPipe: () => sessionDecoders.delete(id),
        });
        if (pipe.kind === 'pending') return held('pending again at attach');
        if (pipe.kind === 'not-writable') {
          // RCA A1 — transient failure: the session is alive in the daemon but
          // the freshly-attached pipe is not writable yet (forceFresh tears the
          // old socket down asynchronously; the daemon-side close can arrive a
          // tick after connect resolves). The renderer must NOT clear the ptyId
          // — it should retry, otherwise a live session gets replaced by an
          // empty one. transient:true signals "retry".
          console.log(`[lifecycle] pty.reconnect id=${id} result=fail code=pipe-not-writable (transient=true)`);
          return { success: false, error: 'Session pipe not writable after reconnect', code: 'pipe-not-writable', transient: true, ...startedHere() };
        }

        // Re-anchor the PID → ptyId identity map. A surviving shell keeps its
        // OS PID across a renderer restart / daemon respawn, but its workspace
        // id may have been re-minted in the meantime, leaving the create-time
        // map stale. Rewriting it here (keyed by the live shell PID) keeps MCP
        // identity resolution correct without a full restart. ptyId is the
        // stable anchor; the owning workspace is resolved live by
        // a2a.resolve.identity.
        if (typeof session.pid === 'number' && session.pid > 0) {
          writePidMap(session.pid, id);
        }

        // (session:data forwarding was registered BEFORE attachSession above so
        // the historical RingBuffer replay can't be dropped — see that comment.)

        console.log(`[lifecycle] pty.reconnect id=${id} result=ok pid=${session.pid ?? '?'}${pipe.kind === 'kept' ? ` pipe=kept replay=${pipe.replay}` : ''}`);
        // The daemon already told us this session's shell — record it, or a
        // pane recovered across an app restart loses its WSL path rewrite.
        recordPtyShell(session.id, session.cmd);
        // The session's stored geometry: a hidden pane cannot measure its own,
        // so it adopts this one instead (see the reattach in useTerminal).
        return { success: true, id: session.id, shell: session.cmd, cols: session.cols, rows: session.rows, ...(typeof session.lostCwd === 'string' && session.lostCwd ? { lostCwd: session.lostCwd } : {}), ...startedHere() };
      } catch (err) {
        // RCA A1 — RPC threw (timeout, ECONNRESET, handler swap mid-call).
        // This is a transient infrastructure failure, NOT proof the session is
        // dead. transient:true so the renderer retries rather than discarding
        // the session.
        const msg = err instanceof Error ? err.message : String(err);
        console.log(`[lifecycle] pty.reconnect id=${id} result=fail code=rpc-error transient=true err=${msg}`);
        return { success: false, error: msg, code: 'rpc-error', transient: true, ...startedHere() };
      }
    }));
  } else {
    // #2398 — an id this process does not own is gone for good only once no
    // daemon is coming back (see localPtyReconnect.ts).
    ipcMain.handle(IPC.PTY_RECONNECT, wrapHandler(IPC.PTY_RECONNECT, (_event: Electron.IpcMainInvokeEvent, id: string) =>
      localReconnectAnswer(ptyManager.get(id), opts.daemonMayReturn?.() ?? false)));
  }

  // pty:resync (phase 3 PR-B) — live-pipe re-flush. Rehydrates a pane WITHOUT
  // tearing down its session socket (no input dead-zone, no dead-pane swap):
  //   - live session  → arm the stream scanner for the in-band RESYNC_BEGIN,
  //     then daemon.resyncSession re-runs the flush (snapshot, or raw degrade).
  //   - dead/suspended → daemon.serializeSession returns a read-only snapshot
  //     over the control RPC ('dead-snapshot') that paints the final screen
  //     without resurrecting the session.
  // Legacy daemons (pre-PR-B) lack these RPCs; the 'legacy-daemon' code tells
  // the renderer to fall back to the classic pty:reconnect. Renderer keys off
  // `transient` to decide retry-vs-give-up exactly as pty:reconnect does.
  ipcMain.removeHandler(IPC.PTY_RESYNC);
  ipcMain.handle(IPC.PTY_RESYNC, wrapHandler(IPC.PTY_RESYNC, async (_event: Electron.IpcMainInvokeEvent, id: string, opts?: { scrollback?: number }) => {
    // The e2e of the Labs wongtty switch's repaint fallback (development
    // builds only): every repaint fails as for a session that is gone.
    if (!app.isPackaged && process.env.WMUX_E2E_RESYNC === 'session-gone') {
      console.log(`[wmux:e2e] pty:resync ${id} answered session-gone (WMUX_E2E_RESYNC)`);
      return { success: false, code: 'session-gone', transient: false };
    }
    if (!useDaemon || !daemonClient) {
      // Local mode has no daemon SessionPipe to re-flush — the renderer keeps
      // its live buffer as-is (never wrong). Permanent, do not retry.
      return { success: false, code: 'local-mode', transient: false };
    }
    const scrollback = opts?.scrollback;
    try {
      const sessions = await daemonClient.rpc('daemon.listSessions', {}) as Array<{ id: string; state: string }>;
      const session = sessions.find(s => s.id === id);
      if (!session) {
        return { success: false, code: 'session-gone', transient: false };
      }

      if (session.state === 'dead' || session.state === 'suspended') {
        // No live pipe to re-flush — pull a read-only snapshot instead. This
        // never resurrects or replaces the session (daemon-side F2 guarantee).
        // Extended timeout: serialization queues behind the same global
        // daemon-side snapshot slot as live reflushes (shared/timeouts.ts).
        const snap = await daemonClient.rpc('daemon.serializeSession', { id, scrollback }, { timeoutMs: DAEMON_RESYNC_RPC_TIMEOUT_MS }) as {
          mode: 'snapshot' | 'unavailable';
          payloadBase64?: string;
          cols?: number;
          rows?: number;
          reason?: string;
        };
        if (snap.mode === 'snapshot') {
          return {
            success: true,
            mode: 'dead-snapshot',
            payloadBase64: snap.payloadBase64,
            cols: snap.cols,
            rows: snap.rows,
          };
        }
        // Snapshot generator declined (alt-screen, too-large, ...). The renderer
        // keeps its current stale screen — status quo, never wrong.
        return { success: false, code: 'serialize-unavailable', reason: snap.reason, transient: false };
      }

      // Live session — the re-flush rides the existing connected socket,
      // joined with one already running for it (a mount reconnect's).
      return await resyncOf(daemonClient)(id, scrollback);
    } catch (err) {
      // listSessions / serializeSession threw (timeout, ECONNRESET, or a legacy
      // daemon missing serializeSession). No scanner was armed on this path.
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, code: 'rpc-error', reason: msg, transient: true };
    }
  }));

  // pty:readText (TASK-9 cold-park) — plain-text snapshot of a session's grid
  // from the daemon ring, for the search / readScreen fallback when a workspace
  // is cold-parked (no renderer xterm buffer). Read-only; never resurrects the
  // session. Local mode / legacy daemons return { success: false } so the
  // renderer degrades to "skip this pane" exactly as before the feature.
  ipcMain.removeHandler(IPC.PTY_READ_TEXT);
  ipcMain.handle(IPC.PTY_READ_TEXT, wrapHandler(IPC.PTY_READ_TEXT, async (_event: Electron.IpcMainInvokeEvent, id: string, opts?: { scrollback?: number; tail?: boolean }) => {
    if (!useDaemon || !daemonClient) {
      return { success: false, code: 'local-mode' };
    }
    const scrollback = opts?.scrollback;
    try {
      const res = await daemonClient.rpc('daemon.readSessionText', { id, scrollback, ...(typeof opts?.tail === 'boolean' ? { tail: opts.tail } : {}) }, { timeoutMs: DAEMON_RESYNC_RPC_TIMEOUT_MS }) as {
        mode: 'rows' | 'unavailable';
        rows?: Array<{ text: string; wrapped: boolean }>;
        bufferType?: 'normal' | 'alternate';
        rowsBelowCursor?: number;
        truncated?: boolean;
        reason?: string;
        via?: 'tail' | 'full';
      };
      if (res.mode === 'rows') {
        return {
          success: true, rows: res.rows ?? [], bufferType: res.bufferType, rowsBelowCursor: res.rowsBelowCursor, truncated: res.truncated === true,
          ...(res.via === 'tail' || res.via === 'full' ? { via: res.via } : {}),
        };
      }
      return { success: false, code: 'unavailable', reason: res.reason };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Unknown method')) {
        return { success: false, code: 'legacy-daemon' };
      }
      if (msg.includes('SESSION_NOT_FOUND')) {
        return { success: false, code: 'session-gone' };
      }
      return { success: false, code: 'rpc-error', reason: msg };
    }
  }));

  // X8 supervision control — rearm a tripped runaway guard / stop supervision.
  // Renderer-only by design (decision ⑥): only the user re-arms a guard, never
  // an external MCP/CLI client (the daemon RPCs are 'wmux.internal'-gated). Both
  // are meaningful only in daemon mode; local mode resolves { ok: false }.
  ipcMain.removeHandler(IPC.SUPERVISE_REARM);
  ipcMain.handle(IPC.SUPERVISE_REARM, wrapHandler(IPC.SUPERVISE_REARM, async (_event: Electron.IpcMainInvokeEvent, ptyId: unknown) => {
    if (typeof ptyId !== 'string' || ptyId.length === 0) {
      throw new Error('SUPERVISE_REARM: ptyId must be a non-empty string');
    }
    if (!useDaemon || !daemonClient) return { ok: false };
    return (await daemonClient.rpc('daemon.superviseRearm', { id: ptyId })) as { ok: boolean };
  }));

  ipcMain.removeHandler(IPC.SUPERVISE_STOP);
  ipcMain.handle(IPC.SUPERVISE_STOP, wrapHandler(IPC.SUPERVISE_STOP, async (_event: Electron.IpcMainInvokeEvent, ptyId: unknown) => {
    if (typeof ptyId !== 'string' || ptyId.length === 0) {
      throw new Error('SUPERVISE_STOP: ptyId must be a non-empty string');
    }
    if (!useDaemon || !daemonClient) return { ok: false };
    return (await daemonClient.rpc('daemon.superviseStop', { id: ptyId })) as { ok: boolean };
  }));

  // Listen for daemon session:died events and forward to renderer
  let sessionDeaths: SessionDeathDrain<{ sessionId: string; exitCode: number | null; signal?: number }> | null = null;
  let onDaemonSessionDied: ((payload: { sessionId: string; exitCode: number | null; signal?: number }) => void) | null = null;
  if (useDaemon && daemonClient) {
    const finishSessionDied = (payload: { sessionId: string; exitCode: number | null; signal?: number }) => {
      // P1-3 ordering rule: drain buffered output before the exit marker so
      // the shell's final lines land ahead of "[Process exited...]" (same
      // drain-before-exit contract as local-mode PTYBridge).
      dataBatcher.finishSession(payload.sessionId);
      outputFlow?.reset(payload.sessionId);
      const win = getWindow?.();
      if (win && !win.isDestroyed()) {
        win.webContents.send(IPC.PTY_EXIT, payload.sessionId, payload.exitCode ?? -1, payload.signal ?? null);
      }
      daemonClient.disconnectSessionPipe(payload.sessionId).catch(() => undefined);
      forgetCreateState(payload.sessionId);
      // Prune this session's pid-map anchor now that the shell is gone, so the
      // map doesn't accrete dead entries the OS can recycle into ghosts.
      removePidMapByPtyId(payload.sessionId);
      // Same reason for the shell registry: a session that dies without an
      // explicit close would otherwise leave its entry behind for the life of
      // the process (and a recycled id would inherit the dead pane's shell).
      forgetPtyShell(payload.sessionId);
      forgetFolderTrustPane(payload.sessionId);
      // A dead pane comes back as a new session, which records itself.
      forgetPaneFenceSession(payload.sessionId);
      // #3049 — nor is a dead one; a pane recreated in its place records itself.
      getUserShellRecord(app.getPath('userData')).remove(payload.sessionId);
    };
    sessionDeaths = new SessionDeathDrain(
      (sessionId) => daemonClient.drainSessionPipe(sessionId, EXIT_OUTPUT_DRAIN_MS),
      finishSessionDied,
    );
    onDaemonSessionDied = (payload) => {
      outputFlow?.end(payload.sessionId);
      sessionDeaths?.died(payload);
    };
    daemonClient.on('session:died', onDaemonSessionDied);
  }
  // A bot worker's gateway leases end with its session or the daemon.
  const offWorkerGatewaySessions = useDaemon && daemonClient ? watchWorkerGatewaySessions(daemonClient) : null;

  // X8 — supervised restart forwarder. A SEPARATE listener from session:died on
  // purpose: a restart re-created the SAME session id with a fresh PTY, so it
  // must NOT run the died-path cleanup (pipe disconnect + pid-map prune). The
  // renderer receives PTY_RESTARTED and re-attaches via the existing reconnect
  // machinery (useTerminal's reattach effect) — the daemon:connected reattach
  // trigger does not fire on a live restart because the daemon is already
  // connected. The new shell PID is re-anchored by that reconnect path.
  let onDaemonSessionRestarted:
    | ((payload: {
        sessionId: string;
        restartCount: number;
        consecutiveFailures: number;
        exitCode: number | null;
      }) => void)
    | null = null;
  // X8 — supervision status-change forwarder. Always relays the flip to the
  // renderer for badge sync; raises an OS toast ONLY on a runaway-guard trip
  // (decision ⑩: per-restart toasts are rejected as noise, manual rearm/stop
  // are silent).
  let onDaemonSupervisionChanged:
    | ((payload: {
        sessionId: string;
        status: 'armed' | 'stopped';
        reason: 'guard-trip' | 'rearm' | 'manual-stop';
        restartCount: number;
        consecutiveFailures: number;
      }) => void)
    | null = null;
  let onDaemonAgentProcessExit: ((payload: { sessionId: string; slug?: string | null }) => void) | null = null;
  if (useDaemon && daemonClient) {
    onDaemonSessionRestarted = (payload) => {
      // The death before this restart may still be reading its last output.
      sessionDeaths?.settle(payload.sessionId);
      // The daemon stopped the dead PTY's pipe; the renderer's reconnect on
      // this restart must attach the new one, never keep main's old socket
      // (its close may not have arrived yet). The new PTY has no startup line.
      forgetCreateState(payload.sessionId);
      // P1-3 ordering rule: the old PTY's trailing output must precede the
      // restart marker (the renderer re-attaches on it).
      dataBatcher.finishSession(payload.sessionId);
      const win = getWindow?.();
      if (win && !win.isDestroyed()) {
        win.webContents.send(IPC.PTY_RESTARTED, {
          ptyId: payload.sessionId,
          restartCount: payload.restartCount,
          exitCode: payload.exitCode,
        });
      }
    };
    daemonClient.on('session:restarted', onDaemonSessionRestarted);

    onDaemonSupervisionChanged = (payload) => {
      const win = getWindow?.() ?? null;
      if (win && !win.isDestroyed()) {
        win.webContents.send(IPC.SUPERVISION_CHANGED, {
          ptyId: payload.sessionId,
          status: payload.status,
          reason: payload.reason,
          restartCount: payload.restartCount,
        });
      }
      // Toast only on a guard trip — the one supervision event the user MUST
      // notice (auto-restart just got disabled). manual-stop/rearm are the
      // user's own actions and get no toast.
      if (payload.status === 'stopped' && payload.reason === 'guard-trip') {
        const title = 'Supervision stopped';
        const body = `Pane restarted ${payload.restartCount}× in a row — auto-restart disabled. Click to review.`;
        // In-app notification (unread badge) + renderer-decided OS toast,
        // mirroring the agent notification surface. Toast click jumps to
        // the originating pane.
        dispatchNotification(
          win,
          payload.sessionId,
          { type: 'warning', title, body, category: 'system' },
          { ptyId: payload.sessionId },
        );
      }
    };
    daemonClient.on('supervision:changed', onDaemonSupervisionChanged);

    // The agent's process-death edge: the renderer drops the pane's agent
    // row now rather than on its next 15 s liveness poll.
    onDaemonAgentProcessExit = (payload) => {
      const win = getWindow?.();
      if (win && !win.isDestroyed()) {
        win.webContents.send(IPC.AGENT_PROCESS_EXIT, { ptyId: payload.sessionId, slug: payload.slug ?? null });
      }
    };
    daemonClient.on('session:agentProcessExit', onDaemonAgentProcessExit);
  }

  // Cleanup function
  return () => {
    sessionPromptScheduler.stop();
    ipcMain.removeHandler(IPC.PTY_CREATE);
    ipcMain.removeAllListeners(IPC.PTY_WRITE);
    ipcMain.removeHandler(IPC.PTY_WRITE_LAUNCH);
    ipcMain.removeHandler(IPC.PTY_RESIZE);
    ipcMain.removeAllListeners(IPC.PTY_SET_VIEWER_VISIBILITY);
    ipcMain.removeHandler(IPC.PTY_DISPOSE);
    ipcMain.removeHandler(IPC.PTY_CANCEL_CREATE);
    ipcMain.removeHandler(IPC.PTY_LIST);
    ipcMain.removeHandler(IPC.PTY_PROMOTE);
    ipcMain.removeHandler(IPC.PTY_HOLD);
    ipcMain.removeHandler(IPC.PTY_RECONNECT);
    ipcMain.removeHandler(IPC.PTY_RESYNC);
    ipcMain.removeHandler(IPC.SUPERVISE_REARM);
    ipcMain.removeHandler(IPC.SUPERVISE_STOP);
    ipcMain.removeHandler(IPC.SESSION_PROMPT_SCHEDULES_LIST);
    ipcMain.removeHandler(IPC.SESSION_PROMPT_SCHEDULES_CREATE);
    ipcMain.removeHandler(IPC.SESSION_PROMPT_SCHEDULES_UPDATE);
    ipcMain.removeHandler(IPC.SESSION_PROMPT_SCHEDULES_DELETE);

    // Clean up daemon listeners
    if (daemonClient) {
      // P1-3: deliver any buffered bytes while this handler generation still
      // owns the window, then stop batching — a re-registered handler gets a
      // fresh batcher, so generations can never interleave.
      sessionDeaths?.settleAll();
      dataBatcher.dispose();
      outputFlow?.dispose();
      daemonClient.removeListener('session-pipe:open', onSessionPipeOpen);
      ipcMain.removeAllListeners(IPC.PTY_OUTPUT_ACK);
      // Detach the single shared 'session:data' listener and drop the dispatch
      // map — the next generation installs its own onto the new DaemonClient.
      if (sessionDataDispatcher) {
        sessionDataDispatcher.dispose();
        sessionDataDispatcher = null;
      }
      if (onDaemonSessionDied) {
        daemonClient.removeListener('session:died', onDaemonSessionDied);
      }
      offWorkerGatewaySessions?.();
      if (onDaemonSessionRestarted) {
        daemonClient.removeListener('session:restarted', onDaemonSessionRestarted);
      }
      if (onDaemonSupervisionChanged) {
        daemonClient.removeListener('supervision:changed', onDaemonSupervisionChanged);
      }
      if (onDaemonAgentProcessExit) {
        daemonClient.removeListener('session:agentProcessExit', onDaemonAgentProcessExit);
      }
      if (onDaemonFlushComplete) {
        daemonClient.removeListener('session:flushComplete', onDaemonFlushComplete);
      }
      if (onDaemonResyncNeeded) {
        daemonClient.removeListener('session:resyncNeeded', onDaemonResyncNeeded);
      }
      if (onDaemonCwd) {
        daemonClient.removeListener('session:cwd', onDaemonCwd);
      }
      if (onDaemonTitle) {
        daemonClient.removeListener('session:title', onDaemonTitle);
      }
    }
  };
}
