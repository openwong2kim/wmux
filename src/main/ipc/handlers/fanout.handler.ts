// J1 fan-out IPC 핸들러(renderer → main). 프롬프트 1개 → N 격리 태스크.
//
// 렌더러 신뢰 신원(verifiedWorkspaceId)은 channelLocal.handler와 동일 trust basis
// (Electron 프로세스 경계). 이 경로의 모든 필드는 사람이 GUI 모달에 입력한 값이라
// 그대로 신뢰한다 — agentCmd·repoPath·verifiedWorkspaceId 포함. 사람의 클릭이 곧
// 인가이므로 승인 프롬프트도 없다.
//
// The pipe/MCP front door is a DIFFERENT handler (pipe/handlers/fanout.rpc.ts)
// with a deliberately narrower input contract: it never reads agentCmd,
// repoPath, verifiedWorkspaceId or memberId from the caller, and it does ask
// for approval. Both share ONE FanOutService instance, built by
// worktask/createFanOutService.ts — the §2 G1 idempotency LRU is an instance
// field, so a second instance would accept one key twice and fan out twice.

import fs from 'node:fs';
import path from 'node:path';
import { app, ipcMain, type BrowserWindow } from 'electron';
import { IPC } from '../../../shared/constants';
import { wrapHandler } from '../wrapHandler';
import { loadA2aTaskRetentionDays, setA2aTaskRetentionDays } from '../../a2a/a2aTaskRetention';
import { getTaskSupervisorGrant, type TaskSupervisorGrantStore } from '../../a2a/taskSupervisorGrant';
import { isMainWindowSender } from '../mainWindowSender';
import { isTaskSupervisorWorkspaceId, type TaskSupervisorSetResult } from '../../../shared/a2aTaskSupervisor';
import { ORCH_ROLES, normalizeRoleBindings, sanitizeOrchRole, type OrchestratorRoleBindings } from '../../../shared/orchestratorRole';

/** A role name only if it is one wmux actually defines; '' otherwise. */
function asOrchRole(raw: unknown): string {
  const cleaned = sanitizeOrchRole(raw);
  return cleaned && (ORCH_ROLES as readonly string[]).includes(cleaned) ? cleaned : '';
}
import type { FanOutRequest, FanOutResult, FanOutService } from '../../worktask/FanOutService';
import { fanoutDepthVerdict, getFanOutGuards, launchedAuditTask, promptDigest, type FanOutGuards } from '../../worktask/fanoutGuards';
import { effectiveFanoutDepth } from '../../worktask/fanoutWorkerPolicy';
import { getTaskLedger } from '../../deck/taskLedgerHost';
import { isOpenLedgerStatus } from '../../../daemon/ledger/TaskLedger';
import type { LedgerEntry, LedgerStatus } from '../../../shared/ledger';
import { shownPrGrade } from '../../../shared/botTask';
import { prStatusEnabled } from '../../metadata/prStatusSetting';
import type { FanoutLineageEntry } from '../../../shared/fanoutOrigin';
import {
  loadFanoutDepth,
  loadFanoutHourlyTaskCap,
  loadFanoutLiveTaskCap,
  loadFanoutOwnerAnswers,
  loadFanoutTasksPerCall,
  loadFanoutRequireApproval,
  loadFanoutTrustAgyFolders,
  loadFanoutWorkerPermissionMode,
  setFanoutDepth,
  loadFanoutDepthResetFrom,
  readFanoutNestedClose,
  setFanoutNestedClose,
  ackFanoutDepthResetFrom,
  setFanoutHourlyTaskCap,
  setFanoutLiveTaskCap,
  setFanoutOwnerAnswers,
  setFanoutTasksPerCall,
  setFanoutRequireApproval,
  setFanoutTrustAgyFolders,
  setFanoutWorkerPermissionMode,
} from '../../worktask/fanoutWorkerPolicy';
import { isWorkerFenceOff, setWorkerFenceOff } from '../../agents/workerFencePolicy';
import { guiFanOutAccountPick, loadFanoutAccountPoolSettings, setFanoutAccountPoolSettings } from '../../worktask/fanoutAccountPool';
import { agentRow } from '../../../shared/agentIdentity';
import { launcherStem } from '../../../shared/agentFirstRun';
import { customAgentUsers, loadFanoutPresetsReport, saveFanoutPresets } from '../../worktask/fanoutPresets';
import { loadCustomAgentsReport, saveCustomAgents } from '../../worktask/customAgents';
import { customAgentApprovals } from '../../worktask/customAgentApprovals';

/** The role bindings the renderer last saved (session.json, the file `wmux role`
 *  reads too). Unreadable = none: the Settings editor checks its live ones. */
function savedRoleBindings(): OrchestratorRoleBindings {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'session.json'), 'utf8')) as {
      orchestratorRoleBindings?: unknown;
    };
    return normalizeRoleBindings(raw?.orchestratorRoleBindings);
  } catch {
    return {};
  }
}

/**
 * The fan-out settings (worker mode, approval, caps, depth, retention, fence,
 * folders, account pool, owner answers, presets, custom agents) are changed
 * from Settings in the main window only: any other sender is refused before
 * the setter runs.
 */
export const MAIN_WINDOW_ONLY_ERROR = 'the fan-out settings can be changed only from the main window';
export function mainWindowOnly<A extends unknown[], R>(
  getWindow: (() => BrowserWindow | null) | undefined,
  set: (event: Electron.IpcMainInvokeEvent, ...args: A) => Promise<R>,
): (event: Electron.IpcMainInvokeEvent, ...args: A) => Promise<R> {
  return async (event, ...args) => {
    if (!isMainWindowSender(event, getWindow?.() ?? null)) throw new Error(MAIN_WINDOW_ONLY_ERROR);
    return set(event, ...args);
  };
}

/** Settings' SET of the task supervisor: answered for the main window only. */
export async function setTaskSupervisorFromIpc(
  event: { sender?: unknown; senderFrame?: unknown },
  workspaceId: unknown,
  win: BrowserWindow | null,
  store: Pick<TaskSupervisorGrantStore, 'set'> | null = getTaskSupervisorGrant(),
): Promise<TaskSupervisorSetResult> {
  if (!isMainWindowSender(event, win)) return { ok: false, grant: null, error: 'answered for the main window only' };
  if (!store) return { ok: false, grant: null, error: 'the task supervisor setting is not ready' };
  return store.set(workspaceId);
}

/** A workspace was closed in the window: a grant naming it ends, and the daemon is told. Revokes only. */
export function clearTaskSupervisorForClosedWorkspace(
  event: { sender?: unknown; senderFrame?: unknown },
  workspaceId: unknown,
  win: BrowserWindow | null,
  store: Pick<TaskSupervisorGrantStore, 'clearIfWorkspace'> | null = getTaskSupervisorGrant(),
): boolean {
  if (!isMainWindowSender(event, win) || !store || !isTaskSupervisorWorkspaceId(workspaceId)) return false;
  store.clearIfWorkspace(workspaceId);
  return true;
}

/** Flag the lineage entries whose task's ledger row ended (completed,
 *  failed, cancelled): the sidebar counts such a task as finished once its
 *  work is at rest, though its WorkTask record may still be open. Only
 *  entries the lineage already answers are flagged; a failed read flags none. */
export function markLedgerEnded(
  entries: Record<string, FanoutLineageEntry>,
  statusOf: (taskWorkspaceId: string) => LedgerStatus | null,
): Record<string, FanoutLineageEntry> {
  for (const [id, entry] of Object.entries(entries)) {
    let status: LedgerStatus | null = null;
    try {
      status = statusOf(id);
    } catch {
      status = null;
    }
    if (status && !isOpenLedgerStatus(status)) entry.ledgerEnded = true;
  }
  return entries;
}

/** Give each answered entry whose task is still open the checks of the PRs
 *  its report named (FanoutLineageChecks): Fleet's Ready to review row says
 *  "Waiting on checks" or "Checks failed". A pending grade no watch followed
 *  to the end reads as unsettled (shownPrGrade, as on the Bots page) and adds
 *  nothing; neither does a failed read, nor anything while "Show pull request
 *  status" is off (nothing is graded then). */
export function markPrChecks(
  entries: Record<string, FanoutLineageEntry>,
  rowOf: (taskWorkspaceId: string) => Pick<LedgerEntry, 'status' | 'prGrades'> | null | undefined,
  opts: { now?: number; enabled?: boolean } = {},
): Record<string, FanoutLineageEntry> {
  if (opts.enabled === false) return entries;
  const now = opts.now ?? Date.now();
  for (const [id, entry] of Object.entries(entries)) {
    let row: Pick<LedgerEntry, 'status' | 'prGrades'> | null | undefined = null;
    try {
      row = rowOf(id);
    } catch {
      row = null;
    }
    if (!row || !isOpenLedgerStatus(row.status)) continue;
    const grades = Object.entries(row.prGrades ?? {}).map(([url, g]) => [url, { ...g, grade: shownPrGrade(g, now) }] as const);
    const found = grades.find(([, g]) => g.grade === 'red') ?? grades.find(([, g]) => g.grade === 'pending');
    if (!found) continue;
    const [url, shown] = found;
    entry.prChecks = {
      grade: shown.grade === 'red' ? 'red' : 'pending',
      url,
      prNumber: shown.prNumber,
      headSha: shown.headSha,
      ...(shown.grade === 'red' && shown.failing?.length ? { failing: [...shown.failing] } : {}),
    };
  }
  return entries;
}

export function registerFanOutHandler(service: FanOutService, getWindow?: () => BrowserWindow | null): () => void {
  // The Fleet Approvals tab's "recent unattended fan-outs" list.
  ipcMain.removeHandler(IPC.FANOUT_AUDIT_RECENT);
  ipcMain.handle(
    IPC.FANOUT_AUDIT_RECENT,
    wrapHandler(IPC.FANOUT_AUDIT_RECENT, async (_event: Electron.IpcMainInvokeEvent, limit: unknown) => {
      const n = typeof limit === 'number' && Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 100) : 20;
      return getFanOutGuards().recentAuditTail(n);
    }),
  );

  // #1481 — durable owner stamps for the sidebar's fan-out nesting.
  ipcMain.removeHandler(IPC.FANOUT_LINEAGE);
  ipcMain.handle(
    IPC.FANOUT_LINEAGE,
    wrapHandler(IPC.FANOUT_LINEAGE, async (_event: Electron.IpcMainInvokeEvent, ids: unknown) => {
      if (!Array.isArray(ids)) return {};
      const wanted = ids.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128).slice(0, 512);
      const rowOf = (id: string) => getTaskLedger().findByTaskWorkspace(id);
      return markPrChecks(markLedgerEnded(getFanOutGuards().lineageFor(wanted), (id) => rowOf(id)?.status ?? null), rowOf, { enabled: prStatusEnabled() });
    }),
  );

  // Worker permission mode (Settings → Agents). Main owns it; see
  // fanoutWorkerPolicy.ts for why it is not renderer state.
  ipcMain.removeHandler(IPC.FANOUT_WORKER_MODE_GET);
  ipcMain.handle(
    IPC.FANOUT_WORKER_MODE_GET,
    wrapHandler(IPC.FANOUT_WORKER_MODE_GET, async () => loadFanoutWorkerPermissionMode()),
  );
  ipcMain.removeHandler(IPC.FANOUT_WORKER_MODE_SET);
  ipcMain.handle(
    IPC.FANOUT_WORKER_MODE_SET,
    wrapHandler(IPC.FANOUT_WORKER_MODE_SET, mainWindowOnly(getWindow, async (_event: Electron.IpcMainInvokeEvent, mode: unknown) =>
      setFanoutWorkerPermissionMode(mode),
    )),
  );

  ipcMain.removeHandler(IPC.FANOUT_REQUIRE_APPROVAL_GET);
  ipcMain.handle(
    IPC.FANOUT_REQUIRE_APPROVAL_GET,
    wrapHandler(IPC.FANOUT_REQUIRE_APPROVAL_GET, async () => loadFanoutRequireApproval()),
  );
  ipcMain.removeHandler(IPC.FANOUT_REQUIRE_APPROVAL_SET);
  ipcMain.handle(
    IPC.FANOUT_REQUIRE_APPROVAL_SET,
    wrapHandler(IPC.FANOUT_REQUIRE_APPROVAL_SET, mainWindowOnly(getWindow, async (_event: Electron.IpcMainInvokeEvent, value: unknown) =>
      setFanoutRequireApproval(value),
    )),
  );

  // The fan-out caps (fanoutGuards.ts). Written only here, so an agent on the
  // pipe cannot raise its own brakes.
  ipcMain.removeHandler(IPC.FANOUT_LIVE_CAP_GET);
  ipcMain.handle(
    IPC.FANOUT_LIVE_CAP_GET,
    wrapHandler(IPC.FANOUT_LIVE_CAP_GET, async () => loadFanoutLiveTaskCap()),
  );
  ipcMain.removeHandler(IPC.FANOUT_LIVE_CAP_SET);
  ipcMain.handle(
    IPC.FANOUT_LIVE_CAP_SET,
    wrapHandler(IPC.FANOUT_LIVE_CAP_SET, mainWindowOnly(getWindow, async (_event: Electron.IpcMainInvokeEvent, value: unknown) =>
      setFanoutLiveTaskCap(value),
    )),
  );
  // A2A task retention (a2aTaskRetention.ts): written only here, like the caps.
  ipcMain.removeHandler(IPC.A2A_TASK_RETENTION_GET);
  ipcMain.handle(
    IPC.A2A_TASK_RETENTION_GET,
    wrapHandler(IPC.A2A_TASK_RETENTION_GET, async () => loadA2aTaskRetentionDays()),
  );
  ipcMain.removeHandler(IPC.A2A_TASK_RETENTION_SET);
  ipcMain.handle(
    IPC.A2A_TASK_RETENTION_SET,
    wrapHandler(IPC.A2A_TASK_RETENTION_SET, mainWindowOnly(getWindow, async (_event: Electron.IpcMainInvokeEvent, value: unknown) =>
      setA2aTaskRetentionDays(value),
    )),
  );
  // The task supervisor workspace (a2a/taskSupervisorGrant.ts): set from Settings
  // only; resolves once the daemon has acknowledged it.
  ipcMain.removeHandler(IPC.A2A_TASK_SUPERVISOR_GET);
  ipcMain.handle(
    IPC.A2A_TASK_SUPERVISOR_GET,
    wrapHandler(IPC.A2A_TASK_SUPERVISOR_GET, async () => getTaskSupervisorGrant()?.get() ?? null),
  );
  ipcMain.removeHandler(IPC.A2A_TASK_SUPERVISOR_SET);
  ipcMain.handle(
    IPC.A2A_TASK_SUPERVISOR_SET,
    wrapHandler(IPC.A2A_TASK_SUPERVISOR_SET, async (event: Electron.IpcMainInvokeEvent, workspaceId: unknown) =>
      setTaskSupervisorFromIpc(event, workspaceId, getWindow?.() ?? null)),
  );
  ipcMain.removeHandler(IPC.A2A_TASK_SUPERVISOR_WORKSPACE_CLOSED);
  ipcMain.handle(
    IPC.A2A_TASK_SUPERVISOR_WORKSPACE_CLOSED,
    wrapHandler(IPC.A2A_TASK_SUPERVISOR_WORKSPACE_CLOSED, async (event: Electron.IpcMainInvokeEvent, workspaceId: unknown) =>
      clearTaskSupervisorForClosedWorkspace(event, workspaceId, getWindow?.() ?? null)),
  );
  ipcMain.removeHandler(IPC.FANOUT_HOURLY_CAP_GET);
  ipcMain.handle(
    IPC.FANOUT_HOURLY_CAP_GET,
    wrapHandler(IPC.FANOUT_HOURLY_CAP_GET, async () => loadFanoutHourlyTaskCap()),
  );
  ipcMain.removeHandler(IPC.FANOUT_HOURLY_CAP_SET);
  ipcMain.handle(
    IPC.FANOUT_HOURLY_CAP_SET,
    wrapHandler(IPC.FANOUT_HOURLY_CAP_SET, mainWindowOnly(getWindow, async (_event: Electron.IpcMainInvokeEvent, value: unknown) =>
      setFanoutHourlyTaskCap(value),
    )),
  );
  // Tasks per call and depth: written only here too.
  ipcMain.removeHandler(IPC.FANOUT_TASKS_PER_CALL_GET);
  ipcMain.handle(
    IPC.FANOUT_TASKS_PER_CALL_GET,
    wrapHandler(IPC.FANOUT_TASKS_PER_CALL_GET, async () => loadFanoutTasksPerCall()),
  );
  ipcMain.removeHandler(IPC.FANOUT_TASKS_PER_CALL_SET);
  ipcMain.handle(
    IPC.FANOUT_TASKS_PER_CALL_SET,
    wrapHandler(IPC.FANOUT_TASKS_PER_CALL_SET, mainWindowOnly(getWindow, async (_event: Electron.IpcMainInvokeEvent, value: unknown) =>
      setFanoutTasksPerCall(value),
    )),
  );
  ipcMain.removeHandler(IPC.FANOUT_DEPTH_GET);
  ipcMain.handle(
    IPC.FANOUT_DEPTH_GET,
    wrapHandler(IPC.FANOUT_DEPTH_GET, async () => loadFanoutDepth()),
  );
  ipcMain.removeHandler(IPC.FANOUT_DEPTH_SET);
  ipcMain.handle(
    IPC.FANOUT_DEPTH_SET,
    wrapHandler(IPC.FANOUT_DEPTH_SET, mainWindowOnly(getWindow, async (_event: Electron.IpcMainInvokeEvent, value: unknown) =>
      setFanoutDepth(value),
    )),
  );
  // The reset notice: read without clearing it, then cleared once Settings showed it.
  ipcMain.removeHandler(IPC.FANOUT_DEPTH_RESET_NOTICE_GET);
  ipcMain.handle(
    IPC.FANOUT_DEPTH_RESET_NOTICE_GET,
    wrapHandler(IPC.FANOUT_DEPTH_RESET_NOTICE_GET, mainWindowOnly(getWindow, async () => loadFanoutDepthResetFrom())),
  );
  ipcMain.removeHandler(IPC.FANOUT_DEPTH_RESET_NOTICE_ACK);
  ipcMain.handle(
    IPC.FANOUT_DEPTH_RESET_NOTICE_ACK,
    wrapHandler(IPC.FANOUT_DEPTH_RESET_NOTICE_ACK, mainWindowOnly(getWindow, async (_event: Electron.IpcMainInvokeEvent, from: unknown) =>
      ackFanoutDepthResetFrom(from),
    )),
  );

  // The worker fence's off switch, per workspace (workerFencePolicy.ts).
  ipcMain.removeHandler(IPC.WORKER_FENCE_OFF_GET);
  ipcMain.handle(
    IPC.WORKER_FENCE_OFF_GET,
    wrapHandler(IPC.WORKER_FENCE_OFF_GET, async (_event: Electron.IpcMainInvokeEvent, workspaceId: unknown) =>
      typeof workspaceId === 'string' && isWorkerFenceOff(workspaceId)),
  );
  ipcMain.removeHandler(IPC.WORKER_FENCE_OFF_SET);
  ipcMain.handle(
    IPC.WORKER_FENCE_OFF_SET,
    wrapHandler(IPC.WORKER_FENCE_OFF_SET, mainWindowOnly(getWindow, async (_event: Electron.IpcMainInvokeEvent, workspaceId: unknown, off: unknown) =>
      setWorkerFenceOff(workspaceId, off),
    )),
  );

  ipcMain.removeHandler(IPC.FANOUT_TRUST_AGY_FOLDERS_GET);
  ipcMain.handle(
    IPC.FANOUT_TRUST_AGY_FOLDERS_GET,
    wrapHandler(IPC.FANOUT_TRUST_AGY_FOLDERS_GET, async () => loadFanoutTrustAgyFolders()),
  );
  ipcMain.removeHandler(IPC.FANOUT_TRUST_AGY_FOLDERS_SET);
  ipcMain.handle(
    IPC.FANOUT_TRUST_AGY_FOLDERS_SET,
    wrapHandler(IPC.FANOUT_TRUST_AGY_FOLDERS_SET, mainWindowOnly(getWindow, async (_event: Electron.IpcMainInvokeEvent, value: unknown) =>
      setFanoutTrustAgyFolders(value),
    )),
  );

  ipcMain.removeHandler(IPC.FANOUT_ACCOUNT_POOL_GET);
  ipcMain.handle(
    IPC.FANOUT_ACCOUNT_POOL_GET,
    wrapHandler(IPC.FANOUT_ACCOUNT_POOL_GET, async () => loadFanoutAccountPoolSettings()),
  );
  ipcMain.removeHandler(IPC.FANOUT_ACCOUNT_POOL_SET);
  ipcMain.handle(
    IPC.FANOUT_ACCOUNT_POOL_SET,
    wrapHandler(IPC.FANOUT_ACCOUNT_POOL_SET, mainWindowOnly(getWindow, async (_event: Electron.IpcMainInvokeEvent, patch: unknown) =>
      setFanoutAccountPoolSettings(patch),
    )),
  );

  ipcMain.removeHandler(IPC.FANOUT_OWNER_ANSWERS_GET);
  ipcMain.handle(
    IPC.FANOUT_OWNER_ANSWERS_GET,
    wrapHandler(IPC.FANOUT_OWNER_ANSWERS_GET, async () => loadFanoutOwnerAnswers()),
  );
  ipcMain.removeHandler(IPC.FANOUT_OWNER_ANSWERS_SET);
  ipcMain.handle(
    IPC.FANOUT_OWNER_ANSWERS_SET,
    wrapHandler(IPC.FANOUT_OWNER_ANSWERS_SET, mainWindowOnly(getWindow, async (_event: Electron.IpcMainInvokeEvent, value: unknown) =>
      setFanoutOwnerAnswers(value),
    )),
  );

  ipcMain.removeHandler(IPC.FANOUT_NESTED_CLOSE_GET);
  ipcMain.handle(
    IPC.FANOUT_NESTED_CLOSE_GET,
    wrapHandler(IPC.FANOUT_NESTED_CLOSE_GET, async () => readFanoutNestedClose()),
  );
  ipcMain.removeHandler(IPC.FANOUT_NESTED_CLOSE_SET);
  ipcMain.handle(
    IPC.FANOUT_NESTED_CLOSE_SET,
    wrapHandler(IPC.FANOUT_NESTED_CLOSE_SET, mainWindowOnly(getWindow, async (_event: Electron.IpcMainInvokeEvent, value: unknown) =>
      setFanoutNestedClose(value),
    )),
  );

  // Fan-out presets (Settings → Agents). Main owns them — see fanoutPresets.ts.
  ipcMain.removeHandler(IPC.FANOUT_PRESETS_GET);
  ipcMain.handle(
    IPC.FANOUT_PRESETS_GET,
    wrapHandler(IPC.FANOUT_PRESETS_GET, async () => loadFanoutPresetsReport()),
  );
  ipcMain.removeHandler(IPC.FANOUT_PRESETS_SET);
  ipcMain.handle(
    IPC.FANOUT_PRESETS_SET,
    wrapHandler(IPC.FANOUT_PRESETS_SET, mainWindowOnly(getWindow, async (_event: Electron.IpcMainInvokeEvent, presets: unknown) =>
      saveFanoutPresets(presets),
    )),
  );

  // Custom agents (Settings → Roles & fan-out). Main owns them, and only this
  // Settings IPC writes them — see customAgents.ts.
  ipcMain.removeHandler(IPC.FANOUT_CUSTOM_AGENTS_GET);
  ipcMain.handle(
    IPC.FANOUT_CUSTOM_AGENTS_GET,
    wrapHandler(IPC.FANOUT_CUSTOM_AGENTS_GET, async () => loadCustomAgentsReport()),
  );
  ipcMain.removeHandler(IPC.FANOUT_CUSTOM_AGENTS_APPROVALS);
  ipcMain.handle(
    IPC.FANOUT_CUSTOM_AGENTS_APPROVALS,
    wrapHandler(IPC.FANOUT_CUSTOM_AGENTS_APPROVALS, mainWindowOnly(getWindow, async () => {
      const approvals = customAgentApprovals();
      const pickers = approvals?.pickers() ?? { entries: [], unreadable: false };
      return { states: approvals?.states() ?? {}, persistent: approvals?.persistent() ?? false, pickers: pickers.entries, unreadable: pickers.unreadable };
    })),
  );
  // Settings' "Allow…": main opens its own dialog and reads its answer; the
  // call names an agent and nothing else.
  ipcMain.removeHandler(IPC.FANOUT_CUSTOM_AGENTS_ASK_APPROVAL);
  ipcMain.handle(
    IPC.FANOUT_CUSTOM_AGENTS_ASK_APPROVAL,
    wrapHandler(IPC.FANOUT_CUSTOM_AGENTS_ASK_APPROVAL, mainWindowOnly(getWindow, async (_event: Electron.IpcMainInvokeEvent, stem: unknown) =>
      (await customAgentApprovals()?.requestByStem(stem)) ?? null)),
  );
  ipcMain.removeHandler(IPC.FANOUT_CUSTOM_AGENTS_SET);
  ipcMain.handle(
    IPC.FANOUT_CUSTOM_AGENTS_SET,
    wrapHandler(IPC.FANOUT_CUSTOM_AGENTS_SET, mainWindowOnly(getWindow, async (_event: Electron.IpcMainInvokeEvent, agents: unknown, extensions?: unknown) =>
      saveCustomAgents(agents, customAgentUsers(savedRoleBindings()), undefined, extensions),
    )),
  );

  ipcMain.removeHandler(IPC.FANOUT_START);
  ipcMain.handle(
    IPC.FANOUT_START,
    wrapHandler(IPC.FANOUT_START, async (_event: Electron.IpcMainInvokeEvent, rawReq: unknown) => {
      const req = normalizeRequest(rawReq);
      if ('error' in req) return { ok: false, error: req.error, tasks: [] };
      return startGuiFanOut(service, req);
    }),
  );

  return () => {
    ipcMain.removeHandler(IPC.FANOUT_START);
    ipcMain.removeHandler(IPC.FANOUT_AUDIT_RECENT);
    ipcMain.removeHandler(IPC.FANOUT_LINEAGE);
    ipcMain.removeHandler(IPC.FANOUT_WORKER_MODE_GET);
    ipcMain.removeHandler(IPC.FANOUT_WORKER_MODE_SET);
    ipcMain.removeHandler(IPC.FANOUT_REQUIRE_APPROVAL_GET);
    ipcMain.removeHandler(IPC.FANOUT_REQUIRE_APPROVAL_SET);
    ipcMain.removeHandler(IPC.FANOUT_LIVE_CAP_GET);
    ipcMain.removeHandler(IPC.FANOUT_LIVE_CAP_SET);
    ipcMain.removeHandler(IPC.FANOUT_HOURLY_CAP_GET);
    ipcMain.removeHandler(IPC.FANOUT_HOURLY_CAP_SET);
    ipcMain.removeHandler(IPC.FANOUT_TASKS_PER_CALL_GET);
    ipcMain.removeHandler(IPC.FANOUT_TASKS_PER_CALL_SET);
    ipcMain.removeHandler(IPC.FANOUT_DEPTH_GET);
    ipcMain.removeHandler(IPC.FANOUT_DEPTH_SET);
    ipcMain.removeHandler(IPC.FANOUT_TRUST_AGY_FOLDERS_GET);
    ipcMain.removeHandler(IPC.FANOUT_TRUST_AGY_FOLDERS_SET);
    ipcMain.removeHandler(IPC.FANOUT_ACCOUNT_POOL_GET);
    ipcMain.removeHandler(IPC.FANOUT_ACCOUNT_POOL_SET);
    ipcMain.removeHandler(IPC.FANOUT_OWNER_ANSWERS_GET);
    ipcMain.removeHandler(IPC.FANOUT_OWNER_ANSWERS_SET);
    ipcMain.removeHandler(IPC.FANOUT_NESTED_CLOSE_GET);
    ipcMain.removeHandler(IPC.FANOUT_NESTED_CLOSE_SET);
    ipcMain.removeHandler(IPC.WORKER_FENCE_OFF_GET);
    ipcMain.removeHandler(IPC.WORKER_FENCE_OFF_SET);
    ipcMain.removeHandler(IPC.FANOUT_PRESETS_GET);
    ipcMain.removeHandler(IPC.FANOUT_PRESETS_SET);
    ipcMain.removeHandler(IPC.FANOUT_CUSTOM_AGENTS_GET);
    ipcMain.removeHandler(IPC.FANOUT_CUSTOM_AGENTS_SET);
    ipcMain.removeHandler(IPC.FANOUT_CUSTOM_AGENTS_APPROVALS);
    ipcMain.removeHandler(IPC.FANOUT_CUSTOM_AGENTS_ASK_APPROVAL);
  };
}

/**
 * A fan-out a person started from the GUI (the dialog, or the quick-launch
 * composer): the click is the approval, and the audit log still records the
 * run with the same no-record-no-run rule as the wire.
 */
export async function startGuiFanOut(service: FanOutService, rawReq: FanOutRequest): Promise<FanOutResult> {
  const repo = guiRepoPath(rawReq.repoPath);
  if ('error' in repo) {
    console.warn(`[fanout] gui start refused: ${repo.error}`);
    return { ok: false, error: repo.error, tasks: [] };
  }
  const req = repo.repoPath === rawReq.repoPath ? rawReq : { ...rawReq, repoPath: repo.repoPath };
  const result = await runGuiFanOut(service, req);
  // #3514 — a refused start used to leave no trace in the main log.
  if (!result.ok && result.error) console.warn(`[fanout] gui start on ${req.repoPath} refused: ${result.error}`);
  return result;
}

/**
 * #3514 — the repository folder a GUI fan-out runs on. On Windows a WSL-form
 * path (`/mnt/d/src/x`) names a Windows folder (`D:\src\x`): it is mapped
 * when that folder exists, and refused with the reason when it does not
 * (resolved as given, it became `C:\mnt\d\…`). Every other path, and every
 * path off Windows, is kept as given. Logs a mapping or a refusal.
 */
export function guiRepoPath(
  repoPath: string,
  platform: NodeJS.Platform = process.platform,
  inspect: (p: string) => string = inspectFolder,
): { repoPath: string } | { error: string } {
  if (platform !== 'win32') return { repoPath };
  const m = /^\/mnt\/([a-z])(?:\/(.*))?$/i.exec(repoPath.trim());
  if (!m) return { repoPath };
  const mapped = `${m[1].toUpperCase()}:\\${(m[2] ?? '').replace(/\/+/g, '\\').replace(/\\$/, '')}`;
  const state = inspect(mapped);
  if (state !== 'directory') {
    const why = state === 'missing' ? 'does not exist' : state === 'not-directory' ? 'is not a folder' : `could not be read (${state})`;
    return { error: `fanout:start: ${repoPath} is a WSL path, and its Windows folder ${mapped} ${why}; give the repository as a Windows path` };
  }
  console.log(`[fanout] repository ${repoPath} mapped to ${mapped}`);
  return { repoPath: mapped };
}

/** 'directory' | 'missing' | 'not-directory', or the error code that kept it from being read. */
function inspectFolder(p: string): string {
  try {
    return fs.statSync(p).isDirectory() ? 'directory' : 'not-directory';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : code ?? 'unknown error';
  }
}

/**
 * Why a fan-out started from the dialog in `workspaceId` is refused by its
 * place in a tree (#3021), or null. The same depth rule as task.fanout.start:
 * a fan-out task may start one only while its depth is below the limit, and
 * a lineage store that cannot be read refuses.
 */
export function guiFanOutDepthRefusal(
  workspaceId: string,
  guards: Pick<FanOutGuards, 'fanoutOwnerOf' | 'lineageFieldsOf' | 'lineageRootOf'> = getFanOutGuards(),
  current: number = effectiveFanoutDepth(),
): string | null {
  if (!workspaceId) return null;
  try {
    const verdict = fanoutDepthVerdict(guards, workspaceId, current);
    if (verdict.kind === 'root') return null;
    // A task's own fan-out is started by its agent (task_fanout), which books
    // it in its tree; the dialog starts a fan-out of a workspace nobody started.
    if (verdict.kind === 'nested') return 'This workspace is a fan-out task. Its agent can start tasks of its own; the dialog starts a fan-out only from a workspace no task started.';
    return verdict.allowed === 1
      ? 'This workspace is a fan-out task. A fan-out task cannot start a fan-out of its own yet: start it from the workspace that started this task.'
      : `This workspace is a fan-out task ${verdict.depth} levels deep, and fan-out may go ${verdict.allowed} levels deep (Settings › Roles & fan-out): start it from a workspace higher up.`;
  } catch (err) {
    return `The fan-out could not check whether this workspace is itself a fan-out task (${(err as Error).message}).`;
  }
}

async function runGuiFanOut(service: FanOutService, req: FanOutRequest): Promise<FanOutResult> {
  const depthRefusal = guiFanOutDepthRefusal(req.verifiedWorkspaceId);
  if (depthRefusal) return { ok: false, error: depthRefusal, tasks: [] };
  const guards = getFanOutGuards();
  const workerMode = loadFanoutWorkerPermissionMode();
  const base = {
    idempotencyKey: req.idempotencyKey,
    ownerWorkspaceId: req.verifiedWorkspaceId,
    callerIdentity: 'gui' as const,
    repoPath: req.repoPath,
    titles: req.titles,
    roles: req.roles ?? [],
    approvedBy: 'human' as const,
    workerPermissionMode: workerMode,
  };
  try {
    guards.appendAudit({
      ...base,
      at: Date.now(),
      roleCommands: [],
      promptSha256: req.titles.map((_t, k) =>
        promptDigest([req.prompt.trim(), (req.taskPrompts?.[k] ?? '').trim()].filter((p) => p.length > 0).join('\n\n')),
      ),
    });
  } catch (err) {
    return { ok: false, error: `fan-out audit log could not be written: ${(err as Error).message}`, tasks: [] };
  }
  // The account pool picks each Claude worker's account, as on the wire
  // (it reads nothing while the pool is off).
  // The service drops empty titles and numbers the rest from 0, so a pick's
  // index names the k-th kept title, not the k-th one sent.
  const kept = req.titles.flatMap((t, k) => (typeof t === 'string' && t.trim().length > 0 ? [k] : []));
  const taskAgent = (k: number): string => req.agents?.[kept[k] ?? k]?.agent ?? launcherStem(req.agentCmd || 'claude');
  const accountPick = req.accountPick ?? guiFanOutAccountPick(req.verifiedWorkspaceId, (k) => agentRow(taskAgent(k))?.usageReserve === true);
  const result = await service.start({ ...req, workerPermissionMode: workerMode, caller: { kind: 'gui' }, accountPick });
  try {
    guards.appendAudit({
      ...base,
      at: Date.now(),
      kind: 'launched',
      roleCommands: [],
      promptSha256: [],
      launched: result.tasks.map(launchedAuditTask),
    });
  } catch (err) {
    console.warn(`[fanout] could not append the launch record: ${String(err)}`);
  }
  return result;
}

/** wire 방어적 파싱 — 렌더러 신뢰이나 형태는 검증한다. export=테스트 전용(리뷰 발견
 *  — titles·taskPrompts 인덱스 정렬 회귀 방지, Codex 리뷰). */
export function normalizeRequest(raw: unknown): FanOutRequest | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'fanout:start: request object required' };
  }
  const r = raw as Record<string, unknown>;
  const idempotencyKey = typeof r['idempotencyKey'] === 'string' ? r['idempotencyKey'] : '';
  const prompt = typeof r['prompt'] === 'string' ? r['prompt'] : '';
  // titles·taskPrompts는 인덱스로 정렬된 쌍이다(FanOutService.run()이 같은 인덱스로
  // 재결합). 리뷰 발견(Codex) — 예전엔 titles만 .filter()로 비문자열 항목을 압축(구멍
  // 제거)하고 taskPrompts는 .map()으로 원본 인덱스를 그대로 보존해, titles에 비문자열
  // 항목이 섞이면 압축으로 인덱스가 밀려 다른 태스크의 프롬프트가 오배달됐다
  // (예: titles=['A',null,'B'], taskPrompts=['pa','ignored','pb'] → 압축 후
  // titles=['A','B']가 taskPrompts[0,1]=['pa','ignored']와 페어링돼 B가 'pb' 대신
  // 'ignored'를 받음). 페어링 후에 필터링해 인덱스를 함께 유지한다.
  const rawTitles = Array.isArray(r['titles']) ? (r['titles'] as unknown[]) : [];
  const rawTaskPrompts = Array.isArray(r['taskPrompts']) ? (r['taskPrompts'] as unknown[]) : [];
  // roles ride the same index-aligned pairing as taskPrompts, for the same
  // reason: a non-string title must not shift another task's role onto it.
  const rawRoles = Array.isArray(r['roles']) ? (r['roles'] as unknown[]) : [];
  const pairedEntries = rawTitles
    .map((rt, k) => ({
      title: rt,
      taskPrompt: typeof rawTaskPrompts[k] === 'string' ? (rawTaskPrompts[k] as string) : '',
      // Membership-checked, not merely sanitized: the role is stamped onto pane
      // metadata and used as a lookup key into the operator's bindings, so an
      // arbitrary 64-char string reaching either would be a wider surface than
      // the wire path allows (it rejects out-of-vocabulary roles outright).
      role: asOrchRole(rawRoles[k]),
    }))
    .filter((e): e is { title: string; taskPrompt: string; role: string } => typeof e.title === 'string');
  const titles = pairedEntries.map((e) => e.title);
  const taskPrompts = Array.isArray(r['taskPrompts']) ? pairedEntries.map((e) => e.taskPrompt) : undefined;
  const roles = Array.isArray(r['roles']) ? pairedEntries.map((e) => e.role) : undefined;
  const repoPath = typeof r['repoPath'] === 'string' ? r['repoPath'] : '';
  const agentCmd = typeof r['agentCmd'] === 'string' ? r['agentCmd'] : 'claude';
  const verifiedWorkspaceId = typeof r['verifiedWorkspaceId'] === 'string' ? r['verifiedWorkspaceId'] : '';
  const memberId = typeof r['memberId'] === 'string' ? r['memberId'] : undefined;
  if (!repoPath) return { error: 'fanout:start: repoPath is required' };
  return {
    idempotencyKey,
    prompt,
    titles,
    ...(taskPrompts ? { taskPrompts } : {}),
    ...(roles ? { roles } : {}),
    repoPath,
    agentCmd,
    verifiedWorkspaceId,
    ...(memberId ? { memberId } : {}),
  };
}
