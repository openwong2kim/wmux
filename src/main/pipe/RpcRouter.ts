import type {
  PluginIdentityRecord,
  RpcContext,
  RpcMethod,
  RpcRejection,
  RpcRequest,
  RpcResponse,
} from '../../shared/rpc';
import { RetryableRpcError } from './RetryableRpcError';
import { hostedBindingOf, isHostedCaller, sanitizeClientDisplayName } from '../../shared/rpc';
import { check as enforcerCheck } from '../mcp/PermissionEnforcer';
import { METHOD_CAPABILITY, isAlwaysEnforcedMethod, type RequiredCapability } from '../mcp/methodCapabilityMap';
import { isLocalExternalWireContext } from '../mcp/rpcProvenance';
import { noteCommanderTokenUse, resolveCommanderToken } from '../deck/commanderTrust';
import { COMMANDER_TEARDOWN_DENY } from '../../shared/commanderSurface';
import { FILES_SAFE_RPC, FILES_TURN_SURFACE_REFUSAL, GUEST_SAFE_RPC, GUEST_TURN_SURFACE_REFUSAL, LOOK_SAFE_RPC, LOOK_TURN_SURFACE_REFUSAL, PAGE_CHAT_RPC, PAGE_SAFE_RPC, PAGE_TURN_SURFACE_REFUSAL, botSurfaceRefusal, type BotRefusal } from '../../shared/botSurface';
import { filesTurn, guestGateProvenance, lookGate, pageTurn } from '../factory/wakeTaint';
import { noteChatRead } from '../factory/webAddresses';
import type { EnforcementMode } from '../mcp/enforcementMode';
import type { ApprovalQueue } from '../mcp/ApprovalQueue';
import {
  hostedWorkspaceBinding,
  hostedRefusalMessage,
} from './hostedWorkspaceBinding';
import type { HostedScopeAuditInput } from '../audit/shadowRejectionLog';
import { lookupWorkspaceClaim } from '../workspace/workspaceClaimTrust';
import { isIdentityRunPty } from '../automation/runIdentity';
import { WORKER_FENCE_REFUSED_RPC } from '../../shared/botWorkerGuard';
import type { BrowserWorkerAnswer, BrowserWorkerCall } from '../browser-session/botBrowserAccess';
import { redactStoredSecrets, redactStoredSecretsDeep } from '../factory/secretRedaction';

// Handlers receive a per-request context as an optional second argument.
// Existing handlers `(params) => ...` keep compiling because the extra
// argument is simply ignored at the call site.
type RpcHandler = (
  params: Record<string, unknown>,
  ctx?: RpcContext,
) => Promise<unknown>;

// Optional sink for legacy-contact bookkeeping — wired in main/index.ts
// to PluginTrustStore.upsertLegacyContact so an envelope-less wire RPC
// ends up in plugin-trust.json as a `legacy` record. RpcRouter does not
// import the trust store directly: it stays storage-agnostic, tests opt
// in by passing their own recorder, and unit tests stay isolated from the
// real ~/.wmux state.
type LegacyContactRecorder = (method: RpcMethod) => void;

/**
 * Counter for per-method legacy traffic (Phase 2.2 pre-commit 4). Lifts
 * the process-once trust-DB write to a per-(envelope-less-method)
 * counter so v3.1 can surface accurate "your old integrations are
 * calling these RPCs" data. Best-effort: failures must never affect
 * dispatch. Wired in main/index.ts to LegacyTrafficCounter; unit tests
 * stub with a vi.fn(). When unset, the router behaves as if no counter
 * is configured (no record, no log).
 */
type LegacyTrafficCounter = { record(method: RpcMethod): void };

/**
 * Async lookup that resolves a clientName to the caller's current trust
 * record (or undefined if none exists). Wired by main/index.ts to
 * PluginTrustStore.get(); tests inject a synchronous stub. RpcRouter
 * deliberately does NOT import PluginTrustStore directly — the trust
 * store has FS side effects and the router must stay unit-testable
 * without touching ~/.wmux state.
 */
type TrustLookup = (clientName: string) => Promise<PluginIdentityRecord | undefined>;

/**
 * Side-channel sink for would-be rejections during shadow mode. Wired by
 * main/index.ts to ShadowRejectionLogger.append; the router calls it for
 * every non-allow enforcer outcome regardless of whether dispatch ends up
 * delivering the handler's result.
 */
type ShadowRejectionSink = (input: {
  clientName: string | undefined;
  method: RpcMethod;
  rejection: RpcRejection;
}) => void;

/**
 * #922 PR2 — audit sink for hosted-workspace binding decisions that changed a
 * dispatch. Wired by main/index.ts to ShadowRejectionLogger.appendHostedScope;
 * unset is a no-op, so unit tests that do not care stay isolated from
 * ~/.wmux state. Best-effort like every other side channel here: a logging
 * failure must never affect dispatch.
 */
type HostedScopeSink = (input: HostedScopeAuditInput) => void;

/**
 * Agent factory — told about every bot call the role gate refused. The fact
 * log subscribes (a `bot.refused` fact per refusal); listeners are
 * best-effort and can never change a dispatch.
 */
export type BotRefusalListener = (refusal: BotRefusal) => void;

// Methods that handle plugin identity themselves — they must NOT trigger
// a parallel legacy write because their own handlers do the right thing
// (record an `unconfirmed` contact via the resolved name).
/** What a browser-only caller (a scheduled run's identity) may call: never a relay grant for a pane's script. */
function isRunBrowserMethod(method: string): boolean {
  return (method.startsWith('browser.') && method !== 'browser.cdp.grant')
    || method === 'a2a.resolve.identity'
    || method === 'mcp.identify'
    || method === 'mcp.declarePermissions';
}

const IDENTITY_OWN_METHODS: ReadonlySet<RpcMethod> = new Set<RpcMethod>([
  'mcp.identify',
  'mcp.declarePermissions',
]);

/**
 * Positive, mutually-exclusive provenance supplied by the trusted caller of
 * dispatch(). No marker is accepted from the RpcRequest envelope. `operator`
 * is the renderer bridge; `firstParty` is the in-process plugin host;
 * `externalWire` is the authenticated PipeServer boundary.
 *
 * #922 — `hostedWorkspace` rides on the `firstParty` variant alone, because the
 * plugin host is the only dispatch source that DERIVES its caller's workspace
 * instead of being told it. The other two declare it `never`: the operator may
 * act across workspaces by design, and a wire caller has no host to derive
 * anything. Supplying it elsewhere is an internal provenance failure, caught by
 * the type here and by a runtime guard in dispatch for JS/casted call sites.
 *
 * The plugin host passes the key on EVERY dispatch, `null` included. Presence
 * is what marks the caller class; the value is only the binding. Omitting the
 * key when there is no workspace would erase the one fact a scoping handler
 * needs — that this is a hosted caller — and leave it indistinguishable from a
 * caller free to name its own workspace.
 *
 * `hostedRailPage` rides beside it, on the same variant and for the same
 * reason: the host component sets it when the frame that asked is a rail page
 * (mounted only while the user has that page open), never from anything the
 * plugin sent. Always-mounted frames (sidebar panel, status bar) leave it out.
 * Only the cross-workspace `pane.focus` widening reads it.
 */
type RpcDispatchOptions = (
  | { operator: true; person?: true; firstParty?: never; externalWire?: never; hostedWorkspace?: never; hostedRailPage?: never }
  | { firstParty: true; operator?: never; person?: never; externalWire?: never; hostedWorkspace?: string | null; hostedRailPage?: true }
  | { externalWire: true; operator?: never; person?: never; firstParty?: never; hostedWorkspace?: never; hostedRailPage?: never }
) & {
  /**
   * Cancellation for handlers that WAIT (see RpcContext.signal). Supplied by
   * the transport that owns the connection — PipeServer aborts it when the
   * client's socket closes. Orthogonal to the trust lane above, hence the
   * intersection rather than a fourth variant.
   */
  signal?: AbortSignal;
  /** Internal lifetime fence, checked after asynchronous authorization reads. */
  isCurrent?: () => boolean;
  /** The pid the OS reports for the connection's peer (PipeServer, shared/peerPid.ts). */
  peerPid?: number;
  /** That peer's start time, read with its pid (PipeServer, shared/processStartTime.ts). */
  peerStartedAt?: string;
  /** The request came over the loopback TCP fallback (PipeServer, Windows). */
  viaTcp?: true;
  /** The request carried the spawned broker's stamp over that broker's own connection (PipeServer). */
  brokerStamped?: true;
};

export class RpcRouter {
  private readonly handlers = new Map<RpcMethod, RpcHandler>();
  private legacyRecorder: LegacyContactRecorder | undefined;
  private legacyTrafficCounter: LegacyTrafficCounter | undefined;
  private trustLookup: TrustLookup | undefined;
  private shadowSink: ShadowRejectionSink | undefined;
  private mcpSessionSink: { touch(id: unknown): void } | undefined;
  private hostedScopeSink: HostedScopeSink | undefined;
  private readonly botRefusalListeners = new Set<BotRefusalListener>();
  private fencedWorkerPty: ((ptyId: string) => boolean) | undefined;
  private browserWorkerCheck: ((call: BrowserWorkerCall) => BrowserWorkerAnswer | null) | undefined;
  /**
   * Phase 2.2 pre-commit 6: enforcement mode. Default is `shadow` so a
   * router that was never explicitly set up (unit tests, transitional
   * code paths) preserves pre-Phase-2.2 behavior. main/index.ts calls
   * `setEnforcementMode` after reading `~/.wmux/config.json`.
   */
  private enforcementMode: EnforcementMode = 'shadow';
  /**
   * Phase 2.2 pre-commit 6: approval queue. When set AND mode === 'enforce'
   * AND the enforcer rejects with identity-status:unconfirmed for a plugin
   * that has declared capabilities, dispatch fires a prompt and threads
   * the synchronously-available promptId into rejection.pendingApproval.
   */
  private approvalQueue: ApprovalQueue | undefined;
  // Process-once flag — the legacy bucket is a single audit entry, not a
  // per-request log. After the first envelope-less RPC reaches the wire,
  // subsequent calls don't re-touch the trust DB until the process restarts.
  // Sufficient to satisfy spec §2.2 ("recorded as legacy") without producing
  // hot-path disk writes on every legacy RPC.
  private legacyContactPersisted = false;

  register(method: RpcMethod, handler: RpcHandler): void {
    this.handlers.set(method, handler);
  }

  /**
   * The methods actually wired into THIS router (i.e. reachable over the RPC
   * wire). A subset of `ALL_RPC_METHODS`: control-pipe-only RPCs (daemon.* /
   * lanlink.*) are dispatched by the daemon control pipe, never registered here,
   * so `system.capabilities` advertises only what a caller can really invoke
   * (codex review) rather than the full static list.
   */
  getRegisteredMethods(): RpcMethod[] {
    return [...this.handlers.keys()];
  }

  // Wire the trust-store side. main/index.ts injects a recorder backed by
  // PluginTrustStore.upsertLegacyContact; tests leave it unset for isolation.
  setLegacyContactRecorder(recorder: LegacyContactRecorder | undefined): void {
    this.legacyRecorder = recorder;
    this.legacyContactPersisted = false;
  }

  /**
   * Wire the per-method legacy traffic counter (Phase 2.2 pre-commit 4).
   * Called for EVERY envelope-less RPC (not process-once like the trust-DB
   * recorder above). main/index.ts injects LegacyTrafficCounter pointed at
   * the shadow audit log; unset is a no-op for tests that don't care.
   */
  setLegacyTrafficCounter(counter: LegacyTrafficCounter | undefined): void {
    this.legacyTrafficCounter = counter;
  }

  /**
   * Phase 2.2 enforcer wiring (shadow mode). main/index.ts injects a lookup
   * backed by PluginTrustStore.get; tests inject synchronous stubs. When
   * unset, the enforcer runs with trust=undefined for every request. Before
   * #1111 that meant legacy/grandfather → allow; now an envelope-less caller
   * is REJECTED instead, while a named one falls through to the unconfirmed
   * branch. Identity bootstrap aside, only these lanes allow without a
   * record: the renderer `operator` bridge, a token-validated commander, and
   * the curated name lanes on the external wire (first-party MCP hosts,
   * `wmux-cli`, `wmux-hook-bridge`, `wmux-statusline`).
   */
  setTrustLookup(lookup: TrustLookup | undefined): void {
    this.trustLookup = lookup;
  }

  /**
   * Phase 2.2 shadow-mode sink. main/index.ts injects ShadowRejectionLogger;
   * tests pass a vi.fn() to assert calls. When unset, would-be rejections
   * are not recorded — useful for unit tests that don't care about the side
   * channel.
   */
  setShadowRejectionSink(sink: ShadowRejectionSink | undefined): void {
    this.shadowSink = sink;
  }

  /**
   * Live bundle-session count for `wmux doctor`. main/index.ts injects the
   * same tracker the `mcp.sessions.summary` RPC reads; tests pass their own.
   * Unset, nothing is counted.
   */
  setMcpSessionSink(sink: { touch(id: unknown): void } | undefined): void {
    this.mcpSessionSink = sink;
  }

  /**
   * #922 PR2 hosted-binding audit sink. main/index.ts injects
   * ShadowRejectionLogger; tests pass a vi.fn() to assert calls.
   */
  setHostedScopeSink(sink: HostedScopeSink | undefined): void {
    this.hostedScopeSink = sink;
  }

  /**
   * Whether a pane runs a fenced bot worker (botWorkerMergeGuard.ts). Wired by
   * main/index.ts; unset, no call is refused for it.
   */
  setFencedWorkerPty(check: ((ptyId: string) => boolean) | undefined): void {
    this.fencedWorkerPty = check;
  }

  /**
   * What a bot worker's `browser.*` call gets (browser-session/
   * botBrowserAccess.ts browserWorkerAnswer). Wired by main/index.ts; unset,
   * no call is refused for it.
   */
  setBrowserWorkerCheck(check: ((call: BrowserWorkerCall) => BrowserWorkerAnswer | null) | undefined): void {
    this.browserWorkerCheck = check;
  }

  /**
   * Subscribe to bot role-gate refusals (see BotRefusalListener). Returns the
   * unsubscribe function.
   */
  onBotRefused(listener: BotRefusalListener): () => void {
    this.botRefusalListeners.add(listener);
    return () => {
      this.botRefusalListeners.delete(listener);
    };
  }

  private notifyBotRefused(refusal: BotRefusal): void {
    for (const listener of this.botRefusalListeners) {
      try {
        listener(refusal);
      } catch {
        /* a refusal listener must never affect dispatch */
      }
    }
  }

  /**
   * Phase 2.2 pre-commit 6: switch between shadow (log + proceed) and
   * enforce (log + return rejection). The mode is read from
   * `~/.wmux/config.json` at main/index.ts boot time.
   */
  setEnforcementMode(mode: EnforcementMode): void {
    this.enforcementMode = mode;
  }

  /**
   * Phase 2.2 pre-commit 6: inject the approval queue. main/index.ts wires
   * this with a renderer-IPC opener. When the enforcer rejects an
   * unconfirmed plugin that has declared a capability set, the dispatcher
   * fires `requestApproval` to surface the prompt and threads the
   * synchronously-available promptId into the rejection.
   */
  setApprovalQueue(queue: ApprovalQueue | undefined): void {
    this.approvalQueue = queue;
  }

  /**
   * @param opts Positive dispatch provenance, supplied only by trusted call
   * sites. The renderer bridge sets `operator`, the plugin host sets
   * `firstParty`, and PipeServer sets `externalWire` after authentication and
   * rate limiting. These markers are function arguments, never fields read
   * from the verbatim-forwarded wire request, and are threaded onto RpcContext.
   */
  async dispatch(request: RpcRequest, opts?: RpcDispatchOptions): Promise<RpcResponse> {
    if (!request || typeof request.id !== 'string' || typeof request.method !== 'string') {
      return { id: (request as RpcRequest)?.id || '', ok: false, error: 'Invalid RPC request: missing id or method' };
    }
    if (request.params !== undefined && (typeof request.params !== 'object' || request.params === null)) {
      return { id: request.id, ok: false, error: 'Invalid RPC request: params must be an object' };
    }

    // The type makes this unrepresentable for TypeScript callers; retain the
    // runtime guard for JavaScript and casted call sites. A conflict is an
    // internal provenance failure, so it hard-rejects before handler lookup,
    // trust lookup, or enforcement regardless of shadow/enforce mode.
    const operator = opts?.operator === true;
    const inProcessFirstParty = opts?.firstParty === true;
    const externalWire = opts?.externalWire === true;
    const positiveProvenanceCount =
      Number(operator) + Number(inProcessFirstParty) + Number(externalWire);
    if (positiveProvenanceCount > 1) {
      return {
        id: request.id,
        ok: false,
        error: 'Invalid RPC dispatch provenance',
      };
    }
    const firstParty = operator || inProcessFirstParty;
    // Live bundle-session count for `wmux doctor`. Only PipeServer dispatches
    // on the external wire, and only after the request passed auth.
    if (externalWire) this.mcpSessionSink?.touch(request.mcpSession);

    // Host-derived workspace (#922). Accepted ONLY from the in-process plugin
    // host lane. A non-firstParty caller that supplies it is the same class of
    // internal provenance failure as a conflicting trust marker, so it fails
    // the same way — loudly, before any handler runs — rather than being
    // dropped into a context that then looks merely unscoped.
    const hostedDispatch = opts !== undefined && 'hostedWorkspace' in opts;
    const railPageMarked = opts !== undefined && 'hostedRailPage' in opts && opts.hostedRailPage !== undefined;
    if ((hostedDispatch && !inProcessFirstParty) || (railPageMarked && !hostedDispatch)) {
      return {
        id: request.id,
        ok: false,
        error: 'Invalid RPC dispatch provenance',
      };
    }
    // A blank or whitespace-only binding normalises to `null`, NOT to absent:
    // the caller is still the plugin host, it just has no workspace to bind to.
    // Collapsing the two would hand an unbound hosted call to a lane that lets
    // it name its own workspace, which is the hole this exists to close.
    const hostedTrimmed = typeof opts?.hostedWorkspace === 'string'
      ? opts.hostedWorkspace.trim()
      : '';
    const hostedWorkspace: string | null | undefined = hostedDispatch
      ? (hostedTrimmed.length > 0 ? hostedTrimmed : null)
      : undefined;

    const handler = this.handlers.get(request.method);

    if (!handler) {
      return {
        id: request.id,
        ok: false,
        error: `Unknown method: ${request.method}`,
      };
    }

    // Lift the optional identity envelope into the per-request context so
    // handlers don't reach back into PipeServer internals.
    const ctx: RpcContext = {
      // Threaded verbatim; absent for the in-process surfaces, which have no
      // socket that can go away underneath a waiting handler.
      ...(opts?.signal ? { signal: opts.signal } : {}),
      // This router serves only the machine-local named pipe + loopback TCP, so
      // every request it dispatches is local by construction. The LanLink LAN
      // listener is a SEPARATE router that sets origin:'remote' (future PR), and
      // origin is REQUIRED on RpcContext so that listener can't forget to.
      origin: 'local',
      // Human operator surface — the renderer bridge is the sole production
      // writer. Kept distinct from the approved iframe plugin host.
      ...(operator && { operator: true as const }),
      ...(operator && opts?.person === true && { person: true as const }),
      // Trusted in-process surface (renderer operator / plugin host), derived
      // from their distinct options and mutually exclusive with external wire.
      firstParty,
      // Positive local-wire provenance. Never inferred from request JSON,
      // origin, or the absence of firstParty; only PipeServer supplies it.
      externalWire: externalWire ? true : undefined,
      // The workspace the plugin host derived for this caller (#922). `null`
      // means "hosted, but nothing to bind to"; the key is absent for every
      // other dispatch source, and never readable from the envelope.
      ...(hostedWorkspace !== undefined && { hostedWorkspace }),
      // The connection's peer as the OS reports it, from PipeServer only.
      ...(opts?.peerPid !== undefined && { peerPid: opts.peerPid }),
      ...(opts?.peerStartedAt !== undefined && { peerStartedAt: opts.peerStartedAt }),
      ...(opts?.viaTcp && { viaTcp: true as const }),
      ...(opts?.brokerStamped && { brokerStamped: true as const }),
      clientName:
        typeof request.clientName === 'string' && request.clientName.trim().length > 0
          ? request.clientName.trim()
          : undefined,
      clientVersion:
        typeof request.clientVersion === 'string' && request.clientVersion.trim().length > 0
          ? request.clientVersion.trim()
          : undefined,
    };

    // ── BYOB P4: commander role gate ─────────────────────────────────────
    // Runs UNCONDITIONALLY before trust lookup / permission enforcement
    // (including shadow mode) — this is the Layer-2 backstop and must never
    // ride the shadow semantics. The role claim is the PRESENCE of the
    // envelope field: an invalid/stale token rejects the whole request
    // instead of demoting to an ordinary external caller (a demotion would
    // reopen teardown tools and let a disposed brain's child claim a fresh
    // MCP workspace — eng review P1). A validated token pins the commander's
    // one workspace onto ctx and refuses teardown-effect methods outright.
    if ('commanderToken' in request && request.commanderToken !== undefined) {
      const binding = resolveCommanderToken(request.commanderToken);
      if (!binding) {
        return {
          id: request.id,
          ok: false,
          error: 'commander token invalid or revoked — brain requests fail closed',
        };
      }
      const boundWorkspace = binding.workspaceId;
      ctx.commanderWorkspace = boundWorkspace;
      noteCommanderTokenUse(request.commanderToken as string);
      // Agent factory bot gate (deny by default). A bot token reaches exactly
      // the methods on the shared bot surface (shared/botSurface.ts); everything
      // else is refused here, before trust lookup and permission enforcement,
      // in shadow and enforce mode alike.
      if (binding.bot) {
        ctx.bot = binding.bot;
        if (binding.surface) ctx.botSurface = binding.surface;
        const botRefusal = botSurfaceRefusal(binding.bot.role, request.method, binding.surface);
        if (botRefusal) {
          this.notifyBotRefused({ at: Date.now(), bot: { ...binding.bot }, method: request.method, reason: botRefusal });
          return {
            id: request.id,
            ok: false,
            error: botRefusal === 'teardown'
              ? `method ${request.method} is denied for bots (teardown gate)`
              : `method ${request.method} is not on the bot surface`,
          };
        }
        // Deny by default in a wake not known clean: only GUEST_SAFE_RPC
        // passes, before each method's own checks.
        if (!GUEST_SAFE_RPC.has(request.method) && guestGateProvenance(binding.bot.botId) !== false) {
          this.notifyBotRefused({ at: Date.now(), bot: { ...binding.bot }, method: request.method, reason: 'guest' });
          return {
            id: request.id,
            ok: false,
            error: `method ${request.method}: ${GUEST_TURN_SURFACE_REFUSAL}`,
          };
        }
        // A look around only reads: only LOOK_SAFE_RPC passes.
        if (!LOOK_SAFE_RPC.has(request.method) && lookGate(binding.bot.botId)) {
          this.notifyBotRefused({ at: Date.now(), bot: { ...binding.bot }, method: request.method, reason: 'look' });
          return {
            id: request.id,
            ok: false,
            error: `method ${request.method}: ${LOOK_TURN_SURFACE_REFUSAL}`,
          };
        }
        // One started by new files: only FILES_SAFE_RPC passes.
        if (!FILES_SAFE_RPC.has(request.method) && filesTurn(binding.bot.botId)) {
          this.notifyBotRefused({ at: Date.now(), bot: { ...binding.bot }, method: request.method, reason: 'files' });
          return {
            id: request.id,
            ok: false,
            error: `method ${request.method}: ${FILES_TURN_SURFACE_REFUSAL}`,
          };
        }
        // One that a changed page started, or that comes from such a run.
        if (!PAGE_SAFE_RPC.has(request.method) && pageTurn(binding.bot.botId)) {
          this.notifyBotRefused({ at: Date.now(), bot: { ...binding.bot }, method: request.method, reason: 'page' });
          return {
            id: request.id,
            ok: false,
            error: `method ${request.method}: ${PAGE_TURN_SURFACE_REFUSAL}`,
          };
        }
        if (PAGE_CHAT_RPC.has(request.method) && pageTurn(binding.bot.botId)) noteChatRead(binding.bot.botId);
      }
      if (COMMANDER_TEARDOWN_DENY.has(request.method)) {
        return {
          id: request.id,
          ok: false,
          error: `method ${request.method} is denied for orchestrator brains (teardown gate)`,
        };
      }
    }

    // ── #922 PR2: hosted workspace binding ───────────────────────────────
    //
    // Runs before enforcement so the permission gate and the handler see the
    // SAME params — a path glob checked against a workspaceId the handler
    // never receives would be checking a value that does not exist.
    //
    // Every branch is keyed on `isHostedCaller`, so a wire caller (declared /
    // legacy) and the renderer operator take the `untouched` path and behave
    // byte-identically to before, in both enforcement modes. See
    // `hostedWorkspaceBinding.ts` for why the mode is not consulted here.
    let effectiveParams: Record<string, unknown> = request.params ?? {};
    const hostedBinding = hostedWorkspaceBinding(request.method, effectiveParams, ctx);
    if (hostedBinding.kind === 'refused') {
      if (this.hostedScopeSink) {
        try {
          this.hostedScopeSink({
            clientName: ctx.clientName,
            method: request.method,
            outcome: 'refused',
            reason: hostedBinding.reason,
            ...(hostedBinding.requestedWorkspaceId && {
              requestedWorkspaceId: hostedBinding.requestedWorkspaceId,
            }),
            ...(hostedBinding.hostedWorkspaceId && {
              hostedWorkspaceId: hostedBinding.hostedWorkspaceId,
            }),
          });
        } catch {
          /* hosted-scope audit logging must never affect dispatch */
        }
      }
      return {
        id: request.id,
        ok: false,
        error: hostedRefusalMessage(request.method, hostedBinding.reason),
      };
    }
    if (hostedBinding.kind === 'bound') {
      effectiveParams = hostedBinding.params;
      if (hostedBinding.substitutedFrom && this.hostedScopeSink) {
        try {
          this.hostedScopeSink({
            clientName: ctx.clientName,
            method: request.method,
            outcome: 'substituted',
            requestedWorkspaceId: hostedBinding.substitutedFrom,
            hostedWorkspaceId: hostedBinding.hostedWorkspaceId,
          });
        } catch {
          /* hosted-scope audit logging must never affect dispatch */
        }
      }
    }

    // ── #922 PR-B: resolve the workspace claim ───────────────────────────
    //
    // The token is an envelope field, but the ANSWER is not: it is looked up in
    // the registry main wrote at claim time (`workspaceClaimTrust.ts`), so a
    // caller cannot invent one that resolves.
    //
    // The router only TRANSLATES the lookup onto the context; it does not
    // decide. A stale claim is carried through as `stale` rather than being
    // rejected here, unlike `commanderToken` above, for one concrete reason:
    // rejecting every method would strand the caller. Its claim goes stale
    // exactly when its workspace closes, and recovering means calling
    // `mcp.claimWorkspace` again — which a blanket rejection would also refuse,
    // leaving the MCP server unable to recover until it restarts. Handlers that
    // scope on the claim refuse it themselves (see `RpcContext.workspaceClaim`);
    // everything else keeps working, which is what lets the caller re-claim.
    if ('workspaceToken' in request && request.workspaceToken !== undefined) {
      const claim = lookupWorkspaceClaim(request.workspaceToken);
      // Past this gate the caller PRESENTED something, so `unclaimed` would be a
      // contradiction — and acting on it would be the demotion this lane exists
      // to prevent: nothing stamped, and the caller falls through to a lane that
      // accepts the workspace it names. The registry answers `unclaimed` only
      // for an absent field, but that is its rule to keep, not this call site's
      // to assume: `null` used to answer `unclaimed` and reached exactly here.
      // So anything that is not a live binding is treated as stale.
      ctx.workspaceClaim =
        claim.kind === 'bound'
          ? {
            kind: 'bound',
            workspaceId: claim.workspaceId,
            ...(claim.ptyId && { ptyId: claim.ptyId }),
            ...(claim.browserOnly && { browserOnly: true as const }),
          }
          : { kind: 'stale' };
    }

    // The calling MCP server's own terminal, for per-pane Chrome profiles.
    // Advisory attribution (see `RpcRequest.callerPtyId`): copied, never
    // verified here — browser handlers only use it to narrow an already scoped
    // workspace onto one of its panes, and ignore a PTY outside that workspace.
    if (typeof request.callerPtyId === 'string') {
      const callerPtyId = request.callerPtyId.trim();
      if (callerPtyId.length > 0 && callerPtyId.length <= 128) ctx.callerPtyId = callerPtyId;
    }

    // A scheduled run acting as a protected pane's browser gets the browser
    // and nothing else of wmux: its walked claim is browser-only, and a call
    // stamped from one of those runs' PTYs is held to the same rule even
    // without the claim. Runs without a browser identity are not affected.
    if (
      !firstParty
      && ((ctx.workspaceClaim?.kind === 'bound' && ctx.workspaceClaim.browserOnly === true)
        || isIdentityRunPty(ctx.callerPtyId))
      && !isRunBrowserMethod(request.method)
    ) {
      return {
        id: request.id,
        ok: false,
        error: `${request.method}: a scheduled run with a browser identity may use the browser tools only`,
      };
    }

    // A fenced bot worker's pane does not get the pipe methods behind the
    // wmux tools its fence refuses (shared/botWorkerGuard.ts), and handlers
    // see it on the context (`fencedWorker`). Every pane the call names
    // counts: its walked claim, its envelope and its sender. A check that
    // throws counts as fenced.
    const sender = effectiveParams.senderPtyId;
    const namedPtys = [
      ctx.workspaceClaim?.kind === 'bound' ? ctx.workspaceClaim.ptyId : undefined,
      ctx.callerPtyId,
      typeof sender === 'string' ? sender.trim() : undefined,
    ].filter((p): p is string => typeof p === 'string' && p.length > 0);
    const fencedWorkerPty = this.fencedWorkerPty;
    if (!firstParty && fencedWorkerPty) {
      let fenced = false;
      try {
        fenced = namedPtys.some((p) => fencedWorkerPty(p));
      } catch {
        fenced = true;
      }
      if (fenced) {
        if (WORKER_FENCE_REFUSED_RPC.has(request.method)) {
          return { id: request.id, ok: false, error: `${request.method}: not available inside the worker fence` };
        }
        ctx.fencedWorker = true;
      }
    }

    // A bot's worker gets the browser only as main decides it, per call
    // (browser-session/botBrowserAccess.ts). Every other pane goes on.
    if (!firstParty && ctx.operator !== true && this.browserWorkerCheck && request.method.startsWith('browser.')) {
      const answer = this.browserWorkerCheck({
        method: request.method,
        ptys: namedPtys,
        claim: ctx.workspaceClaim,
        marked: request.browserWorker === true,
      });
      if (answer && 'refuse' in answer) return { id: request.id, ok: false, error: answer.refuse };
      if (answer) ctx.browserWorker = answer.grant;
    }

    // Spec §2.2: external-wire requests without `clientName` are recorded as
    // `legacy`. In-process dispatch is excluded by provenance, not by what it
    // sends: the renderer bridge (`operator`) sends no clientName by design,
    // and the iframe plugin host (`firstParty`) stamps its manifest name, but
    // neither is wire traffic. Counting the renderer here drowned the wire
    // signal in its polling (events.poll alone accounted for ~445k dogfood
    // entries) — and this counter is the evidence base for the #1111 close
    // decision, which must see only envelope-less WIRE callers. The renderer
    // bridge was never the grandfather's audience (#1139 exempts it at the
    // enforcement point for the same reason). Two side-channels fire here:
    //
    //   1. Process-once trust-DB write (`legacyRecorder`) — one row per
    //      process in `~/.wmux/plugin-trust.json`. Enough to signal "this
    //      process saw legacy wire traffic" without disk-pounding on every
    //      RPC.
    //
    //   2. Per-method counter (`legacyTrafficCounter`, Phase 2.2 pre-commit
    //      4) — every call ticks a counter; threshold milestones flush a
    //      summary entry to the shadow audit log so v3.1 can surface
    //      accurate per-method legacy traffic data.
    //
    // Both are gated on `!IDENTITY_OWN_METHODS` so the identity bootstrap
    // handlers (which own their own recording) don't double-count. Both
    // are fire-and-forget and wrapped in try/catch — they MUST NOT
    // affect dispatch latency or response.
    if (
      isLocalExternalWireContext(ctx) &&
      !ctx.clientName &&
      !IDENTITY_OWN_METHODS.has(request.method)
    ) {
      if (!this.legacyContactPersisted && this.legacyRecorder) {
        this.legacyContactPersisted = true;
        try {
          this.legacyRecorder(request.method);
        } catch {
          /* swallow — trust-store writes are best-effort */
        }
      }
      if (this.legacyTrafficCounter) {
        try {
          this.legacyTrafficCounter.record(request.method);
        } catch {
          /* swallow — counter is best-effort telemetry */
        }
      }
    }

    // Phase 2.2 enforcement (shadow mode in this commit).
    //
    // Trust lookup is awaited only when a clientName is present — the
    // enforcer's first-line branches (identity bootstrap; the closed
    // no-clientName lane and its in-process/commander exemptions, #1111)
    // decide without a record, so we save a microtask hop on every
    // envelope-less / pre-handshake RPC.
    //
    // Behaviour in this commit (pre-commit 3, shadow only): we call the
    // enforcer, record any non-allow outcome to the shadow sink, and THEN
    // proceed to invoke the handler regardless. This populates the shadow
    // log with would-be rejections during the v3.0 dogfood window. The
    // enforce-mode flip (pre-commit 6) will gate handler invocation on
    // the outcome and convert rejections into RpcResponse failures.
    let trust: PluginIdentityRecord | undefined;
    let trustLookupFailed = false;
    if (ctx.clientName && this.trustLookup) {
      try {
        trust = await this.trustLookup(ctx.clientName);
      } catch {
        // Trust DB read error (corrupt file / I/O). This is NOT the same as a
        // clean "no record" miss: flag it so the enforcer can distinguish them.
        // For a normal plugin the outcome is identical (unconfirmed → reject in
        // enforce mode), but for the first-party bypass it matters — an operator
        // `denied` row that simply couldn't be read must not be silently
        // bypassed. The enforcer declines the first-party bypass on this unknown
        // state and falls through to the fail-closed ladder.
        trust = undefined;
        trustLookupFailed = true;
      }
    }
    if (opts?.isCurrent && !opts.isCurrent()) {
      return { id: request.id, ok: false, error: 'Caller session changed; retry from the current session' };
    }
    let outcome = enforcerCheck({
      method: request.method,
      params: effectiveParams,
      ctx,
      trust,
      trustLookupFailed,
    });
    if (outcome.kind === 'allow' && request.method === 'agent.state' && effectiveParams.includeActivity === true) {
      if (!trust?.declaredCapabilities?.includes('terminal.read')) {
        return { id: request.id, ok: false, error: 'Activity requires unrestricted terminal.read permission' };
      }
      outcome = enforcerCheck({ method: 'fleet.triage', params: effectiveParams, ctx, trust, trustLookupFailed });
    }
    // A bound UI plugin approved for agent.state.read.all may focus a pane in
    // any local workspace (pane.rpc.ts). Decided here, from the trust record
    // this dispatch just read, by the same check agent.state.all itself gets.
    // Only from its rail page, which the user has open: a sidebar or status-bar
    // frame is always mounted and could take the screen with no gesture.
    if (outcome.kind === 'allow' && request.method === 'pane.focus' && isHostedCaller(ctx) && hostedBindingOf(ctx)
      && opts?.hostedRailPage === true
      && enforcerCheck({ method: 'agent.state.all', params: {}, ctx, trust, trustLookupFailed }).kind === 'allow') {
      ctx.hostedAllWorkspaces = true;
    }
    if (outcome.kind !== 'allow' && this.shadowSink) {
      try {
        this.shadowSink({
          clientName: ctx.clientName,
          method: request.method,
          rejection: outcome.rejection,
        });
      } catch {
        /* shadow logging must never affect dispatch */
      }
    }

    // Pre-commit 6: enforce-mode short-circuit. When mode is 'enforce',
    // a non-allow outcome turns into an RPC failure response — the handler
    // is NOT invoked. In 'shadow' mode (dogfood default), we still call
    // the handler after logging, preserving pre-2.2 behavior — except for the
    // always-enforced risk classes (desktop computer use), which, like the
    // commander gate above, must never ride the shadow semantics.
    if (
      outcome.kind !== 'allow' &&
      (this.enforcementMode === 'enforce' || isAlwaysEnforcedMethod(request.method))
    ) {
      let rejection: RpcRejection = outcome.rejection;
      // For unconfirmed identity with a non-empty declaration, surface an
      // approval prompt and thread the synchronously-minted promptId into
      // the rejection so the client can correlate its retry. The resolution
      // promise is NOT awaited — clients poll/retry on their own cadence
      // (OAuth `authorization_pending` precedent, plan D4).
      if (
        rejection.reason === 'identity-status' &&
        rejection.status === 'unconfirmed' &&
        trust?.declaredCapabilities &&
        trust.declaredCapabilities.length > 0 &&
        this.approvalQueue
      ) {
        try {
          const handle = this.approvalQueue.requestApproval({
            clientName: ctx.clientName ?? trust.name,
            declaredCapabilities: trust.declaredCapabilities,
            rationale: trust.rationale,
          });
          rejection = {
            ...rejection,
            pendingApproval: { promptId: handle.promptId },
          };
          // Intentionally not awaiting handle.resolution — dispatch returns
          // immediately and the user's eventual decision is consumed by
          // the next RPC the plugin makes.
          handle.resolution.catch(() => {
            /* swallow cancellations; downstream IPC error handlers cover the rest */
          });
        } catch {
          /* approval queue failure must not block dispatch */
        }
      }
      const errorMessage = renderRejectionMessage(rejection, ctx.clientName);
      return {
        id: request.id,
        ok: false,
        error: errorMessage,
        rejection,
      };
    }

    try {
      const result = await handler(effectiveParams, ctx);
      // A plugin read must not return data after its trust changed mid-flight.
      if (request.method === 'agent.state' || request.method === 'agent.state.all') {
        const current = ctx.clientName && this.trustLookup ? await this.trustLookup(ctx.clientName) : undefined;
        if (effectiveParams.includeActivity === true && !current?.declaredCapabilities?.includes('terminal.read')) {
          return { id: request.id, ok: false, error: 'Activity permission changed' };
        }
        const methods: RpcMethod[] = effectiveParams.includeActivity === true ? [request.method, 'fleet.triage'] : [request.method];
        for (const method of methods) {
          const check = enforcerCheck({ method, params: effectiveParams, ctx, trust: current });
          if (check.kind !== 'allow') return { id: request.id, ok: false, error: 'Agent state permission changed' };
        }
      }

      return {
        id: request.id,
        ok: true,
        // A bot never reads a stored bot secret back (a worker pane's screen
        // among them): factory/secretRedaction.ts. A screen read is a window
        // of the terminal, so a value cut at its edge is masked too.
        result: ctx.bot ? redactStoredSecretsDeep(result, { edges: readsScreen(request.method) }) : result,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        id: request.id,
        ok: false,
        error: ctx.bot ? redactStoredSecrets(message) : message,
        ...(err instanceof RetryableRpcError ? { retryable: true } : {}),
      };
    }
  }
}

/** Whether a method's result is text read off a terminal screen. */
function readsScreen(method: string): boolean {
  return (METHOD_CAPABILITY as Record<string, RequiredCapability | undefined>)[method]?.riskClass === 'terminal-content';
}

/**
 * Human-readable error message for an RpcRejection. Composed inline at
 * dispatch time so external clients reading only `error` (without the
 * structured `rejection`) still see something useful. The structured
 * variant has the full per-path detail.
 *
 * `observedClientName` is the name the caller actually reported (RpcContext).
 * Identity rejections echo it back (issue #636): the agent behind an MCP client
 * does not otherwise see what its client library put in `clientInfo.name`, and
 * without it the only way to learn the name is to read
 * `~/.wmux/plugin-trust.json` by hand — which is what led a real agent to guess
 * its own name wrong. It is echoed as-is and clipped; it is untrusted,
 * self-asserted input (§2.3).
 */
function renderRejectionMessage(
  r: RpcRejection,
  observedClientName?: string,
): string {
  // Clip and strip control characters — this string is self-asserted by the
  // caller and lands in logs and terminal-rendered agent output.
  const observed =
    typeof observedClientName === 'string' && observedClientName.length > 0
      ? ` (observed clientName: "${sanitizeClientDisplayName(observedClientName)}")`
      : ' (no clientName reported)';
  switch (r.reason) {
    case 'capability-not-declared':
      return `${r.method}: capability "${r.capability}" was not declared by this plugin`;
    case 'path-not-allowed':
      return `${r.method}: path "${r.path}" not allowed by declared ${r.capability} globs [${r.declared.join(', ')}]`;
    case 'paths-partially-allowed':
      return `${r.method}: ${r.rejected.length} of ${r.allowed.length + r.rejected.length} paths not covered by declared ${r.capability} globs`;
    case 'identity-status':
      if (r.status === 'denied') {
        return `${r.method}: plugin is denied${observed}; edit ~/.wmux/plugin-trust.json to restore`;
      }
      if (r.status === 'legacy') {
        // Two distinct callers land here and the remedy differs. No observed
        // clientName = the closed envelope-less lane; an observed one = a
        // trust row still carrying the grandfathered `legacy` status.
        if (!observedClientName) {
          return `${r.method}: requests without a clientName are not accepted — the legacy grandfather lane is closed (wmux#1111, announced for 2026-09-30). Send a clientName in the request envelope and call mcp.identify + mcp.declarePermissions — see docs/api/mcp-plugin-spec.md`;
        }
        return `${r.method}: this caller's trust row is still \`legacy\`${observed} and the legacy grandfather lane is closed (wmux#1111); call mcp.identify + mcp.declarePermissions to move it to unconfirmed and get an approval prompt`;
      }
      if (r.pendingApproval) {
        return `${r.method}: awaiting user approval (promptId=${r.pendingApproval.promptId})`;
      }
      return `${r.method}: plugin is unconfirmed${observed}; call mcp.identify + mcp.declarePermissions first, or run 'wmux mcp clients' to see how wmux identified this caller`;
  }
}
