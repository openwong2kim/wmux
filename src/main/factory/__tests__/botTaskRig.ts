// A bot's code task started for real: the fan-out call, the service behind it
// and the ledger. The worktree, the worker's window and the daemon are
// stand-ins. A test that uses it mocks `_bridge` (the approval window) itself.
import { vi } from 'vitest';
import type { BotProfile } from '../../../shared/bot';
import type { RpcContext } from '../../../shared/rpc';
import type { ThreadId } from '../../../shared/room';
import type { TaskLedger } from '../../../daemon/ledger/TaskLedger';
import { registerFanOutRpc, type FanOutBotPort } from '../../pipe/handlers/fanout.rpc';
import type { RpcRouter } from '../../pipe/RpcRouter';
import { FanOutGuards } from '../../worktask/fanoutGuards';
import { FanOutService, type FanOutDaemonPort, type FanOutRendererPort } from '../../worktask/FanOutService';
import type { TaskWorktreePlan } from '../../worktask/TaskWorktreeManager';
import { emptyUsage } from '../budget';

type Handler = (params: Record<string, unknown>, ctx?: RpcContext) => Promise<Record<string, unknown>>;

export const TASK_ID = 'wtask-flow-00000001';
export const TASK_WORKSPACE = 'ws-task';

export interface BotTaskRig {
  /** The bot's `fanout_start` of one task; resolves once the task is on the ledger. */
  start(params: Record<string, unknown>): Promise<void>;
  call: Handler;
}

export function botTaskRig(o: {
  dir: string;
  ledger: TaskLedger;
  profile: BotProfile;
  plan: TaskWorktreePlan;
  baseOid: string;
  wakeId: () => string | null;
  thread: () => ThreadId | null;
}): BotTaskRig {
  const daemon: FanOutDaemonPort = {
    rpc: vi.fn(async (method: string) => (method === 'task.mission.start' ? { ok: true, taskId: TASK_ID, channelId: 'ch-1' } : { ok: true })),
  };
  const renderer: FanOutRendererPort = { spawnWorkspace: async () => ({ workspaceId: TASK_WORKSPACE, ptyId: 'pty-worker' }) };
  const worktrees = {
    preflight: async () => ({ ok: true as const, plan: o.plan }),
    createWorktree: async (p: TaskWorktreePlan) => ({ ok: true as const, worktreePath: p.worktreePath, branch: p.branch }),
    removeWorktree: async () => ({ ok: true as const }),
    resolveBase: async () => ({ oid: o.baseOid, ref: 'refs/remotes/origin/main' }),
    readOriginPin: async () => undefined,
  };
  const guards = new FanOutGuards({ dir: o.dir, countLiveTasks: () => 0, ledgerTaskOwner: () => null });
  const service = new FanOutService({ daemon, renderer, worktrees: worktrees as never, ledger: o.ledger, autonomy: async () => undefined });
  const keys = new Set<string>();
  const port: FanOutBotPort = {
    profile: () => o.profile,
    currentWakeId: o.wakeId,
    currentWakeThread: o.thread,
    currentWakeTainted: () => false,
    wakeGuestSourced: () => false,
    openWorkers: () => ({ bot: 0, factory: 0 }),
    usage: () => emptyUsage(),
    workersStarted: () => undefined,
    budgetExhausted: () => undefined,
    workersFull: () => false,
    fanoutKeySeen: (key) => keys.has(key),
    recordFanoutKey: (key) => { keys.add(key); },
    launchRefusal: () => null,
  };
  const handlers = new Map<string, Handler>();
  registerFanOutRpc({ register: (m: string, h: Handler) => handlers.set(m, h) } as unknown as RpcRouter, service, () => null, {
    guards,
    bot: () => port,
    conversationTainted: () => false,
    conversationSignedIn: () => false,
    workerPermissionMode: () => 'auto',
    wmuxDir: () => o.dir,
    botDefaultBranch: async () => ({ name: 'main', recorded: true }),
  });
  const call = handlers.get('task.fanout.start') as Handler;
  const ctx: RpcContext = { origin: 'local', commanderWorkspace: o.profile.workspaceId, bot: { workspaceId: o.profile.workspaceId, botId: o.profile.id, role: o.profile.role } };
  return {
    call: (params) => call(params, ctx),
    start: async (params) => {
      const r = await call({ idempotencyKey: `wake:${o.wakeId()}:1`, preset: 'default', ...params }, ctx);
      if (r.ok !== true) throw new Error(JSON.stringify(r));
      await vi.waitFor(() => { if (!o.ledger.get(TASK_ID)) throw new Error('not on the ledger yet'); }, { timeout: 10_000 });
    },
  };
}
