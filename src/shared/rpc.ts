import type { WslTarget } from './wslTarget';
// === JSON-RPC Protocol Types ===

import type { ResumeBinding } from './agentResume';
import type { BotBinding, BotSurfaceNarrowing } from './bot';
import type { BrowserWorkerGrant } from './botBrowser';

export interface RpcRequest {
  id: string;
  method: RpcMethod;
  params: Record<string, unknown>;
  token?: string;
  /**
   * v2.10.0+ — declared plugin identity. Carries the MCP `clientInfo.name`
   * (and version) from the MCP server stdio handshake so handlers can attribute
   * each call to a plugin. Optional and additive — pre-v2.10 callers still
   * authenticate by token alone and are treated as `legacy` identities.
   *
   * Substrate stance: this is a declared identity, not a verified one. There is
   * no root-of-trust; any caller can self-name. Permission enforcement (planned
   * in a follow-up PR) treats unknown names as `legacy` and applies user-issued
   * trust state from `~/.wmux/plugin-trust.json` to known names. See
   * `docs/api/mcp-plugin-spec.md` for the threat model.
   */
  clientName?: string;
  clientVersion?: string;
  /**
   * BYOB P4 — commander-brain role claim. Set by the bundled MCP server when
   * it runs in `--commander` mode (per-spawn token minted by the brain
   * adapter, commanderTrust.ts). PRESENCE of this field is the role claim:
   * the router validates it BEFORE trust/permission processing and rejects
   * the whole request on an invalid/stale token — a claimed-but-invalid
   * commander is never demoted to an ordinary external caller (that
   * demotion would reopen exactly the surface the role gate exists to
   * close). A validated token puts `commanderWorkspace` on RpcContext.
   */
  commanderToken?: string;
  /**
   * #922 PR-A — workspace claim token. Minted by main in the
   * `mcp.claimWorkspace` response and bound there to the workspace that call
   * created for this caller (`workspaceClaimTrust.ts`); the MCP server holds
   * it for the life of its claim and stamps it on every later envelope.
   *
   * Unlike `clientName` this is not self-asserted — a caller cannot invent one
   * that resolves, because main issued it. Unlike `commanderToken` it grants
   * no role: it only says WHICH workspace the holder claimed.
   *
   * PR-A carries it and nothing more. NO handler reads it for an
   * authorisation decision yet, so a caller that omits or ignores it behaves
   * exactly as before. PR-B adds the lane that consults it, where a presented
   * token that does not resolve must REFUSE the request rather than demote the
   * caller (the same rule `commanderToken` documents above, and the reason
   * `lookupWorkspaceClaim` returns three states instead of a nullable).
   */
  workspaceToken?: string;
  /**
   * The PTY the calling MCP server runs in — its pane's terminal — stamped by
   * the bundled client on every envelope (wmux-client `setCallerPtyId`), never
   * taken from tool arguments. Main maps it to a pane to pick that pane's
   * Chrome profile (`ChromeProfileStore.paneBindings`).
   *
   * ADVISORY attribution under the #113 same-user ceiling, exactly like
   * a2a's `senderPtyId`: a same-user process can name a sibling pane's PTY.
   * It only ever narrows a caller already scoped to a workspace onto one of
   * that workspace's panes; a PTY outside the scoped workspace is ignored.
   */
  callerPtyId?: string;
  /** The caller is the MCP server of a bot's browser worker (it was launched
   *  so). It only narrows: main refuses a `browser.*` call that says so
   *  unless it finds the browser task itself (browserWorkerAnswer). */
  browserWorker?: true;
  /**
   * A single-child MCP server's per-process id (32 hex characters), stamped on
   * every envelope it sends; broker-hosted calls carry none. Main counts the
   * distinct ids it saw recently for `wmux doctor`. Measurement only: no
   * handler reads it for routing or permission.
   */
  mcpSession?: string;
  /**
   * The MCP broker's per-spawn stamp, sent by the broker main started on an
   * `a2a.resolve.identity` call for a session it verified. PipeServer reads and
   * removes it before dispatch: it never reaches a handler, a response or a log.
   */
  brokerStamp?: string;
}

/**
 * Stable `clientName` reported by the bundled wmux CLI (`wmux <command>`,
 * src/cli) so the permission enforcer can grant it a curated allowlist
 * (src/main/mcp/internalCli.ts) instead of the envelope-less legacy grandfather.
 * Defined in shared so the CLI (its own build) and the main-process enforcer
 * agree on the exact string without a cross-build import. See the trust-root
 * grandfather-deprecation plan (Stage 2).
 */
export const WMUX_CLI_CLIENT_NAME = 'wmux-cli';

/**
 * Stable `clientName` reported by the agent lifecycle hook bridges under
 * `integrations/<agent>/bin/` so the permission enforcer can grant them a
 * curated one-method allowlist (src/main/mcp/hookBridge.ts) instead of the
 * envelope-less legacy grandfather that #1111 closes.
 *
 * These bridges send `hooks.signal` and nothing else. `hooks.signal` is
 * `wmux.internal`, which `permissionGrammar` forbids from ever appearing in a
 * declaration, so the declare/approve flow can never grant it — a
 * source-qualified, name-recognised lane is the only path, exactly as for the
 * bundled MCP server (firstParty.ts) and the CLI (internalCli.ts).
 *
 * Defined in shared for the same reason as WMUX_CLI_CLIENT_NAME: the bridges
 * are standalone .mjs scripts, not part of the main build, and must agree on
 * the exact string without a cross-build import.
 */
export const WMUX_HOOK_BRIDGE_CLIENT_NAME = 'wmux-hook-bridge';

/**
 * Stable `clientName` reported by the Claude Code statusline script
 * (`integrations/claude/bin/wmux-statusline.mjs`) when it pushes live rate
 * limits over the main pipe, so the permission enforcer can grant it a
 * curated one-method allowlist (src/main/mcp/statuslinePush.ts) instead of
 * the envelope-less legacy grandfather that #1111 closes.
 *
 * The script sends `usage.rateLimits` and nothing else on the main pipe. Like
 * `hooks.signal` it is `wmux.internal`, so no declaration can ever grant it.
 * Its own name rather than WMUX_HOOK_BRIDGE_CLIENT_NAME so neither caller
 * widens what the other's name reaches.
 */
export const WMUX_STATUSLINE_CLIENT_NAME = 'wmux-statusline';

/**
 * The `clientName` Moa's retired read gate reported. It reaches no lane now;
 * it stays reserved so no configuration can promote it.
 */
export const WMUX_READ_GATE_CLIENT_NAME = 'wmux-read-gate';

/**
 * `clientName` values that must NEVER be promoted to first-party recognition
 * through `mcp.firstPartyClients` in `~/.wmux/config.json` (issue #636).
 * Compared case-insensitively. Enforced by `setConfiguredFirstPartyClients`
 * (src/main/mcp/firstParty.ts); surfaced by `wmux mcp clients` so an operator
 * sees *why* a name they observed is not configurable.
 *
 * Defined in shared for the same reason as WMUX_CLI_CLIENT_NAME above: the CLI
 * and the main-process enforcer are separate builds and must agree on the exact
 * strings without a cross-build import.
 *
 * Two classes qualify, and an operator hits both in good faith:
 *   - SDK defaults. `mcp` is the Python MCP SDK's `DEFAULT_CLIENT_INFO`
 *     (`mcp/client/session.py`, verified against mcp 1.26.0 on 2026-07-27):
 *     every client that never sets `clientInfo` reports it, so allowlisting it
 *     would recognise all of them at once. (The TypeScript SDK requires
 *     `clientInfo` in the `Client` constructor — no analogous default.)
 *   - wmux's own internal tiers. `wmux-cli` has a deliberately NARROWER
 *     allowlist than first-party and is checked after it, so configuring it
 *     would silently widen the CLI. `unknown` is wmux's placeholder for
 *     envelope-less callers and appears verbatim in real trust DBs.
 */
export const NON_IDENTIFYING_CLIENT_NAMES: ReadonlySet<string> = new Set<string>([
  'mcp',
  'unknown',
  'client',
  'default',
  WMUX_CLI_CLIENT_NAME,
  WMUX_HOOK_BRIDGE_CLIENT_NAME,
  WMUX_STATUSLINE_CLIENT_NAME,
  WMUX_READ_GATE_CLIENT_NAME,
]);

/**
 * Maximum stored length of a plugin `clientName`. `PluginTrustStore` truncates
 * to this before persisting, so it is also the longest name an operator can
 * ever SEE (via `wmux mcp clients` or plugin-trust.json) and therefore the
 * longest one they can copy into `mcp.firstPartyClients`. First-party
 * recognition clamps to the same bound so the name that is displayed is the
 * name that matches — otherwise a longer-than-this client would be listed under
 * a truncated name that could never be configured to match it.
 *
 * Lives here rather than in PluginTrustStore so the recognition path can share
 * the bound without importing the store's filesystem machinery.
 */
export const MAX_PLUGIN_NAME_LEN = 256 as const;

/**
 * Render an untrusted, self-asserted client identity (name or version) for
 * display. Strips C0/DEL control characters and clips to `maxLen`.
 *
 * These strings are chosen by the connecting client (§2.3) and are surfaced in
 * daemon logs, RPC error messages, and `wmux mcp clients` — all of which land
 * in a terminal. A name carrying escape sequences must not be able to move the
 * cursor, recolour the screen, or forge output around itself. Anything that
 * prints a client-supplied identity MUST go through this.
 *
 * Filtered by code point rather than by regex: the equivalent character class
 * is exactly what the `no-control-regex` lint rule forbids.
 */
export function sanitizeClientDisplayName(value: string, maxLen = 64): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) continue;
    out += ch;
    if (out.length >= maxLen) break;
  }
  return out;
}

/**
 * Per-request context surfaced to RPC handlers — populated by RpcRouter from
 * RpcRequest identity fields plus non-envelope dispatch provenance. Handlers
 * receive this as an optional second argument so legacy handlers `(params) =>
 * ...` keep compiling.
 */
export interface RpcContext {
  /**
   * Trust boundary the request entered through. REQUIRED (no `?`) so any new
   * transport that constructs a context MUST classify it — a forgotten origin
   * is a tsc error, never a silent default. `'remote'` = off-machine (LAN),
   * gated out of every local-only capability (e.g. the a2a execute spawn).
   * Today the only constructor is RpcRouter (named pipe + loopback TCP) →
   * always `'local'`; the LanLink LAN listener (future PR) sets `'remote'`.
   */
  origin: 'local' | 'remote';
  /**
   * Aborts when the client that made this request is no longer there to read
   * the answer (socket closed or errored).
   *
   * Only matters to a handler that WAITS — a normal handler finishes long
   * before anyone hangs up, and writing to a dead socket is already guarded.
   * A waiting handler is different: it holds a connection out of the server's
   * finite budget for its whole wait, so without this a client that times out,
   * is cancelled, or crashes keeps its slot until the handler's own deadline.
   * Enough of those and the server stops accepting, which every other caller
   * sees as "wmux is not running".
   *
   * Optional because the in-process surfaces (renderer bridge, plugin host)
   * have no socket to lose. Absent means "nothing can cancel this".
   */
  signal?: AbortSignal;
  /**
   * True only for the trusted in-process renderer bridge: the human operator
   * surface that may intentionally act across local workspaces. Set by
   * `RpcRouter.dispatch(request, { operator: true })`, never from request JSON.
   *
   * The iframe plugin host is also in-process but is NOT the operator, so it
   * uses the separate `firstParty` dispatch option without this marker. An
   * operator context also carries `firstParty: true` for existing handlers
   * that only need to distinguish trusted in-process dispatch from the wire.
   */
  operator?: true;
  /**
   * The person's own input into a browser tab, from their phone. Pausing the
   * agents on a tab or taking it over holds agents back, not the person. Set
   * beside `operator` by the phone's dispatch alone, never from request JSON.
   */
  person?: true;
  /**
   * True when the request entered through a TRUSTED in-process first-party
   * surface (renderer operator or plugin host), NOT the external local wire
   * (named pipe + loopback TCP). The router derives it from either the explicit
   * `operator` lane or `RpcRouter.dispatch(request, { firstParty: true })`.
   * PipeServer supplies neither, so a wire client can never obtain it (these
   * flags are function arguments, not forgeable request fields). Mutually
   * exclusive with `externalWire`. This qualifies an in-process dispatch
   * source; handlers that specifically need human-operator authority must use
   * `operator`, not this broader marker.
   */
  firstParty?: boolean;
  /**
   * Positive provenance for a request received on wmux's external local wire
   * (named pipe or loopback TCP). Set ONLY by PipeServer through the
   * non-envelope `RpcRouter.dispatch` options, after token authentication and
   * rate limiting. Raw request fields never populate it, and callers must not
   * infer it from `origin === 'local'` or from an absent `firstParty` marker.
   *
   * This qualifies the dispatch source; it is not cryptographic identity
   * against arbitrary same-user processes that already hold the pipe token.
   * Mutually exclusive with `firstParty`.
   */
  externalWire?: true;
  /**
   * The pid the OS reports for the connection's peer (shared/peerPid.ts), on
   * macOS and Linux unix sockets. Set ONLY by PipeServer through the dispatch
   * options, never from the request. a2a.resolve.identity takes a pid claim
   * only from this process, or from the broker main spawned
   * (main/pipe/handlers/peerPidShadow.ts).
   */
  peerPid?: number;
  /**
   * The start time of the process `peerPid` named when the connection was
   * accepted (shared/processStartTime.ts), as a decimal string. Set only by
   * PipeServer, and absent when it could not be read.
   */
  peerStartedAt?: string;
  /** Set only by PipeServer for a request that came over the loopback TCP fallback (Windows). */
  viaTcp?: true;
  /**
   * Set only by PipeServer, when the request carried the stamp main sent to the
   * broker it spawned and the connection's peer is that broker (pid and start
   * time). checkClaim takes a claim through the broker only with it.
   */
  brokerStamped?: true;
  clientName?: string;
  clientVersion?: string;
  /**
   * BYOB P4 — the workspace a VALIDATED commander token is bound to. Set by
   * RpcRouter only after commanderTrust validation succeeds; its presence is
   * the enforcer's signal for the commander allow lane and the handlers'
   * signal for workspace-ownership confinement. Never set from a raw
   * envelope field — validation is the only writer.
   */
  commanderWorkspace?: string;
  /**
   * Agent factory — the bot a VALIDATED bot token is bound to. Set by
   * RpcRouter only after commanderTrust resolved the token to a BotBinding
   * (`commanderWorkspace` is then that binding's workspace). Its presence
   * means the router already confined the call to the role's surface
   * (shared/botSurface.ts); handlers that stamp a principal or grant a
   * role-specific power read the bot and its role from here. Never set from
   * a raw envelope field.
   */
  bot?: BotBinding;
  /** A bot token's narrowed surface (a bot on My Hermes: `room-post`).
   *  Set by RpcRouter from the token's binding only. */
  botSurface?: BotSurfaceNarrowing;
  /**
   * #922 — the workspace the PLUGIN HOST derived for this caller, not one the
   * caller named. Set by RpcRouter only from the `hostedWorkspace` dispatch
   * option, and only on the in-process `firstParty` lane; a request envelope
   * can never populate it and the external wire never carries it.
   *
   * The iframe plugin surface is the one caller class where neither half of the
   * identity is caller-supplied: `clientName` is stamped from the loaded
   * manifest, and this is the workspace the host is showing. Handlers may
   * therefore treat it as the caller's own workspace — which `browser.rpc.ts`
   * does in its `hosted` lane — where `declared` can only check that some
   * workspaceId is present.
   *
   * Three states, and the difference between the last two is load-bearing:
   *   `string`     the host is showing this workspace; bind the call to it.
   *   `null`       the plugin host dispatched this and had NO workspace to
   *                bind it to. Still a hosted caller — a handler that scopes
   *                on this must refuse, never fall through to a lane that lets
   *                the caller name its own workspace.
   *   `undefined`  not a plugin-host dispatch at all.
   */
  hostedWorkspace?: string | null;
  /**
   * A hosted caller whose CURRENT trust record passes the `agent.state.all`
   * check (an approved, unrestricted `agent.state.read.all`). Written only by
   * RpcRouter, after its own trust lookup and only for a bound hosted caller
   * whose request came from the plugin's rail page (the host's
   * `hostedRailPage` dispatch option; an always-mounted sidebar or status-bar
   * frame is never widened); never from request JSON. Read by `pane.focus`, which then lets that plugin
   * take the user to a pane in another local workspace instead of confining it
   * to `hostedWorkspace`. Every other pane-addressed method stays confined.
   */
  hostedAllWorkspaces?: true;
  /**
   * #922 PR-B — the workspace this caller CLAIMED, as resolved server-side from
   * the `workspaceToken` envelope field. Written only by `RpcRouter` from the
   * claim registry (`workspaceClaimTrust.ts`); a request envelope can supply
   * the token but never this field, and a caller cannot invent a token that
   * resolves because main issued it.
   *
   * Three states, mirroring the registry, and the difference between the last
   * two is load-bearing:
   *   `undefined`  no token was presented. The caller never claimed; every
   *                lane behaves for it exactly as before.
   *   `{ bound }`  a live claim. This IS the caller's workspace — and, when
   *                `ptyId` is set (a pane claim main minted from its own
   *                process-tree walk), the caller's pane.
   *   `{ stale }`  a token was presented and did not resolve — revoked, or its
   *                workspace closed. A handler that scopes on this must REFUSE.
   *                Falling through to a lane that accepts a caller-named
   *                workspace would demote a caller whose claim just died into
   *                one free to name any workspace, which is strictly weaker
   *                than never having claimed.
   *
   * Deliberately NOT flattened to `string | undefined`: that collapses `stale`
   * into `unclaimed` and makes the demotion the easy thing to write.
   */
  workspaceClaim?: { kind: 'bound'; workspaceId: string; ptyId?: string; browserOnly?: true } | { kind: 'stale' };
  /**
   * The envelope's `callerPtyId`, copied verbatim by RpcRouter (trimmed, empty
   * dropped). Advisory — see `RpcRequest.callerPtyId`.
   */
  callerPtyId?: string;
  /**
   * Set by RpcRouter when a pane the call names runs a fenced bot worker
   * (main/agents/botWorkerMergeGuard.ts isFencedBotWorkerSession). Handlers
   * refuse it what would start a process outside its fence.
   */
  fencedWorker?: true;
  /** Set by RpcRouter on a browser worker's `browser.*` call: the bot, task
   *  and profile main found for it. */
  browserWorker?: BrowserWorkerGrant;
}

/**
 * #922 — is this context a plugin-host dispatch? Keyed on the PRESENCE of
 * `hostedWorkspace` (its `null` state still means "hosted, unbound"), exactly
 * like the browser `hosted` lane. `firstParty` alone cannot answer this: the
 * renderer bridge and the plugin host both dispatch first-party, but only the
 * former is the operator. Handlers that widen scope for "the operator" must
 * use `firstParty && !isHostedCaller(ctx)`, never bare `firstParty`.
 */
export function isHostedCaller(ctx?: RpcContext): boolean {
  return ctx !== undefined && ctx.hostedWorkspace !== undefined;
}

/**
 * #922 — the hosted caller's server-derived workspace binding, or undefined
 * when the host had no workspace to bind (`null`) or the context is not a
 * hosted dispatch at all. Callers scoping on this must fail closed on
 * undefined for a hosted context — never fall through to a caller-named
 * workspace (see `RpcContext.hostedWorkspace`).
 */
export function hostedBindingOf(ctx?: RpcContext): string | undefined {
  return typeof ctx?.hostedWorkspace === 'string' && ctx.hostedWorkspace.length > 0
    ? ctx.hostedWorkspace
    : undefined;
}

export type RpcResponse =
  | { id: string; ok: true; result: unknown }
  | { id: string; ok: false; error: string; rejection?: RpcRejection; retryable?: boolean; code?: string };

/**
 * Whether an RPC reply is a refusal answered as a result rather than thrown.
 * Many handlers return `{ error }` (or `{ ok: false, ... }`), which keeps the
 * pipe envelope ok, so the MCP server's callRpc (src/mcp/index.ts) flags it
 * itself: an agent that checks only `isError` otherwise reads the refusal as
 * success. The bot tool guard (main/deck/botToolGuard.ts) reads it the same way. Only the top level counts
 * (a per-item `error` in a list is data), `ok: false` follows the tool modules'
 * convention (git.ts, ledger.ts, ...), and an `error` next to any other `ok` is
 * data.
 */
export function isErrorShapedResult(result: unknown): boolean {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return false;
  const r = result as Record<string, unknown>;
  if (r.ok === false) return true;
  return r.ok === undefined && typeof r.error === 'string' && r.error.length > 0;
}

// Structured rejection surfaced by the Phase 2.2 permission enforcer.
//
// Defined here as a standalone exported type so the enforcer module (pure,
// non-wire-format) can share a vocabulary with the eventual RpcResponse
// extension that carries it. Pre-commit 2 wires this into RpcResponse;
// callers that switch on `r.ok` keep narrowing as before, and ones that
// want machine-readable rejection detail branch on `rejection.reason`.
//
// `pendingApproval.promptId` is minted by ApprovalQueue (Pre-commit 5) so
// the client can correlate a rejection with the user-facing prompt and
// retry once the prompt resolves — see plan D4 for the OAuth
// `authorization_pending` precedent.
export type RpcRejection =
  | {
      reason: 'capability-not-declared';
      method: RpcMethod;
      capability: string;
    }
  | {
      reason: 'path-not-allowed';
      method: RpcMethod;
      capability: string;
      path: string;
      declared: string[];
    }
  | {
      reason: 'paths-partially-allowed';
      method: RpcMethod;
      capability: string;
      allowed: string[];
      rejected: { path: string; declared: string[] }[];
    }
  | {
      reason: 'identity-status';
      method: RpcMethod;
      capability: string;
      // 'legacy' (#1111 Stage 3): the caller sent no clientName envelope, or
      // its trust row is still the grandfathered `legacy` status. The lane
      // that used to allow this closes in the first release on or after
      // 2026-09-30; there is no approval path back into it — the caller must
      // send a clientName and declare permissions.
      status: 'denied' | 'unconfirmed' | 'legacy';
      pendingApproval?: { promptId: string };
    };

// === RPC Method definitions ===
export type RpcMethod =
  | 'workspace.list'
  | 'workspace.new'
  | 'workspace.focus'
  | 'workspace.close'
  | 'workspace.current'
  | 'surface.list'
  | 'surface.new'
  | 'surface.focus'
  | 'surface.close'
  | 'pane.list'
  // `#w1-2` / `#backend` → the pane's ids (MCP tools accept pane names).
  | 'pane.resolveName'
  // The Fleet attention board (needs you / running / idle) as data.
  | 'agent.state'
  // The same hosted-plugin projection, for every local workspace.
  | 'agent.state.all'
  // A custom agent's own state report (experimental, `wmux agent report`;
  // main forwards it to the daemon's `daemon.agent.report`).
  | 'agent.report'
  | 'fleet.triage'
  // The To hand out list (shared/handOut.ts): read it, add to it.
  | 'handOut.list'
  | 'handOut.add'
  | 'pane.focus'
  | 'pane.split'
  | 'pane.close'
  // #977 — take a pane out of the layout / put it back. Both are needed:
  // refusing a position operation with "call pane.unstash" and then not
  // shipping pane.unstash is a contract that contradicts itself.
  | 'pane.stash'
  | 'pane.unstash'
  // #3547 — move a tab (surface) to another pane, or split it off into a new one.
  | 'surface.move'
  | 'pane.setMetadata'
  | 'pane.getMetadata'
  | 'pane.clearMetadata'
  | 'pane.search'
  | 'events.poll'
  | 'input.send'
  | 'input.sendKey'
  | 'input.readScreen'
  | 'terminal.readEvents'
  | 'mcp.claimWorkspace'
  | 'mcp.identify'
  | 'mcp.declarePermissions'
  | 'notify'
  | 'app.action'
  | 'app.action.list'
  | 'meta.setStatus'
  | 'meta.setProgress'
  | 'ui.decoratePane'
  | 'system.identify'
  | 'codex.relay.prepare'
  | 'codex.relay.close'
  | 'system.capabilities'
  // Performance diagnostics (P0-5c) — aggregate reveal-mechanism counters
  // for `wmux doctor --performance`. Read-only, no terminal content.
  | 'perf.status'
  // Live MCP counts for `wmux doctor`: broker state and connections, recent
  // single-child sessions. Read-only, counts plus the broker's own pid.
  | 'mcp.sessions.summary'
  // Desktop computer use (docs/computer-use-design.md). Off unless the user
  // turns it on in Settings › Computer use; `act` is the only input-injecting method.
  | 'computer.capabilities'
  | 'computer.listApps'
  | 'computer.listWindows'
  | 'computer.getAppState'
  | 'computer.act'
  | 'deck.resolvePaneRoute'
  | 'deck.resolveCommanderWorkspace'
  | 'deck.state.prune'
  | 'browser.tabs'
  | 'browser.open'
  | 'browser.surface.adopt'
  | 'browser.navigate'
  | 'browser.goBack'
  | 'browser.close'
  | 'browser.session.start'
  | 'browser.session.stop'
  | 'browser.session.status'
  | 'browser.session.list'
  | 'browser.type.humanlike'
  | 'browser.cdp.target'
  | 'browser.cdp.info'
  | 'browser.cdp.grant'
  | 'browser.screenshot'
  | 'browser.evaluate'
  | 'browser.console.get'
  // A guest page's in-process child frames (ids, loaderIds, origins), for the
  // RPC lane's frame-aware snapshot. Read-only.
  | 'browser.frames.tree'
  // Those frames' documents as DOM listings, read with an expression main
  // builds (no caller code). Read-only.
  | 'browser.frames.read'
  | 'browser.lifecycle.get'
  | 'browser.network.get'
  | 'browser.responseBody.get'
  | 'browser.type.cdp'
  | 'browser.click.cdp'
  | 'browser.hover.cdp'
  | 'browser.drag.cdp'
  | 'browser.upload.cdp'
  | 'browser.press.cdp'
  | 'browser.dialog.arm'
  | 'browser.cookies'
  | 'browser.resize'
  | 'browser.emulate'
  | 'browser.actionCache.list'
  | 'browser.actionCache.get'
  | 'browser.actionCache.put'
  | 'browser.actionCache.stats'
  | 'browser.actionCache.forget'
  | 'browser.actionCache.promote'
  | 'browser.actionCache.demote'
  | 'browser.actionCache.promoted'
  | 'browser.siteMemory.list'
  | 'browser.siteMemory.record'
  | 'browser.siteMemory.forget'
  | 'browser.siteGuides.match'
  | 'browser.navigationPolicy.get'
  | 'browser.lease.acquire'
  | 'browser.lease.renew'
  | 'browser.lease.release'
  // browser_request_help — hand one blocked step (login / CAPTCHA / OTP /
  // payment confirmation) to the operator and wait. `request` opens; `status`
  // is what the tool polls on its ~1s cadence; `cancel` withdraws.
  | 'browser.help.request'
  | 'browser.help.status'
  | 'browser.help.cancel'
  // Protected browser panes: ask the operator before a dangerous action
  // (page script, download, sensitive-site cookies). `request` asks (or reads
  // a standing grant); a download then waits on `awaitDownload`; `release`
  // withdraws an operation the caller will not finish.
  | 'browser.consent.request'
  | 'browser.consent.awaitDownload'
  | 'browser.consent.release'
  | 'daemon.createSession'
  | 'daemon.destroySession'
  | 'daemon.attachSession'
  | 'daemon.detachSession'
  | 'daemon.resizeSession'
  | 'daemon.listSessions'
  | 'daemon.readPromptEvents'
  | 'daemon.ping'
  | 'daemon.shutdown'
  | 'daemon.handOver'
  | 'daemon.compact'
  | 'daemon.superviseRearm'
  | 'daemon.superviseStop'
  | 'daemon.setResumeBinding'
  // Main → daemon workspace fact feed (approval press scope). The daemon owns
  // the approval registry but cannot see whether a workspace is a WorkTask
  // task workspace or what its deck autonomy mode is — both live in main. Main
  // pushes the whole table on every change; the daemon holds the last one.
  | 'daemon.phone.register'
  | 'daemon.phone.complete'
  // Main → daemon: "Keep the computer awake" mode and whether the blocker is held.
  | 'daemon.phone.keepAwake'
  | 'daemon.paneClose.set'
  // Main → daemon: one push of a phone browser stream (frame, state, url, end, ping).
  | 'daemon.phone.browserStream'
  // Main → daemon: the bot approval requests waiting on the owner, so the
  // daemon can push them to the phone (shared/botApprovalPush.ts).
  | 'daemon.botApprovals.set'
  // Main → daemon: the bot prompts (question / login / secret cards) waiting
  // on the owner (shared/botPromptPush.ts).
  | 'daemon.botPrompts.set'
  // Main → daemon: which daemon session is the Moa (HQ brain) pane, or null.
  // The phone's access to that one brain pane stands only while it does.
  | 'daemon.moa.set'
  | 'daemon.inbox.poll'
  | 'lanlink.status'
  | 'lanlink.configure'
  | 'lanlink.pair.begin'
  | 'lanlink.pair.status'
  | 'lanlink.pair.cancel'
  | 'lanlink.pair.join'
  | 'lanlink.send'
  | 'lanlink.peers.list'
  | 'lanlink.peers.remove'
  | 'a2a.remote.status'
  | 'a2a.remote.configure'
  | 'a2a.remote.pair.begin'
  | 'a2a.remote.pair.cancel'
  | 'a2a.remote.pair.status'
  | 'a2a.remote.join'
  | 'a2a.remote.hosts.list'
  | 'a2a.remote.hosts.remove'
  | 'a2a.remote.peers.list'
  | 'a2a.remote.peers.revoke'
  | 'a2a.remote.discover.open'
  | 'a2a.remote.discover.close'
  | 'a2a.remote.discover.status'
  | 'a2a.remote.discover.decide'
  | 'a2a.remote.discover.scan'
  | 'a2a.remote.discover.connect'
  | 'a2a.remote.discover.outgoing.status'
  | 'a2a.remote.discover.outgoing.cancel'
  | 'a2a.remote.discover.outgoing.confirm'
  | 'a2a.remote.exposure.publish'
  | 'a2a.remote.exposure.get'
  | 'a2a.remote.exposure.list'
  | 'a2a.remote.exposure.set'
  | 'a2a.remote.hosts.exposed'
  | 'a2a.remote.links.list'
  | 'a2a.remote.links.propose'
  | 'a2a.remote.links.accept'
  | 'a2a.remote.links.reject'
  | 'a2a.remote.links.revoke'
  | 'a2a.remote.links.refresh'
  | 'a2a.remote.local.paneGone'
  | 'a2a.remote.pending'
  | 'a2a.remote.mark'
  | 'a2a.remote.targets'
  | 'a2a.remote.sendTask'
  | 'a2a.remote.reply'
  | 'a2a.remote.state'
  | 'a2a.remote.held'
  | 'a2a.remote.rejectHeld'
  | 'a2a.remote.hosts.status'
  | 'a2a.remote.offers.list'
  | 'a2a.remote.offers.create'
  | 'a2a.remote.offers.withdraw'
  | 'a2a.remote.offers.accept'
  | 'a2a.remote.offers.decline'
  | 'a2a.remote.spawnPolicy.get'
  | 'a2a.remote.spawnPolicy.set'
  | 'a2a.remote.statusLabels.get'
  | 'a2a.remote.statusLabels.set'
  | 'a2a.remote.answer'
  | 'a2a.remote.answer.send'
  | 'a2a.remote.answers.get'
  | 'a2a.remote.answers.set'
  | 'a2a.remote.approve'
  | 'a2a.remote.approve.send'
  | 'a2a.remote.approvals.get'
  | 'a2a.remote.approvals.set'
  | 'a2a.remote.spawnRequests.list'
  | 'a2a.remote.spawn.work'
  | 'a2a.remote.spawn.decide'
  | 'a2a.remote.spawn.claim'
  | 'a2a.remote.spawn.started'
  | 'a2a.remote.spawn.failed'
  | 'a2a.remote.spawn.ask'
  | 'a2a.remote.spawn.outgoing'
  | 'a2a.remote.spawn'
  | 'a2a.remote.spawnStatus'
  | 'a2a.remote.continue.work'
  | 'a2a.remote.continue.claim'
  | 'a2a.remote.continue.place'
  | 'a2a.remote.continue.unplace'
  | 'a2a.remote.continue.binding'
  | 'a2a.remote.continue.started'
  | 'a2a.remote.continue.failed'
  | 'a2a.remote.continue.state'
  | 'a2a.resolve.identity'
  | 'a2a.whoami'
  | 'a2a.discover'
  | 'a2a.task.send'
  | 'a2a.task.query'
  | 'a2a.task.update'
  | 'a2a.task.cancel'
  | 'a2a.broadcast'
  | 'meta.setSkills'
  | 'hooks.signal'
  | 'usage.rateLimits'
  | 'usage.trail'
  | 'fs.list'
  | 'fs.stat'
  | 'fs.readText'
  | 'fs.mkdir'
  | 'fs.rename'
  | 'fs.copy'
  | 'fs.move'
  | 'fs.trash'
  | 'fs.job.status'
  | 'fs.job.cancel'
  | 'pc.envDiff'
  | 'commit.origin'
  | 'a2a.channel.list'
  | 'a2a.channel.get'
  | 'a2a.channel.getMessages'
  | 'a2a.channel.getMembers'
  | 'a2a.channel.create'
  | 'a2a.channel.archive'
  | 'a2a.channel.join'
  | 'a2a.channel.leave'
  | 'a2a.channel.post'
  | 'a2a.channel.invite'
  | 'a2a.channel.kick'
  | 'a2a.channel.ack'
  | 'a2a.channel.nudgeRecorded'
  | 'a2a.channel.unread'
  | 'a2a.channel.purgeMembership'
  // operator-join (설계 §2.1/§2.2) — 사람이 에이전트가 만든 비공개 채널에 스스로
  // 들어가는 신뢰 경로 + 그 발견 목록. archive/kick/purge와 동일한 humans-only
  // 등급: 파이프 라우터(a2a.channel.rpc.ts)에 등록되지 않고 렌더러 전용
  // channels:mutate-local IPC로만 도달한다. 이 union 등재는 RpcMethod 완전성
  // (METHOD_CAPABILITY 매핑) 목적이며, first-party 그랜트(FIRST_PARTY_METHODS)에는
  // 의도적으로 제외된다(설계 §2.3 / Codex #7).
  | 'a2a.channel.operatorJoin'
  | 'a2a.channel.operatorList'
  // Channel trash lifecycle — soft delete, undo, and permanent deletion.
  // Same humans-only grade as archive/kick/operator*: registered on the
  // renderer-only channels:mutate-local IPC and deliberately absent from the
  // pipe router, so no agent/MCP caller can hide or destroy a channel.
  | 'a2a.channel.trash'
  | 'a2a.channel.restore'
  | 'a2a.channel.destroy'
  | 'a2a.principal.upsert'
  | 'a2a.principal.remove'
  | 'a2a.principal.markStaleWorkspace'
  // WorkTask mission channels (J0 — §4). Mission start/close bind a worktree
  // mission (WorkTask) to a private channel; list enumerates the caller's
  // missions. Identity rides the same senderPtyId→verifiedWorkspaceId stamp as
  // a2a.channel.* mutations (fail-closed on unresolvable identity).
  | 'task.mission.start'
  | 'task.mission.close'
  | 'task.mission.list'
  // J1 §5 — 물질화 필드(branch/worktreePath/paneGroupId) 단조 커밋. FanOutService
  // 내부 경로가 호출한다(owner OR CEO authz는 데몬 WorkTaskService에서 강제).
  | 'task.mission.update'
  // Fan-out on the pipe surface (pipe/handlers/fanout.rpc.ts). One prompt → N
  // isolated worktree tasks. Unlike the renderer-only `fanout:start` IPC, the
  // caller supplies NO repoPath, NO agentCmd and NO memberId: the repo is the
  // git toplevel of the caller's own workspace cwd and the agent command is
  // fixed. Identity rides the same senderPtyId→verifiedWorkspaceId stamp as
  // `task.mission.*`, the spawn is approval-gated, and the call is
  // accept-then-poll (re-send the key to read the state).
  | 'task.fanout.start'
  // fanout_bring_back: import a task's work from another PC into the home
  // repository its row recorded (owner workspace only).
  | 'task.fanout.bringBack'
  // Task ledger (pipe/handlers/ledger.rpc.ts) — the status log behind
  // src/shared/ledger.ts. Reads are scoped to the caller's own rows (owner or
  // task workspace); updates are authorized by the ledger's canActorSet.
  | 'ledger.list'
  | 'ledger.update'
  // Named resource leases (pipe/handlers/lease.rpc.ts, shared/leases.ts): an
  // advisory lock held by the calling pane, resolved server-side.
  | 'lease.claim'
  | 'lease.release'
  | 'lease.list'
  // wmux_search_history (pipe/handlers/history.rpc.ts, shared/historySearch.ts):
  // the host search over the calling pane's own workspace, claim-resolved.
  | 'history.search'
  // A verifier's PASS/FAIL on one PR head (pipe/handlers/verify.rpc.ts,
  // shared/prVerdict.ts); the principal is stamped from senderPtyId.
  | 'verify.recordVerdict'
  // Agent factory (shared/botSurface.ts FACTORY_RPC_METHODS). Registered in
  // main by registerFactoryRpc (main/factory/factoryHost.ts), answering
  // `not_implemented` until the owning module registers the real handler.
  // A bot token reaches only the methods on its role surface.
  | 'fact.poll'
  | 'fact.emit'
  | 'access.list'
  | 'access.decide'
  | 'bot.list'
  | 'bot.create'
  | 'bot.update'
  | 'bot.remove'
  | 'bot.status'
  | 'bot.wake'
  | 'bot.park'
  | 'bot.resume'
  | 'bot.interrupt'
  | 'bot.addNow'
  | 'room.post'
  | 'room.read'
  | 'room.search'
  | 'room.threads'
  | 'room.resolve'
  | 'handoff.send'
  | 'handoff.answer'
  | 'handoff.list'
  | 'ask.person'
  | 'pr.read'
  | 'issue.read'
  | 'ci.read'
  | 'verdict.read'
  | 'trustMetrics.read'
  | 'plan.propose'
  // Agent factory, shared bot surface (shared/botSurface.ts BOT_TOOL_RPC):
  // a bot's own job and stop, its routines (shared/botRoutine.ts), owner
  // approvals (shared/botApproval.ts) and secrets / logins
  // (shared/botSecret.ts). Fail-closed until each owner registers.
  | 'bot.setJob'
  | 'bot.stopMyWork'
  | 'bot.resumeWorker'
  | 'bot.workerMessage'
  | 'bot.webRead'
  | 'bot.paneSend'
  | 'bot.questionClose'
  | 'routine.set'
  | 'routine.list'
  | 'routine.pause'
  | 'routine.ownerSet'
  | 'routine.ownerPause'
  | 'routine.ownerRemove'
  | 'routine.ownerRun'
  | 'routine.ownerDropApp'
  | 'workflow.create'
  | 'workflow.read'
  | 'workflow.advance'
  | 'workItem.call'
  | 'botApproval.request'
  | 'botApproval.list'
  | 'botSecret.request'
  | 'botSecret.list'
  | 'botLogin.request'
  | 'botApp.ask'
  // A bot's own skills (shared/botSkill.ts): propose one for the owner's
  // approval, read an approved one.
  | 'skill.propose'
  | 'skill.read'
  // A bot's own notes and the owner's profile (shared/botMemory.ts).
  | 'memory.update'
  // Moves in a bot's work folder (shared/botWorkFolder.ts).
  | 'folder.move'
  // Proposed changes in connected folders (shared/botFolderChange.ts).
  | 'folder.propose'
  // A look around's suggestion (shared/botLookAround.ts): a look turn only.
  | 'look.suggest'
  // Task lifecycle on the pipe (pipe/handlers/worktask.rpc.ts) — the half of
  // fan-out that finishes a task. Local-origin only, owner-scoped against
  // `task.mission.list`, and `task.close` / `task.pr` additionally raise a
  // human approval prompt (see commanderSurface.ts).
  | 'task.gate.run'
  | 'task.gate.cancel'
  | 'task.adopt'
  | 'task.close'
  | 'task.pr'
  | 'task.push'
  | 'task.fetch'
  | 'task.git.status'
  | 'task.git.log'
  | 'task.gh.prView'
  // Scheduled runs on the pipe (pipe/handlers/automation.rpc.ts). An agent may
  // only DRAFT a schedule (stored disabled, approval mode, surfaced to the
  // human) and read a redacted list / run states; every other automation.*
  // mutation stays on the renderer IPC surface.
  | 'automation.propose'
  | 'automation.list'
  | 'automation.runs';

// All available methods as array (for system.capabilities)
export const ALL_RPC_METHODS = [
  'workspace.list',
  'workspace.new',
  'workspace.focus',
  'workspace.close',
  'workspace.current',
  'surface.list',
  'surface.new',
  'surface.focus',
  'surface.close',
  'pane.list',
  'pane.resolveName',
  'agent.state',
  'agent.state.all',
  'agent.report',
  'fleet.triage',
  'handOut.list',
  'handOut.add',
  'pane.focus',
  'pane.split',
  'pane.close',
  'pane.stash',
  'pane.unstash',
  'surface.move',
  'pane.setMetadata',
  'pane.getMetadata',
  'pane.clearMetadata',
  'pane.search',
  'events.poll',
  'input.send',
  'input.sendKey',
  'input.readScreen',
  'terminal.readEvents',
  'mcp.claimWorkspace',
  'mcp.identify',
  'mcp.declarePermissions',
  'notify',
  'app.action',
  'app.action.list',
  'meta.setStatus',
  'meta.setProgress',
  'ui.decoratePane',
  'system.identify',
  'codex.relay.prepare',
  'codex.relay.close',
  'system.capabilities',
  'perf.status',
  'mcp.sessions.summary',
  'computer.capabilities',
  'computer.listApps',
  'computer.listWindows',
  'computer.getAppState',
  'computer.act',
  'deck.resolvePaneRoute',
  'deck.resolveCommanderWorkspace',
  'deck.state.prune',
  'browser.tabs',
  'browser.open',
  'browser.surface.adopt',
  'browser.navigate',
  'browser.goBack',
  'browser.close',
  'browser.session.start',
  'browser.session.stop',
  'browser.session.status',
  'browser.session.list',
  'browser.type.humanlike',
  'browser.cdp.target',
  'browser.cdp.info',
  'browser.cdp.grant',
  'browser.screenshot',
  'browser.evaluate',
  'browser.console.get',
  'browser.frames.tree',
  'browser.frames.read',
  'browser.lifecycle.get',
  'browser.network.get',
  'browser.responseBody.get',
  'browser.type.cdp',
  'browser.click.cdp',
  'browser.hover.cdp',
  'browser.drag.cdp',
  'browser.upload.cdp',
  'browser.press.cdp',
  'browser.dialog.arm',
  'browser.cookies',
  'browser.resize',
  'browser.emulate',
  'browser.actionCache.list',
  'browser.actionCache.get',
  'browser.actionCache.put',
  'browser.actionCache.stats',
  'browser.actionCache.forget',
  'browser.actionCache.promote',
  'browser.actionCache.demote',
  'browser.actionCache.promoted',
  'browser.siteMemory.list',
  'browser.siteMemory.record',
  'browser.siteMemory.forget',
  'browser.siteGuides.match',
  'browser.navigationPolicy.get',
  'browser.lease.acquire',
  'browser.lease.renew',
  'browser.lease.release',
  'browser.help.request',
  'browser.help.status',
  'browser.help.cancel',
  'browser.consent.request',
  'browser.consent.awaitDownload',
  'browser.consent.release',
  'daemon.createSession',
  'daemon.destroySession',
  'daemon.attachSession',
  'daemon.detachSession',
  'daemon.resizeSession',
  'daemon.listSessions',
  'daemon.readPromptEvents',
  'daemon.ping',
  'daemon.shutdown',
  'daemon.handOver',
  'daemon.compact',
  'daemon.superviseRearm',
  'daemon.superviseStop',
  'daemon.setResumeBinding',
  'daemon.phone.register',
  'daemon.phone.complete',
  'daemon.phone.keepAwake',
  'daemon.paneClose.set',
  'daemon.phone.browserStream',
  'daemon.botApprovals.set',
  'daemon.botPrompts.set',
  'daemon.moa.set',
  'daemon.inbox.poll',
  'lanlink.status',
  'lanlink.configure',
  'lanlink.pair.begin',
  'lanlink.pair.status',
  'lanlink.pair.cancel',
  'lanlink.pair.join',
  'lanlink.send',
  'lanlink.peers.list',
  'lanlink.peers.remove',
  'a2a.remote.status',
  'a2a.remote.configure',
  'a2a.remote.pair.begin',
  'a2a.remote.pair.cancel',
  'a2a.remote.pair.status',
  'a2a.remote.join',
  'a2a.remote.hosts.list',
  'a2a.remote.hosts.remove',
  'a2a.remote.peers.list',
  'a2a.remote.peers.revoke',
  'a2a.remote.discover.open',
  'a2a.remote.discover.close',
  'a2a.remote.discover.status',
  'a2a.remote.discover.decide',
  'a2a.remote.discover.scan',
  'a2a.remote.discover.connect',
  'a2a.remote.discover.outgoing.status',
  'a2a.remote.discover.outgoing.cancel',
  'a2a.remote.discover.outgoing.confirm',
  'a2a.remote.exposure.publish',
  'a2a.remote.exposure.get',
  'a2a.remote.exposure.list',
  'a2a.remote.exposure.set',
  'a2a.remote.hosts.exposed',
  'a2a.remote.links.list',
  'a2a.remote.links.propose',
  'a2a.remote.links.accept',
  'a2a.remote.links.reject',
  'a2a.remote.links.revoke',
  'a2a.remote.links.refresh',
  'a2a.remote.local.paneGone',
  'a2a.remote.pending',
  'a2a.remote.mark',
  'a2a.remote.targets',
  'a2a.remote.sendTask',
  'a2a.remote.reply',
  'a2a.remote.state',
  'a2a.remote.held',
  'a2a.remote.rejectHeld',
  'a2a.remote.hosts.status',
  'a2a.remote.offers.list',
  'a2a.remote.offers.create',
  'a2a.remote.offers.withdraw',
  'a2a.remote.offers.accept',
  'a2a.remote.offers.decline',
  'a2a.remote.spawnPolicy.get',
  'a2a.remote.spawnPolicy.set',
  'a2a.remote.statusLabels.get',
  'a2a.remote.statusLabels.set',
  'a2a.remote.answer',
  'a2a.remote.answer.send',
  'a2a.remote.answers.get',
  'a2a.remote.answers.set',
  'a2a.remote.approve',
  'a2a.remote.approve.send',
  'a2a.remote.approvals.get',
  'a2a.remote.approvals.set',
  'a2a.remote.spawnRequests.list',
  'a2a.remote.spawn.work',
  'a2a.remote.spawn.decide',
  'a2a.remote.spawn.claim',
  'a2a.remote.spawn.started',
  'a2a.remote.spawn.failed',
  'a2a.remote.spawn.ask',
  'a2a.remote.spawn.outgoing',
  'a2a.remote.spawn',
  'a2a.remote.spawnStatus',
  'a2a.remote.continue.work',
  'a2a.remote.continue.claim',
  'a2a.remote.continue.place',
  'a2a.remote.continue.unplace',
  'a2a.remote.continue.binding',
  'a2a.remote.continue.started',
  'a2a.remote.continue.failed',
  'a2a.remote.continue.state',
  'a2a.resolve.identity',
  'a2a.whoami',
  'a2a.discover',
  'a2a.task.send',
  'a2a.task.query',
  'a2a.task.update',
  'a2a.task.cancel',
  'a2a.broadcast',
  'meta.setSkills',
  'hooks.signal',
  'usage.rateLimits',
  'usage.trail',
  'fs.list',
  'fs.stat',
  'fs.readText',
  'fs.mkdir',
  'fs.rename',
  'fs.copy',
  'fs.move',
  'fs.trash',
  'fs.job.status',
  'fs.job.cancel',
  'pc.envDiff',
  'commit.origin',
  'a2a.channel.list',
  'a2a.channel.get',
  'a2a.channel.getMessages',
  'a2a.channel.getMembers',
  'a2a.channel.create',
  'a2a.channel.archive',
  'a2a.channel.join',
  'a2a.channel.leave',
  'a2a.channel.post',
  'a2a.channel.invite',
  'a2a.channel.kick',
  'a2a.channel.ack',
  'a2a.channel.nudgeRecorded',
  'a2a.channel.unread',
  'a2a.channel.purgeMembership',
  // operator-join (설계 §2.1/§2.2) — humans-only, 파이프 미등록. RpcMethod 완전성.
  'a2a.channel.operatorJoin',
  'a2a.channel.operatorList',
  // Channel trash lifecycle — humans-only, pipe-unregistered. RpcMethod completeness.
  'a2a.channel.trash',
  'a2a.channel.restore',
  'a2a.channel.destroy',
  'a2a.principal.upsert',
  'a2a.principal.remove',
  'a2a.principal.markStaleWorkspace',
  'task.mission.start',
  'task.mission.close',
  'task.mission.list',
  'task.mission.update',
  'task.fanout.start',
  'task.fanout.bringBack',
  'ledger.list',
  'ledger.update',
  'lease.claim',
  'lease.release',
  'lease.list',
  'history.search',
  'verify.recordVerdict',
  'fact.poll',
  'fact.emit',
  'access.list',
  'access.decide',
  'bot.list',
  'bot.create',
  'bot.update',
  'bot.remove',
  'bot.status',
  'bot.wake',
  'bot.park',
  'bot.resume',
  'bot.interrupt',
  'bot.addNow',
  'room.post',
  'room.read',
  'room.search',
  'room.threads',
  'room.resolve',
  'handoff.send',
  'handoff.answer',
  'handoff.list',
  'ask.person',
  'pr.read',
  'issue.read',
  'ci.read',
  'verdict.read',
  'trustMetrics.read',
  'plan.propose',
  'bot.setJob',
  'bot.stopMyWork',
  'bot.resumeWorker',
  'bot.workerMessage',
  'bot.webRead',
  'bot.paneSend',
  'bot.questionClose',
  'routine.set',
  'routine.list',
  'routine.pause',
  'routine.ownerSet',
  'routine.ownerPause',
  'routine.ownerRemove',
  'routine.ownerRun',
  'routine.ownerDropApp',
  'workflow.create',
  'workflow.read',
  'workflow.advance',
  'workItem.call',
  'botApproval.request',
  'botApproval.list',
  'botSecret.request',
  'botSecret.list',
  'botLogin.request',
  'botApp.ask',
  'skill.propose',
  'skill.read',
  'memory.update',
  'folder.move',
  'folder.propose',
  'look.suggest',
  'task.gate.run',
  'task.gate.cancel',
  'task.adopt',
  'task.close',
  'task.pr',
  'task.push',
  'task.fetch',
  'task.git.status',
  'task.git.log',
  'task.gh.prView',
  'automation.propose',
  'automation.list',
  'automation.runs',
] as const satisfies readonly RpcMethod[];

// === RPC Parameter Types ===

export interface BrowserSessionStartParams {
  profile?: string;
}

export interface BrowserTypeHumanlikeParams {
  text: string;
  selector?: string;
}

// === Daemon RPC Types ===

export interface DaemonEvent {
  type:
    | 'session.created'
    | 'session.destroyed'
    | 'session.died'
    // X8 pane supervision. 'session.restarted' fires after the supervisor
    // re-created the SAME session id with a fresh PTY — main must forward it
    // to the renderer so the existing PTY_RECONNECT machinery re-attaches
    // (a restart is NOT covered by the daemon:connected reattach trigger).
    //   session.restarted   → { restartCount, exitCode, consecutiveFailures }
    // 'supervision.changed' fires on any sticky-status flip (runaway-guard
    // trip → 'stopped', manual rearm/stop). Toast only on guard trips.
    //   supervision.changed → { status: 'armed'|'stopped',
    //                           reason: 'guard-trip'|'rearm'|'manual-stop',
    //                           restartCount, consecutiveFailures }
    | 'session.restarted'
    | 'supervision.changed'
    // The pane's session pipe fell behind (main stopped reading it) and has
    // drained: main re-flushes it (daemon.resyncSession). Repeated while the
    // pipe stays behind. Additive: a main that predates it ignores the type,
    // and the pipe stays behind until that main's next re-flush or reattach.
    //   session.resyncNeeded → null
    | 'session.resyncNeeded'
    // A Codex pane started or stopped waiting on its provider: Codex's own
    // retry row (shared/providerWait). Additive: a main that predates it
    // ignores the type.
    //   session.providerWait → { wait: ProviderWait & { since: number; updatedAt: number } | null }
    | 'session.providerWait'
    // A pane's usage-limit hold changed (shared/usageLimit).
    //   usage.limit.changed → { limit: PaneUsageLimit | null }  (null = cleared)
    | 'usage.limit.changed'
    // An agent's sign-in was lost (shared/agentAuthLost): a turn failed on it,
    // an agent started signed out, or a scheduled run was refused. sessionId is
    // the pane ('' for a refused run, which has none). `works` = that agent and
    // account was seen to work again (sessionId ''). Additive: a main that
    // predates it ignores the type.
    //   agent.auth_lost → { lost: AgentAuthLost } | { works: AuthAccount }
    | 'agent.auth_lost'
    // A named resource lease changed (shared/leases). sessionId is the pane
    // that held or now holds it ('' when none). Additive: a main that
    // predates it ignores the type.
    //   lease.changed → LeaseChangedData
    | 'lease.changed'
    // An approval record was created, resolved or expired. A RE-LIST NUDGE
    // only — nothing from the record rides along (main reads
    // daemon.approvals.list). Drives the HQ approval lane.
    //   approvals.changed → { change: 'create' | 'resolve' | 'expire' | ... }
    | 'approvals.changed'
    // A key (not a mouse report) reached the pane by any input path; at most
    // once per 30 s per pane. Workspace settle activity. No data.
    | 'input.typed'
    | 'session.output'
    | 'phone.request'
    // Daemon → the registered desktop only: whether a paired phone is attached
    // (sent on each change and right after daemon.phone.register).
    //   phone.presence → { attached: boolean }
    | 'phone.presence'
    | 'agent.event'
    // Daemon-owned agent turn, excluding boot paints and bare shell submits.
    | 'agent.turn'
    // The pane's Claude turn seems stuck (StallWatch). `data` is
    // `{ stalledSince: number | null, compactions?: number }`; null clears it.
    // `compactions` is set when the turn keeps compacting without editing.
    | 'agent.stall'
    | 'agent.critical'
    // The agent printed its own "turn interrupted" row (Claude Code fires no
    // Stop hook for an interrupted turn). `data` is `{ agent: string }`.
    | 'agent.interrupted'
    | 'activity.idle'
    | 'activity.active'
    // The agent process inside an interactive pane died (AgentProcessTracker's
    // alive->dead edge), while the pane's shell keeps running. Not a session
    // event and not a turn boundary: it is the ONLY signal that settles a pane
    // whose agent was killed without ever sending a Stop hook. `data` is
    // `{ slug: string | null }` — which agent's process the tracker was
    // watching, or null when it could not attribute one.
    //   agent.processExit → { slug: string | null }
    | 'agent.processExit'
    // The last tool an agent with no per-tool hook ran, read from its own
    // transcript (TranscriptActivityWatcher). Same meaning as a PostToolUse
    // activity line; '' clears it.
    //   agent.transcriptActivity → { activity: string }
    | 'agent.transcriptActivity'
    // An Agent Teams teammate of the pane's agent still works (its own
    // transcript, daemon/transcript/teammateActivity). Sent on every scan that
    // finds one; nothing when none works.
    //   agent.teammates → null
    | 'agent.teammates'
    // A lead turn an Agent Teams teammate's message woke, which Claude Code
    // starts without a UserPromptSubmit (#2494). Read from the lead transcript
    // (daemon/transcript/teammateWake) once per entry; `at` is the entry's time.
    //   agent.teammateWake → { at: number }
    | 'agent.teammateWake'
    // How many subagents the agent has running, read from its transcript
    // (daemon/transcript/subagentCount). Sent on change; 0 when the watch
    // ends, so a stale count never sticks.
    //   agent.subagents → { count: number }
    | 'agent.subagents'
    // The pane's last refused tool call, read from its Claude transcript
    // (daemon/transcript/toolRefusals): sent on change; null when it clears
    // (a tool that ran after it, the next prompt, another session, the pane gone).
    //   agent.refusal → { refusal: ToolRefusal | null }
    | 'agent.refusal'
    // A pane with no agent whose command waits on stdin (daemon/shellPrompt):
    // the prompt when it appears or changes, null when it clears. A `secret`
    // carries no question. `seq` orders it against daemon.shellPrompt.list.
    //   shell.prompt → ShellPromptChange ({ epoch, seq, prompt: ShellPromptSignal | null })
    | 'shell.prompt'
    | 'prompt.event'
    | 'notification.event'
    | 'cwd.changed'
    | 'title.changed'
    // X1 workspace-context sidebar (schema-freeze §2). Per-session live
    // context detected where the PTY lives:
    //   context.git   → { branch: string | null, isWorktree: boolean, absent?: true }
    //                   (absent: null branch is a known "not a repo", see GitContext)
    //   context.ports → { ports: Array<{ port: number, pid: number }> }
    | 'context.git'
    | 'context.ports'
    // Pane tree usage (shared/paneTreeUsage.ts), `sessionId` ''. Sent on each
    // sample while memory pressure is warning or worse, and once when it eases.
    //   health.paneTrees → PaneTreeUsageSnapshot
    | 'health.paneTrees'
    // A pane's process tree was paused or no longer is (shared/paneTreeUsage
    // PaneTreePausedEvent). While paused, every write to the pane is held.
    //   session.treePaused → PaneTreePausedEvent
    | 'session.treePaused'
    // The pane's input box now shows a text wmux pasted and did not submit, so
    // an Enter there sends it, or no longer does (daemon/unsentBoxWatch.ts). Additive: a main that
    // predates it ignores the type.
    //   session.unsentPaste → { inBox: boolean }
    | 'session.unsentPaste'
    // LanLink PR-2 inbound durable inbox. FIRE-AND-FORGET NUDGE ONLY — the
    // broadcast says "a remote message landed, re-pull"; it is NOT a delivery
    // guarantee. Durability + exactly-once come from the disk inbox +
    // daemon.inbox.poll cursor-pull (a message that arrives while main is dead
    // survives on disk and replays on reconnect). `data` is
    // LanLinkRemoteReceivedData ({ seq }); `sessionId` is the
    // LANLINK_SENTINEL_SESSION_ID — no PTY session backs a remote message.
    //   lanlink.remote.received → { seq: number }
    | 'lanlink.remote.received'
    // LanLink listener state may have changed (a reconcile finished, a network
    // re-read closed it). A nudge only: re-read `lanlink.status`. `data` is {}.
    | 'lanlink.status.changed'
    // Cross-host A2A link nudges (`A2aRemoteLinkEvent`, `sessionId` ''): a
    // proposal arrived or a link changed state. Re-read the link list.
    | 'a2a.remote.link.proposed'
    | 'a2a.remote.link.changed'
    // A share offer was made, received or settled (`A2aRemoteOfferEvent`). Re-read the offer list.
    | 'a2a.remote.offer.changed'
    // Cross-host A2A delivery (`sessionId` ''). `a2a.remote.inbound`: a peer's
    // task landed in the ledger, undelivered — main's RemoteA2aBridge re-pulls
    // `a2a.remote.pending` (a nudge; the pull is the guarantee). `data` is
    // A2aRemoteInboundEvent. `a2a.remote.hosts.status`: a paired PC's
    // connection state changed. `data` is A2aRemoteHostStatus.
    | 'a2a.remote.inbound'
    | 'a2a.remote.hosts.status'
    // A2A channels (a2a-channels U4) — daemon broadcasts every successful
    // post as `channel.message`. `sessionId` is not meaningful here (no
    // session owns the event) so the field is set to '' (the rest of the
    // dispatch path tolerates it; the consumer in DaemonNotificationRouter
    // reads only `data`). `data` carries the full ChannelMessageEvent
    // envelope (channelId, seq, sender, recipients, message,
    // workspaceId). Main tees this onto the in-process EventBus as a
    // WmuxEvent `channel.message`, which `events.poll` then scopes per-
    // recipient (see events.rpc.ts). Naming matches the WmuxEvent
    // counterpart 1:1; do not invent a new shape here.
    | 'channel.message'
    // A2A channels (a2a-channels A1) — daemon broadcasts catalog/membership
    // lifecycle (create/archive/join/leave/kick/invite). `sessionId` is '' and
    // `data` carries the ChannelCatalogEvent; main tees it onto the in-process
    // EventBus as a WmuxEvent `channel.catalog`, scoped per-recipient by
    // `events.poll` exactly like channel.message.
    | 'channel.catalog'
    // Channels v2 wake worker — a (channel, member) mention episode ran out
    // of nudge budget; the worker stops and HUMANS must look. `sessionId` is
    // '' and `data` carries the flat payload (channelId, channelName,
    // workspaceId = affected member ws, memberId, unread, mentionUnread).
    // Main surfaces it directly (toast + OS notification) AND tees it onto
    // the EventBus as WmuxEvent `channel.nudgeExhausted` for orchestrators.
    | 'channel.nudgeExhausted'
    // Transcript projection (from #655's daemon half) — a subscribed pane's
    // transcript grew. UNICAST, not broadcast: `data` is TranscriptAppendData
    // and carries the pane's conversation content, so the daemon writes it only
    // to the sockets that called `daemon.transcript.subscribe` (see
    // DaemonPipeServer.sendTo). `data.reset` means the file rotated or a new
    // session started and the consumer must REPLACE its rows, not append them.
    | 'transcript.appended'
    // Scheduled runs — `data` is an AutomationEvent (src/shared/automation.ts),
    // `sessionId` is ''. Carries names and states only, never prompts or output.
    | 'automation.event'
    // Chat v2 — stamped events of one pane's driver conversation. UNICAST to
    // the sockets that called `daemon.chatv2.subscribe`, like
    // transcript.appended. `sessionId` is the anchor pane id; `data` is
    // ChatV2EventsPush (src/shared/chatv2/ipc.ts).
    | 'chatv2.events';
  sessionId: string;
  data: unknown;
}

// NOTE: 'session.destroyed' is broadcast when the renderer/MCP explicitly
// closes a session (pty:dispose → DaemonSessionManager.destroySession),
// while 'session.died' is broadcast when the underlying PTY exits on its
// own. Both must clear agentStatus on the main side; only one is reliably
// observed depending on the caller path.

export interface DaemonCreateSessionParams {
  /** Internal login-tab opt-in; never inferred from a bound/inherited account. */
  wslAccountLoginEnvKey?: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME';
  wslTarget?: WslTarget;
  id: string;
  /** Absent means the home directory. */
  cwd?: string;
  /**
   * Absent means the daemon's configured default shell. Omit it to get the
   * default; do not send `''`, which only works by accident.
   */
  cmd?: string;
  /**
   * #1103 — spawn arguments for `cmd`, exactly `['-d', '<distro>']` and only
   * when `cmd` is wsl.exe (validated by isWslDistroSpawnArgs at this boundary:
   * the daemon's spawn surface is not a shell parser). Absent → no extra
   * arguments, today's behaviour.
   */
  args?: string[];
  /**
   * The fully-resolved child environment. Main builds this (resolveSpawnEnv:
   * buildSafeChildEnv + workspace-profile overlay + forced WMUX identity) and
   * the daemon replays it verbatim — NOT re-filtered daemon-side, so any key
   * main placed here is applied as-is and recovery reproduces the create-time
   * env. Trusted-env contract: the caller is responsible for filtering. The
   * daemon's one unconditional guard is that it strips its own WMUX_AUTH*
   * namespace from any supplied env, so its RPC token can never reach a child.
   */
  env?: Record<string, string>;
  /**
   * A bot worker's named secrets (shared/botSecret.ts sanitizeSecretEnv),
   * resolved by main from a single-use grant just before this create. The
   * daemon adds them to the spawned process's environment only: they are
   * never part of the session's `env`, so they are not persisted, not
   * returned by any session read, and not replayed by a recovery or a
   * supervised restart. Refused for a WSL shell.
   */
  secretEnv?: Record<string, string>;
  cols?: number;
  rows?: number;
  agent?: { role: string; teamId: string; displayName: string };
  /**
   * X8 exec-style unit: run `command` as the pane's ROOT process via a
   * non-interactive wrapper shell (systemd ExecStart semantics) instead of
   * typing it into an interactive shell. Process = unit: session.died then
   * carries the command's own exit code, and a recovery replay re-launches
   * the command itself. The wrapper binary is the daemon's choice; the
   * trust-approved bytes are exactly `command`.
   */
  exec?: { command: string };
  /** X8: arm the daemon-side PaneSupervisor for this session. */
  supervision?: DaemonSupervisionPolicy;
}

/**
 * X8 pane-supervision restart policy ('never' never reaches the daemon —
 * an unsupervised pane simply carries no policy). Persisted on the session
 * meta; restart counters stay volatile in the supervisor.
 */
export interface DaemonSupervisionPolicy {
  restart: 'on-failure' | 'always';
  limit: { burst: number; healthyUptimeSec: number };
  /**
   * Unattended reboot-survival: when true, a supervised replay (recovery /
   * restart) re-applies the pane's CAPTURED permission mode (from its
   * resumeBinding) so an unattended agent resumes without stalling at a prompt.
   * This is the EFFECTIVE, consent-gated decision — main computes it at creation
   * as `leaf.restorePermissionMode && the project's explicit unattended consent`
   * (see ProjectTrustRecord.unattended) and persists it. The daemon honors this
   * bit verbatim at replay and reads no trust file (Minimal design 2026-07-01:
   * trust is re-checked at CREATION, consistent with X6/X8 replay). Absent/false
   * → the D6 fail-safe (no bypass flag added). Only meaningful with `restart`.
   */
  restorePermissionMode?: boolean;
}

/**
 * X8: volatile per-session supervision state, exposed for surfaces
 * (sidebar badge, `wmux list --json`, supervision.changed event data).
 * Lives in the daemon's PaneSupervisor; resets on daemon restart except
 * `status`, which is persisted on the session meta.
 */
export interface SupervisionRuntime {
  status: 'armed' | 'stopped';
  /** Restarts performed this daemon lifetime. */
  restartCount: number;
  /** Consecutive short-lived runs (died before healthyUptimeSec) — the runaway-guard counter. */
  consecutiveFailures: number;
  lastExit?: { exitCode: number | null; signal?: number; at: string };
  /** Epoch ms of the pending backoff restart, when one is scheduled. */
  nextRestartAt?: number;
}

export interface DaemonSessionIdParams {
  id: string;
}

/** `daemon.destroySession`. `killTree`: also kill every process the pane's
 *  shell started and check each one exited; the reply then carries `tree`
 *  ({@link DaemonDestroySessionTree}). */
export interface DaemonDestroySessionParams extends DaemonSessionIdParams {
  killTree?: boolean;
  /** A close (main's pty:dispose, a web or phone DELETE): the processes the
   *  pane started are stopped, unless the daemon holds "Keep background
   *  processes when a pane closes" (`daemon.paneClose.set`). Never refused;
   *  the stop finishes after the answer. `killTree` wins when both are set. */
  stopTree?: boolean;
}

/** `daemon.destroySession`'s `tree`: whether every process of the pane's
 *  tree exited, and which did not. */
export type DaemonDestroySessionTree =
  | { ok: true; killed: number[] }
  | { ok: false; killed: number[]; survivors: Array<{ pid: number; reason: string; startTime?: string; startKernel?: string; unverified?: true }> };

/** Why `daemon.destroySession` refuses a `killTree` destroy (#2388): the
 *  pane's process identity is unknown, so its tree cannot be taken and the
 *  pane is left as it is. The error's message; main matches it to tell the
 *  owner why (factoryStop.ts). Bots read it too, and Close and keep folder
 *  is the owner's control only: named as theirs. */
export const UNKNOWN_ROOT_REFUSAL = "this pane's process identity isn't known yet, so it was left running and its folder is kept; the owner can close the task with Close and keep folder, which keeps the folder";

/**
 * X6 ③: persist a resume binding on a session (daemon-side, saveImmediate).
 * `id` is the daemon session id (== ptyId); `resumeBinding.sessionId` is the
 * claude conversation id captured from the hook (transcript basename).
 */
export interface DaemonSetResumeBindingParams {
  id: string;
  resumeBinding: ResumeBinding;
}

/**
 * Agent self-report (experimental): `daemon.agent.report`, which main calls
 * with the pane it resolved from a verified caller pid. A token-only string
 * method, outside the RpcMethod union; the contract lives in agentSelfReport.ts.
 */
export type { DaemonAgentReportParams, SelfReportResult as DaemonAgentReportResult } from './agentSelfReport';

export interface DaemonResizeParams {
  id: string;
  cols: number;
  rows: number;
}

// === Pane Metadata RPC types (M0-f) ===
//
// Wire-format spec for the metadata RPC surface. Lifted out of the handler
// internals so external clients can build against a documented, stable
// shape. All additions are backwards-compatible with v2.8.x clients:
//   - PaneSetMetadataParams.mergeMode / .expectedVersion are optional
//   - .merge:boolean still works and maps to mergeMode merge|replace
//   - PaneSetMetadataResult.version is an ADDITIVE field; v2.8.x readers
//     that destructure { ok, paneId, metadata } continue to compile
//   - PaneGetMetadataResult.version is additive (same rationale)
//   - PaneMetadataCapabilities surfaces in system.capabilities as an
//     object; v2.8.x boolean checks (`if (caps.features.paneMetadata)`)
//     still pass because the object is truthy

import type { PaneMetadata } from './types';

/**
 * Merge semantics for pane.setMetadata writes — see PROTOCOL.md §1.3
 * (race spec #2 — optimistic concurrency).
 *
 *   - 'merge':         patch-style; deep-merges custom one level (default)
 *   - 'replace':       full overwrite — only patch fields survive
 *   - 'replaceShared': overwrites top-level shared fields (label/role/status)
 *                      but preserves base.custom verbatim
 */
export type MetadataMergeMode = 'merge' | 'replace' | 'replaceShared';

export interface PaneSetMetadataParams {
  /** Omit to target active leaf in caller's workspace (resolved via pane.resolveActiveLeaf). */
  paneId?: string;
  /** External MCP callers should pass this so writes stay scoped to their workspace. */
  workspaceId?: string;
  label?: string;
  role?: string;
  status?: string;
  custom?: Record<string, string>;
  /**
   * Legacy boolean — kept for v2.8.x client compatibility.
   * true → merge, false → replace. Equivalent to `mergeMode: 'merge'` / `'replace'`.
   * When both `merge` and `mergeMode` are present, `mergeMode` wins.
   */
  merge?: boolean;
  /** v2.9.0+ — explicit merge semantics. Overrides legacy `merge` when present. */
  mergeMode?: MetadataMergeMode;
  /**
   * v2.9.0+ — optimistic concurrency guard. If the pane's current version
   * differs, the server returns VERSION_CONFLICT and does not mutate.
   * Omit for unconditional writes (legacy v2.8.x behavior).
   */
  expectedVersion?: number;
}

export interface PaneSetMetadataResult {
  ok: true;
  paneId: string;
  metadata: PaneMetadata;
  /** v2.9.0+ — post-commit monotonic version. */
  version: number;
}

export interface PaneGetMetadataParams {
  paneId?: string;
  workspaceId?: string;
}

export interface PaneGetMetadataResult {
  paneId: string;
  metadata: PaneMetadata;
  /** v2.9.0+ — current monotonic version for this pane. */
  version: number;
}

export interface PaneClearMetadataParams {
  paneId?: string;
  workspaceId?: string;
}

export interface PaneClearMetadataResult {
  ok: true;
  paneId: string;
  /** v2.9.0+ — version after the clear (bumped monotonically). */
  version: number;
}

/**
 * Surface form of features.paneMetadata in system.capabilities (M0-f).
 * Truthy in boolean context — v2.8.x clients that wrote
 * `if (caps.features.paneMetadata)` continue to work because a non-null
 * object is truthy. v2.9.0+ clients can inspect `optimisticConcurrency`
 * and `mergeModes` to feature-detect the M0 surface.
 */
export interface PaneMetadataCapabilities {
  optimisticConcurrency: true;
  mergeModes: readonly MetadataMergeMode[];
}

/**
 * JSON-RPC error code returned when `pane.setMetadata.expectedVersion`
 * does not match the pane's current version. Exported for clients that
 * want to type-narrow on the error code; the current RpcRouter envelope
 * only surfaces an error message string (with `currentVersion=N` embedded
 * for retry), so this code is informational until the envelope grows
 * structured error data.
 */
export const RPC_VERSION_CONFLICT = -32001 as const;

// === MCP Plugin Identity RPC types (Phase 2.1, v2.10+) ===
//
// Two record-only RPCs that wire per-client identity through the substrate.
// Enforcement is intentionally absent in this revision — handlers persist
// declared state to `~/.wmux/plugin-trust.json` and return the recorded
// identity. A follow-up PR will introduce permission checks at the three
// remaining enforcement points (method dispatch, metadata path write,
// event subscription).

/**
 * Trust state for a plugin entry in `~/.wmux/plugin-trust.json`.
 *
 *   - 'unconfirmed' — recorded by `mcp.identify` or `mcp.declarePermissions`,
 *                     not yet shown to the user (no prompt UI in this PR)
 *   - 'trusted'     — user approved the declared capability set (future PR)
 *   - 'denied'      — user rejected the plugin (future PR)
 *   - 'legacy'      — observed via RPC traffic without a clientName envelope
 *                     (pre-v2.10 callers, or non-MCP RPC clients)
 */
export type PluginTrustStatus = 'unconfirmed' | 'trusted' | 'denied' | 'legacy';

export interface PluginIdentityRecord {
  name: string;
  version?: string;
  declaredCapabilities?: string[];
  rationale?: string;
  status: PluginTrustStatus;
  firstSeen: number;
  lastSeen: number;
}

export interface McpIdentifyParams {
  name: string;
  version?: string;
}

export interface McpIdentifyResult {
  ok: true;
  identity: PluginIdentityRecord;
}

export interface McpDeclarePermissionsParams {
  permissions: string[];
  rationale?: string;
}

/**
 * Per-entry rejection surfaced through `McpDeclarePermissionsResult` when
 * the declaration is rejected. Plugins can map `index` back to the entry
 * they sent, see the original (possibly non-string) value, and render the
 * reason inline next to it. `index = -1` is reserved for the top-level
 * "permissions is not an array" error which has no per-entry context.
 */
export interface PermissionRejection {
  index: number;
  permission: unknown;
  reason: string;
}

/**
 * Result of `mcp.declarePermissions`. The union shape lets plugins receive
 * structured per-entry feedback on rejection without the wire envelope
 * having to grow JSON-RPC error-data support. Acceptance carries the
 * identity record and the echoed capability list; rejection carries one
 * `PermissionRejection` per malformed entry. Whole-declaration rejection
 * is preserved — `accepted` only appears when every entry parsed.
 */
export type McpDeclarePermissionsResult =
  | {
      ok: true;
      identity: PluginIdentityRecord;
      /**
       * Parsed permission echoes — useful for clients verifying that wmux
       * accepted the grammar they sent. Order matches `params.permissions`.
       */
      accepted: string[];
    }
  | {
      ok: false;
      errors: PermissionRejection[];
    };

// ─── Cross-host A2A control plane (`a2a.remote.*`) ──────────────────────────
//
// Machine-local daemon control-pipe RPCs behind Settings → LAN. `wmux.internal`
// in the capability map: no plugin or MCP caller can declare them.

import type {
  A2aEndpointKind,
  A2aExposedPane,
  A2aExposureV1,
  A2aLinkOfferRecordV1,
  A2aLinkRecordV1,
  A2aLinkState,
  A2aOfferEndReason,
  A2aOfferState,
  A2aPeerRecordV1,
  A2aRemoteErrorCode,
  A2aRemoteHostRecordV1,
} from './a2aRemote';
import type { TailscaleCheckItem } from './web';
import type { ListenProblemReport } from './netListen';

/** `a2a.remote.status` (and the echo of `a2a.remote.configure`). */
export interface A2aRemoteStatus {
  enabled: boolean;
  /** The port the listener uses (configured, or the default). */
  port: number;
  listening: boolean;
  /** This PC's identity; null until it has been loaded once. */
  hostId: string | null;
  name: string;
  fingerprint256: string | null;
  /** Why the listener is not running although enabled (bind or identity failure). */
  lastError: string | null;
  /**
   * The failed bind's error code (EADDRINUSE, EACCES, EADDRNOTAVAIL…) and the
   * port it tried, so the UI can say what holds the port. Null for an
   * identity or TLS failure. Absent from an older daemon.
   */
  lastErrorCode?: string | null;
  lastErrorPort?: number | null;
  /** Epoch ms of the last connection from another machine since the listener started. Absent from an older daemon. */
  inboundSeenAt?: number | null;
  inboundCount?: number;
}

/** `a2a.remote.pair.begin` */
export interface A2aRemotePairBeginResult {
  invite: string;
  /** Epoch ms. */
  expiresAt: number;
  /** The addresses the invite offers, in the order the other PC tries them. */
  addresses: string[];
  /** Those of `addresses` that are this PC's tailnet (Tailscale) addresses. Absent from an older daemon. */
  tailnet?: string[];
}

/** `a2a.remote.pair.status` */
export interface A2aRemotePairStatus {
  active: boolean;
  expiresAt: number | null;
  attemptsLeft: number;
  /**
   * Epoch ms until which some address is locked out after repeated failures
   * (even the right code from it is refused until then); null when none is.
   */
  lockedUntil: number | null;
}

/** Why `a2a.remote.join` failed, worded for the person pasting the invite. */
export type A2aRemoteJoinError =
  /** The invite string does not parse. */
  | 'invite-invalid'
  /** The invite points at this PC. */
  | 'self'
  /** The PC answered with another certificate: a different PC, or its identity was renewed — get a new invite. */
  | 'fingerprint-mismatch'
  /** The PC refused the connection: A2A is off there or the port is wrong. */
  | 'connect-refused'
  /** No answer in time: likely a firewall, or the PC is offline. */
  | 'timeout'
  /** The host name in the invite does not resolve. */
  | 'not-found'
  /** The invite expired, was cancelled, or ran out of attempts. */
  | 'code-expired'
  /** The code does not match the PC's open invite. */
  | 'code-invalid'
  /** Two pairings for this PC raced on that PC; try again. */
  | 'already-paired'
  /** Too many failed attempts from this PC; wait a little and retry. */
  | 'rate-limited'
  /** The PC answered something this version does not understand. */
  | 'protocol'
  /** Anything else (network failure mid-request, local store failure). */
  | 'failed';

/** `a2a.remote.join` */
export type A2aRemoteJoinResult =
  | { ok: true; host: A2aRemoteHostRecordV1 }
  | {
      ok: false;
      error: A2aRemoteJoinError;
      detail?: string;
      /** For `rate-limited`: how long until the other PC accepts another try. */
      retryAfterMs?: number;
    };

/** `a2a.remote.hosts.list` — PCs this PC joined. Never carries a credential. */
export interface A2aRemoteHostsListResult {
  hosts: A2aRemoteHostRecordV1[];
}

/** `a2a.remote.hosts.remove` */
export interface A2aRemoteHostsRemoveResult {
  /** Removed here (false: it was not paired). */
  ok: boolean;
  /** The other PC confirmed it revoked this PC's pairing too. */
  remoteRevoked: boolean;
}

/** `a2a.remote.peers.list` — PCs that joined this PC (revoked ones included). */
export interface A2aRemotePeersListResult {
  peers: A2aPeerRecordV1[];
}

// ─── Tailnet discovery (`a2a.remote.discover.*`) ────────────────────────────
//
// Receiving side: "make this PC discoverable" opens a 5-minute window in which
// this PC's own user's tailnet devices can find it and ask to pair; the card
// shows Tailscale's identity of the asking device and a 6-digit code, and the
// human allows or denies. Requesting side: "find PCs" scans the tailnet,
// `connect` asks one, and both screens show the same code. Every method is
// `wmux.internal`; nothing is pushed, the renderer polls `status` and
// `outgoing.status` while a window or an outgoing request is live.

/** `a2a.remote.discover.open` params. */
export interface A2aDiscoverOpenParams {
  /** Turn A2A on when it is off ("Turn on and make discoverable"). Without it an off A2A refuses `a2a-off`. */
  turnOn?: boolean;
}

/** Why `a2a.remote.discover.open` did not open a window. */
export type A2aDiscoverOpenRefusal =
  /** Tailscale is not ready on this PC; `check` is the failed checklist item, with its fix. */
  | 'tailscale-not-ready'
  /** Tailscale runs but this PC has no tailnet IPv4. */
  | 'no-tailnet-ipv4'
  /** Another network interface uses the tailnet's address range (a CGNAT LAN), so a source address cannot prove a tailnet device. */
  | 'tailnet-range-on-lan'
  /** `tailscale whois --json` does not answer here: Tailscale needs an update. */
  | 'tailscale-whois-unsupported'
  /** A2A is off and `turnOn` was not set. */
  | 'a2a-off'
  /** The A2A listener could not start; `listen` says why. */
  | 'listen-failed'
  /** Stopped (`close`), or the connection that asked went away, before the window opened; A2A is as it was. */
  | 'cancelled';

/** `a2a.remote.discover.open` */
export type A2aDiscoverOpenResult =
  | { ok: true; status: A2aDiscoverStatus }
  | {
      ok: false;
      reason: A2aDiscoverOpenRefusal;
      /** For `tailscale-not-ready`. */
      check?: TailscaleCheckItem;
      /** For `listen-failed`: the listener's own error, as `a2a.remote.status` reports it. */
      listen?: {
        port: number;
        lastError: string | null;
        lastErrorCode: string | null;
        lastErrorPort: number | null;
        /**
         * For a failed bind: what `net.listenProblem` would say (the holder,
         * a port that looked free), taken before A2A was turned off again,
         * after which `net.listenProblem` has nothing to report.
         */
        report?: ListenProblemReport;
      };
    };

/** Why a discovery window ended. */
export type A2aDiscoverEndReason =
  /** Its 5 minutes ran out. */
  | 'timeout'
  /** Stop (`a2a.remote.discover.close`). */
  | 'stopped'
  /** The app connection that opened it went away. */
  | 'disconnected'
  /** A request was allowed and the other PC paired. */
  | 'paired'
  /** A request was allowed but the other PC did not pair within 60 s. */
  | 'grant-expired'
  /** A request was allowed but the pairing could not be completed. */
  | 'failed'
  /** More than 10 identified requests reached it. */
  | 'too-many-requests'
  /** The A2A listener stopped or moved to another port. */
  | 'listener-stopped';

/** The asking PC as Tailscale identifies it (whois), never as it names itself. */
export interface A2aDiscoverDevice {
  /** Tailscale's device name. */
  name: string;
  /** MagicDNS name; '' when none. */
  dnsName: string;
  /** Tailscale login of its owner. */
  login: string;
  /** As Tailscale reports it (`windows`, `macOS`, `linux`). */
  os: string;
  /** Its tailnet IPv4. */
  ip: string;
}

/** The request on the card. Present only once the asking PC revealed its nonce. */
export interface A2aDiscoverIncoming {
  requestId: string;
  /** `deciding`: Allow / Deny. `allowed`: waiting for the other PC to finish (at most 60 s). */
  state: 'deciding' | 'allowed';
  device: A2aDiscoverDevice;
  /** The 6 digits both screens show, zero-padded. */
  code: string;
  /** Epoch ms the card (`deciding`) or the pairing code (`allowed`) runs out. */
  expiresAt: number;
  /** The asking PC already holds a pairing here under this name; Allow replaces it. */
  replaces?: string;
}

/** How the last request that ended without a pairing ended, for the line under the window. */
export interface A2aDiscoverLastOutcome {
  outcome: 'denied' | 'withdrawn' | 'expired' | 'refused';
  /** For `refused`. */
  reason?: 'unidentified' | 'other-user' | 'self';
  /** For a request that reached the card. */
  device?: A2aDiscoverDevice;
  ip: string;
  /** Epoch ms. */
  at: number;
}

/** `a2a.remote.discover.status` (also the `status` of an opened window). */
export interface A2aDiscoverStatus {
  open: boolean;
  /** Epoch ms the window ends on its own; null when closed. */
  expiresAt: number | null;
  /** The name tailnet devices see: this PC's machine name. */
  name: string;
  /** This window turned A2A on; it turns it off again if it ends without a pairing. */
  turnedOn: boolean;
  incoming: A2aDiscoverIncoming | null;
  /** Cleared when the next window opens. */
  lastOutcome: A2aDiscoverLastOutcome | null;
  /** How the last window ended; null while one is open or when none ran since the daemon started. */
  ended: {
    reason: A2aDiscoverEndReason;
    /** Epoch ms. */
    at: number;
    /** For `paired`: the PC that joined. */
    peer?: { hostId: string; name: string };
  } | null;
}

/** `a2a.remote.discover.decide` params. */
export interface A2aDiscoverDecideParams {
  requestId: string;
  allow: boolean;
}

/** `a2a.remote.discover.decide`. `ok` false: that request is no longer on the card. */
export interface A2aDiscoverDecideResult {
  ok: boolean;
  status: A2aDiscoverStatus;
}

/**
 * `a2a.remote.discover.close`: the status once the window ended (and A2A was
 * turned off again, when the window had turned it on). Closing no window is
 * a no-op answered the same way.
 */
export type A2aDiscoverCloseResult = A2aDiscoverStatus;

/** One PC `a2a.remote.discover.scan` found. */
export interface A2aDiscoverPc {
  /** Its tailnet IPv4: the only key `connect` takes. */
  ip: string;
  /** Tailscale's name for the device. */
  device: string;
  /** MagicDNS name; '' when none. */
  dnsName: string;
  /** As Tailscale reports it (`windows`, `macOS`, `linux`). */
  os: string;
  /** Tailscale login of its owner (only this PC's own user's devices are listed). */
  login: string;
  /** The name its wmux answered with. */
  name: string;
  /** Its wmux version. */
  version: string;
  /**
   * `ready`: can be asked. `version-mismatch`: speaks another protocol ("needs
   * the same wmux version"). `stale`: missed the last two scans ("No longer
   * discoverable"); a third miss drops it.
   */
  state: 'ready' | 'version-mismatch' | 'stale';
  /** Its certificate belongs to a PC this one already joined ("Already connected"); connecting again re-pairs. */
  alreadyConnected: boolean;
}

/** `a2a.remote.discover.scan` */
export type A2aDiscoverScanResult =
  | {
      ok: true;
      pcs: A2aDiscoverPc[];
      /** Devices asked ("N devices checked"). */
      checked: number;
      /** Tailnet devices not asked, by why. */
      skipped: {
        offline: number;
        /** Phones and tablets. */
        mobile: number;
        /** Another user's, shared in, or tagged. */
        otherUser: number;
        /** No tailnet IPv4, or an OS wmux does not run on. */
        unsupported: number;
        /** Past the 64-device cap. */
        overCap: number;
      };
    }
  | { ok: false; reason: 'tailscale-not-ready'; check: TailscaleCheckItem }
  | { ok: false; reason: 'no-tailnet-ipv4' }
  /** Another network interface uses the tailnet's address range (a CGNAT LAN); discovery is off here. */
  | { ok: false; reason: 'tailnet-range-on-lan' };

/** `a2a.remote.discover.connect` params. */
export interface A2aDiscoverConnectParams {
  /** A PC's `ip` from the last scan; nothing else is accepted. */
  ip: string;
}

/** Why `a2a.remote.discover.connect` did not reach the code. */
export type A2aDiscoverConnectError =
  /** Not a PC of the last scan, or it went stale. */
  | 'not-found'
  | 'version-mismatch'
  /** This PC is already asking another one. */
  | 'outgoing-busy'
  /** The other PC is deciding another request; `retryAfterMs`. */
  | 'busy'
  /** Too many requests to that PC; `retryAfterMs` when it says. */
  | 'rate-limited'
  /** The other PC refused; `reason` says why. */
  | 'refused'
  /** The other PC is no longer discoverable. */
  | 'gone'
  /** It answered with another certificate than the scan saw. */
  | 'fingerprint-mismatch'
  | 'timeout'
  | 'connect-refused'
  | 'protocol'
  | 'failed';

/** `a2a.remote.discover.connect` */
export type A2aDiscoverConnectResult =
  | {
      ok: true;
      sessionId: string;
      /** The 6 digits to show, zero-padded. */
      code: string;
      /** Epoch ms the other PC's card runs out. */
      expiresAt: number;
    }
  | {
      ok: false;
      error: A2aDiscoverConnectError;
      /** For `refused`. */
      reason?: 'unidentified' | 'other-user' | 'denied' | 'self';
      retryAfterMs?: number;
      detail?: string;
    };

/** Where this PC's one outgoing request stands. */
export type A2aDiscoverOutgoingState =
  | 'idle'
  /** `connect` is running (request and reveal). */
  | 'asking'
  /** The code is shown; waiting for the other PC's human. */
  | 'waiting'
  /**
   * The other PC allowed; this PC's human confirms the code matches
   * (`outgoing.confirm`) before anything pairs. Unconfirmed until
   * `expiresAt`, it ends `expired`.
   */
  | 'confirm'
  /** Confirmed: pairing as an invite join would. */
  | 'joining'
  | 'joined'
  | 'denied'
  /** The other PC's card ran out. */
  | 'expired'
  /** The other PC stopped being discoverable. */
  | 'gone'
  /** The join failed (`error`), or the other PC could not complete it. */
  | 'failed'
  | 'cancelled';

/** `a2a.remote.discover.outgoing.status` */
export interface A2aDiscoverOutgoingStatus {
  state: A2aDiscoverOutgoingState;
  sessionId: string | null;
  /** The PC asked, as the scan listed it. */
  pc: A2aDiscoverPc | null;
  code: string | null;
  /** Epoch ms the other PC's card (`waiting`) or its allowance (`confirm`) runs out. */
  expiresAt: number | null;
  /** For `joined`. */
  host?: A2aRemoteHostRecordV1;
  /** For `failed`: worded like an invite join's error (`settings.a2aRemoteJoinError.*`). */
  error?: A2aRemoteJoinError;
  detail?: string;
}

/**
 * `a2a.remote.discover.outgoing.cancel`: the outgoing status after the cancel
 * (the other PC is told best effort). Nothing to cancel is a no-op answered
 * the same way.
 */
export type A2aDiscoverOutgoingCancelResult = A2aDiscoverOutgoingStatus;

/**
 * `a2a.remote.discover.outgoing.confirm` (no params): this PC's human
 * confirmed the code matches the other PC's; only then does it pair. Outside
 * `confirm` it changes nothing. Answers the outgoing status after it.
 */
export type A2aDiscoverOutgoingConfirmResult = A2aDiscoverOutgoingStatus;

/**
 * What the Tailscale tab's "This PC" section renders (receiving side). The
 * renderer derives it from `a2a.remote.status`, the Tailscale check,
 * `a2a.remote.discover.open`'s refusal and `a2a.remote.discover.status`.
 */
export type A2aDiscoverReceiveView =
  /** Not discoverable. `a2aOff`: the button reads "Turn on and make discoverable". */
  | { kind: 'idle'; a2aOff: boolean }
  | { kind: 'tailscale-not-ready'; check: TailscaleCheckItem }
  | { kind: 'no-tailnet-ipv4' }
  /** Discovery cannot work here: a CGNAT LAN, or a Tailscale too old for `whois --json` ("Update Tailscale"). */
  | { kind: 'unavailable'; reason: 'tailnet-range-on-lan' | 'tailscale-whois-unsupported' }
  | { kind: 'starting' }
  | { kind: 'listen-failed'; port: number; lastError: string | null; lastErrorCode: string | null }
  /** "as <name>", the m:ss countdown, Stop, and the note that tailnet devices see the name and version. */
  | { kind: 'discoverable'; name: string; expiresAt: number }
  /** The card: whois identity, the code, Deny / Allow. */
  | { kind: 'approval'; incoming: A2aDiscoverIncoming }
  /** Allowed; the other PC is finishing. */
  | { kind: 'allowed'; incoming: A2aDiscoverIncoming }
  /** Paired: the existing `joined` view. */
  | { kind: 'paired'; peer: { hostId: string; name: string } }
  | { kind: 'grant-expired' }
  /** The window stays open (`expiresAt`) after a Deny. */
  | { kind: 'denied'; device: A2aDiscoverDevice; expiresAt: number | null }
  /** A request Tailscale could not identify, or another user's (a muted line, no buttons). */
  | { kind: 'refused'; reason: 'unidentified' | 'other-user' | 'self'; ip: string; expiresAt: number | null }
  | { kind: 'ended'; reason: 'timeout' | 'stopped' | 'disconnected' | 'failed' | 'too-many-requests' | 'listener-stopped' };

/**
 * What the Tailscale tab's "PCs found on your tailnet" section renders
 * (requesting side). The renderer derives it from `scan`, `connect` and
 * `outgoing.status`. Greyed rows (stale, version mismatch) are `pc.state`.
 */
export type A2aDiscoverRequestView =
  /** "Find PCs". Nothing is probed before it is pressed. */
  | { kind: 'idle' }
  | { kind: 'tailscale-not-ready'; check: TailscaleCheckItem }
  | { kind: 'no-tailnet-ipv4' }
  /** A LAN here uses the tailnet's address range: discovery cannot tell tailnet devices apart. */
  | { kind: 'unavailable'; reason: 'tailnet-range-on-lan' }
  /** Scanning; `pcs` keeps the last results on a re-scan. */
  | { kind: 'searching'; pcs: A2aDiscoverPc[] }
  | { kind: 'results'; pcs: A2aDiscoverPc[]; checked: number }
  /** "N devices checked" plus a hint. */
  | { kind: 'empty'; checked: number }
  | { kind: 'asking'; pc: A2aDiscoverPc }
  /** The code, the countdown, Cancel. */
  | { kind: 'waiting'; pc: A2aDiscoverPc; code: string; expiresAt: number }
  /** The other PC allowed: "Is it the same code?" and Confirm (`outgoing.confirm`) or Cancel, with the countdown. */
  | { kind: 'confirm'; pc: A2aDiscoverPc; code: string; expiresAt: number }
  | { kind: 'joining'; pc: A2aDiscoverPc }
  /** `joinedA2a`, then "Link a pane now". */
  | { kind: 'joined'; host: A2aRemoteHostRecordV1 }
  | { kind: 'denied'; pc: A2aDiscoverPc }
  | { kind: 'timed-out'; pc: A2aDiscoverPc }
  /** "No longer discoverable". */
  | { kind: 'gone'; pc: A2aDiscoverPc }
  | { kind: 'busy'; pc: A2aDiscoverPc; retryAfterMs?: number }
  /** The other PC refused before showing a card (could not identify this PC, another user, or denied earlier). */
  | { kind: 'refused'; pc: A2aDiscoverPc; reason: 'unidentified' | 'other-user' | 'denied' | 'self' }
  | { kind: 'join-error'; pc: A2aDiscoverPc; error: A2aRemoteJoinError; detail?: string };

// ─── Cross-host A2A exposure and links (`a2a.remote.exposure.*`, `.links.*`) ─

/**
 * Daemon -> app nudges about links (`DaemonEvent.data`, forwarded to the
 * renderer on `IPC.A2A_REMOTE_LINK_EVENT`). A nudge only: the receiver
 * re-reads `a2a.remote.links.list`.
 */
export type A2aRemoteLinkEvent =
  /** Another PC proposed a link to one of this PC's panes: our human decides. */
  | { type: 'a2a.remote.link.proposed'; linkId: string }
  | { type: 'a2a.remote.link.changed'; linkId: string; state: A2aLinkState };

/**
 * Daemon -> app nudge about a share offer (`DaemonEvent.data`): one was
 * shared, received, accepted or ended. `linkId` names the link an accepted
 * offer made. A nudge only: re-read `a2a.remote.offers.list`.
 */
export interface A2aRemoteOfferEvent {
  type: 'a2a.remote.offer.changed';
  offerId: string;
  side: 'out' | 'in';
  state: A2aOfferState;
  linkId?: string;
}

/** `a2a.remote.offers.list` — this PC's shares and the ones it received. */
export interface A2aRemoteOffersListResult {
  offers: A2aLinkOfferRecordV1[];
}

/** Why a share could not be made (`a2a.remote.offers.create`). */
export type A2aRemoteOfferCreateError =
  /** That PC did not join this one (or its pairing was revoked). */
  | 'not-paired'
  /** That PC has not connected since this PC's wmux started, so what it supports is unknown. */
  | 'not-connected'
  /** That PC runs a wmux without share offers. */
  | 'receiver-unsupported'
  /** The pane already has a live link with that PC. */
  | 'already-linked'
  | 'bad-request'
  | 'conflict'
  | 'unavailable';

/** `a2a.remote.offers.create`. `existing`: the pane was already shared with that PC; nothing new was sent. */
export type A2aRemoteOfferCreateResult =
  | { ok: true; offer: A2aLinkOfferRecordV1; existing?: true }
  | { ok: false; error: A2aRemoteOfferCreateError; message?: string };

/** The renderer's share request (`IPC.A2A_REMOTE_OFFERS_CREATE`): main adds the pane's display fields. */
export interface A2aRemoteOfferShareParams {
  hostId: string;
  workspaceId: string;
  paneId: string;
  allow: { outbound: boolean; inbound: boolean };
}

/** `a2a.remote.offers.accept`: this PC's pane to link the shared one with, and the directions (only narrower than offered). */
export interface A2aRemoteOfferAcceptParams {
  offerId: string;
  local: { kind: 'pane'; workspaceId: string; paneId: string; label?: string; workspaceName?: string; gitRemote?: string };
  allow: { outbound: boolean; inbound: boolean };
}

/** `a2a.remote.offers.withdraw` / `.decline` / `.accept`. */
export type A2aRemoteOfferResult =
  | { ok: true; offer: A2aLinkOfferRecordV1; link?: A2aLinkRecordV1 }
  | {
      ok: false;
      error: A2aRemoteCallError | 'unknown-offer';
      message?: string;
      /** For `offer-closed`: why the sharer no longer takes it. */
      reason?: A2aOfferEndReason;
      /** Sent, no answer: it may have reached that PC; Check settles it. */
      uncertain?: true;
    };

/**
 * One paired PC's delivery connection (`a2a.remote.hosts.status`, and the
 * daemon event of the same name). `joiner`: this PC dials that one (it is in
 * the remote-host store); `server`: that PC dials this one. Connected means
 * the stream is up — the joiner holds it open, the server is serving it.
 * `identity-changed`: the other PC answered with another certificate; nothing
 * was sent and the pairing must be redone.
 */
export interface A2aRemoteHostStatus {
  hostId: string;
  name: string;
  role: 'joiner' | 'server';
  state: 'connected' | 'connecting' | 'disconnected' | 'identity-changed';
  /** Messages still owed to that PC (pending or outcome-unknown). */
  pending: number;
  /** ISO time the stream last came up. */
  connectedAt?: string;
  lastError?: string;
  /**
   * What that PC advertised on its latest streams with this one, in either
   * role: as a joiner (`A2A_FEATURES_HEADER`) and as a server (the stream
   * `hello`). Absent until one connects after this PC's wmux started.
   */
  features?: string[];
}

/** `a2a.remote.hosts.status` */
export interface A2aRemoteHostsStatusResult {
  hosts: A2aRemoteHostStatus[];
}

/** Remote work held for a person (`a2a.remote.held`): the ledger tasks. */
export interface A2aRemoteHeldListResult {
  tasks: import('./types').Task[];
}

/** A person's "deliver to the pane as it is now" on a held remote task. */
export interface A2aRemoteHeldRetryResult {
  ok: boolean;
  results: Array<{ messageId?: string; outcome: 'delivered' | 'not-delivered' | NonNullable<import('./a2aRemote').A2aRemoteTaskMarkerV1['held']> }>;
  error?: string;
}

/** A person's reject of a held remote task (`a2a.remote.rejectHeld`). */
export type A2aRemoteHeldRejectResult =
  | { ok: true; taskId: string; state: 'failed' | 'canceled'; queued: boolean }
  | { ok: false; error: string };

/** One pane the app offers for exposure (`a2a.remote.exposure.publish`); main adds the git fields. */
export type A2aExposureCandidate = A2aExposedPane;

/** `a2a.remote.exposure.list` — every PC's exposure (what main publishes candidates for). */
export interface A2aRemoteExposureListResult {
  exposures: A2aExposureV1[];
}

/** `a2a.remote.exposure.get` — null when nothing is exposed to that PC. */
export interface A2aRemoteExposureGetResult {
  exposure: A2aExposureV1 | null;
}

/** `a2a.remote.exposure.set`: `conflict` when the saved list was not the `expected` one (nothing written). */
export interface A2aRemoteExposureSetResult extends A2aRemoteExposureGetResult {
  conflict?: true;
}

/**
 * Why a call that reaches the other PC failed. The `A2aRemoteErrorCode`
 * values are what the other PC answered; the rest happened on the way.
 */
export type A2aRemoteCallError =
  | A2aRemoteErrorCode
  /** This PC is not paired with that PC (or its credential is gone). */
  | 'not-paired'
  /** No address answered: the PC is off, A2A is off there, or a firewall. */
  | 'unreachable'
  /** That PC answered with another certificate: pair again. */
  | 'fingerprint-mismatch'
  | 'timeout'
  /** The link is not in a state this action applies to. */
  | 'invalid-state'
  | 'failed';

/** `a2a.remote.hosts.exposed` — a paired server's panes, as it shows them to this PC. */
export type A2aRemoteHostsExposedResult =
  | { ok: true; panes: A2aExposedPane[] }
  | { ok: false; error: A2aRemoteCallError };

/** `a2a.remote.links.list` */
export interface A2aRemoteLinksListResult {
  links: A2aLinkRecordV1[];
}

/**
 * `a2a.remote.links.propose|accept|reject|revoke|refresh`. `remoteNotified`
 * (revoke from the joiner side) says whether the other PC confirmed.
 */
export type A2aRemoteLinkResult =
  | { ok: true; link: A2aLinkRecordV1; remoteNotified?: boolean }
  /**
   * `uncertain` (propose only): the request went out but no answer came back,
   * so the other PC may hold it. `link` stays `proposed-out` here; Check
   * (`refresh`) settles it.
   */
  | { ok: false; error: A2aRemoteCallError; message?: string; uncertain?: boolean; link?: A2aLinkRecordV1 };

/** One end of a joiner's proposal; names and repo are display only on the other PC. */
export interface A2aRemoteProposePane {
  kind: A2aEndpointKind;
  workspaceId: string;
  /** A pane end only; absent for Moa (`brain`). */
  paneId?: string;
  label?: string;
  workspaceName?: string;
  gitRemote?: string;
}

/** `a2a.remote.links.propose` params. */
export interface A2aRemoteLinkProposeParams {
  hostId: string;
  /** Both ends must be the same kind (`isAllowedEndpointPair`). */
  local: A2aRemoteProposePane;
  remote: A2aRemoteProposePane;
  /** From THIS PC's point of view. */
  allow: { outbound: boolean; inbound: boolean };
}

/** `a2a.remote.local.paneGone` params: a bound pane or workspace went away here. */
export interface A2aRemotePaneGoneParams {
  workspaceId: string;
  /** Absent for `workspace-gone` (every pane of it) and for `endpoint: 'brain'`. */
  paneId?: string;
  reason: 'pane-closed' | 'pane-moved' | 'workspace-gone';
  /**
   * 'brain': this PC's Moa went away (Moa turned off, or its HQ is gone):
   * only the Moa links on HQ `workspaceId` break, as `workspace-gone`.
   */
  endpoint?: 'brain';
}

/**
 * Renderer -> main (`IPC.A2A_REMOTE_SNAPSHOT`): every workspace and pane of
 * this window, exposed or not. Main diffs consecutive snapshots for gone or
 * moved panes (`a2a.remote.local.paneGone`) and publishes the panes of
 * exposed workspaces, with their git remote, as `a2a.remote.exposure.publish`.
 */
export interface A2aRemotePaneSnapshot {
  workspaces: Array<{
    id: string;
    name: string;
    panes: Array<{ paneId: string; label?: string; agent?: string; cwd?: string; gitBranch?: string }>;
  }>;
  /** This PC's Moa: present while Moa is on and its HQ workspace exists. */
  brain?: { workspaceId: string; name: string };
  /**
   * How sure the renderer is about Moa: 'present' (brain above), 'off'
   * (turned off, or no HQ: its links may break), 'unknown' (state not read
   * yet, or the HQ briefly missing: keep the last known Moa for a while).
   */
  brainState?: 'present' | 'off' | 'unknown';
  /** Sent once the saved session is restored: an empty tree then is real. */
  sessionRestored?: true;
}
