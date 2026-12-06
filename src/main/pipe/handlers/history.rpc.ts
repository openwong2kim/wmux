// ─── history.search — wmux_search_history's pipe surface ───────────────────
//
// The caller is the pane named by its own main-minted pane claim, and only
// that: no claim, a claim without a pane, a browser-only claim and a stale
// claim are refused, and a pty or workspace in params is never read. So the
// tool is available only to an agent main can tie to its pane. The pane must
// still be in the claimed workspace in the workspace mirror. A fenced bot
// worker is a pane like any other and may search, as with pane.search.
//
// Main then sends the daemon the panes in scope: the workspace's live ptys
// from the mirror and the ptys main saw close while in that workspace
// (ClosedPanes). Until the renderer's startup session load has settled the
// call is refused, since neither list can be trusted before that.

import type { RpcRouter } from '../RpcRouter';
import type { RpcContext } from '../../../shared/rpc';
import type { DaemonClient } from '../../DaemonClient';
import type { WorkspaceListEntry } from '../../../shared/workspaceMirror';
import { getWorkspaceMirror } from '../../workspace/WorkspaceMirror';
import { ClosedPanes } from '../../history/closedPanes';
import {
  DAEMON_HISTORY_SEARCH,
  HISTORY_MAX_LIVE_PANES,
  HISTORY_RPC,
  historyError,
  type HistoryAnswer,
} from '../../../shared/historySearch';

export interface HistoryRpcDeps {
  getDaemonClient: () => Pick<DaemonClient, 'rpc' | 'isConnected'> | null;
  /** Injected in tests; default the workspace mirror. */
  mirror?: {
    getEntries(): WorkspaceListEntry[] | null;
    isSessionLoadSettled(): boolean;
    onSnapshot(listener: () => void): () => void;
  };
  closedPanes?: ClosedPanes;
}

const DAEMON_TIMEOUT_MS = 10_000;

function claimedPane(ctx: RpcContext | undefined): { workspaceId: string; ptyId: string } | HistoryAnswer {
  const method = HISTORY_RPC.search;
  if (ctx?.origin !== 'local') return historyError('NOT_AUTHORIZED', `${method} is local-origin only`);
  // A bot or a commander acts for a workspace, not from a pane in it, even
  // when its call also carries a pane claim.
  if (ctx.bot) return historyError('NOT_A_PANE', `${method}: a bot has no pane to search from`);
  if (ctx.commanderWorkspace) return historyError('NOT_A_PANE', `${method}: a commander has no pane to search from`);
  const claim = ctx.workspaceClaim;
  if (claim?.kind === 'stale') return historyError('NOT_AUTHORIZED', `${method}: the workspace you claimed is gone; run the command again`);
  // No claim at all: worded so the MCP client re-walks its identity and retries once.
  if (!claim) return historyError('NOT_A_PANE', `${method}: this call carries no verified workspace; only an agent running in a wmux pane can search its workspace's history`);
  if (claim.kind !== 'bound' || !claim.ptyId || claim.browserOnly) {
    return historyError('NOT_A_PANE', `${method}: only an agent running in a wmux pane can search its workspace's history`);
  }
  return { workspaceId: claim.workspaceId, ptyId: claim.ptyId };
}

export function registerHistoryRpc(router: RpcRouter, deps: HistoryRpcDeps): void {
  const mirror = deps.mirror ?? getWorkspaceMirror();
  const closedPanes = deps.closedPanes ?? new ClosedPanes();
  closedPanes.observe(mirror.getEntries(), mirror.isSessionLoadSettled());
  mirror.onSnapshot(() => closedPanes.observe(mirror.getEntries(), mirror.isSessionLoadSettled()));

  router.register(HISTORY_RPC.search, async (params, ctx) => {
    const caller = claimedPane(ctx);
    if ('ok' in caller) return caller;
    const entries = mirror.getEntries();
    if (!entries || !mirror.isSessionLoadSettled()) {
      return historyError('UNAVAILABLE', `${HISTORY_RPC.search}: the workspace list is not ready yet; retry shortly`);
    }
    const workspace = entries.find((entry) => entry.id === caller.workspaceId);
    if (!workspace || !Array.isArray(workspace.ptyIds)) {
      return historyError('UNAVAILABLE', `${HISTORY_RPC.search}: the workspace's panes are not known yet; retry shortly`);
    }
    if (!workspace.ptyIds.includes(caller.ptyId)) {
      return historyError('NOT_AUTHORIZED', `${HISTORY_RPC.search}: your workspace claim is no longer valid (your pane is in another workspace now); run the command again`);
    }
    const daemon = deps.getDaemonClient();
    if (!daemon?.isConnected) return historyError('UNAVAILABLE', 'wmux daemon unavailable');
    const forward: Record<string, unknown> = {
      workspaceId: caller.workspaceId,
      live: workspace.ptyIds.slice(0, HISTORY_MAX_LIVE_PANES),
      closed: closedPanes.closedIn(caller.workspaceId),
    };
    if (typeof params.query === 'string') forward.query = params.query;
    if (typeof params.ref === 'string') forward.ref = params.ref;
    if (typeof params.limit === 'number') forward.limit = params.limit;
    if (typeof params.scope === 'string') forward.scope = params.scope;
    return daemon.rpc(DAEMON_HISTORY_SEARCH, forward, { timeoutMs: DAEMON_TIMEOUT_MS });
  });
}
