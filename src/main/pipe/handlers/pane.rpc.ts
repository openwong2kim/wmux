import { isHostedCaller, hostedBindingOf } from '../../../shared/rpc';
import { getHandGrants } from '../../factory/handGrants';
import { RetryableRpcError } from '../RetryableRpcError';
import { parsePluginAgentSnapshot, parsePluginAllAgentSnapshot } from '../../../shared/pluginAgentState';
import type { BrowserWindow } from 'electron';
import type { RpcRouter } from '../RpcRouter';
import type { DaemonClient } from '../../DaemonClient';
import { sendToRenderer } from './_bridge';
import { heldBrowserSurfaceRefusal, type AgentControlHolds } from './surface.rpc';
import { getWorkspaceMirror } from '../../workspace/WorkspaceMirror';
import type { PaneMetadata } from '../../../shared/types';
import type { RpcContext } from '../../../shared/rpc';
import { ORCH_ROLE_KEY } from '../../../shared/orchestratorRole';
import { metadataStore, type MergeMode, type MetadataStore } from '../../metadata/MetadataStore';
import { fetchLivePaneIds } from '../../metadata/livePaneIds';
import {
  hostedConfinement,
  hostedUnboundPaneMessage,
} from '../hostedWorkspaceBinding';
import { lastToolRefusal } from '../../agents/toolRefusals';
import type { ToolRefusal } from '../../../shared/toolRefusal';

type GetWindow = () => BrowserWindow | null;

/**
 * D2 SECURITY — `custom['orchestrator.role']` is OPERATOR-ONLY on this wire.
 *
 * The role is no longer just a routing hint the orchestrator may ignore: it
 * selects which enforced agent/model/args binding applies to a pane
 * (shared/orchestratorRole.applyRoleBinding). Leaving it writable by any
 * `pane.setMetadata` caller would hand policy selection to the very agents the
 * policy governs — a prompt-injected worker could rename its own role to an
 * unbound string so the lookup misses and it gets the expensive default model,
 * point the operator's binding at a pane of its choosing, or change a sibling
 * pane's role so that pane launches differently. A sentence in the commander
 * system prompt ("Never set or change a pane's role yourself") is a request to
 * an LLM, not a control.
 *
 * `ctx.firstParty` is the existing trust distinction for exactly this: it is set
 * only by trusted in-process dispatch (the renderer IPC bridge, the plugin host)
 * and is a dispatch() argument, never a request field, so the external wire
 * cannot forge it — see the a2a.channel / events.poll precedents.
 *
 * The operator's own path is UNAFFECTED: the Fleet dropdown writes through the
 * dedicated `metadata:set-role` ipcMain channel (metadata.handler.ts), which
 * never touches this router.
 *
 * STRIP, not throw — deliberately. `pane.setMetadata` is a multi-field write and
 * read-modify-write is the natural client shape (read the metadata, edit one
 * field, send the map back), so a throw would punish an agent for merely echoing
 * a role it never intended to change, taking its legitimate `label`/`status`
 * write down with it. Instead the key is dropped, the rest of the patch applies,
 * and the denial is made OBSERVABLE two ways: the reply carries
 * `rejectedKeys: ['orchestrator.role']` plus a `note`, and main logs a warning.
 * This mirrors the deprecated-`role`-field drop already in this handler.
 */
function guardRoleKey(
  patch: Partial<PaneMetadata>,
  mode: MergeMode,
  currentCustom: Record<string, string> | undefined,
): { patch: Partial<PaneMetadata>; rejected: boolean } {
  const wroteRole = patch.custom !== undefined && ORCH_ROLE_KEY in patch.custom;
  const currentRole = currentCustom?.[ORCH_ROLE_KEY];

  // 'replaceShared' preserves base.custom wholesale and ignores patch.custom
  // entirely (MetadataStore.merge), so the role is already untouchable there.
  if (mode === 'replaceShared') return { patch, rejected: false };

  // A 'replace' DELETES every custom key the patch omits, so stripping alone is
  // not enough — dropping the role is itself the attack (an unbound role fails
  // the lookup open). Carry the operator's existing value forward.
  const mustPreserve = mode === 'replace' && currentRole !== undefined;
  if (!wroteRole && !mustPreserve) return { patch, rejected: false };

  const custom: Record<string, string> = { ...(patch.custom ?? {}) };
  delete custom[ORCH_ROLE_KEY];
  if (mustPreserve) custom[ORCH_ROLE_KEY] = currentRole as string;

  const next: Partial<PaneMetadata> = { ...patch };
  if (Object.keys(custom).length > 0 || patch.custom !== undefined) {
    next.custom = custom;
  }
  // Only an explicit write attempt is reported; a preserved-through-replace role
  // is invisible policy, not a denied request.
  return { patch: next, rejected: wroteRole };
}

// === Validation single source of truth ===
//
// Field-level metadata validation (label/role/status string + length caps,
// custom-map key/value contract, total byte cap) lives in MetadataStore.set.
// The handler only normalizes wire-shape — paneId/workspaceId resolution,
// mergeMode + expectedVersion type checks — and forwards a raw patch.
// Two parallel validators (one here, one in the store) was alphabeen's
// drift-risk concern on PR #34: with shared constants, near-identical
// switch arms, and zero compile-time link between them, the two paths
// would silently fork as caps or rules evolve. The store throws on every
// rejection; the handler wraps with its RPC-method prefix and surfaces
// the message verbatim. See docs/PROTOCOL.md §1.2.

/**
 * Options for registerPaneRpc — exposed so tests can inject a fresh
 * MetadataStore instance instead of the module-level singleton.
 */
export interface PaneRpcOptions {
  store?: MetadataStore;
  /** Stop / Take over on browser tabs: a pane holding a held tab is not closed. */
  agentControl?: AgentControlHolds;
  /** The newest refused tool call among a pane's surfaces (default: agents/toolRefusals.ts). */
  lastRefusal?: (ptyIds: readonly string[]) => ToolRefusal | null;
}

export function registerPaneRpc(
  router: RpcRouter,
  getWindow: GetWindow,
  opts: PaneRpcOptions = {},
  // X8 — optional daemon-client accessor (same pattern as registerInputRpc).
  // When daemon mode is active, pane.list joins each pane's supervision state
  // from a single daemon.listSessions RPC. Omitted/null ⇒ no supervision field
  // (local mode), which is graceful — the CLI/text table is unaffected.
  getDaemonClient?: () => DaemonClient | null,
): void {
  const store = opts.store ?? metadataStore;
  const lastRefusal = opts.lastRefusal ?? lastToolRefusal;
  /**
   * pane.list — returns all panes (leaf nodes) of the current workspace,
   * wrapped in a snapshot envelope. `asOfSeq` is the EventBus seq at the
   * moment of the MetadataStore snapshot — clients reconciling after a
   * `resync` should drain events with `seq > asOfSeq`. `bootId` invalidates
   * cached state across daemon restarts (mismatch ⇒ drop ALL caches,
   * including pane ids).
   *
   * M0-c: each pane entry is augmented with `metadata` + `version` joined
   * from MetadataStore.snapshot(). We call the renderer FIRST and only then
   * capture the metadata snapshot, so `asOfSeq` reflects the EventBus state
   * at or after the pane tree the client receives. Clients can then safely
   * drain events with `seq > asOfSeq` without double-applying a `pane.created`
   * for a pane the snapshot already contains. Metadata mutations that happen
   * during the gap are delivered as ordinary events, so final consistency is
   * preserved (codex P2).
   *
   * Fallback order for `metadata` per pane:
   *   1. MetadataStore entry (authoritative once M0-e SessionManager hydration
   *      lands)
   *   2. `l.metadata` from the renderer response — preserves v2.x session
   *      metadata for panes restored from disk before M0-e wires hydration
   *   3. `{}` — never-seen pane, identical to MetadataStore.get() shape
   * `version` follows the same priority: store version → 0 (the renderer
   * does not track a version field on PaneLeaf).
   *
   * Wire shape:
   *   { asOfSeq: number, bootId: string,
   *     panes: Array<PaneListEntry & { metadata: PaneMetadata, version: number }> }
   */
  router.register('pane.list', async (params) => {
    // 1. Fetch the pane tree from the renderer.
    const panes = (await sendToRenderer(getWindow, 'pane.list', params)) as Array<
      Record<string, unknown> & { id?: unknown; metadata?: unknown }
    >;

    // renderer가 paneGate 미준비(부팅 중) 등으로 배열 대신 { error, retryable }
    // 객체를 반환할 수 있다. 그대로 .map()을 돌리면 TypeError로 핸들러가 죽고
    // 클라이언트엔 의미 없는 에러가 간다. 명시적으로 검사해 retryable 사유를
    // 그대로 전파한다(클라이언트가 재시도 판단 가능).
    if (!Array.isArray(panes)) {
      const errObj = panes as { error?: unknown; retryable?: unknown } | null;
      const reason =
        errObj && typeof errObj.error === 'string'
          ? errObj.error
          : 'pane.list: renderer returned a non-array response';
      throw new Error(reason);
    }

    // 2. THEN snapshot the metadata store. asOfSeq is anchored to the pane
    //    tree we just received: any event with seq > asOfSeq describes a
    //    delta relative to the panes[] the client is about to read.
    const snapshot = store.snapshot();
    const metadataByPaneId = new Map<string, { metadata: PaneMetadata; version: number }>();
    for (const entry of snapshot.entries) {
      metadataByPaneId.set(entry.paneId, {
        metadata: entry.metadata,
        version: entry.version,
      });
    }

    // X8 — join supervision state. One daemon.listSessions RPC per pane.list
    // call; build a ptyId → supervision summary map. Best-effort: a daemon
    // hiccup or local mode just yields no supervision fields (the pane tree is
    // already the authoritative response). `supervision` is additive — the CLI
    // text table and metadata readers ignore it.
    type SupervisionSummary = {
      restart: string;
      status: string;
      restartCount: number;
      consecutiveFailures: number;
    };
    const supervisionByPtyId = new Map<string, SupervisionSummary>();
    // Sessions whose live agent runs from a deleted executable (the daemon's
    // agentImageMissing), joined the same way.
    const imageMissingPtyIds = new Set<string>();
    const dc = getDaemonClient?.();
    if (dc?.isConnected) {
      try {
        const sessions = (await dc.rpc('daemon.listSessions', {})) as Array<{
          id: string;
          supervision?: { restart?: string; status?: 'armed' | 'stopped' };
          supervisionRuntime?: {
            status?: 'armed' | 'stopped';
            restartCount?: number;
            consecutiveFailures?: number;
          };
          agentImageMissing?: boolean;
        }>;
        if (Array.isArray(sessions)) {
          for (const s of sessions) {
            if (s.agentImageMissing === true) imageMissingPtyIds.add(s.id);
            if (!s.supervision) continue;
            supervisionByPtyId.set(s.id, {
              restart: s.supervision.restart ?? 'on-failure',
              status: s.supervisionRuntime?.status ?? s.supervision.status ?? 'armed',
              restartCount: s.supervisionRuntime?.restartCount ?? 0,
              consecutiveFailures: s.supervisionRuntime?.consecutiveFailures ?? 0,
            });
          }
        }
      } catch (err) {
        console.warn('[pane.rpc] supervision join skipped — daemon.listSessions failed:', err);
      }
    }

    const joined = panes.map((pane) => {
      const paneId = typeof pane.id === 'string' ? pane.id : '';
      const found = metadataByPaneId.get(paneId);
      // Renderer-provided metadata is the M0-e bridge: until SessionManager
      // hydrates MetadataStore from session.json, restored panes only carry
      // their saved metadata on PaneLeaf.metadata. Falling back to it here
      // keeps v2.x sessions intact during the M0 rollout.
      const rendererMetadata =
        pane.metadata && typeof pane.metadata === 'object' && !Array.isArray(pane.metadata)
          ? (pane.metadata as PaneMetadata)
          : undefined;
      // X8 — match any of the pane's surface ptyIds to a supervised session
      // (the renderer exposes surfacePtyIds on each entry). A pane has at most
      // one supervised surface in practice; first match wins.
      let supervision: SupervisionSummary | undefined;
      const surfacePtyIds = Array.isArray(pane.surfacePtyIds)
        ? (pane.surfacePtyIds as unknown[]).filter((p): p is string => typeof p === 'string')
        : [];
      for (const ptyId of surfacePtyIds) {
        const match = supervisionByPtyId.get(ptyId);
        if (match) { supervision = match; break; }
      }
      // The agent's last refused tool call, until it moves past it
      // (shared/toolRefusal.ts). Additive, like `supervision`.
      const refusal = lastRefusal(surfacePtyIds);
      // The pane's agent is running from a deleted install: restarting it is
      // the fix. Additive, like `supervision`.
      const imageMissing = surfacePtyIds.some((ptyId) => imageMissingPtyIds.has(ptyId));
      return {
        ...pane,
        metadata: found?.metadata ?? rendererMetadata ?? {},
        version: found?.version ?? 0,
        ...(supervision ? { supervision } : {}),
        ...(refusal ? { lastRefusal: refusal } : {}),
        ...(imageMissing ? { agentImageMissing: true } : {}),
      };
    });

    return {
      asOfSeq: snapshot.asOfSeq,
      bootId: snapshot.bootId,
      panes: joined,
    };
  });

  /**
   * pane.resolveName — a pane name (`#w1-2`, `w1-2(claude)`, `#backend`) to the
   * pane's ids. params: { name: string, workspaceId?: string }; omitted
   * workspaceId searches every workspace. The renderer owns the names (layout
   * ordinals + the paneLabel mirror), so it answers.
   *
   * Reply: { ok: true, target: { workspaceId, paneId, surfaceId, ptyId,
   * paneName, paneTag } } | { ok: false, reason: 'invalid'|'not_found'|
   * 'ambiguous', error }. A miss is an answer, not a failure, so a caller can
   * tell "no such name" from "wmux is unreachable". Resolution grants nothing:
   * callers route the returned ids through their usual authorization.
   */
  router.register('pane.resolveName', async (params, ctx?: RpcContext) => {
    const name = params['name'];
    if (typeof name !== 'string') throw new Error('pane.resolveName: "name" must be a string');
    // A bot's own hand grants answer first: the tag it was handed names
    // that pane, whatever another pane is called now.
    if (ctx?.bot) {
      const handed = getHandGrants().resolve(ctx.bot.botId, name.trim());
      if (handed && name.trim().startsWith('#')) {
        return { ok: true, target: { ptyId: handed.pane.ptyId, paneTag: handed.pane.tag ?? '', workspaceId: handed.grant.workspaceId } };
      }
    }
    // A malformed scope must not widen to every workspace (fleet.triage's rule).
    const rawScope = params['workspaceId'];
    if (rawScope !== undefined && typeof rawScope !== 'string') {
      throw new Error('pane.resolveName: "workspaceId" must be a string');
    }
    const workspaceId = rawScope;
    const res = (await sendToRenderer(getWindow, 'pane.resolveName', {
      name,
      ...(workspaceId ? { workspaceId } : {}),
    })) as { ok?: unknown; error?: unknown } | null;
    // A booting renderer answers { error, retryable } with no `ok` (pane.list's
    // contract); surface that as a failure rather than as "not found".
    if (!res || typeof res.ok !== 'boolean') {
      throw new Error(
        res && typeof res.error === 'string' ? res.error : 'pane.resolveName: renderer returned no answer',
      );
    }
    return res;
  });

  /**
   * fleet.triage — the Fleet attention board (needs you / running / idle) as
   * data, computed in the renderer by the same selector the Fleet overlay
   * renders. params: { workspaceId?: string, includeIdle?: boolean }; omitted
   * workspaceId means every workspace.
   *
   * Same error contract as pane.list: a renderer that is still booting answers
   * { error, retryable } instead of a board, and its reason is propagated.
   */
  router.register('agent.state', async (params, ctx) => {
    const workspaceId = hostedBindingOf(ctx);
    if (!isHostedCaller(ctx) || !workspaceId) throw new Error('Agent state requires a bound UI plugin');
    if (params.includeActivity !== undefined && typeof params.includeActivity !== 'boolean') throw new Error('Invalid includeActivity');
    const raw = await sendToRenderer(getWindow, 'agent.state', { workspaceId, includeActivity: params.includeActivity === true }, {
      timeoutError: new RetryableRpcError('Agent state responder is not ready; retry the request'),
    });
    const failure = raw as { error?: unknown; retryable?: unknown } | null;
    if (failure && typeof failure.error === 'string') {
      if (failure.retryable === true) throw new RetryableRpcError(failure.error);
      throw new Error(failure.error);
    }
    return parsePluginAgentSnapshot(raw, workspaceId, params.includeActivity === true);
  });

  /**
   * agent.state.all — the agent.state projection for every local workspace,
   * for a bound UI plugin granted `agent.state.read.all` (RpcRouter checks the
   * grant on every call, before and after this handler). No activity: that
   * would need terminal.read for every workspace, and no caller needs it.
   */
  router.register('agent.state.all', async (params, ctx) => {
    if (!isHostedCaller(ctx) || !hostedBindingOf(ctx)) throw new Error('Agent state requires a bound UI plugin');
    if (params.includeActivity !== undefined) throw new Error('Activity is not available for all workspaces');
    const raw = await sendToRenderer(getWindow, 'agent.state.all', {}, {
      timeoutError: new RetryableRpcError('Agent state responder is not ready; retry the request'),
    });
    const failure = raw as { error?: unknown; retryable?: unknown } | null;
    if (failure && typeof failure.error === 'string') {
      if (failure.retryable === true) throw new RetryableRpcError(failure.error);
      throw new Error(failure.error);
    }
    return parsePluginAllAgentSnapshot(raw);
  });

  router.register('fleet.triage', async (params) => {
    // A malformed scope must not widen to the whole fleet: the renderer reads
    // a non-string workspaceId as "none given".
    const workspaceId = params['workspaceId'];
    if (workspaceId !== undefined && typeof workspaceId !== 'string') {
      throw new Error('fleet.triage: "workspaceId" must be a string if provided');
    }
    if (params['includeIdle'] !== undefined && typeof params['includeIdle'] !== 'boolean') {
      throw new Error('fleet.triage: "includeIdle" must be a boolean if provided');
    }
    const board = (await sendToRenderer(getWindow, 'fleet.triage', params)) as
      { needsYou?: unknown; error?: unknown } | null;
    if (!board || typeof board !== 'object' || !Array.isArray(board.needsYou)) {
      const reason =
        board && typeof board.error === 'string'
          ? board.error
          : 'fleet.triage: renderer returned an unexpected response';
      throw new Error(reason);
    }
    return board;
  });

  /**
   * pane.focus — focuses a specific pane
   * params: { id: string }
   */
  /**
   * The `confineWorkspaceId` a pane-addressed RPC should carry, for both
   * writers of that channel.
   *
   * BYOB P4: a validated commander caller (ctx stamped by the router from its
   * per-spawn token — never from the wire) is confined to its own workspace.
   * #922 PR2: an iframe plugin is confined the same way, to the workspace its
   * host derived. These methods take a globally-unique `paneId` that the
   * renderer resolves across ALL workspaces, so without a confinement id a
   * plugin could focus, stash, or CLOSE (dispose the PTYs of) a pane in a
   * workspace the user is not even looking at.
   *
   * Returns a rejection instead of an id when the caller is hosted but
   * UNBOUND: stamping nothing would leave it unconfined, i.e. strictly less
   * confined than a bound plugin.
   */
  const paneConfinement = (
    method: 'pane.focus' | 'pane.close' | 'pane.stash' | 'pane.unstash' | 'surface.move',
    ctx: RpcContext | undefined,
  ): { reject: Error } | { confine: string | undefined } => {
    if (ctx?.commanderWorkspace) return { confine: ctx.commanderWorkspace };
    const hosted = hostedConfinement(ctx);
    if (hosted.kind === 'refuse') return { reject: new Error(hostedUnboundPaneMessage(method)) };
    if (hosted.kind === 'confine') return { confine: hosted.workspaceId };
    return { confine: undefined };
  };

  router.register('pane.focus', (params, ctx) => {
    if (typeof params['id'] !== 'string') {
      return Promise.reject(new Error('pane.focus: missing required param "id"'));
    }
    const confinement = paneConfinement('pane.focus', ctx);
    if ('reject' in confinement) return Promise.reject(confinement.reject);
    // A bound UI plugin whose approval covers every workspace (RpcRouter sets
    // hostedAllWorkspaces from the current trust record, never the request)
    // may take the user to a pane in another local workspace. Focus only:
    // close, stash and unstash stay confined. A commander is never widened.
    if (ctx?.hostedAllWorkspaces === true && !ctx.commanderWorkspace && hostedBindingOf(ctx)) {
      return sendToRenderer(getWindow, 'pane.focus', { id: params['id'], revealWorkspace: true });
    }
    return sendToRenderer(getWindow, 'pane.focus', {
      id: params['id'],
      ...(confinement.confine ? { confineWorkspaceId: confinement.confine } : {}),
    });
  });

  /**
   * pane.split — splits the active pane
   * params: { direction: 'horizontal' | 'vertical' }
   */
  router.register('pane.split', (params, ctx) => {
    const direction = params['direction'];
    if (direction !== 'horizontal' && direction !== 'vertical') {
      return Promise.reject(
        new Error('pane.split: "direction" must be "horizontal" or "vertical"'),
      );
    }
    // #236: forward an explicit workspaceId so an external multi-agent caller
    // can split inside ITS OWN workspace rather than whichever workspace the
    // user is currently viewing. Omitted → the renderer falls back to the
    // active workspace (unchanged human-keybind / first-party CLI behavior).
    // Mirrors the pane.search forwarding guard above.
    let workspaceId = params['workspaceId'];
    if (workspaceId !== undefined && typeof workspaceId !== 'string') {
      return Promise.reject(
        new Error('pane.split: "workspaceId" must be a string if provided'),
      );
    }
    // BYOB P4: a validated commander is confined to its own workspace — the
    // tool schema lets a (misjudging) brain pass any workspaceId, so the
    // server pins it: explicit mismatch → refuse; omitted → the commander's
    // own workspace, never the on-screen one (GLM review, PR #475).
    if (ctx?.commanderWorkspace) {
      if (workspaceId !== undefined && workspaceId !== ctx.commanderWorkspace) {
        return Promise.reject(
          new Error('pane.split: workspace is outside the commander\'s workspace'),
        );
      }
      workspaceId = ctx.commanderWorkspace;
    }
    return sendToRenderer(getWindow, 'pane.split', {
      direction,
      ...(workspaceId !== undefined && { workspaceId }),
    });
  });

  /**
   * pane.close — closes a leaf pane and disposes its surfaces' PTYs.
   * params: { id: string }
   *
   * paneIds are globally unique, so the renderer resolves the target across
   * ALL workspaces (mirrors surface.close) rather than the UI-active one. This
   * lets an external multi-agent caller clean up a worker pane it created via
   * pane.split in its own background workspace. No active-ws fallback.
   */
  router.register('pane.close', async (params, ctx) => {
    if (typeof params['id'] !== 'string') {
      return Promise.reject(new Error('pane.close: missing required param "id"'));
    }
    const paneId = params['id'];
    // No confinement id used to ride this one at all. That was consistent for
    // the commander — `pane.close` is in COMMANDER_TEARDOWN_DENY, so a brain
    // never reaches the handler — but it left the plugin lane with a teardown
    // that resolves across every workspace. The plugin arm is what is new here;
    // the commander arm is unreachable and stays for the invariant.
    const confinement = paneConfinement('pane.close', ctx);
    if ('reject' in confinement) return Promise.reject(confinement.reject);
    // Closing the pane closes its browser tabs: refuse when any of them is one
    // the user paused or took over. Pane ids are global, so the pane's own
    // workspace is looked up, and every workspace is asked when it is unknown.
    // A confined caller is checked in its own workspace only: a pane anywhere
    // else gets the renderer's "outside the calling workspace" refusal, and a
    // hold there must not tell the caller that pane exists.
    const mirror = getWorkspaceMirror();
    const owner = mirror.getPaneWorkspaces()?.get(paneId);
    const workspaces = confinement.confine
      ? [confinement.confine]
      : owner ? [owner] : (mirror.getEntries() ?? []).map((e) => e.id);
    const userHold = await heldBrowserSurfaceRefusal(
      getWindow,
      opts.agentControl,
      'pane.close',
      workspaces.length > 0 ? workspaces : [undefined],
      (s) => s.paneId === paneId,
    );
    if (userHold) throw userHold;
    return sendToRenderer(getWindow, 'pane.close', {
      id: paneId,
      ...(confinement.confine ? { confineWorkspaceId: confinement.confine } : {}),
    });
  });

  /**
   * pane.stash — take a leaf pane out of the layout WITHOUT killing it (#977).
   * params: { id: string }
   *
   * The session keeps running in the daemon and the pane keeps its identity, so
   * input.send / input.readScreen / A2A delivery all keep working against it.
   * The renderer owns the guards (daemon connection, last visible leaf,
   * unmountable surface types) and answers with the reason when it refuses.
   */
  router.register('pane.stash', (params, ctx) => {
    if (typeof params['id'] !== 'string') {
      return Promise.reject(new Error('pane.stash: missing required param "id"'));
    }
    // Same shape as pane.focus, both writers: a confined brain (§4.0
    // blast-radius invariant) or a hosted plugin must not rearrange another
    // workspace's layout. The id is stamped by MAIN and never read off the wire.
    const confinement = paneConfinement('pane.stash', ctx);
    if ('reject' in confinement) return Promise.reject(confinement.reject);
    return sendToRenderer(getWindow, 'pane.stash', {
      id: params['id'],
      ...(confinement.confine ? { confineWorkspaceId: confinement.confine } : {}),
    });
  });

  /**
   * pane.unstash — put a stashed pane back into the layout.
   * params: { id: string }
   *
   * Idempotent: a pane that is already on screen is a success, not an error.
   * This is the remedy every PANE_STASHED refusal names, so it has to exist and
   * has to be callable by whoever received the refusal.
   */
  router.register('pane.unstash', (params, ctx) => {
    if (typeof params['id'] !== 'string') {
      return Promise.reject(new Error('pane.unstash: missing required param "id"'));
    }
    const confinement = paneConfinement('pane.unstash', ctx);
    if ('reject' in confinement) return Promise.reject(confinement.reject);
    return sendToRenderer(getWindow, 'pane.unstash', {
      id: params['id'],
      ...(confinement.confine ? { confineWorkspaceId: confinement.confine } : {}),
    });
  });

  /**
   * surface.move — move a tab to another pane, or split it off into a new one
   * (#3547).
   * params: { workspaceId?, surfaceId, toPaneId?, strip?, index?,
   *           split?: { paneId, edge } }  — exactly one of toPaneId / split.
   *
   * Main checks the shape and maps it to the store's MoveTarget; the renderer
   * runs the move rules (paneSlice.moveSurface) and answers a refusal with
   * `{ error: "surface.move: <reason>: <message>" }`; main's own refusals use
   * the same form (`invalid`, `cross-workspace`, `HOSTED_SCOPE_REFUSED`,
   * `BROWSER_USER_IN_CONTROL`). Omitting `strip` lets the
   * renderer use the tab's own strip. A commander never gets here (the method
   * is in COMMANDER_TEARDOWN_DENY); a hosted plugin is confined to its
   * workspace like the stash verbs.
   */
  router.register('surface.move', (params, ctx) => {
    const fail = (msg: string) => Promise.reject(new Error(`surface.move: invalid: ${msg}`));
    const surfaceId = params['surfaceId'];
    if (typeof surfaceId !== 'string' || surfaceId.length === 0) {
      return fail('missing required param "surfaceId"');
    }
    const workspaceId = params['workspaceId'];
    if (workspaceId !== undefined && typeof workspaceId !== 'string') {
      return fail('"workspaceId" must be a string if provided');
    }
    const toPaneId = params['toPaneId'];
    const split = params['split'];
    if ((toPaneId === undefined) === (split === undefined)) {
      return fail('pass exactly one of "toPaneId" or "split"');
    }
    let target: Record<string, unknown>;
    if (toPaneId !== undefined) {
      if (typeof toPaneId !== 'string' || toPaneId.length === 0) return fail('"toPaneId" must be a pane id');
      const strip = params['strip'];
      if (strip !== undefined && strip !== 'terminal' && strip !== 'work') {
        return fail('"strip" must be "terminal" or "work"');
      }
      const index = params['index'];
      if (index !== undefined && !(typeof index === 'number' && Number.isInteger(index) && index >= 0)) {
        return fail('"index" must be a non-negative integer');
      }
      target = {
        kind: 'pane',
        paneId: toPaneId,
        ...(strip !== undefined && { strip }),
        ...(index !== undefined && { index }),
      };
    } else {
      if (params['strip'] !== undefined || params['index'] !== undefined) {
        return fail('"strip" and "index" apply to "toPaneId" only');
      }
      const s = split as { paneId?: unknown; edge?: unknown } | null;
      if (typeof s !== 'object' || s === null || typeof s.paneId !== 'string' || s.paneId.length === 0) {
        return fail('"split.paneId" must be a pane id');
      }
      if (s.edge !== 'left' && s.edge !== 'right' && s.edge !== 'top' && s.edge !== 'bottom') {
        return fail('"split.edge" must be "left", "right", "top" or "bottom"');
      }
      target = { kind: 'split', paneId: s.paneId, edge: s.edge };
    }
    const confinement = paneConfinement('surface.move', ctx);
    if ('reject' in confinement) return Promise.reject(confinement.reject);
    if (confinement.confine && workspaceId !== undefined && workspaceId !== confinement.confine) {
      return Promise.reject(new Error('surface.move: cross-workspace: workspace is outside the calling workspace'));
    }
    // A browser tab the user paused or took over stays where it is: that state
    // lives in main only, so the renderer's rules cannot see it.
    const userHold = opts.agentControl?.refusal(surfaceId, 'surface.move');
    if (userHold) return Promise.reject(userHold);
    return sendToRenderer(getWindow, 'surface.move', {
      ...(workspaceId !== undefined && { workspaceId }),
      surfaceId,
      target,
      ...(confinement.confine ? { confineWorkspaceId: confinement.confine } : {}),
    });
  });

  /**
   * Resolves the target pane for a metadata RPC. Two paths:
   *
   *   - `paneId` provided: ask the renderer to confirm the paneId actually
   *     belongs to `workspaceId` (or, when workspaceId is omitted, to any
   *     workspace) via the internal `pane.validateWorkspace` channel.
   *     MetadataStore is keyed by paneId only — without this check an MCP
   *     scoped to workspace A could pass B's paneId + its own workspaceId
   *     and read/write B's metadata (codex P1, M0-d follow-up). The renderer
   *     holds the authoritative pane tree, so it's the right place to ask.
   *   - `paneId` omitted: ask the renderer for the active leaf via the
   *     `pane.resolveActiveLeaf` channel. Read-only; paneSlice is not
   *     mutated. The resolved leaf id is already scoped to the workspace
   *     the renderer answered for, so no additional check is needed.
   *
   * Both channels are renderer-internal — they never expose metadata
   * patches; the renderer only answers "is this pane in that workspace"
   * (validate) or "which leaf is active" (resolve). MetadataStore remains
   * the sole writer on the metadata surface.
   */
  async function resolveTarget(
    paneId: string | undefined,
    workspaceId: string | undefined,
  ): Promise<{ paneId: string; workspaceId: string | undefined }> {
    if (paneId) {
      // M0-d follow-up (codex P1) — workspace membership check. MetadataStore
      // is keyed by paneId only, so without this an MCP scoped to workspace
      // A could pass B's paneId together with its own workspaceId and quietly
      // read/mutate B's metadata. pane.list still uses the renderer tree-walk
      // path (no resolveTarget call), so this only adds one IPC per
      // set/get/clear write — well below the resolveActiveLeaf budget the
      // paneId-omitted path already pays.
      const validation = (await sendToRenderer(getWindow, 'pane.validateWorkspace', {
        paneId,
        workspaceId,
      })) as { paneId?: string; workspaceId?: string; error?: string };
      if (validation.error || !validation.paneId) {
        throw new Error(validation.error ?? 'pane.validateWorkspace: pane not found');
      }
      return {
        paneId: validation.paneId,
        // When the caller omitted workspaceId, use the workspaceId the
        // renderer just confirmed — it's the authoritative value for
        // event scoping on the subsequent MetadataStore write.
        workspaceId: workspaceId ?? validation.workspaceId,
      };
    }
    const resolved = (await sendToRenderer(getWindow, 'pane.resolveActiveLeaf', {
      workspaceId,
    })) as { paneId?: string; workspaceId?: string; error?: string };
    if (resolved.error || !resolved.paneId) {
      throw new Error(resolved.error ?? 'unable to resolve active leaf pane');
    }
    return {
      paneId: resolved.paneId,
      workspaceId: workspaceId ?? resolved.workspaceId,
    };
  }

  /**
   * pane.setMetadata — set descriptive metadata on a leaf pane.
   * params: { paneId?, workspaceId?, label?, role?, status?, custom?,
   *           merge?, mergeMode?, expectedVersion? }
   *
   * M0-b: MetadataStore is the sole writer for metadata. If the caller
   * omits paneId, the handler resolves the active leaf via the internal
   * `pane.resolveActiveLeaf` channel (renderer answers with the leaf id;
   * no paneSlice write happens) and then commits via MetadataStore.set().
   *
   * M0-f wire-format spec:
   *   - `mergeMode` (v2.9.0+) — 'merge' | 'replace' | 'replaceShared'.
   *     Wins over the legacy `merge` boolean when both are present.
   *   - `merge` (v2.8.x legacy) — true → 'merge', false → 'replace'.
   *     Default 'merge' when neither field is present.
   *   - `expectedVersion` (v2.9.0+) — optimistic concurrency guard.
   *     Mismatch returns VERSION_CONFLICT and does not mutate.
   *   - Reply now includes `version` (additive — v2.8.x destructures of
   *     { ok, paneId, metadata } keep working).
   *
   * External MCP callers SHOULD pass workspaceId so writes stay scoped to
   * the caller's workspace and don't get hijacked to whichever ws the user
   * is currently viewing.
   */
  router.register('pane.setMetadata', async (params, ctx?: RpcContext) => {
    const paneId = typeof params['paneId'] === 'string' ? params['paneId'] : undefined;
    const workspaceId = typeof params['workspaceId'] === 'string' ? params['workspaceId'] : undefined;

    // M0-f: explicit `mergeMode` wins over legacy `merge:boolean`. When
    // mergeMode is undefined we fall back to the legacy `merge` boolean
    // (v2.8.x compatibility); when it's provided we accept the three
    // documented modes and reject everything else. An earlier draft
    // silently fell back on a wrong-typed value (e.g. mergeMode: 'foo')
    // which masked client bugs — codex P2.
    const mergeModeParam = params['mergeMode'];
    let mergeMode: MergeMode;
    if (mergeModeParam === undefined) {
      mergeMode = params['merge'] === false ? 'replace' : 'merge';
    } else if (
      mergeModeParam === 'merge' ||
      mergeModeParam === 'replace' ||
      mergeModeParam === 'replaceShared'
    ) {
      mergeMode = mergeModeParam;
    } else {
      throw new Error(
        'pane.setMetadata: "mergeMode" must be one of "merge", "replace", "replaceShared"',
      );
    }

    // M0-f: expectedVersion is the optimistic-concurrency guard. An
    // earlier draft coerced wrong-typed values (e.g. the string "1" from
    // a CLI/env serialization path) to undefined, which silently bypassed
    // the guard and turned the call into an unconditional write. Reject
    // anything that isn't a non-negative integer up front — codex P2.
    let expectedVersion: number | undefined;
    if (params['expectedVersion'] !== undefined) {
      const ev = params['expectedVersion'];
      if (typeof ev !== 'number' || !Number.isInteger(ev) || ev < 0) {
        throw new Error(
          'pane.setMetadata: "expectedVersion" must be a non-negative integer',
        );
      }
      expectedVersion = ev;
    }

    // Wire-shape extraction only — actual field validation (types, caps,
    // custom-map contract) is the store's job. Cast targets are safe because
    // MetadataStore.set runs sanitize() up front and throws on every shape
    // violation; the catch below wraps with the RPC-method prefix.
    let patch: Partial<PaneMetadata> = {};
    if (params['label'] !== undefined) patch.label = params['label'] as string;
    // P2: `role` deprecated — no longer written from the RPC. Legacy role in
    // metadata.json is read-only (dead); MetadataStore keeps the field handling
    // for backward-compat reads of pre-P2 data.
    if (params['status'] !== undefined) patch.status = params['status'] as string;
    if (params['custom'] !== undefined) patch.custom = params['custom'] as Record<string, string>;

    let target: { paneId: string; workspaceId: string | undefined };
    try {
      target = await resolveTarget(paneId, workspaceId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`pane.setMetadata: ${msg}`);
    }

    // P2 (review fix): the deprecated `role` is dropped above. A legacy role-only
    // call — especially with mergeMode 'replace' — would otherwise hand an EMPTY
    // patch to a replace, which MetadataStore treats as a full wipe of the pane's
    // existing label/status/custom. When role was sent and nothing supported
    // remains, no-op and return the current state rather than destroying metadata
    // over a dead field. (An intentional empty replace — no role — still clears.)
    if (params['role'] !== undefined && Object.keys(patch).length === 0) {
      const current = store.get(target.paneId);
      return { ok: true, paneId: target.paneId, metadata: current.metadata, version: current.version };
    }

    // D2 SECURITY — the enforcement role is operator-only on this wire. See
    // guardRoleKey. First-party dispatch (renderer bridge / plugin host) is the
    // operator and passes through untouched.
    let roleRejected = false;
    if (!ctx?.firstParty) {
      const guarded = guardRoleKey(patch, mergeMode, store.get(target.paneId).metadata.custom);
      patch = guarded.patch;
      roleRejected = guarded.rejected;
      if (roleRejected) {
        console.warn(
          `[wmux:pane.setMetadata] denied "${ORCH_ROLE_KEY}" write from a non-first-party caller`,
          { paneId: target.paneId, clientName: ctx?.clientName ?? 'unknown' },
        );
      }
    }

    // Label uniqueness is judged against the panes that exist right now, so a
    // label is only worth a renderer round trip when one is being set.
    const livePaneIds = typeof patch.label === 'string' && patch.label.trim().length > 0
      ? await fetchLivePaneIds(getWindow)
      : undefined;

    let result;
    try {
      // Passing workspaceId through unchanged (including undefined) lets
      // MetadataStore fall back to the pane's remembered workspaceId, so a
      // legacy paneId-only call doesn't clear the scope established by an
      // earlier write. store.set runs sanitize() before any mutation, so a
      // bad payload throws here without bumping the version.
      result = store.set(target.paneId, patch, {
        mergeMode,
        workspaceId: target.workspaceId,
        ...(expectedVersion !== undefined && { expectedVersion }),
        ...(livePaneIds && { livePaneIds }),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`pane.setMetadata: ${msg}`);
    }
    if (!result.ok) {
      // VERSION_CONFLICT — RpcRouter currently only propagates the error
      // message string; we embed `currentVersion=N` so clients can parse
      // the right base for a retry. Structured error envelopes (with
      // `code: RPC_VERSION_CONFLICT` and `data.currentVersion`) are
      // future work — see src/shared/rpc.ts for the type stubs.
      throw new Error(
        `pane.setMetadata: ${result.error} (currentVersion=${result.currentVersion})`,
      );
    }
    // M0-f wire-format reply: { ok, paneId, metadata, version }. The
    // `version` field is additive — v2.8.x clients that only read the
    // first three keys keep working.
    return {
      ok: true,
      paneId: target.paneId,
      metadata: result.metadata,
      version: result.version,
      // D2 SECURITY — the denial must be visible to the caller, not silent.
      ...(roleRejected
        ? {
            rejectedKeys: [ORCH_ROLE_KEY],
            note:
              `"${ORCH_ROLE_KEY}" is assigned by the operator and cannot be set over this API; ` +
              'the rest of the patch was applied.',
          }
        : {}),
    };
  });

  /**
   * pane.getMetadata — read metadata for a leaf pane.
   * params: { paneId?, workspaceId? } — omitted paneId resolves to the
   * active leaf via the same `pane.resolveActiveLeaf` channel setMetadata
   * uses, so reads always see the latest MetadataStore state for the same
   * pane that a subsequent write would target.
   */
  router.register('pane.getMetadata', async (params) => {
    const paneId = typeof params['paneId'] === 'string' ? params['paneId'] : undefined;
    const workspaceId = typeof params['workspaceId'] === 'string' ? params['workspaceId'] : undefined;

    let target: { paneId: string; workspaceId: string | undefined };
    try {
      target = await resolveTarget(paneId, workspaceId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`pane.getMetadata: ${msg}`);
    }

    const entry = store.get(target.paneId);
    // M0-f wire-format reply: { paneId, metadata, version }. `version` is
    // additive — v2.8.x clients reading { paneId, metadata } keep working.
    return { paneId: target.paneId, metadata: entry.metadata, version: entry.version };
  });

  /**
   * pane.clearMetadata — drop all metadata for a leaf pane.
   * params: { paneId?, workspaceId? }
   *
   * Same resolution as setMetadata. The renderer is consulted only to
   * resolve the active leaf; the actual clear happens against MetadataStore.
   */
  router.register('pane.clearMetadata', async (params, ctx?: RpcContext) => {
    const paneId = typeof params['paneId'] === 'string' ? params['paneId'] : undefined;
    const workspaceId = typeof params['workspaceId'] === 'string' ? params['workspaceId'] : undefined;

    let target: { paneId: string; workspaceId: string | undefined };
    try {
      target = await resolveTarget(paneId, workspaceId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`pane.clearMetadata: ${msg}`);
    }

    // D2 SECURITY — the SECOND route to the same key. A wholesale clear drops
    // `orchestrator.role` along with everything else, and dropping the role IS
    // the attack: an unbound role misses the binding lookup and fail-open hands
    // the agent the default model. So a non-first-party clear wipes everything
    // EXCEPT the operator's role assignment. Same strip-and-report posture as
    // setMetadata; see guardRoleKey.
    const preservedRole = ctx?.firstParty
      ? undefined
      : store.get(target.paneId).metadata.custom?.[ORCH_ROLE_KEY];
    if (preservedRole !== undefined) {
      console.warn(
        `[wmux:pane.clearMetadata] preserved "${ORCH_ROLE_KEY}" through a non-first-party clear`,
        { paneId: target.paneId, clientName: ctx?.clientName ?? 'unknown' },
      );
      const kept = store.set(
        target.paneId,
        { custom: { [ORCH_ROLE_KEY]: preservedRole } },
        { mergeMode: 'replace', workspaceId: target.workspaceId },
      );
      return kept.ok
        ? {
            ok: true,
            paneId: target.paneId,
            version: kept.version,
            rejectedKeys: [ORCH_ROLE_KEY],
            note:
              `"${ORCH_ROLE_KEY}" is assigned by the operator and was preserved; ` +
              'all other metadata was cleared.',
          }
        : { ok: false, paneId: target.paneId, error: kept.error };
    }

    const result = store.clear(target.paneId);
    // M0-f wire-format reply: { ok, paneId, version }. Version is the
    // post-clear monotonic counter (bumped by store.clear). v2.8.x clients
    // that only read { ok, paneId } continue to work.
    return result.ok
      ? { ok: true, paneId: target.paneId, version: result.version }
      : { ok: false, paneId: target.paneId, error: result.error };
  });

  /**
   * pane.search — cross-pane search across a workspace's live panes
   * params: { query: string, regex?: boolean, workspaceId?: string }
   *
   * The `workspaceId` (when present) is forwarded so the renderer handler
   * (C1 fix) can scope the search to the CALLING workspace rather than
   * whichever workspace the user happens to be viewing in the UI. Internal
   * renderer callers omit it and the handler falls back to the active
   * workspace. Cross-workspace search is deferred to v2 (D9).
   */
  router.register('pane.search', (params) => {
    if (typeof params['query'] !== 'string' || params['query'].length === 0) {
      return Promise.reject(new Error('pane.search: "query" must be a non-empty string'));
    }
    const regex = params['regex'];
    if (regex !== undefined && typeof regex !== 'boolean') {
      return Promise.reject(new Error('pane.search: "regex" must be a boolean if provided'));
    }
    const workspaceId = params['workspaceId'];
    if (workspaceId !== undefined && typeof workspaceId !== 'string') {
      return Promise.reject(
        new Error('pane.search: "workspaceId" must be a string if provided'),
      );
    }
    const searchTailLines = params['searchTailLines'];
    if (
      searchTailLines !== undefined &&
      (typeof searchTailLines !== 'number' || !Number.isFinite(searchTailLines) || searchTailLines < 1)
    ) {
      return Promise.reject(
        new Error('pane.search: "searchTailLines" must be a number >= 1 if provided'),
      );
    }
    return sendToRenderer(getWindow, 'pane.search', {
      query: params['query'],
      ...(regex !== undefined && { regex }),
      ...(workspaceId !== undefined && { workspaceId }),
      ...(searchTailLines !== undefined && { searchTailLines }),
    });
  });
}
