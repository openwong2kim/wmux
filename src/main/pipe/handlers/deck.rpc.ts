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
import { getWorkspaceMirror } from '../../workspace/WorkspaceMirror';
import { reconcileOrphanDeckState } from '../../deck/deckOrphanReconcile';
import { getWmuxDir } from '../../../daemon/config';
import { DEFAULT_MAX_SNAPSHOT_AGE_MS } from '../../deck/stopGate';
import { getTaskLedger } from '../../deck/taskLedgerHost';
import { isReclaimedWorkerPane } from '../../factory/workerReclaim';
import type { TaskLedger } from '../../../daemon/ledger/TaskLedger';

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
}
