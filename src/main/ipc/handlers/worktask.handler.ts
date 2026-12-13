// J3 태스크 수명주기 IPC 핸들러(renderer → main). channelLocal·fanout과 동일
// renderer-trusted 신원(Electron 프로세스 경계, 파이프 미노출).
//
// 4 채널:
//   task:close        — TaskCloseService(remove 성공→close 순서 역전 §1).
//   task:create-pr    — TaskPrService(gh 4중 게이트 1클릭 PR §2).
//   worktask:scan     — WorktaskScanService(디스크 정본 정리 스캔 §1).
//   worktask:refire   — 미발사 재발사(prompt.md 실존 검사 후 원래 initialCommand 재전송 §3·F2).
//
// close·createPr는 taskId만 받고 물질화 필드(branch·worktreePath·title)는 데몬
// projection(task.mission.list)에서 역참조한다 — 렌더러가 stale 필드를 실어보내
// 엉뚱한 worktree를 건드리는 표면을 없앤다(단일 정본).

import { defaultOwnTasksPorts, openOwnTasks } from '../../worktask/openOwnTasks';
import { notifyOrphanedTasks } from '../../deck/fanoutCallerNotify';
import { poolAccountOfLivePane } from '../../worktask/fanoutAccountPool';
import { ensureSecretHook } from '../../git/secretHookHost';
import { ipcMain } from 'electron';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { IPC } from '../../../shared/constants';
import { wrapHandler } from '../wrapHandler';
import type { DaemonClient } from '../../DaemonClient';
import type { RpcMethod } from '../../../shared/rpc';
import { TaskWorktreeManager, metaDirForWorktree } from '../../worktask/TaskWorktreeManager';
import { removeTaskRelay } from '../../worktask/taskPush';
import { getWmuxDir } from '../../../daemon/config';
import { taskPushRecordOf } from '../../worktask/taskPushRecord';
import { TaskCloseService } from '../../worktask/TaskCloseService';
import { PendingWorktreeRemovals, setActivePendingRemovals, sweepPendingRemovals } from '../../worktask/pendingWorktreeRemovals';
import { getTaskLedger } from '../../deck/taskLedgerHost';
import { isRemoteTask } from '../../../shared/ledger';
import { noteTaskPanesStopped } from '../../factory/agentGoneFacts';
import { holdTaskFolderToKeep } from '../../factory/taskFolderCleanup';
import { beginPaneRelaunch, startsAgent } from '../../factory/workerSlots';
import { TREE_DESTROY_TIMEOUT_MS, assertNothingRunsIn, destroyedTreeOf, forgetFolderStops, isPidAlive, sessionsStartedIn, stopSessionsInDir } from '../../worktask/stopSessionsInDir';
import { TaskPrService } from '../../worktask/TaskPrService';
import { WorktaskScanService, type ScanOpenTask } from '../../worktask/WorktaskScanService';
import { deletePhoneBranch, removePhoneWorktree } from '../../worktask/PhoneWorktreeRemoval';
import {
  SEAT_SWEEP_ATTEMPTS, SEAT_SWEEP_RETRY_MS, deleteCompanySeatBranch, listCompanySeatLeftovers, removeCompanySeat,
  serialSeatSweeps, sweepCompanySeats,
} from '../../company/seatCleanup';
import { seatWorktrees } from '../../company/seatLaunch';
import { prStatusCache } from '../../metadata/PrStatusCache';
import { getWmuxHomeDir } from '../../../shared/constants';
import { sanitizePtyText } from '../../../shared/types';
import { normalizeWorktreePath } from '../../../shared/workTask';
import { isCmdShellPath, promptFileArgumentForShell } from '../../../shared/promptFileArgument';
import { resolvesToBatch } from '../../pty/batchLauncher';
import { isPlainCmdLaunchLine } from '../../../shared/botWorkerGuard';
import { isWslShell } from '../../../shared/wslTarget';
import { getPtyShell } from '../../pty/ptyShellRegistry';
import { guardBotWorkerSessionText } from '../../agents/codexWorkerGuard';
import { isBotWorkerSession, noteGuardedLaunchTyped, paneLaunchFolders } from '../../agents/botWorkerMergeGuard';
import { folderTrustLaunchRefusal } from '../../folderTrustCheck';
import { withScreenReaderFlag } from '../../../shared/screenReaderLaunch';
import { isScreenReaderOn, launcherVersionsIn } from '../../screenReaderService';

const execFileAsync = promisify(execFile);

/** projection 태스크 최소 형태(task.mission.list 반환). */
interface ProjectionTask {
  id: string;
  title: string;
  status: 'open' | 'closed';
  branch?: string;
  worktreePath?: string;
  paneGroupId?: string;
  prUrl?: string;
  /** worktree:false fan-out output folder (never removed by close/cleanup). */
  outputDir?: string;
  /** Detach-close marker — when present, the task is closed but its worktree/branch/PTY are still alive as an independent task. */
  detachedAt?: number;
}

/** The service instances this registration built. Handed to `onServices` so the
 *  pipe surface (pipe/handlers/worktask.rpc.ts) drives the SAME ones: both
 *  TaskCloseService and TaskPrService go through TaskWorktreeManager's per-repo
 *  mutex chain, and two instances would race each other for git's index.lock. */
export interface WorktaskServices {
  close: TaskCloseService;
  pr: TaskPrService;
}

export function registerWorktaskHandlers(
  getDaemonClient: () => DaemonClient | null,
  /** Called SYNCHRONOUSLY with the instances, before this function returns. */
  onServices?: (services: WorktaskServices) => void,
): () => void {
  const daemonPort = {
    rpc: async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      const dc = getDaemonClient();
      if (!dc) throw new Error('Daemon not connected');
      return dc.rpc(method as RpcMethod, params);
    },
  };

  // 프로세스 수명 단일 인스턴스: TaskWorktreeManager는 repoHash 단위 뮤텍스 체인을
  // 유지해야 하므로(index.lock 경합 차단) 재사용한다. fan-out과는 별도 인스턴스지만
  // 크로스 인스턴스 worktree add/remove 경합은 git 자체의 index.lock이 backstop.
  const pendingRemovals = loadPendingRemovals();
  // A folder whose removal is pending is locked against new panes.
  setActivePendingRemovals(pendingRemovals ?? null);
  const worktrees = new TaskWorktreeManager({ onCreated: ensureSecretHook, pendingRemovals });
  const stopPanesIn = async (worktreePath: string): Promise<string[]> => {
    const dc = getDaemonClient();
    if (!dc) throw new Error('Daemon not connected');
    const stopped = await stopSessionsInDir(worktreePath, {
      listSessions: async () => {
        const sessions = await dc.rpc('daemon.listSessions', {});
        return Array.isArray(sessions) ? sessions : [];
      },
      destroySession: async (id) => destroyedTreeOf(await dc.rpc('daemon.destroySession', { id, killTree: true }, { timeoutMs: TREE_DESTROY_TIMEOUT_MS })),
      isAlive: isPidAlive,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      log: (message) => console.warn(message),
    });
    if (stopped.length > 0) console.log(`[worktask] stopped ${stopped.length} pane(s) inside ${worktreePath} before removing it`);
    return stopped;
  };
  const closeService = new TaskCloseService({
    daemon: daemonPort,
    worktrees,
    removeRelay: (taskId) => removeTaskRelay(path.join(getWmuxDir(), 'factory', 'git-relay'), taskId),
    pushedHead: (taskId) => {
      const v = taskPushRecordOf(getWmuxDir()).get(taskId);
      return typeof v === 'string' && v !== 'unknown' ? v : null;
    },
    // A pane still running inside the worktree holds files that make the removal partial on Windows.
    stopPanesIn,
    forgetStops: (folder) => forgetFolderStops(folder),
    holdFolder: (taskId) => holdTaskFolderToKeep(taskId),
    panesStopped: (taskId, sessionIds) => {
      const row = getTaskLedger().get(taskId);
      if (row) noteTaskPanesStopped(taskId, row.taskWorkspaceId, sessionIds);
    },
  });
  const prService = new TaskPrService({ daemon: daemonPort, cache: prStatusCache });
  const scanService = new WorktaskScanService();
  onServices?.({ close: closeService, pr: prService });

  /** The sweep's check, stopping nothing: no pane in the folder (started
   *  there, or working there now: OSC 7) and no process an earlier stop
   *  left. */
  const nothingRunsIn = async (folder: string): Promise<void> => {
    const dc = getDaemonClient();
    if (!dc) throw new Error('Daemon not connected');
    await assertNothingRunsIn(folder, {
      listSessions: async () => {
        const reply = await dc.rpc('daemon.listSessions', {});
        const sessions = (Array.isArray(reply) ? reply : []) as Array<{ id: string; spawnCwd?: string; cwd?: string }>;
        return sessions.flatMap((s) => (typeof s.cwd === 'string' && s.cwd ? [s, { ...s, spawnCwd: s.cwd }] : [s]));
      },
    });
  };

  /** The daemon's sessions and whether its start-up recovery is done; null
   *  when it cannot be asked. A daemon from before the flag answers a bare
   *  list, recovered. */
  const recoveredSessions = async () => {
    const dc = getDaemonClient();
    if (!dc) return null;
    const reply = (await dc.rpc('daemon.listSessions', { withRecovery: true })) as unknown;
    if (Array.isArray(reply)) return { sessions: reply, recoveryDone: true };
    const r = reply as { sessions?: unknown; recoveryDone?: unknown } | null;
    return Array.isArray(r?.sessions) ? { sessions: r.sessions, recoveryDone: r.recoveryDone === true } : null;
  };

  // #2388: removals a close left part way (a folder git no longer has as a
  // worktree) are finished once the daemon has recovered its sessions.
  let sweepTimer: ReturnType<typeof setTimeout> | null = null;
  const sweep = (attempt: number): void => {
    sweepTimer = setTimeout(() => {
      sweepTimer = null;
      void sweepPendingRemovals({
        paths: () => worktrees.pendingRemovalPaths(),
        sessions: recoveredSessions,
        // Started there, or working there now (OSC 7): either keeps it.
        startedIn: (folder, sessions) => sessionsStartedIn([folder], {
          listSessions: async () => sessions.flatMap((s) => (typeof s.cwd === 'string' && s.cwd ? [s, { ...s, spawnCwd: s.cwd }] : [s])),
        }),
        // Checked again under the repository lock, right before the removal,
        // and without stopping anything: a pane opened in the folder since,
        // or a process an earlier stop left, keeps it.
        // Run again right before the folder is deleted, after git's checks.
        finish: (folder) => worktrees.finishPendingRemoval(folder, nothingRunsIn, { beforeDelete: nothingRunsIn }),
        log: (message) => console.warn(message),
      }).then((done) => {
        if (!done && attempt < PENDING_SWEEP_ATTEMPTS) sweep(attempt + 1);
      }, (err: unknown) => console.warn(`[worktask] pending removal sweep failed: ${String(err)}`));
    }, PENDING_SWEEP_DELAY_MS);
    sweepTimer.unref?.();
  };
  sweep(1);

  /** The working directories of every live pane (spawn and current). */
  const livePaneCwds = async (): Promise<string[]> => {
    const dc = getDaemonClient();
    if (!dc) throw new Error('Daemon not connected');
    const sessions = (await dc.rpc('daemon.listSessions', {})) as Array<{ cwd?: string; spawnCwd?: string }>;
    return (Array.isArray(sessions) ? sessions : []).flatMap((s) =>
      [s.cwd, s.spawnCwd].filter((c): c is string => typeof c === 'string' && c.length > 0));
  };
  const seatRoot = (): string => path.join(getWmuxHomeDir(), 'company-worktrees');

  // Company seat worktrees nothing uses any more (company/seatCleanup.ts),
  // through the seats' own TaskWorktreeManager so a removal and a seat
  // being made in the same repository take turns.
  const seatSweeps = serialSeatSweeps((keep) => sweepCompanySeats({
    root: seatRoot(),
    sessions: recoveredSessions,
    keep,
    worktrees: seatWorktrees(),
    log: (message) => console.log(message),
  }), { attempts: SEAT_SWEEP_ATTEMPTS, delayMs: SEAT_SWEEP_RETRY_MS, log: (message) => console.warn(message) });

  // ── task:close ──────────────────────────────────────────────────────
  ipcMain.removeHandler(IPC.TASK_CLOSE);
  ipcMain.handle(
    IPC.TASK_CLOSE,
    wrapHandler(IPC.TASK_CLOSE, async (_event, raw: unknown) => {
      const { taskId, verifiedWorkspaceId, error } = parseTaskRef(raw);
      if (error) return { ok: false, taskId: '', reason: 'error' as const, error };

      const task = await resolveTask(daemonPort, taskId, verifiedWorkspaceId);
      if (!task) return { ok: false, taskId, reason: 'error' as const, error: 'task:close: task not found (not in the task list).' };

      // The tasks this task started that are still open (#3021). The owner's
      // own close is never refused for them, not even when they cannot be
      // listed: it goes ahead, and the result says what it left.
      const own = await openOwnTasks({ ...defaultOwnTasksPorts, listTasks: (owner) => listMissionsStrict(daemonPort, owner) }, taskId)
        .catch((err: unknown) => ({ code: 'UNAVAILABLE', message: err instanceof Error ? err.message : String(err) }));
      const closeIt = async () => {
        // Close and keep folder (#2388): the task closes, its folder stays.
        if ((raw as { keepFolder?: unknown } | null)?.keepFolder === true) {
          return closeService.closeTask({ taskId, verifiedWorkspaceId, keepFolder: true, ...(task.worktreePath ? { leftoverPath: task.worktreePath } : {}) });
        }
        // A detached task's folder is the owner's (kept, or detached): a close
        // of it, even after a restart, removes nothing and only closes.
        if (task.detachedAt !== undefined) return closeService.closeTask({ taskId, verifiedWorkspaceId });

        // F3 — close-only 라우팅: worktreePath 부재(미물질화 CX4) / 디스크 결측
        // (fs.existsSync false) / 본 repo 해석 불가(worktree 손상)면 remove 단계를
        // 건너뛰고 mission.close만. 이게 스캔의 disk-missing 정합화 버튼과
        // TaskCloseService 계약(remove 성공↔close 실패 크래시 재시도)을 살린다.
        if (!task.worktreePath || !fs.existsSync(task.worktreePath)) {
          return closeService.closeTask({ taskId, verifiedWorkspaceId, ...(task.worktreePath ? { leftoverPath: task.worktreePath } : {}) });
        }
        const repo = await resolveRepoInfo(task.worktreePath);
        if (!repo) {
          // worktree 디렉토리는 있으나 본 repo 해석 불가 — remove가 어차피 실패하므로
          // close-only로 정합화(닫히지 않고 영영 붙잡히는 것 방지).
          // #2388: unless an earlier close left it half removed: that is finished first.
          return closeService.closeTask({ taskId, verifiedWorkspaceId, leftoverPath: task.worktreePath });
        }
        return closeService.closeTask({
          taskId,
          verifiedWorkspaceId,
          repoRoot: repo.repoRoot,
          repoHash: repo.repoHash,
          worktreePath: task.worktreePath,
          metaDir: metaDirForWorktree(task.worktreePath),
        });
      };
      const result = await closeIt();
      if (!result.ok) return result;
      if ('code' in own) return { ...result, openTasksUnlisted: true as const };
      const direct = own.tasks.filter((t) => t.level === 1);
      if (direct.length === 0) return result;
      const row = defaultOwnTasksPorts.rowOf(taskId);
      if (row?.taskWorkspaceId) notifyOrphanedTasks(row.taskWorkspaceId, own.tasks);
      return { ...result, openTasksLeft: direct.length };
    }),
  );

  // ── task:create-pr ──────────────────────────────────────────────────
  ipcMain.removeHandler(IPC.TASK_CREATE_PR);
  ipcMain.handle(
    IPC.TASK_CREATE_PR,
    wrapHandler(IPC.TASK_CREATE_PR, async (_event, raw: unknown) => {
      const { taskId, verifiedWorkspaceId, error } = parseTaskRef(raw);
      if (error) return { ok: false, reason: 'error' as const, error };

      const task = await resolveTask(daemonPort, taskId, verifiedWorkspaceId);
      if (!task) return { ok: false, reason: 'error' as const, error: 'task:create-pr: task not found.' };
      if (!task.worktreePath || !task.branch) {
        return {
          ok: false,
          reason: 'error' as const,
          error: 'task:create-pr: this task has no worktree or branch yet, so there is nothing to open a PR from.',
        };
      }
      return prService.createPr({
        taskId,
        verifiedWorkspaceId,
        worktreePath: task.worktreePath,
        branch: task.branch,
        title: task.title,
      });
    }),
  );

  // ── worktask:scan ───────────────────────────────────────────────────
  ipcMain.removeHandler(IPC.WORKTASK_SCAN);
  ipcMain.handle(
    IPC.WORKTASK_SCAN,
    wrapHandler(IPC.WORKTASK_SCAN, async (_event, raw: unknown) => {
      const verifiedWorkspaceId =
        raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).verifiedWorkspaceId === 'string'
          ? ((raw as Record<string, unknown>).verifiedWorkspaceId as string)
          : '';
      if (!verifiedWorkspaceId) {
        return { ok: false, error: 'worktask:scan: verifiedWorkspaceId가 필요합니다', scannedRoot: '', entries: [] };
      }
      const tasks = await listMissions(daemonPort, verifiedWorkspaceId);
      // 정본=디스크, 보조=projection(§1 CL5). reconcile 대상 open 집합은 데몬
      // 권위 목록(요청 owner) ∪ 렌더러가 아는 전체 open(다른 부모 워크스페이스의
      // 활성 worktree가 orphan으로 오분류되는 것을 방지). taskId로 dedup.
      const byId = new Map<string, ScanOpenTask>();
      for (const t of tasks) {
        // Add both open tasks and detached tasks (closed but the worktree is still
        // alive) to the protected set. This lets the scanner stop a detached task's
        // live worktree from being misclassified as an orphan-dir (deletion
        // candidate) (hardened after review).
        const detached = t.detachedAt !== undefined;
        if (t.status !== 'open' && !detached) continue;
        // 데몬 목록은 요청 owner 스코프라 owner = verifiedWorkspaceId(F1: close가
        // owner 스코프 authz라 엔트리에 owner를 실어 정합화 버튼이 올바른 신원을 쓰게).
        byId.set(t.id, {
          taskId: t.id,
          title: t.title,
          ownerWorkspaceId: verifiedWorkspaceId,
          ...(t.worktreePath ? { worktreePath: t.worktreePath } : {}),
          ...(t.outputDir ? { outputDir: t.outputDir } : {}),
          ...(detached ? { detached: true } : {}),
        });
      }
      const known = Array.isArray((raw as Record<string, unknown>).knownOpen)
        ? ((raw as Record<string, unknown>).knownOpen as unknown[])
        : [];
      for (const k of known) {
        if (!k || typeof k !== 'object') continue;
        const kt = k as Record<string, unknown>;
        const taskId = typeof kt.taskId === 'string' ? kt.taskId : '';
        if (!taskId || byId.has(taskId)) continue;
        byId.set(taskId, {
          taskId,
          title: typeof kt.title === 'string' ? kt.title : taskId,
          // 다른 부모의 태스크는 렌더러가 실어준 owner를 그대로 쓴다(없으면 요청 owner).
          ownerWorkspaceId: typeof kt.ownerWorkspaceId === 'string' ? kt.ownerWorkspaceId : verifiedWorkspaceId,
          ...(typeof kt.worktreePath === 'string' ? { worktreePath: kt.worktreePath } : {}),
          ...(typeof kt.outputDir === 'string' && kt.outputDir ? { outputDir: kt.outputDir } : {}),
        });
      }
      // Company seat folders kept for a person, judged against the folders
      // the renderer keeps; a request without them lists none.
      const keep = keepSetOf(raw);
      const seats = keep ? await listCompanySeatLeftovers({ root: seatRoot(), sessions: recoveredSessions, keep }) : [];
      // A task another PC runs has no folder here: never "unmaterialized".
      const local = [...byId.values()].filter((t) => {
        const row = getTaskLedger().get(t.taskId);
        return !row || !isRemoteTask(row);
      });
      const result = await scanService.scan(local, seats);
      return { ok: true, ...result };
    }),
  );

  // ── worktask:refire ─────────────────────────────────────────────────
  // 미발사 재발사(§3·F2). exhausted 페인은 기동 명령이 한 번도 전달 안 됨 = 맨 셸
  // (에이전트 없음). 원문 프롬프트를 흘리면 셸이 그걸 명령으로 실행하므로, 원래
  // initialCommand(에이전트 기동 + `$(cat prompt.md)` 주입)를 정상 경로와 동일한
  // sanitizePtyText 규율로 재전송한다. prompt.md가 소실됐으면 재발사할 원본이 없어
  // 거부(F7: worktreePath는 전용 루트 하위여야 — 경로 오라클 차단).
  ipcMain.removeHandler(IPC.WORKTASK_REFIRE);
  ipcMain.handle(
    IPC.WORKTASK_REFIRE,
    wrapHandler(IPC.WORKTASK_REFIRE, async (_event, raw: unknown) => {
      const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const ptyId = typeof r.ptyId === 'string' ? r.ptyId : '';
      const worktreePath = typeof r.worktreePath === 'string' ? r.worktreePath : '';
      const initialCommand = typeof r.initialCommand === 'string' ? r.initialCommand : '';
      if (!ptyId || !worktreePath || !initialCommand) {
        return { ok: false as const, error: 'worktask:refire: ptyId·worktreePath·initialCommand가 필요합니다' };
      }
      // F7 — worktreePath가 전용 루트({wmux home}/worktrees) 하위인지 검증. 임의
      // 경로로 prompt.md 실존을 프로빙하는 오라클/탈출을 차단한다.
      if (!isUnderWorktreeRoot(worktreePath)) {
        return { ok: false as const, error: 'worktask:refire: worktreePath가 전용 루트 밖입니다' };
      }
      // prompt.md 실존 검사(initialCommand의 `$(cat …)` 대상이 소실됐으면 무의미).
      const promptPath = path.join(metaDirForWorktree(worktreePath), 'prompt.md');
      if (!fs.existsSync(promptPath)) {
        return { ok: false as const, error: '프롬프트 파일이 소실되었습니다 — 재발사할 원본이 없습니다' };
      }
      const dc = getDaemonClient();
      if (!dc) return { ok: false as const, error: 'worktask:refire: 데몬 미연결' };
      // A bot's worker gets its launch line with the merge-lane guard, or
      // nothing is typed (botWorkerMergeGuard.ts).
      let line: string;
      try {
        const folders = isBotWorkerSession(ptyId) ? await paneLaunchFolders(ptyId, (m, p) => dc.rpc(m, p)) : undefined;
        // The pane's shell decides the prompt argument's form (a WSL pane runs bash).
        const shaped = promptFileArgumentForShell(initialCommand, { wsl: isWslShell(getPtyShell(ptyId)), cmd: process.platform === 'win32' && isCmdShellPath(getPtyShell(ptyId)), resolvesToBatch });
        line = await guardBotWorkerSessionText(ptyId, shaped, 'refire', folders ? { folders } : {});
        if (isBotWorkerSession(ptyId) && process.platform === 'win32' && isCmdShellPath(getPtyShell(ptyId)) && !isPlainCmdLaunchLine(line)) {
          return { ok: false as const, error: 'worktask:refire: a bot worker\'s line for a Command Prompt pane holds characters cmd would read as more than one command' };
        }
      } catch (err) {
        return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
      }
      // A re-fire a person asked for: only a folder-trust prompt on screen
      // stops it, before a launch is recorded.
      const trustRefusal = await folderTrustLaunchRefusal(dc, ptyId, 'task re-fire line', { refuseUnknown: false });
      if (trustRefusal) return { ok: false as const, error: `worktask:refire: ${trustRefusal}` };
      // A task's pane: a new launch of the task, on disk before the line is
      // typed (factory/workerSlots.ts); not recorded, not typed.
      let settleRelaunch: ((typed: boolean) => void) | null;
      try {
        if (startsAgent(line)) {
          const paneAccount = await poolAccountOfLivePane(ptyId, (m, p) => dc.rpc(m, p));
          settleRelaunch = beginPaneRelaunch(ptyId, { line, byPerson: true, ...(paneAccount ? { paneAccount } : {}) });
        } else {
          settleRelaunch = null;
        }
      } catch (err) {
        return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
      }
      // 정상 경로(scheduleInitialCommand.write)와 동일: sanitize + CR.
      // A screen reader's agent starts in its own screen-reader mode; the
      // guard's record keeps `line` as it was.
      const typed = dc.writeToSession(ptyId, sanitizePtyText(withScreenReaderFlag(line, isScreenReaderOn(), launcherVersionsIn(getPtyShell(ptyId)))) + '\r') !== false;
      settleRelaunch?.(typed);
      if (typed) noteGuardedLaunchTyped(ptyId, line);
      return { ok: true as const };
    }),
  );

  // ── worktask:count-panes ─────────────────────────────────────────────
  // The close confirm says how many panes the close will stop. Read-only.
  ipcMain.removeHandler(IPC.WORKTASK_COUNT_PANES);
  ipcMain.handle(
    IPC.WORKTASK_COUNT_PANES,
    wrapHandler(IPC.WORKTASK_COUNT_PANES, async (_event, raw: unknown) => {
      const paths = Array.isArray(raw) ? raw.filter((p): p is string => typeof p === 'string' && isUnderWorktreeRoot(p)) : [];
      const dc = getDaemonClient();
      if (!dc || paths.length === 0) return 0;
      const ids = await sessionsStartedIn(paths, {
        listSessions: async () => {
          const sessions = await dc.rpc('daemon.listSessions', {});
          return Array.isArray(sessions) ? sessions : [];
        },
      });
      return ids.length;
    }),
  );

  // ── worktask:remove-phone / worktask:delete-phone-branch ─────────────
  // A phone worktree has no task to close; it is removed by its path, which
  // PhoneWorktreeRemoval checks against the one shape the daemon creates.
  ipcMain.removeHandler(IPC.WORKTASK_REMOVE_PHONE);
  ipcMain.handle(
    IPC.WORKTASK_REMOVE_PHONE,
    wrapHandler(IPC.WORKTASK_REMOVE_PHONE, async (_event, raw: unknown) => {
      const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      if (typeof r.worktreePath !== 'string') return { ok: false as const, reason: 'invalid' as const };
      return removePhoneWorktree(r.worktreePath, r.force === true, {
        root: path.join(getWmuxHomeDir(), 'worktrees'),
        livePaneCwds,
      }).catch((error: unknown) => ({ ok: false as const, reason: 'error' as const, error: error instanceof Error ? error.message : String(error) }));
    }),
  );
  ipcMain.removeHandler(IPC.WORKTASK_DELETE_PHONE_BRANCH);
  ipcMain.handle(
    IPC.WORKTASK_DELETE_PHONE_BRANCH,
    wrapHandler(IPC.WORKTASK_DELETE_PHONE_BRANCH, async (_event, raw: unknown) => {
      const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      if (typeof r.repo !== 'string' || typeof r.branch !== 'string') return { ok: false, error: 'invalid request' };
      return deletePhoneBranch(r.repo, r.branch);
    }),
  );

  // ── worktask:remove-company-seat / worktask:delete-company-seat-branch ─
  // A company seat folder the cleanup list shows, removed on the person's
  // word by its path (the seat shape), like a phone worktree.
  ipcMain.removeHandler(IPC.WORKTASK_REMOVE_COMPANY_SEAT);
  ipcMain.handle(
    IPC.WORKTASK_REMOVE_COMPANY_SEAT,
    wrapHandler(IPC.WORKTASK_REMOVE_COMPANY_SEAT, async (_event, raw: unknown) => {
      const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      if (typeof r.worktreePath !== 'string') return { ok: false as const, reason: 'invalid' as const };
      return removeCompanySeat(r.worktreePath, r.force === true, { root: seatRoot(), livePaneCwds })
        .catch((error: unknown) => ({ ok: false as const, reason: 'error' as const, error: error instanceof Error ? error.message : String(error) }));
    }),
  );
  ipcMain.removeHandler(IPC.WORKTASK_DELETE_COMPANY_SEAT_BRANCH);
  ipcMain.handle(
    IPC.WORKTASK_DELETE_COMPANY_SEAT_BRANCH,
    wrapHandler(IPC.WORKTASK_DELETE_COMPANY_SEAT_BRANCH, async (_event, raw: unknown) => {
      const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      if (typeof r.worktreePath !== 'string' || typeof r.repo !== 'string' || typeof r.branch !== 'string' || typeof r.oid !== 'string') {
        return { ok: false, error: 'invalid request' };
      }
      return deleteCompanySeatBranch(seatRoot(), r.worktreePath, r.repo, r.branch, r.oid);
    }),
  );

  // ── worktask:sweep-company-seats ─────────────────────────────────────
  // Asked by the renderer once its saved session is loaded and after a
  // workspace or an archived workspace goes, with the folders it keeps.
  ipcMain.removeHandler(IPC.WORKTASK_SWEEP_COMPANY_SEATS);
  ipcMain.handle(
    IPC.WORKTASK_SWEEP_COMPANY_SEATS,
    wrapHandler(IPC.WORKTASK_SWEEP_COMPANY_SEATS, async (_event, raw: unknown) => {
      const keep = keepSetOf(raw);
      if (!keep) return { ok: false as const, error: 'invalid request' };
      return { ok: true as const, ...(await seatSweeps.request(keep)) };
    }),
  );

  return () => {
    if (sweepTimer) clearTimeout(sweepTimer);
    seatSweeps.stop();
    setActivePendingRemovals(null);
    ipcMain.removeHandler(IPC.TASK_CLOSE);
    ipcMain.removeHandler(IPC.TASK_CREATE_PR);
    ipcMain.removeHandler(IPC.WORKTASK_SCAN);
    ipcMain.removeHandler(IPC.WORKTASK_REFIRE);
    ipcMain.removeHandler(IPC.WORKTASK_COUNT_PANES);
    ipcMain.removeHandler(IPC.WORKTASK_REMOVE_PHONE);
    ipcMain.removeHandler(IPC.WORKTASK_DELETE_PHONE_BRANCH);
    ipcMain.removeHandler(IPC.WORKTASK_SWEEP_COMPANY_SEATS);
    ipcMain.removeHandler(IPC.WORKTASK_REMOVE_COMPANY_SEAT);
    ipcMain.removeHandler(IPC.WORKTASK_DELETE_COMPANY_SEAT_BRANCH);
  };
}

const KEEP_SET_MAX = 10_000;
const KEEP_PATH_MAX = 4096;

/** The folders the renderer keeps, or null when the list is malformed: a
 *  sweep never runs on part of it. */
function keepSetOf(raw: unknown): string[] | null {
  const keep = (raw as { keep?: unknown } | null)?.keep;
  if (!Array.isArray(keep) || keep.length > KEEP_SET_MAX) return null;
  return keep.every((p): p is string => typeof p === 'string' && p.length > 0 && p.length <= KEEP_PATH_MAX) ? keep : null;
}

/** The sweep of pending removals waits this long after start, and tries this
 *  many times while the daemon is not ready. */
const PENDING_SWEEP_DELAY_MS = 30_000;
const PENDING_SWEEP_ATTEMPTS = 10;

/** The pending worktree removals (#2388), or none when the file cannot be
 *  read (another version: never overwritten). */
function loadPendingRemovals(): PendingWorktreeRemovals | undefined {
  const store = PendingWorktreeRemovals.at(getWmuxDir());
  try {
    store.load();
    return store;
  } catch (err) {
    console.warn(`[worktask] pending worktree removals not read: ${String(err)}`);
    return undefined;
  }
}

/** F7 — worktreePath 정규화 후 전용 루트({wmux home}/worktrees) 하위 여부.
 *  path.resolve로 `..`를 먼저 붕괴시킨다 — normalizeWorktreePath는 구분자/대소문자만
 *  다루므로 그것만으로는 `{root}/worktrees/../../etc`가 prefix 검사를 통과한다. */
function isUnderWorktreeRoot(worktreePath: string): boolean {
  const root = normalizeWorktreePath(path.resolve(getWmuxHomeDir(), 'worktrees'));
  const p = normalizeWorktreePath(path.resolve(worktreePath));
  return p === root || p.startsWith(root + '/');
}

/** {taskId, verifiedWorkspaceId} 방어적 파싱(렌더러 신뢰이나 형태 검증). */
function parseTaskRef(raw: unknown): { taskId: string; verifiedWorkspaceId: string; error?: string } {
  if (!raw || typeof raw !== 'object') return { taskId: '', verifiedWorkspaceId: '', error: 'A request object is required.' };
  const r = raw as Record<string, unknown>;
  const taskId = typeof r.taskId === 'string' ? r.taskId : '';
  const verifiedWorkspaceId = typeof r.verifiedWorkspaceId === 'string' ? r.verifiedWorkspaceId : '';
  if (!taskId) return { taskId, verifiedWorkspaceId, error: 'taskId is required.' };
  if (!verifiedWorkspaceId) return { taskId, verifiedWorkspaceId, error: 'verifiedWorkspaceId is required.' };
  return { taskId, verifiedWorkspaceId };
}

/** task.mission.list → 태스크 배열(형태 방어). */
async function listMissions(
  daemon: { rpc(m: string, p: Record<string, unknown>): Promise<unknown> },
  verifiedWorkspaceId: string,
): Promise<ProjectionTask[]> {
  const res = (await daemon.rpc('task.mission.list', { verifiedWorkspaceId })) as {
    ok?: boolean;
    tasks?: ProjectionTask[];
  };
  if (!res || res.ok !== true || !Array.isArray(res.tasks)) return [];
  return res.tasks;
}

/** A workspace's tasks, or why they could not be read (never an empty list
 *  for a failed read: that would read as "no tasks"). */
async function listMissionsStrict(
  daemon: { rpc(m: string, p: Record<string, unknown>): Promise<unknown> },
  verifiedWorkspaceId: string,
): Promise<{ tasks: ProjectionTask[] } | { code: string; message: string }> {
  try {
    const res = (await daemon.rpc('task.mission.list', { verifiedWorkspaceId })) as { ok?: boolean; tasks?: ProjectionTask[] };
    if (!res || res.ok !== true || !Array.isArray(res.tasks)) return { code: 'UNAVAILABLE', message: 'the daemon did not list the tasks' };
    return { tasks: res.tasks };
  } catch (err) {
    return { code: 'UNAVAILABLE', message: err instanceof Error ? err.message : String(err) };
  }
}

/** taskId → projection 태스크(owner 스코프). 부재면 null. */
async function resolveTask(
  daemon: { rpc(m: string, p: Record<string, unknown>): Promise<unknown> },
  taskId: string,
  verifiedWorkspaceId: string,
): Promise<ProjectionTask | null> {
  const tasks = await listMissions(daemon, verifiedWorkspaceId);
  return tasks.find((t) => t.id === taskId) ?? null;
}

/**
 * worktree 경로 → 본 repo 루트 + repoHash. diff.handler.resolveTargetRepo와 동형:
 * common-dir(`<repo>/.git`)의 상위에서 `--show-toplevel`을 실행해 본 repo 루트를
 * 얻는다(worktree cwd 직접 --show-toplevel은 worktree 자신을 반환). repoHash는
 * preflight와 동일 규칙(realpath sha256 12자)이라 뮤텍스 키가 정합.
 */
async function resolveRepoInfo(worktreePath: string): Promise<{ repoRoot: string; repoHash: string } | null> {
  try {
    // F10 — `--path-format=absolute`는 git≥2.31 전용. 실패(구식 git)하면 플래그
    // 없이 재시도해 상대/절대 혼재 출력을 worktreePath 기준으로 절대화한다.
    let commonDir: string;
    try {
      const common = await execFileAsync(
        'git',
        ['rev-parse', '--path-format=absolute', '--git-common-dir'],
        { cwd: worktreePath, timeout: 30000, windowsHide: true },
      );
      commonDir = common.stdout.trim();
    } catch {
      const legacy = await execFileAsync(
        'git',
        ['rev-parse', '--git-common-dir'],
        { cwd: worktreePath, timeout: 30000, windowsHide: true },
      );
      const raw = legacy.stdout.trim();
      commonDir = raw ? path.resolve(worktreePath, raw) : '';
    }
    if (!commonDir) return null;
    const top = await execFileAsync(
      'git',
      ['-C', path.dirname(commonDir), 'rev-parse', '--show-toplevel'],
      { cwd: worktreePath, timeout: 30000, windowsHide: true },
    );
    const repoRoot = top.stdout.trim();
    if (!repoRoot) return null;
    let real: string;
    try {
      real = fs.realpathSync(repoRoot);
    } catch {
      real = repoRoot;
    }
    const repoHash = crypto.createHash('sha256').update(real).digest('hex').slice(0, 12);
    return { repoRoot, repoHash };
  } catch {
    return null;
  }
}
