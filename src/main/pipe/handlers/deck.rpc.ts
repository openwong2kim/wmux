// ─── Command Deck pipe RPC — commander pane-route resolution (P3b, M1.5) ────
//
// `deck.resolvePaneRoute` gives the commander brain's MCP subprocess the one
// thing external routing denies it: the true owning workspaceId of a pane, so
// its terminal_send/terminal_read can pass the ownership assert
// (assertWorkspaceOwnsPty) instead of being confined to a claimed "MCP"
// workspace. Auth is the per-spawn token main injected into that subprocess's
// env (commanderTrust.ts) — not the caller's pane identity — because the
// brain has none by construction.
//
// M1.5 (per-workspace orchestrator): resolution is CONFINED to the workspace
// the token was minted for. A pane owned by ANY OTHER workspace throws —
// a workspace's orchestrator structurally cannot target another workspace's
// panes (§4.0: the blast radius of a misjudging brain is its own workspace).
// Cross-workspace work is the operator's, via that workspace's own deck tab.
//
// Fail-closed: a missing/stale token, an unowned ptyId, or a pane outside the
// token's workspace throws; the MCP client then falls back to the ordinary
// (external) routing rules.
//
// Fan-out T5: one exception to the confinement. A pane in an OPEN task
// workspace this brain delegated resolves to the brain's OWN workspace, not
// the task's. The terminal call then reaches the input handlers carrying the
// brain's home as `workspaceId`, where the own-workspace assert fails and the
// owner lane grants it from the validated token — so the grant and the
// "untrusted worker text" label stay in one place (ptyOwnership.ts).

import { getHandGrants } from '../../factory/handGrants';
import type { BrowserWindow } from 'electron';
import type { RpcRouter } from '../RpcRouter';
import { resolvePtyOwnerWorkspace, resolveSurfaceOwnerWorkspace } from '../../workspace/ptyOwnership';
import { botTokenBinding, commanderTokenWorkspace } from '../../deck/commanderTrust';
import {
  completeActiveDeckWork,
  loadActiveDeckWork,
} from '../../deck/deckWorkStore';
import { getWorkspaceMirror } from '../../workspace/WorkspaceMirror';
import { reconcileOrphanDeckState } from '../../deck/deckOrphanReconcile';
import { getWmuxDir } from '../../../daemon/config';
import { DEFAULT_MAX_SNAPSHOT_AGE_MS, isOutstandingWorkerPane } from '../../deck/stopGate';
import { getTaskLedger } from '../../deck/taskLedgerHost';
import { isReclaimedWorkerPane } from '../../factory/workerReclaim';
import type { TaskLedger } from '../../../daemon/ledger/TaskLedger';

const MIN_WORK_SUMMARY_CHARS = 8;
const MIN_WORK_VERIFICATION_CHARS = 12;

/** Pull a task's canonical state from either renderer or daemon query shape. */
function readTaskState(task: unknown): string | null {
  if (!task || typeof task !== 'object' || Array.isArray(task)) return null;
  const status = (task as Record<string, unknown>)['status'];
  if (!status || typeof status !== 'object' || Array.isArray(status)) return null;
  const state = (status as Record<string, unknown>)['state'];
  return typeof state === 'string' ? state : null;
}

type GetWindow = () => BrowserWindow | null;

export interface DeckRpcDeps {
  /** Injected in tests; defaults to the main-hosted task ledger. */
  getLedger?: () => TaskLedger;
  /** Injected in tests; defaults to the wmux data dir. */
  deckDir?: () => string;
  /** Injected in tests; defaults to the reclaimed workers' record. */
  isReclaimedWorkerPane?: (botId: string, owner: string, workspaceId: string, ptyId: string) => boolean;
}

export function registerDeckRpc(router: RpcRouter, getWindow: GetWindow, deps: DeckRpcDeps = {}): void {
  const ledgerOf = deps.getLedger ?? getTaskLedger;

  // `wmux deck state --prune --yes`. The prune runs HERE, not in the CLI
  // process: every Deck store does read → modify → atomic write, guarded by an
  // in-process write chain, and the app writes deck-work.json on every human
  // turn. A CLI-side rewrite could replace a newer app write with an older copy
  // and leave the app's caches stale. Same live-id source and guards as the
  // startup reconcile: a fresh workspace mirror from a restored session.
  router.register('deck.state.prune', async () => {
    const mirror = getWorkspaceMirror();
    const entries = mirror.getEntries();
    const peek = mirror.peek();
    if (!entries || entries.length === 0 || !peek || peek.ageMs > DEFAULT_MAX_SNAPSHOT_AGE_MS) {
      throw new Error('deck.state.prune: the live workspace list is not loaded yet; try again in a moment');
    }
    if (!mirror.isSessionRestored()) {
      throw new Error('deck.state.prune: the saved session was not restored, so absent workspaces may still come back; nothing was pruned');
    }
    const report = await reconcileOrphanDeckState(entries.map((e) => e.id), {
      dir: deps.deckDir ? deps.deckDir() : getWmuxDir(),
      now: Date.now(),
      dryRun: false,
    });
    return { archived: report.archived, tornDown: report.tornDown ?? [], skipped: report.skippedIds ?? [] };
  });

  router.register('deck.resolvePaneRoute', async (params) => {
    const token = params['token'];
    const tokenWorkspaceId = commanderTokenWorkspace(token);
    if (!tokenWorkspaceId) {
      throw new Error('deck.resolvePaneRoute: not a live commander session');
    }
    const rawPtyId = params['ptyId'];
    const ptyId = typeof rawPtyId === 'string' && rawPtyId.length > 0 ? rawPtyId : '';
    // #2398 — a pane whose terminal has not started has no pty yet: a raw
    // write to it is routed by its surface, under the same rules below.
    const rawSurfaceId = params['surfaceId'];
    const surfaceId = !ptyId && typeof rawSurfaceId === 'string' && rawSurfaceId.length > 0 ? rawSurfaceId : '';
    if (!ptyId && !surfaceId) {
      throw new Error('deck.resolvePaneRoute: missing required param "ptyId"');
    }
    const target = ptyId ? `PTY "${ptyId}"` : `surface "${surfaceId}"`;
    // A pane the owner handed this bot, by id or tag: routed as the bot's
    // own, so its read reaches main, which reads it in the grant's
    // workspace (input.readScreen). Other bots' grants are not looked at.
    if (ptyId) {
      const handBot = botTokenBinding(token);
      if (handBot && getHandGrants().resolve(handBot.botId, ptyId)) return { workspaceId: tokenWorkspaceId };
    }
    // Same ownership oracle assertWorkspaceOwnsPty consults — mirror-first
    // with the renderer's live workspace tree as fallback/deny authority
    // (workspace/ptyOwnership.ts).
    const owner = ptyId
      ? await resolvePtyOwnerWorkspace(getWindow, ptyId, { expected: tokenWorkspaceId })
      : await resolveSurfaceOwnerWorkspace(getWindow, surfaceId);
    if (typeof owner !== 'string' || owner.length === 0) {
      throw new Error(`deck.resolvePaneRoute: no workspace owns ${target}`);
    }
    if (owner !== tokenWorkspaceId) {
      let ownTask = false;
      try {
        ownTask = ledgerOf()
          .list({ ownerWorkspaceId: tokenWorkspaceId, taskWorkspaceId: owner, openOnly: true })
          .length > 0;
      } catch {
        // fail closed — a ledger we cannot read grants nothing.
      }
      // A bot's task whose row ended: the recorded pane of its reclaimed
      // worker (the one a Resume opened, or its own), that pane only — a
      // recorded pty, so never a surface that has none.
      if (!ownTask && ptyId) {
        const bot = botTokenBinding(token);
        try {
          ownTask = !!bot && (deps.isReclaimedWorkerPane ?? isReclaimedWorkerPane)(bot.botId, tokenWorkspaceId, owner, ptyId);
        } catch {
          ownTask = false;
        }
      }
      if (ownTask) return { workspaceId: tokenWorkspaceId };
      throw new Error(
        `deck.resolvePaneRoute: ${target} is outside this orchestrator's workspace`,
      );
    }
    return { workspaceId: owner };
  });

  // `deck.resolveCommanderWorkspace` gives the brain its OWN sender identity —
  // the home workspace its token is bound to — with no pane needed. The brain's
  // MCP subprocess has no pane ancestry and no WMUX_WORKSPACE_ID env hint, so
  // the A2A identity resolver (resolveWorkspaceId) otherwise misses on every
  // path and every A2A tool (send_message / a2a_task_send / a2a_broadcast …)
  // throws "Workspace identity unknown". Auth is the same per-spawn token as
  // resolvePaneRoute; a missing/stale token throws and the MCP client falls
  // through to the ordinary (external) resolution, so non-commander callers are
  // unchanged. Unlike resolvePaneRoute this needs no ptyId and no renderer
  // round-trip — it is a pure token→workspace lookup in main's trust registry.
  router.register('deck.resolveCommanderWorkspace', async (params) => {
    const tokenWorkspaceId = commanderTokenWorkspace(params['token']);
    if (!tokenWorkspaceId) {
      throw new Error('deck.resolveCommanderWorkspace: not a live commander session');
    }
    return { workspaceId: tokenWorkspaceId };
  });

  // Final-response barrier for a direct human request. This does not trust the
  // model's prose: it checks the live local worker snapshot and re-queries every
  // A2A task projected into the durable work record before removing that record.
  // The verification text is an auditable statement of what the commander
  // actually checked; it is required but is not treated as executable proof.
  router.register('deck.completeWork', async (params) => {
    const token = params['token'];
    const ws = commanderTokenWorkspace(token);
    if (!ws) {
      throw new Error('deck.completeWork: not a live commander session');
    }
    const work = loadActiveDeckWork(ws);
    if (!work) return { ok: false, error: 'no_active_work' };

    const summary = typeof params['summary'] === 'string' ? params['summary'].trim().slice(0, 8_000) : '';
    const verification =
      typeof params['verification'] === 'string'
        ? params['verification'].trim().slice(0, 12_000)
        : '';
    if (summary.length < MIN_WORK_SUMMARY_CHARS) {
      return { ok: false, error: 'summary_too_short' };
    }
    if (verification.length < MIN_WORK_VERIFICATION_CHARS) {
      return { ok: false, error: 'verification_required' };
    }

    // Brain PTYs are excluded from the mirror upstream, so only worker panes can
    // block. A stale/missing renderer snapshot cannot prove work outstanding and
    // therefore does not wedge finalization; A2A has a durable query below.
    //
    // The predicate is the Stop gate's (`isOutstandingWorkerPane`), imported
    // rather than restated: the two used to carry separate copies of the same
    // rule and only this one counted the operator's own shell as a worker.
    const snapshot = getWorkspaceMirror().getFleetSnapshot(ws);
    if (snapshot && Date.now() - snapshot.ts <= DEFAULT_MAX_SNAPSHOT_AGE_MS) {
      const outstanding = snapshot.panes.filter(isOutstandingWorkerPane);
      if (outstanding.length > 0) {
        return {
          ok: false,
          error: 'workers_outstanding',
          panes: outstanding.map((pane) => ({
            ptyId: pane.ptyId,
            agent: pane.agentName,
            status: pane.agentStatus,
          })),
        };
      }
    }

    const trackedIds = Object.keys(work.a2aTasks);
    if (trackedIds.length > 0) {
      // main's own read for the commander's workspace, dispatched in process.
      const query = await router.dispatch({
        id: `deck-complete-${work.id}`,
        method: 'a2a.task.query',
        params: { workspaceId: ws },
        ...(typeof token === 'string' ? { commanderToken: token } : {}),
      }, { firstParty: true });
      if (!query.ok) return { ok: false, error: 'a2a_query_failed' };
      const result = query.result;
      const tasks =
        result && typeof result === 'object' && !Array.isArray(result) &&
        Array.isArray((result as Record<string, unknown>)['tasks'])
          ? ((result as Record<string, unknown>)['tasks'] as unknown[])
          : null;
      if (!tasks) return { ok: false, error: 'a2a_state_unavailable' };
      const canonical = new Map<string, string | null>();
      for (const task of tasks) {
        if (!task || typeof task !== 'object' || Array.isArray(task)) continue;
        const id = (task as Record<string, unknown>)['id'];
        if (typeof id === 'string') canonical.set(id, readTaskState(task));
      }
      const incomplete = trackedIds
        .map((taskId) => ({ taskId, state: canonical.get(taskId) ?? null }))
        .filter((task) => task.state !== 'completed');
      if (incomplete.length > 0) {
        return { ok: false, error: 'a2a_tasks_outstanding', tasks: incomplete };
      }
    }

    // Compare-and-delete: a human prompt that arrived while the canonical query
    // was in flight may have extended/replaced ownership. Never close a newer
    // request with an older completion verdict.
    const completed = completeActiveDeckWork(ws, work);
    if (!completed) return { ok: false, error: 'active_work_changed' };
    return { ok: true, workId: work.id, summary, verification };
  });
}
