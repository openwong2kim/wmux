// Single declarative source of truth: which capability gates each RPC method,
// and (when applicable) how to extract path strings from request params for
// the path-glob check.
//
// Phase 2.2 design (plan D1/D2): the central gate at RpcRouter.dispatch
// resolves both the capability check AND the path check from this table.
// `Record<RpcMethod, RequiredCapability>` makes a new RPC method without an
// entry a TypeScript compile-time error — "I added a method but forgot to
// gate it" surfaces in `tsc --noEmit`, not in code review.
//
// Capability layer vs method layer (spec §3.5):
//   - capability names come from KNOWN_CAPABILITIES in permissionGrammar.ts
//     (`events.subscribe`, `terminal.read`, ...)
//   - RPC methods are the wire names (`events.poll`, `input.readScreen`, ...)
// One capability can gate several methods (e.g. `terminal.read` gates both
// `input.readScreen` and `terminal.readEvents`).
//
// Identity bootstrap (`mcp.identify`, `mcp.declarePermissions`) appears in
// the table with `capability: null` rather than being a hard-coded enforcer
// special case (architect-reviewer + backend-architect both flagged this in
// the plan-review pass — the table stays single-source-of-truth even for
// "no gate" methods).
//
// Internal-only surfaces (daemon control, surface arrangement) map to the
// reserved `wmux.internal` capability. The permissionGrammar reserves the
// `wmux.` prefix, so no plugin can ever declare it. Only wmux's own curated lanes reach these methods: legacy
// callers (no `clientName` envelope) used to grandfather through, and are
// refused since #1111 closed that lane.

import type { RpcMethod } from '../../shared/rpc';

/**
 * Capability declared by a plugin (matched against KNOWN_CAPABILITIES in
 * permissionGrammar.ts at parse time) or one of two sentinels:
 *   - `null`             — method is bootstrap-exempt; no capability needed
 *   - `'wmux.internal'`  — substrate-internal method; reserved prefix, no
 *                          plugin can ever satisfy this. Reached only through
 *                          wmux's curated lanes (renderer operator, commander,
 *                          first-party / CLI / hook-bridge / statusline); a
 *                          legacy (no envelope) caller is refused since #1111.
 */
export type RequiredCapabilityName = string | null;
export type CapabilityResolver = (params: Record<string, unknown>) => RequiredCapabilityName;

/**
 * Extracts the path strings being touched by a request, for the path-glob
 * check. Return types:
 *   - `undefined`           — method has no path to check (capability-only gate)
 *   - `string`              — single path (single-path methods like pane.setMetadata)
 *   - `string[]`            — multiple paths (e.g. events.poll with `types: [...]`)
 *
 * The `'handler-resolves'` sentinel reserves an escape hatch for methods
 * whose path can only be known after handler-side resolution (e.g. when a
 * `paneId` must be looked up to determine its workspace before the path is
 * knowable). Such handlers MUST call `PermissionEnforcer.checkPath` themselves;
 * the central gate only verifies the capability for them.
 */
export type PathExtractor =
  | ((params: Record<string, unknown>) => string | string[] | undefined)
  | 'handler-resolves';

/**
 * Risk class — drives the approval-dialog wording table (plan D5). The
 * enforcer itself doesn't read this; ApprovalQueue uses it when rendering.
 */
export type RiskClass =
  | 'terminal-content' // reads what's on the user's screen
  | 'terminal-input'   // types into the user's panes
  | 'browser'          // controls a Playwright browser
  | 'computer'         // sees and drives other desktop apps
  | 'metadata'         // labels / status / custom map writes
  | 'events'           // event subscription
  | 'pane-lifecycle'   // create/focus/list panes
  | 'workspace'        // workspace claim/read
  | 'a2a'              // agent-to-agent messaging
  | 'ui'               // plugin host UI contribution points (B-1)
  | 'notifications'    // terminal desktop-notification text (OSC 9/777/99)
  | 'files-write'
  | 'files'            // browses folders and reads files on this computer
  | 'agent-state'
  | 'agent-state-all'  // the agent-state projection for every local workspace
  | 'internal';        // wmux.internal — never surfaced

/**
 * When `pathFromParams` yields multiple paths and some match the declaration
 * while others don't, the dispatcher needs to know whether the method can
 * proceed on the allowed subset:
 *
 *   - `'partial'`        — pass allowed paths through to handler (e.g. events.poll
 *                          filtering to allowed topics)
 *   - `'all-or-nothing'` — wholesale reject (e.g. pane.clearMetadata: cannot
 *                          partially-clear)
 *
 * Default is `'all-or-nothing'`; only opt into partial when the handler's
 * semantics support it.
 */
export type MultiPathMode = 'partial' | 'all-or-nothing';

export interface RequiredCapability {
  capability: RequiredCapabilityName | CapabilityResolver;
  pathFromParams?: PathExtractor;
  riskClass?: RiskClass;
  multiPathMode?: MultiPathMode;
}

export function resolveRequiredCapability(
  entry: RequiredCapability,
  params: Record<string, unknown>,
): RequiredCapabilityName {
  return typeof entry.capability === 'function' ? entry.capability(params) : entry.capability;
}

/**
 * Risk classes the enforcer's verdict is binding for in EVERY mode. In shadow
 * mode a non-allow outcome is normally only logged; for these it is refused,
 * like the commander gate in RpcRouter. `computer` reads other apps' windows
 * and injects input into them, so an unapproved named client must never reach
 * it just because a build (or `mcp.mode: "shadow"`) runs the enforcer advisory.
 * `files` and `files-write` reach any local file outside fsRefusals.ts.
 */
const ALWAYS_ENFORCED_RISK_CLASSES: ReadonlySet<RiskClass> = new Set<RiskClass>(['computer', 'agent-state', 'agent-state-all', 'files', 'files-write']);

/** Whether a non-allow verdict on `method` is refused even in shadow mode. */
export function isAlwaysEnforcedMethod(method: string): boolean {
  const entry = (METHOD_CAPABILITY as Record<string, RequiredCapability | undefined>)[method];
  return entry?.riskClass !== undefined && ALWAYS_ENFORCED_RISK_CLASSES.has(entry.riskClass);
}

// === Path extractors ===
//
// Pulled out as named functions so a stack trace in shadow-mode rejection
// telemetry points at the right extractor, and so each can be unit-tested
// in isolation.

/** pane.setMetadata: each top-level field present in params contributes one path. */
function pathsFromSetMetadata(params: Record<string, unknown>): string[] | undefined {
  const paths: string[] = [];
  if (typeof params.label === 'string') paths.push('label');
  // P2: `role` is no longer a settable field (deprecated) — not advertised here.
  if (typeof params.status === 'string') paths.push('status');
  if (params.custom && typeof params.custom === 'object' && !Array.isArray(params.custom)) {
    for (const key of Object.keys(params.custom as Record<string, unknown>)) {
      paths.push(`custom.${key}`);
    }
  }
  return paths.length > 0 ? paths : undefined;
}

/**
 * pane.clearMetadata wipes the whole record. We enumerate shared paths
 * explicitly so a plugin restricted to `meta.write:custom.foo.*` fails the
 * gate (it must not nuke shared label/role/status owned by other plugins
 * or the user). Custom subtrees can't be enumerated without reading the
 * store, so the gate accepts the shared-paths check as a proxy for "broad
 * meta.write" — a plugin with only `meta.write:custom.foo.*` will fail on
 * 'label' and the all-or-nothing mode rejects wholesale.
 */
function pathsFromClearMetadata(): string[] {
  return ['label', 'role', 'status'];
}

/**
 * events.poll requests an event subscription filtered by `types`. Undefined
 * means "all types" — represented as the literal path string `'**'` so a
 * declaration like `events.subscribe:pane.*` (with its `^pane\.[^.]*$`
 * regex) won't match (correctly requiring unrestricted `events.subscribe`).
 */
function pathsFromEventsPoll(params: Record<string, unknown>): string | string[] {
  const types = params.types;
  if (Array.isArray(types)) {
    const filtered = types.filter((t): t is string => typeof t === 'string');
    return filtered.length > 0 ? filtered : '**';
  }
  return '**';
}

function capabilityFromA2aTaskSend(params: Record<string, unknown>): RequiredCapabilityName {
  return params.execute === true ? 'a2a.execute' : 'a2a.send';
}

// === The map ===

export const METHOD_CAPABILITY: Record<RpcMethod, RequiredCapability> = {
  // --- Identity bootstrap (spec §4.1, §4.2) ---
  // MUST stay unconditionally callable so a fresh plugin can declare itself.
  // Mirrors IDENTITY_OWN_METHODS in RpcRouter.ts.
  'mcp.identify': { capability: null },
  'mcp.declarePermissions': { capability: null },

  // mcp.claimWorkspace lets a plugin attribute its RPCs to a specific
  // workspace pane. External MCP plugins use this on connect to scope
  // subsequent calls. `workspace.claim` is in KNOWN_CAPABILITIES.
  'mcp.claimWorkspace': { capability: 'workspace.claim', riskClass: 'workspace' },

  // --- Workspace / surface (spec leaves these internal for v3.0) ---
  'workspace.list':    { capability: 'workspace.read', riskClass: 'workspace' },
  'workspace.current': { capability: 'workspace.read', riskClass: 'workspace' },
  'workspace.new':     { capability: 'wmux.internal' },
  'workspace.focus':   { capability: 'wmux.internal' },
  'workspace.close':   { capability: 'wmux.internal' },
  'surface.list':      { capability: 'wmux.internal' },
  'surface.new':       { capability: 'wmux.internal' },
  'surface.focus':     { capability: 'wmux.internal' },
  'surface.close':     { capability: 'wmux.internal' },

  // --- Pane lifecycle ---
  'pane.list':   { capability: 'pane.read', riskClass: 'pane-lifecycle' },
  // A name → ids lookup: the same ids pane.list already hands out.
  'pane.resolveName': { capability: 'pane.read', riskClass: 'pane-lifecycle' },
  // The answer carries agent-authored output (last message, tool activity)
  // for every pane, so it is terminal content, not a pane listing: a
  // third-party plugin needs the same grant input.readScreen does.
  'agent.state': { capability: 'agent.state.read', riskClass: 'agent-state' },
  // The same projection for every local workspace. A separate grant: an
  // `agent.state.read` approval stays bound to the host's workspace.
  'agent.state.all': { capability: 'agent.state.read.all', riskClass: 'agent-state-all' },
  // A custom agent's own state report (experimental). The CLI only, through
  // the WMUX_CLI_METHODS tier; no plugin grant and no MCP tool reach it.
  'agent.report': { capability: 'wmux.internal' },
  'fleet.triage': { capability: 'terminal.read', riskClass: 'terminal-content' },
  // The To hand out list: a read, and an add that a pick later sends on.
  'handOut.list': { capability: 'a2a.read', riskClass: 'a2a' },
  'handOut.add':  { capability: 'a2a.send', riskClass: 'a2a' },
  'pane.focus':  { capability: 'pane.read', riskClass: 'pane-lifecycle' },
  'pane.split':  { capability: 'pane.create', riskClass: 'pane-lifecycle' },
  'pane.close':  { capability: 'pane.create', riskClass: 'pane-lifecycle' },
  // #977 — stash/unstash change the LAYOUT, not the pane's existence. They sit
  // under pane.create (the pane-lifecycle capability) because they rearrange
  // what pane.split arranged; neither destroys anything, so neither needs a
  // stronger grant than the split that created the pane.
  'pane.stash':   { capability: 'pane.create', riskClass: 'pane-lifecycle' },
  'pane.unstash': { capability: 'pane.create', riskClass: 'pane-lifecycle' },
  // #3547 — moving a tab rearranges the layout like stash does, and a split
  // target creates a pane like pane.split does: same grant as both.
  'surface.move': { capability: 'pane.create', riskClass: 'pane-lifecycle' },
  'pane.search': { capability: 'pane.search', riskClass: 'terminal-content' },

  // --- Metadata (spec §3.4) ---
  'pane.setMetadata': {
    capability: 'meta.write',
    pathFromParams: pathsFromSetMetadata,
    riskClass: 'metadata',
    multiPathMode: 'all-or-nothing',
  },
  // getMetadata returns the whole blob; per-field filtering is a v3.1
  // feature (would require handler-side projection). For v3.0 the gate
  // checks capability only — declaring `meta.read:custom.foo.*` still
  // returns the full record, scoped reads come later.
  'pane.getMetadata': { capability: 'meta.read', riskClass: 'metadata' },
  'pane.clearMetadata': {
    capability: 'meta.write',
    pathFromParams: pathsFromClearMetadata,
    riskClass: 'metadata',
    multiPathMode: 'all-or-nothing',
  },

  // --- Workspace-level meta (status/progress text). The §3.4 path
  //     namespace is pane-scoped; workspace-level keys aren't yet enumerated
  //     in the spec, so for v3.0 these gate on `meta.write` capability with
  //     no per-field path check. Tighter scoping is a v3.1 follow-up.
  'meta.setStatus':   { capability: 'meta.write', riskClass: 'metadata' },
  'meta.setProgress': { capability: 'meta.write', riskClass: 'metadata' },
  'meta.setSkills':   { capability: 'meta.write', riskClass: 'metadata' },

  // --- Plugin host UI (B-1). Pane decorations are data pushed through the
  //     bridge and rendered by the host — never plugin DOM inside a pane.
  'ui.decoratePane':  { capability: 'ui.pane-decoration', riskClass: 'ui' },

  // --- Events (spec §3.5). Capability is `events.subscribe`; method is
  //     `events.poll`. `params.types` controls the topic filter; undefined
  //     means "everything" which only an unrestricted declaration satisfies.
  'events.poll': {
    capability: 'events.subscribe',
    pathFromParams: pathsFromEventsPoll,
    riskClass: 'events',
    multiPathMode: 'partial',
  },

  // --- Terminal IO (spec §3.6) ---
  'input.send':          { capability: 'terminal.send', riskClass: 'terminal-input' },
  'input.sendKey':       { capability: 'terminal.send', riskClass: 'terminal-input' },
  'input.readScreen':    { capability: 'terminal.read', riskClass: 'terminal-content' },
  'terminal.readEvents': { capability: 'terminal.read', riskClass: 'terminal-content' },

  // --- Notifications (substrate-side; bundled UI only) ---
  'notify': { capability: 'wmux.internal' },

  // --- App actions (shared/appActions.ts): an agent renames, lays out and
  //     sets a few settings in its own workspace. The wmux CLI's tier only;
  //     no plugin can declare the reserved capability.
  'app.action':      { capability: 'wmux.internal' },
  'app.action.list': { capability: 'wmux.internal' },

  // --- System introspection. Identity-style bootstrap: any caller can ask
  //     what version of wmux they're talking to or what capabilities are
  //     exposed. No data leak; less than what a probe-by-error would yield.
  'system.identify':     { capability: null },
  'codex.relay.prepare': { capability: 'wmux.internal' },
  'codex.relay.close':   { capability: 'wmux.internal' },
  'system.capabilities': { capability: null },

  // --- Performance diagnostics (P0-5c, `wmux doctor --performance`).
  //     Aggregate reveal-mechanism counters + the last event's ptyId — never
  //     terminal content. Gated on pane.read (NOT capability:null): the
  //     response carries a global ptyId, and a foreign ptyId is exactly the
  //     cross-workspace access primitive the terminal IO layer guards, so an
  //     undeclared plugin must not receive it (PR #470 codex review). The CLI
  //     (`wmux doctor`) is unaffected — it rides the WMUX_CLI_METHODS tier.
  'perf.status':         { capability: 'pane.read' },
  // --- Live MCP counts (`wmux doctor`). No plugin needs them; the CLI reaches
  //     the method through the WMUX_CLI_METHODS tier.
  'mcp.sessions.summary': { capability: 'wmux.internal' },

  // --- Desktop computer use. Observation and input are separate grants: a
  // screenshot of another app is sensitive, but injecting input into it is a
  // different order of risk. Per-app consent is enforced in ComputerService on
  // top of these.
  'computer.capabilities':  { capability: 'computer.observe', riskClass: 'computer' },
  'computer.listApps':      { capability: 'computer.observe', riskClass: 'computer' },
  'computer.listWindows':   { capability: 'computer.observe', riskClass: 'computer' },
  'computer.getAppState':   { capability: 'computer.observe', riskClass: 'computer' },
  'computer.act':           { capability: 'computer.control', riskClass: 'computer' },

  // --- Command Deck. Route resolution for the commander brain's MCP; the
  //     method carries its OWN auth (a per-spawn token minted by main and
  //     injected only into the brain subprocess's env — commanderTrust.ts).
  //     A caller without a live token is rejected inside the handler, so a
  //     capability gate here would be redundant.
  'deck.resolvePaneRoute': { capability: null },
  'deck.resolveCommanderWorkspace': { capability: null },
  // Final-response barrier for a direct human request. Own commander-token auth
  // plus server-side worker/A2A checks make a separate capability redundant.
  'deck.completeWork': { capability: null },
  // Brain-raised decision gate. Carries its OWN commander-token auth
  // (deck.rpc.ts), so no capability gate — same posture as the deck.resolve* pair.
  'deck.requestDecision': { capability: null },
  // Brain self-resolve of a stale decision (WP3). Same commander-token auth +
  // server-side auto/staleness/substance gate, so no capability gate either.
  'deck.resolveDecision': { capability: null },
  // Orphan Deck state prune (`wmux deck state --prune --yes`). Runs inside the
  // app so its writes share the stores' in-process locks and caches; it
  // deletes state, so it carries the same internal gate as workspace.close.
  'deck.state.prune': { capability: 'wmux.internal' },

  // --- Browser (Playwright). Plugin-declarable methods get the browser
  //     risk-class prompt and are gated against KNOWN_CAPABILITIES entries.
  // browser.tabs carries a caller workspace id resolved inside the bundled
  // MCP server. Keep it reserved until the pipe can bind ordinary plugin
  // requests to a verified workspace instead of trusting a supplied id.
  'browser.tabs':              { capability: 'wmux.internal' },
  'browser.surface.adopt':     { capability: 'wmux.internal' },
  'browser.open':              { capability: 'browser.navigate', riskClass: 'browser' },
  'browser.navigate':          { capability: 'browser.navigate', riskClass: 'browser' },
  'browser.goBack':            { capability: 'browser.navigate', riskClass: 'browser' },
  'browser.close':             { capability: 'browser.navigate', riskClass: 'browser' },
  'browser.session.start':     { capability: 'browser.navigate', riskClass: 'browser' },
  'browser.session.stop':      { capability: 'browser.navigate', riskClass: 'browser' },
  'browser.session.status':    { capability: 'browser.read',     riskClass: 'browser' },
  'browser.session.list':      { capability: 'browser.read',     riskClass: 'browser' },
  'browser.type.humanlike':    { capability: 'browser.type',     riskClass: 'browser' },
  'browser.cdp.target':        { capability: 'browser.read',     riskClass: 'browser' },
  'browser.cdp.info':          { capability: 'browser.read',     riskClass: 'browser' },
  // A raw CDP connection runs page script: the capability that already does.
  'browser.cdp.grant':         { capability: 'browser.evaluate', riskClass: 'browser' },
  'browser.screenshot':        { capability: 'browser.screenshot', riskClass: 'browser' },
  'browser.evaluate':          { capability: 'browser.evaluate',   riskClass: 'browser' },
  'browser.console.get':       { capability: 'browser.read',       riskClass: 'browser' },
  'browser.frames.tree':       { capability: 'browser.read',       riskClass: 'browser' },
  // The frame listing rewrites data-wmux-ref in each frame, as the top
  // listing does through browser.evaluate: the same capability.
  'browser.frames.read':       { capability: 'browser.evaluate',   riskClass: 'browser' },
  'browser.lifecycle.get':     { capability: 'browser.read',       riskClass: 'browser' },
  'browser.network.get':       { capability: 'browser.read',       riskClass: 'browser' },
  'browser.responseBody.get':  { capability: 'browser.read',       riskClass: 'browser' },
  'browser.type.cdp':          { capability: 'browser.type',  riskClass: 'browser' },
  'browser.click.cdp':         { capability: 'browser.click', riskClass: 'browser' },
  'browser.hover.cdp':         { capability: 'browser.click', riskClass: 'browser' },
  'browser.drag.cdp':          { capability: 'browser.click', riskClass: 'browser' },
  // Its own capability: it hands the page files from disk, which no click,
  // keystroke or page script can do.
  'browser.upload.cdp':        { capability: 'browser.upload', riskClass: 'browser' },
  'browser.press.cdp':         { capability: 'browser.type',  riskClass: 'browser' },
  'browser.dialog.arm':        { capability: 'browser.click', riskClass: 'browser' },
  // State tools (#111 packaged RPC fallback). resize stays under
  // `browser.evaluate`: a caller that can already run arbitrary JS can resize the
  // viewport through the page, so it grants nothing beyond what browser.evaluate
  // does. browser.cookies and browser.emulate are the exceptions and each gets its
  // own capability. cookies: the CDP Network domain reads/writes HttpOnly cookies
  // and the whole jar that document.cookie can never reach. emulate: it toggles
  // offline mode, injects extra request headers, overrides timezone/locale/device
  // metrics, and calls Browser.grantPermissions/resetPermissions — browser-state
  // mutations page JavaScript cannot perform. Gating either on browser.evaluate
  // would silently widen a page-JS grant into raw cookie access or browser-state
  // mutation. (The sensitive-domain redaction lives in the MCP tool, not the raw
  // RPC, so the cookies handler itself hands back everything.)
  'browser.cookies':           { capability: 'browser.cookies',  riskClass: 'browser' },
  'browser.resize':            { capability: 'browser.evaluate', riskClass: 'browser' },
  'browser.emulate':           { capability: 'browser.emulate',  riskClass: 'browser' },
  // Browser action cache (#browser_replay). Reads are `browser.read`; the
  // three mutating methods reuse `browser.click` rather than minting a new
  // capability, because a caller that can already click can perform every
  // action a stored trace can replay — the cache grants nothing it did not
  // already have, and a new capability would surface in the consent UI as a
  // permission users have no way to reason about.
  'browser.actionCache.list':   { capability: 'browser.read',  riskClass: 'browser' },
  'browser.actionCache.get':    { capability: 'browser.read',  riskClass: 'browser' },
  'browser.actionCache.put':    { capability: 'browser.click', riskClass: 'browser' },
  'browser.actionCache.stats':  { capability: 'browser.click', riskClass: 'browser' },
  'browser.actionCache.forget': { capability: 'browser.click', riskClass: 'browser' },
  // promote/demote write the permanent store; promoted only reads it.
  'browser.actionCache.promote':{ capability: 'browser.click', riskClass: 'browser' },
  'browser.actionCache.demote': { capability: 'browser.click', riskClass: 'browser' },
  'browser.actionCache.promoted':{ capability: 'browser.read', riskClass: 'browser' },
  // Per-site memory. Same split as the cache: reading what a site did to a
  // previous run is `browser.read`; writing or deleting it reuses
  // `browser.click`, because a caller that can already drive the page can
  // produce every failure this store records.
  'browser.siteMemory.list':   { capability: 'browser.read',  riskClass: 'browser' },
  'browser.siteMemory.record': { capability: 'browser.click', riskClass: 'browser' },
  'browser.siteMemory.forget': { capability: 'browser.click', riskClass: 'browser' },
  // Site guide pointers: read-only, answers with titles and paths of local
  // notes that match a page.
  'browser.siteGuides.match':  { capability: 'browser.read',  riskClass: 'browser' },
  // The navigation policy's private-network switch: one app-wide boolean that
  // a navigating caller's own preflight needs.
  'browser.navigationPolicy.get': { capability: 'browser.read', riskClass: 'browser' },

  // Lease methods pin a guest at full speed (or strip that exemption from a
  // real automation op), i.e. they mutate the app's resource policy — a
  // read-only integration must not hold that lever (codex, PR #528). Gate on
  // browser.evaluate: the capability of clients that actively drive pages,
  // which is exactly who legitimately needs a lease.
  'browser.lease.acquire':     { capability: 'browser.evaluate', riskClass: 'browser' },
  'browser.lease.renew':       { capability: 'browser.evaluate', riskClass: 'browser' },
  'browser.lease.release':     { capability: 'browser.evaluate', riskClass: 'browser' },

  // browser_request_help. Opening a request puts a row on the operator's screen
  // and outlines an element in the page, so it is gated on `browser.click` —
  // the tier for clients that already act on a page — rather than minting a
  // capability for one tool. Reading a request the caller itself opened is
  // `browser.read`; cancelling it is the same act as opening, so it matches.
  'browser.help.request':      { capability: 'browser.click', riskClass: 'browser' },
  'browser.help.status':       { capability: 'browser.read',  riskClass: 'browser' },
  'browser.help.cancel':       { capability: 'browser.click', riskClass: 'browser' },
  // Protected-pane consent: only a client that drives pages has a dangerous
  // action to ask about, so the tier is the one evaluate itself needs.
  'browser.consent.request':       { capability: 'browser.evaluate', riskClass: 'browser' },
  'browser.consent.awaitDownload': { capability: 'browser.evaluate', riskClass: 'browser' },
  'browser.consent.release':       { capability: 'browser.evaluate', riskClass: 'browser' },

  // --- Daemon control. Internal-only; reserved capability.
  'daemon.createSession':    { capability: 'wmux.internal' },
  'daemon.destroySession':   { capability: 'wmux.internal' },
  'daemon.attachSession':    { capability: 'wmux.internal' },
  'daemon.detachSession':    { capability: 'wmux.internal' },
  'daemon.resizeSession':    { capability: 'wmux.internal' },
  'daemon.listSessions':     { capability: 'wmux.internal' },
  'daemon.readPromptEvents': { capability: 'wmux.internal' },
  'daemon.phone.register': { capability: 'wmux.internal' },
  'daemon.phone.complete': { capability: 'wmux.internal' },
  'daemon.phone.keepAwake': { capability: 'wmux.internal' },
  'daemon.paneClose.set': { capability: 'wmux.internal' },
  'daemon.phone.browserStream': { capability: 'wmux.internal' },
  'daemon.ping':             { capability: 'wmux.internal' },
  'daemon.shutdown':         { capability: 'wmux.internal' },
  'daemon.compact':          { capability: 'wmux.internal' },
  // X8 supervision control is renderer-only (main IPC → daemon). External
  // clients must never re-arm a tripped runaway guard or stop supervision —
  // same posture as project-trust ops.
  'daemon.superviseRearm':   { capability: 'wmux.internal' },
  'daemon.superviseStop':    { capability: 'wmux.internal' },
  // X6 ③: resume-binding persistence is forwarded ONLY by main (the hooks.signal
  // handler) after env-first ptyId resolution. External clients must never set a
  // pane's resume binding — same internal-only posture as supervision control.
  'daemon.setResumeBinding': { capability: 'wmux.internal' },
  // Main → daemon only. A plugin that could write this table would choose
  // which panes an automated approval may be pressed into.
  'daemon.workspaceFacts.set': { capability: 'wmux.internal' },
  // Main → daemon only. A client that could write this would put approval
  // banners of its choosing on the owner's phone.
  'daemon.botApprovals.set': { capability: 'wmux.internal' },
  // Main → daemon only, for the same reason.
  'daemon.botPrompts.set': { capability: 'wmux.internal' },
  // Main → daemon only. A client that could write this would choose which
  // brain pane a paired phone may read and type into.
  'daemon.moa.set':          { capability: 'wmux.internal' },
  // LanLink PR-2 — cursor-pull of the durable remote inbox. main↔daemon only
  // (DaemonClient → daemon control pipe); never an external MCP surface.
  'daemon.inbox.poll':       { capability: 'wmux.internal' },
  // LanLink PR-3 — control-plane read/write (enable toggle + NIC selection).
  // main↔daemon only (DaemonClient → daemon control pipe); never an external MCP
  // surface — wmux.internal keeps a remote/MCP caller from enumerating the host's
  // NICs or flipping the LAN listener on.
  'lanlink.status':          { capability: 'wmux.internal' },
  'lanlink.configure':       { capability: 'wmux.internal' },
  // LanLink PR-5 — pairing/peer control plane. SAME posture as PR-3 above: these
  // ride the machine-local control pipe ONLY (DaemonClient → daemon control pipe),
  // never RpcRouter and never the LAN net.Server. wmux.internal hard-blocks any
  // plugin/MCP caller from enumerating peers or driving pairing — a structural
  // marker, since RpcRouter has no `lanlink.*` registration to even reach these.
  'lanlink.pair.begin':      { capability: 'wmux.internal' },
  'lanlink.pair.status':     { capability: 'wmux.internal' },
  'lanlink.pair.cancel':     { capability: 'wmux.internal' },
  'lanlink.pair.join':       { capability: 'wmux.internal' },
  'lanlink.send':            { capability: 'wmux.internal' },
  'lanlink.peers.list':      { capability: 'wmux.internal' },
  'lanlink.peers.remove':    { capability: 'wmux.internal' },
  // Cross-host A2A control plane (Settings → LAN). Same posture as lanlink.*:
  // daemon control pipe only, never RpcRouter or the A2A listener. A plugin or
  // MCP caller must not open an invite, join a PC, or revoke a pairing.
  'a2a.remote.status':      { capability: 'wmux.internal' },
  'a2a.remote.configure':   { capability: 'wmux.internal' },
  'a2a.remote.pair.begin':  { capability: 'wmux.internal' },
  'a2a.remote.pair.cancel': { capability: 'wmux.internal' },
  'a2a.remote.pair.status': { capability: 'wmux.internal' },
  'a2a.remote.join':        { capability: 'wmux.internal' },
  'a2a.remote.hosts.list':  { capability: 'wmux.internal' },
  'a2a.remote.hosts.remove': { capability: 'wmux.internal' },
  'a2a.remote.peers.list':  { capability: 'wmux.internal' },
  'a2a.remote.peers.revoke': { capability: 'wmux.internal' },
  // Tailnet discovery: wmux.internal keeps MCP and plugins out. Like pair.begin,
  // any same-user process holding the daemon auth token can still call them.
  'a2a.remote.discover.open': { capability: 'wmux.internal' },
  'a2a.remote.discover.close': { capability: 'wmux.internal' },
  'a2a.remote.discover.status': { capability: 'wmux.internal' },
  'a2a.remote.discover.decide': { capability: 'wmux.internal' },
  'a2a.remote.discover.scan': { capability: 'wmux.internal' },
  'a2a.remote.discover.connect': { capability: 'wmux.internal' },
  'a2a.remote.discover.outgoing.status': { capability: 'wmux.internal' },
  'a2a.remote.discover.outgoing.cancel': { capability: 'wmux.internal' },
  'a2a.remote.discover.outgoing.confirm': { capability: 'wmux.internal' },
  // Exposure and pane links: the same posture — only the app's own human
  // exposes panes or accepts a link, never a plugin or an agent.
  'a2a.remote.exposure.publish': { capability: 'wmux.internal' },
  'a2a.remote.exposure.get': { capability: 'wmux.internal' },
  'a2a.remote.exposure.list': { capability: 'wmux.internal' },
  'a2a.remote.exposure.set': { capability: 'wmux.internal' },
  'a2a.remote.hosts.exposed': { capability: 'wmux.internal' },
  'a2a.remote.links.list': { capability: 'wmux.internal' },
  'a2a.remote.links.propose': { capability: 'wmux.internal' },
  'a2a.remote.links.accept': { capability: 'wmux.internal' },
  'a2a.remote.links.reject': { capability: 'wmux.internal' },
  'a2a.remote.links.revoke': { capability: 'wmux.internal' },
  'a2a.remote.links.refresh': { capability: 'wmux.internal' },
  'a2a.remote.local.paneGone': { capability: 'wmux.internal' },
  // Delivery: main's bridge and the a2a handlers only, never a plugin or MCP caller.
  'a2a.remote.pending': { capability: 'wmux.internal' },
  'a2a.remote.mark': { capability: 'wmux.internal' },
  'a2a.remote.targets': { capability: 'wmux.internal' },
  'a2a.remote.sendTask': { capability: 'wmux.internal' },
  'a2a.remote.reply': { capability: 'wmux.internal' },
  'a2a.remote.state': { capability: 'wmux.internal' },
  'a2a.remote.held': { capability: 'wmux.internal' },
  'a2a.remote.rejectHeld': { capability: 'wmux.internal' },
  'a2a.remote.hosts.status': { capability: 'wmux.internal' },
  // Share offers: only this PC's human shares, accepts or declines one.
  'a2a.remote.offers.list': { capability: 'wmux.internal' },
  'a2a.remote.offers.create': { capability: 'wmux.internal' },
  'a2a.remote.offers.withdraw': { capability: 'wmux.internal' },
  'a2a.remote.offers.accept': { capability: 'wmux.internal' },
  'a2a.remote.offers.decline': { capability: 'wmux.internal' },
  // Remote spawn: only the app's own human sets who may start agents here.
  'a2a.remote.spawnPolicy.get': { capability: 'wmux.internal' },
  'a2a.remote.spawnPolicy.set': { capability: 'wmux.internal' },
  // Whether a menu's labels leave this PC in a worker's status: the same human's setting.
  'a2a.remote.statusLabels.get': { capability: 'wmux.internal' },
  'a2a.remote.statusLabels.set': { capability: 'wmux.internal' },
  'a2a.remote.answer.send': { capability: 'wmux.internal' },
  'a2a.remote.answers.get': { capability: 'wmux.internal' },
  'a2a.remote.answers.set': { capability: 'wmux.internal' },
  'a2a.remote.approve.send': { capability: 'wmux.internal' },
  // Which PCs may allow or deny prompts in the tasks they sent here: the same human's setting.
  'a2a.remote.approvals.get': { capability: 'wmux.internal' },
  'a2a.remote.approvals.set': { capability: 'wmux.internal' },
  'a2a.remote.spawnRequests.list': { capability: 'wmux.internal' },
  'a2a.remote.spawn.work': { capability: 'wmux.internal' },
  'a2a.remote.spawn.decide': { capability: 'wmux.internal' },
  'a2a.remote.spawn.claim': { capability: 'wmux.internal' },
  'a2a.remote.spawn.started': { capability: 'wmux.internal' },
  'a2a.remote.spawn.failed': { capability: 'wmux.internal' },
  'a2a.remote.spawn.ask': { capability: 'wmux.internal' },
  'a2a.remote.spawn.outgoing': { capability: 'wmux.internal' },
  // Asking another PC to start an agent: the same grant as fan-out (the
  // caller's pane is server-resolved and depth-1 checked in the handler).
  'a2a.remote.spawn': { capability: 'a2a.execute', riskClass: 'a2a' },
  'a2a.remote.spawnStatus': { capability: 'a2a.read', riskClass: 'a2a' },
  'a2a.remote.answer': { capability: 'a2a.send', riskClass: 'a2a' },
  // Allowing a prompt on another PC lets a command run there: the same grant as starting work there.
  'a2a.remote.approve': { capability: 'a2a.execute', riskClass: 'a2a' },
  // Continue on another PC: only main starts a conversation another PC handed over.
  'a2a.remote.continue.work': { capability: 'wmux.internal' },
  'a2a.remote.continue.claim': { capability: 'wmux.internal' },
  'a2a.remote.continue.place': { capability: 'wmux.internal' },
  'a2a.remote.continue.unplace': { capability: 'wmux.internal' },
  'a2a.remote.continue.binding': { capability: 'wmux.internal' },
  'a2a.remote.continue.started': { capability: 'wmux.internal' },
  'a2a.remote.continue.failed': { capability: 'wmux.internal' },
  'a2a.remote.continue.state': { capability: 'wmux.internal' },

  // --- A2A (agent-to-agent) ---
  'a2a.resolve.identity': { capability: 'a2a.read',    riskClass: 'a2a' },
  'a2a.whoami':           { capability: 'a2a.read',    riskClass: 'a2a' },
  'a2a.discover':         { capability: 'a2a.read',    riskClass: 'a2a' },
  'a2a.task.send':        { capability: capabilityFromA2aTaskSend, riskClass: 'a2a' },
  'a2a.task.query':       { capability: 'a2a.read',    riskClass: 'a2a' },
  'a2a.task.update':      { capability: 'a2a.send',    riskClass: 'a2a' },
  'a2a.task.cancel':      { capability: 'a2a.send',    riskClass: 'a2a' },
  'a2a.broadcast':        { capability: 'a2a.send',    riskClass: 'a2a' },

  // --- A2A channels (a2a-channels) ---
  // Two-capability split. `read` covers the four read methods; `send`
  // covers every mutation including post (the post path is the fan-out:
  // one call hits N member workspaces via the channel.message bus
  // event). Capability is the only gate — channels have no per-payload
  // path glob today (the workspaceId is the bus-scoping anchor, not a
  // permission boundary).
  'a2a.channel.list':        { capability: 'a2a.channel.read', riskClass: 'a2a' },
  'a2a.channel.get':         { capability: 'a2a.channel.read', riskClass: 'a2a' },
  'a2a.channel.getMessages': { capability: 'a2a.channel.read', riskClass: 'a2a' },
  'a2a.channel.getMembers':  { capability: 'a2a.channel.read', riskClass: 'a2a' },
  'a2a.channel.create':      { capability: 'a2a.channel.send', riskClass: 'a2a' },
  'a2a.channel.join':        { capability: 'a2a.channel.send', riskClass: 'a2a' },
  'a2a.channel.leave':       { capability: 'a2a.channel.send', riskClass: 'a2a' },
  'a2a.channel.post':        { capability: 'a2a.channel.send', riskClass: 'a2a' },
  'a2a.channel.invite':      { capability: 'a2a.channel.send', riskClass: 'a2a' },
  // archive + kick are humans-only and NOT routed on the pipe (a2a.channel.rpc.ts),
  // so an agent can never reach them — these entries exist only for RpcMethod
  // completeness.
  'a2a.channel.archive':     { capability: 'a2a.channel.send', riskClass: 'a2a' },
  'a2a.channel.kick':        { capability: 'a2a.channel.send', riskClass: 'a2a' },
  'a2a.channel.ack':         { capability: 'a2a.channel.read', riskClass: 'a2a' },
  // Shared nudge ledger (2a-2) — renderer-only mutateLocal path, deliberately
  // absent from the pipe router (a forgeable pipe caller could suppress another
  // member's re-nudges). Entry here for RpcMethod completeness, same as kick.
  'a2a.channel.nudgeRecorded': { capability: 'a2a.channel.send', riskClass: 'a2a' },
  'a2a.channel.unread':      { capability: 'a2a.channel.read', riskClass: 'a2a' },
  // R2 — purge + the three principal writes are also humans-only (renderer-only
  // mutateLocal path, not registered on the pipe router). Entries here for
  // RpcMethod completeness, same as archive/kick.
  'a2a.channel.purgeMembership':      { capability: 'a2a.channel.send', riskClass: 'a2a' },
  // operator-join (설계 §2.1/§2.2) — operatorJoin(mutation) / operatorList(read)도
  // humans-only다: 파이프 라우터에 등록되지 않고 렌더러 전용 mutateLocal로만 도달.
  // 여기 등재는 RpcMethod 완전성(이 Record<RpcMethod, …>) 목적이며 first-party
  // 그랜트에서는 제외된다(설계 §2.3). operatorList도 읽기지만 humans-only 트랜스포트가
  // 필요하므로 send 등급으로 둔다(도달 시점엔 이미 mutateLocal 경계를 통과했다는 의미).
  'a2a.channel.operatorJoin':         { capability: 'a2a.channel.send', riskClass: 'a2a' },
  'a2a.channel.operatorList':         { capability: 'a2a.channel.send', riskClass: 'a2a' },
  // Channel trash lifecycle — humans-only, same grade and rationale as
  // archive/kick: entries here for RpcMethod completeness, excluded from the
  // first-party grant. Hiding or destroying a channel must never be reachable
  // from a forgeable agent identity.
  'a2a.channel.trash':                { capability: 'a2a.channel.send', riskClass: 'a2a' },
  'a2a.channel.restore':              { capability: 'a2a.channel.send', riskClass: 'a2a' },
  'a2a.channel.destroy':              { capability: 'a2a.channel.send', riskClass: 'a2a' },
  'a2a.principal.upsert':             { capability: 'wmux.internal' },
  'a2a.principal.remove':             { capability: 'wmux.internal' },
  'a2a.principal.markStaleWorkspace': { capability: 'wmux.internal' },

  // --- WorkTask mission channels (J0 §4) ---
  // Mission start/close create+archive a private channel bound to a WorkTask.
  // Same capability split as a2a.channel.*: start/close are mutations
  // (a2a.channel.send), list is a read (a2a.channel.read). The task-level
  // close authz gate (owner OR CEO) is enforced daemon-side in WorkTaskService
  // — the capability only decides whether the plugin may reach the surface.
  'task.mission.start': { capability: 'a2a.channel.send', riskClass: 'a2a' },
  'task.mission.close': { capability: 'a2a.channel.send', riskClass: 'a2a' },
  'task.mission.list':  { capability: 'a2a.channel.read', riskClass: 'a2a' },
  // J1 §5 — 물질화 커밋. start/close와 동일 mutation 등급(a2a.channel.send).
  // 단조 물질화·배타 불변식·owner|CEO authz는 데몬 WorkTaskService에서 강제.
  'task.mission.update': { capability: 'a2a.channel.send', riskClass: 'a2a' },

  // --- Fan-out (pipe/handlers/fanout.rpc.ts) ---
  // Starting a fan-out spawns N autonomous agent CLIs, which is the same
  // effect class as `a2a.task.send { execute: true }` — so it takes the same
  // capability rather than a weaker channel one. The user-facing approval
  // prompt is additionally enforced in the handler; the capability only
  // decides whether a plugin may reach the surface at all.
  'task.fanout.start': { capability: 'a2a.execute', riskClass: 'a2a' },
  // Writes a branch into the owner's repository from another PC's work: the same lane as starting that work.
  'task.fanout.bringBack': { capability: 'a2a.execute', riskClass: 'a2a' },

  // --- Task ledger (pipe/handlers/ledger.rpc.ts) --- same read/mutation
  // split as task.mission.*; actor/transition authz is enforced in the ledger.
  'ledger.list':   { capability: 'ledger.read',  riskClass: 'a2a' },
  'ledger.update': { capability: 'ledger.write', riskClass: 'a2a' },

  // --- Named resource leases (pipe/handlers/lease.rpc.ts) --- the holder is
  // the calling pane (server-resolved); the list names panes fleet-wide.
  'lease.claim':   { capability: 'lease.write', riskClass: 'a2a' },
  'lease.release': { capability: 'lease.write', riskClass: 'a2a' },
  'lease.list':    { capability: 'lease.read',  riskClass: 'a2a' },

  // --- wmux_search_history (pipe/handlers/history.rpc.ts) --- turns and run
  // history of the calling pane's own workspace, live and closed panes.
  'history.search': { capability: 'history.read', riskClass: 'agent-state' },

  // pr_verdict (pipe/handlers/verify.rpc.ts). Only the bundled server calls
  // it (first-party lane); no plugin may declare it. The principal is stamped
  // from senderPtyId or the bot token.
  'verify.recordVerdict': { capability: 'wmux.internal' },

  // --- Agent factory (main/factory/factoryHost.ts; shared/botSurface.ts) ---
  // Reserved: no plugin may declare any of these. A bot reaches the ones on
  // its role surface through the bot lane (its validated token), the bundled
  // server through the first-party lane for the ones its bot tools call, the
  // renderer through the operator lane. Handlers scope on ctx.bot.
  'fact.poll':         { capability: 'wmux.internal' },
  'fact.emit':         { capability: 'wmux.internal' },
  'access.list':       { capability: 'wmux.internal' },
  'access.decide':     { capability: 'wmux.internal' },
  'bot.list':          { capability: 'wmux.internal' },
  'bot.create':        { capability: 'wmux.internal' },
  'bot.update':        { capability: 'wmux.internal' },
  'bot.remove':        { capability: 'wmux.internal' },
  'bot.status':        { capability: 'wmux.internal' },
  'bot.wake':          { capability: 'wmux.internal' },
  'bot.park':          { capability: 'wmux.internal' },
  'bot.resume':        { capability: 'wmux.internal' },
  'bot.interrupt':     { capability: 'wmux.internal' },
  'room.post':         { capability: 'wmux.internal' },
  'room.read':         { capability: 'wmux.internal' },
  'room.search':       { capability: 'wmux.internal' },
  'room.threads':      { capability: 'wmux.internal' },
  'room.resolve':      { capability: 'wmux.internal' },
  'handoff.send':      { capability: 'wmux.internal' },
  'handoff.answer':    { capability: 'wmux.internal' },
  'handoff.list':      { capability: 'wmux.internal' },
  'ask.person':        { capability: 'wmux.internal' },
  'pr.read':           { capability: 'wmux.internal' },
  'issue.read':        { capability: 'wmux.internal' },
  'ci.read':           { capability: 'wmux.internal' },
  'verdict.read':      { capability: 'wmux.internal' },
  'trustMetrics.read': { capability: 'wmux.internal' },
  'plan.propose':      { capability: 'wmux.internal' },
  'bot.setJob':          { capability: 'wmux.internal' },
  'bot.stopMyWork':      { capability: 'wmux.internal' },
  'bot.resumeWorker':    { capability: 'wmux.internal' },
  'bot.workerMessage':   { capability: 'wmux.internal' },
  'bot.paneSend':        { capability: 'wmux.internal' },
  'bot.questionClose':   { capability: 'wmux.internal' },
  'routine.set':         { capability: 'wmux.internal' },
  'routine.list':        { capability: 'wmux.internal' },
  'routine.pause':       { capability: 'wmux.internal' },
  'routine.ownerSet':    { capability: 'wmux.internal' },
  'routine.ownerPause':  { capability: 'wmux.internal' },
  'routine.ownerRemove': { capability: 'wmux.internal' },
  'routine.ownerRun':    { capability: 'wmux.internal' },
  'workflow.create':     { capability: 'wmux.internal' },
  'workflow.read':       { capability: 'wmux.internal' },
  'workflow.advance':    { capability: 'wmux.internal' },
  'workItem.call':       { capability: 'wmux.internal' },
  'botApproval.request': { capability: 'wmux.internal' },
  'botApproval.list':    { capability: 'wmux.internal' },
  'botSecret.request':   { capability: 'wmux.internal' },
  'botSecret.list':      { capability: 'wmux.internal' },
  'botLogin.request':    { capability: 'wmux.internal' },
  'skill.propose':       { capability: 'wmux.internal' },
  'skill.read':          { capability: 'wmux.internal' },
  'memory.update':       { capability: 'wmux.internal' },
  'look.suggest':        { capability: 'wmux.internal' },

  // --- Task lifecycle (pipe/handlers/worktask.rpc.ts) ---
  // The reads answer "what did this task produce"; the writes run the task's
  // own gate script, patch the parent repository, push a branch or remove a
  // worktree. A separate capability pair from ledger.* because the ledger only
  // RECORDS those outcomes. Ownership (the task must be in the caller's
  // `task.mission.list`), local-origin and the human approval on close/pr are
  // enforced in the handler — the capability only decides whether a plugin may
  // reach the surface at all.
  'task.gate.run':    { capability: 'task.write', riskClass: 'a2a' },
  'task.gate.cancel': { capability: 'task.write', riskClass: 'a2a' },
  'task.adopt':       { capability: 'task.write', riskClass: 'a2a' },
  'task.close':       { capability: 'task.write', riskClass: 'a2a' },
  'task.pr':          { capability: 'task.write', riskClass: 'a2a' },
  // A worker publishing its own task branch (pipe/handlers/taskPush.rpc.ts):
  // the caller's pane decides the task, main decides branch and remote.
  'task.push':        { capability: 'task.write', riskClass: 'a2a' },
  // Main fetching origin into that task's repository (same handler file).
  'task.fetch':       { capability: 'task.write', riskClass: 'a2a' },
  'task.git.status':  { capability: 'task.read',  riskClass: 'a2a' },
  'task.git.log':     { capability: 'task.read',  riskClass: 'a2a' },
  'task.gh.prView':   { capability: 'task.read',  riskClass: 'a2a' },

  // Answering a worker's approval prompt. `task.write` because what it acts on
  // is a delegated task pane, and the daemon's press scope refuses anything
  // else; the bytes written are the approval record's own, never the caller's.
  'approval.press':   { capability: 'task.write', riskClass: 'a2a' },

  // --- Scheduled runs (pipe/handlers/automation.rpc.ts) ---
  // propose stores a DISABLED, approval-mode draft and queues it for the
  // human; list/runs return a redacted view (no prompt, folder or account).
  'automation.propose': { capability: 'automation.write', riskClass: 'a2a' },
  'automation.list':    { capability: 'automation.read',  riskClass: 'a2a' },
  'automation.runs':    { capability: 'automation.read',  riskClass: 'a2a' },

  // --- Hooks (Phase 1 hook plugin) ---
  // Internal channel from the wmux-bundled hook plugin. No external plugin
  // should fire these — `wmux.internal` keeps the gate closed.
  'hooks.signal': { capability: 'wmux.internal' },
  // Live Claude Code rate limits from the bundled statusline script — the same
  // internal caller class as hooks.signal.
  'usage.rateLimits': { capability: 'wmux.internal' },
  // Recorded usage history per account. First-party readers only for now.
  'usage.trail': { capability: 'wmux.internal' },
  // Read-only filesystem access for a file-manager plugin (fs.rpc.ts).
  'fs.list':     { capability: 'fs.read', riskClass: 'files' },
  'fs.stat':     { capability: 'fs.read', riskClass: 'files' },
  'fs.readText': { capability: 'fs.read', riskClass: 'files' },
  'fs.mkdir': { capability: 'fs.write', riskClass: 'files-write' },
  'fs.rename': { capability: 'fs.write', riskClass: 'files-write' },
  'fs.copy': { capability: 'fs.write', riskClass: 'files-write' },
  'fs.move': { capability: 'fs.write', riskClass: 'files-write' },
  'fs.trash': { capability: 'fs.write', riskClass: 'files-write' },
  'fs.job.status': { capability: 'fs.write', riskClass: 'files-write' },
  'fs.job.cancel': { capability: 'fs.write', riskClass: 'files-write' },
  // Agent environments of the paired PCs, read with their stored credentials.
  // First-party readers only.
  'pc.envDiff': { capability: 'wmux.internal' },
  // Where a commit came from (pane, agent session, task). First-party readers only.
  'commit.origin': { capability: 'wmux.internal' },
};

/**
 * Capability → RiskClass lookup. The methodCapabilityMap above is keyed by
 * RPC method; the approval dialog needs to classify each *capability* a
 * plugin declared, regardless of which methods that capability gates. This
 * table is the second axis.
 *
 * Keep in sync with KNOWN_CAPABILITIES in permissionGrammar.ts — every
 * grantable capability MUST appear here so the approval dialog can render
 * appropriate copy. A future test pins this invariant.
 *
 * `wmux.internal` is intentionally absent: it's a reserved prefix that
 * never appears in a plugin's declaration, so the dialog never renders it.
 */
export const CAPABILITY_RISK_CLASS: Record<string, RiskClass> = {
  // Pane lifecycle and content
  'pane.read':       'pane-lifecycle',
  'pane.write':      'pane-lifecycle',
  'pane.create':     'pane-lifecycle',
  'pane.delete':     'pane-lifecycle',
  'pane.search':     'terminal-content',
  // Metadata
  'meta.read':       'metadata',
  'meta.write':      'metadata',
  // Events
  'events.subscribe':'events',
  // Workspaces
  'workspace.read':  'workspace',
  'workspace.claim': 'workspace',
  // Terminal IO
  'terminal.send':   'terminal-input',
  'terminal.read':   'terminal-content',
  // Browser
  'browser.navigate':  'browser',
  'browser.click':     'browser',
  'browser.type':      'browser',
  'browser.screenshot':'browser',
  'browser.evaluate':  'browser',
  'browser.read':      'browser',
  'browser.cookies':   'browser',
  'browser.emulate':   'browser',
  'browser.upload':    'browser',
  // Desktop computer use
  'computer.observe':  'computer',
  'computer.control':  'computer',
  // A2A
  'a2a.send':    'a2a',
  'a2a.execute': 'a2a',
  'a2a.read':    'a2a',
  // A2A channels (a2a-channels). Same risk class as a2a.send/read —
  // the approval dialog renders the same wording; the split is a
  // capability-level fence, not a UX differentiation.
  'a2a.channel.read': 'a2a',
  'a2a.channel.send': 'a2a',
  // Task ledger — the orchestration ledger is agent-to-agent state, so the
  // dialog wording is the a2a one; the capability ids stay distinct.
  'ledger.read':  'a2a',
  'ledger.write': 'a2a',
  // Named resource leases — coordination between agents, so the a2a wording.
  'lease.read':  'a2a',
  'lease.write': 'a2a',
  // Task lifecycle — orchestration state again, so the dialog wording is the
  // a2a one; the capability ids stay distinct from ledger.*.
  'task.read':  'a2a',
  'task.write': 'a2a',
  // Scheduled runs — agent-drafted work the human later enables.
  'automation.read':  'a2a',
  'automation.write': 'a2a',
  // Plugin host UI contribution points (B-1) — enforced at mount time by
  // the renderer host, not per-RPC; classed here so the approval dialog
  // renders real copy instead of fallback text.
  'ui.rail-page':       'ui',
  'agent.state.read':   'agent-state',
  // What agents said in the caller's workspace, closed panes included.
  'history.read':       'agent-state',
  'agent.state.read.all': 'agent-state-all',
  'ui.sidebar':         'ui',
  'ui.statusbar':       'ui',
  'ui.pane-decoration': 'ui',
  'ui.commands':        'ui',
  // notification.received opt-in (events.poll gate)
  'notifications.read': 'notifications',
  'fs.read': 'files',
  'fs.write': 'files-write',
};

/**
 * Capability -> whether exercising it OBSERVES state or CHANGES it.
 *
 * Keyed on the capability, not the method, for the same reason as
 * `CAPABILITY_RISK_CLASS` above: the capability is the unit a user approves,
 * so a new method inherits its verdict from the capability it already
 * declares instead of needing its own row somewhere.
 *
 * Read by the hosted-workspace binding (#922 PR2), where the two halves get
 * opposite treatment when a plugin names a workspace that is not the one
 * hosting it: a READ is answered for the caller's own workspace (it still
 * gets a truthful answer, just about itself), while a WRITE is REFUSED —
 * silently redirecting a write would create a pane, or open a surface, in a
 * workspace nobody asked for, which does not fail safe.
 *
 * `hostedWorkspaceBinding.ts` treats an unlisted capability as a WRITE, so a
 * capability added without a row here fails closed (refuse) rather than
 * silently acquiring the read treatment. `methodCapabilityMap.test.ts` pins
 * that every KNOWN_CAPABILITIES entry is classified here regardless.
 *
 * WARNING — one capability can gate methods with DIFFERENT effects, and this
 * map answers for the capability, not the method. `pane.read` gates both
 * `pane.list` (an observation) and `pane.focus` (which mutates UI focus
 * state); `browser.navigate` gates `browser.open` and `browser.close`. So a
 * `read` verdict here is only as accurate as the capability's narrowest
 * member. Before adding a method to `BODY_SCOPED_METHODS`, check what the
 * METHOD actually does rather than trusting the capability's verdict — a
 * mutation that inherits `read` gets its foreign workspace silently
 * substituted instead of refused, which is the one failure mode the read/write
 * seam exists to prevent. (`pane.focus` is deliberately not in that set for
 * exactly this reason; it is confined through `hostedConfinement` instead.)
 */
export const CAPABILITY_EFFECT: Record<string, 'read' | 'write'> = {
  // Pane lifecycle and content
  'pane.read':       'read',
  'pane.write':      'write',
  'pane.create':     'write',
  'pane.delete':     'write',
  'pane.search':     'read',
  // Metadata
  'meta.read':       'read',
  'meta.write':      'write',
  // Events
  'events.subscribe':'read',
  // Workspaces
  'workspace.read':  'read',
  'workspace.claim': 'write',
  // Terminal IO
  'terminal.send':   'write',
  'terminal.read':   'read',
  // Browser. `browser.evaluate` is a WRITE: it is the capability that runs
  // arbitrary page JS, and reading through it is incidental to that.
  'browser.navigate':  'write',
  'browser.click':     'write',
  'browser.type':      'write',
  'browser.screenshot':'read',
  'browser.evaluate':  'write',
  'browser.read':      'read',
  'browser.cookies':   'write',
  // Desktop computer use
  'computer.observe':  'read',
  'computer.control':  'write',
  'browser.emulate':   'write',
  'browser.upload':    'write',
  // A2A
  'a2a.send':    'write',
  'a2a.execute': 'write',
  'a2a.read':    'read',
  'a2a.channel.read': 'read',
  'a2a.channel.send': 'write',
  // Task ledger: list observes, update changes task status.
  'ledger.read':  'read',
  'ledger.write': 'write',
  // Leases: list observes, claim / release change who holds a lock.
  'lease.read':  'read',
  'lease.write': 'write',
  // Task lifecycle: the git/gh views observe, everything else runs a gate,
  // patches a repository, pushes a branch or removes a worktree.
  'task.read':  'read',
  'task.write': 'write',
  // Scheduled runs: list/runs observe, propose stores a draft.
  'automation.read':  'read',
  'automation.write': 'write',
  // Plugin host UI contribution points — enforced at mount time, never a
  // per-RPC gate, so the classification is nominal. Listed so the
  // completeness test covers the whole vocabulary.
  'ui.rail-page':       'read',
  'agent.state.read':   'read',
  'history.read':       'read',
  'agent.state.read.all': 'read',
  'ui.sidebar':         'read',
  'ui.statusbar':       'read',
  'ui.pane-decoration': 'read',
  'ui.commands':        'read',
  // notification.received opt-in (events.poll gate)
  'notifications.read': 'read',
  'fs.read': 'read',
  'fs.write': 'write',
};

/**
 * Risk-class → user-facing copy for the approval dialog (plan D5).
 *
 * Wording asymmetry is intentional. Terminal-content/input get bold-warning
 * language that names the concrete privilege ("read what's on your screen,
 * including secrets") — this is the difference between "I clicked Approve
 * because metadata sounds harmless" and "I clicked Approve knowing exactly
 * what I gave away." Metadata, events, pane-lifecycle, and workspace are
 * intentionally neutral — they don't expose user data.
 *
 * `severity` drives the dialog's accent color (warning vs caution vs none).
 * `summary` is the headline shown next to the capability name. `detail` is
 * the paragraph shown in expanded view.
 */
export interface RiskClassCopy {
  /** Severity level — drives visual treatment (color, icon, font weight). */
  severity: 'critical' | 'caution' | 'neutral';
  /** Short headline displayed inline with the capability name. */
  summary: string;
  /** Expanded paragraph explaining what the user is agreeing to. */
  detail: string;
}

export const RISK_CLASS_COPY: Record<RiskClass, RiskClassCopy> = {
  'agent-state': {
    severity: 'caution',
    summary: 'Can read agent status in the current workspace',
    detail: 'Includes agent names, your pane labels and whether agents need attention. Labels may contain information you entered. Terminal content and activity require a separate terminal.read permission.',
  },
  'agent-state-all': {
    severity: 'caution',
    summary: 'Can read agent status in every workspace',
    detail: 'The same agent names, pane labels and attention state, plus each workspace\'s name, for all local workspaces instead of only the current one. With pane.read it can also take you to an agent\'s pane in another workspace. Remote PCs are not included.',
  },
  'terminal-content': {
    severity: 'critical',
    summary: 'Can read what is on your screen',
    detail:
      'Includes secrets, agent output, command history, and anything else visible in your terminal panes — even content that was on screen before the plugin connected.',
  },
  'terminal-input': {
    severity: 'critical',
    summary: 'Can type into your panes as if it were you',
    detail:
      'The plugin can send keystrokes (including Enter, Ctrl+C, and editor commands) to any pane in this workspace. Treat this with the same trust level as giving someone your keyboard.',
  },
  'browser': {
    severity: 'caution',
    summary: 'Can control a Playwright browser session',
    detail:
      'The plugin can open pages, click elements, type text, run JavaScript, and capture screenshots. Sites you log into in this browser are reachable by the plugin.',
  },
  'computer': {
    severity: 'critical',
    summary: 'Can see and control other apps on your desktop',
    detail:
      'The plugin can read other apps\' windows (accessibility text and screenshots, which are sent to its model provider) and click, type, and press keys in them. wmux asks again for each app and never allows password managers, terminals, or wmux itself.',
  },
  'a2a': {
    severity: 'caution',
    summary: 'Can send and read agent-to-agent messages',
    detail:
      'The plugin can dispatch tasks to other agents in your wmux session and read their responses. `a2a.execute` additionally lets it spawn agents with bypassPermissions.',
  },
  'metadata': {
    severity: 'neutral',
    summary: 'Can label your panes',
    detail:
      'Reads and writes pane labels, statuses, and a per-plugin custom data map. Does not see terminal contents — only the substrate-managed metadata layer.',
  },
  'events': {
    severity: 'neutral',
    summary: 'Can subscribe to pane lifecycle events',
    detail:
      'Receives notifications when panes are created, closed, focused, or have their metadata changed. Payloads contain pane IDs and metadata, never terminal content.',
  },
  'pane-lifecycle': {
    severity: 'neutral',
    summary: 'Can list, create, and focus panes',
    detail:
      'The plugin can enumerate your panes and manipulate the layout. It cannot read terminal contents through these capabilities alone.',
  },
  'workspace': {
    severity: 'neutral',
    summary: 'Can read and claim workspaces',
    detail:
      'The plugin can see the list of workspaces and attribute its RPC calls to a specific one. No data leakage between workspaces.',
  },
  'ui': {
    severity: 'neutral',
    summary: 'Can add pages, panels, and widgets to the wmux UI',
    detail:
      'The plugin renders its own interface in a sandboxed frame (rail page, sidebar panel, status-bar widget, pane badges, or command-palette entries). The frame cannot read your terminal or other UI — any data access requires the capabilities listed separately.',
  },
  'notifications': {
    severity: 'caution',
    summary: 'Can read terminal notification text',
    detail:
      'Receives the title and body of desktop notifications emitted by programs in your terminals (OSC 9/777/99). Notification text is program-controlled and can include fragments of command output.',
  },
  'files-write': {
    severity: 'critical',
    summary: 'Can create, rename, copy, move and move files to Trash',
    detail: 'The plugin can change local files and folders, overwrite destinations and move items to the operating system Trash. It has no delete call, but overwriting a file replaces it for good, and a move between drives removes the originals once the copy finishes. The paths the files permission refuses are refused here too, including any folder that holds one. This permission has no path scope.',
  },
  'files': {
    severity: 'critical',
    summary: 'Can browse folders and read any text file on this computer',
    detail:
      'The plugin can list any local folder and read any text file up to 1 MB outside the list below, including source code, documents and config files. wmux refuses: ~/.ssh, ~/.aws, ~/.gnupg, ~/.kube, ~/.azure, gcloud and Docker credentials, ~/.npmrc, ~/.netrc and ~/.pgpass, ~/.git-credentials, GitHub CLI tokens, ~/.claude.json and ~/.claude/.credentials.json, ~/.codex/auth.json, wmux\'s own data and tokens, .env and .env.* files, *.pem and *.key files and SSH key files (id_*) anywhere, shell history files, and WSL distro files. It cannot change or delete anything with this permission.',
  },
  'internal': {
    severity: 'critical',
    summary: 'wmux internal — should never be shown to user',
    detail:
      'Reserved capability that no plugin can declare. If you see this in an approval dialog, file a bug.',
  },
};

