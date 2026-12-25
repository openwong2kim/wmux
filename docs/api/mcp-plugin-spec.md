# wmux MCP Plugin Specification

> **Status:** Draft 2 (Phase 2.1 follow-up — trust-DB invariants tightened: widening-demotion, LRU eviction, structured rejection, transport-close identity clear. Method-dispatch enforcement still deferred to a later PR).
> **Audience:** authors of MCP servers and clients that connect to wmux.
> **Companion docs:** [`PROTOCOL.md`](../PROTOCOL.md) §4 (permission enforcement), [`api/versioning.md`](./versioning.md), [`api/stability.md`](./stability.md).

This document is the contract between wmux and external MCP clients that act as **plugins**. A plugin is any MCP client that connects to the wmux MCP server over stdio (Claude Code, Cursor, Codex, OpenClaw, custom integrations). wmux does not spawn plugins; plugins connect to wmux.

If you are building a tool that integrates with wmux, this is your starting point.

---

## 1. What is an MCP plugin in wmux?

wmux is a substrate, not a plugin host. The MCP server bundled with wmux (`src/mcp/index.ts`) exposes the substrate surface to any MCP-capable client. A "plugin" in wmux is therefore an **MCP client that has registered its identity with the substrate and declared which capabilities it intends to use**.

There is no separate plugin manager, no `wmux-plugin.json`, no `wmux plugin install` command. The plugin model rides the existing MCP protocol surface; substrate adds:

1. A grammar (`wmuxPermissions`) for plugins to declare their intent.
2. Two RPCs (`mcp.identify`, `mcp.declarePermissions`) for plugins to send that declaration.
3. A trust database (`~/.wmux/plugin-trust.json`) for the substrate to remember the declaration across reconnects.

The first-PR scope is record-only. Enforcement (rejecting calls that exceed declared permissions, prompting the user for approval) lands in a follow-up PR.

---

## 2. Identity

### 2.1 Source

Plugin identity is the `clientInfo.name` field from the MCP `InitializeRequest`. The MCP protocol requires this field on every initialize request; wmux trusts the value the client sends.

The wmux-bundled MCP server (`src/mcp/index.ts`) captures `clientInfo.name` and `clientInfo.version` automatically and forwards them to substrate via the `mcp.identify` RPC. Plugins that connect through their own MCP server may call `mcp.identify` explicitly.

### 2.2 Wire format

Every JSON-RPC request to wmux MAY include two optional envelope fields:

```jsonc
{
  "id": "uuid",
  "method": "pane.list",
  "params": { /* ... */ },
  "token": "<wmux auth token>",
  "clientName": "claude-ai",      // declared plugin identity
  "clientVersion": "1.0.94"       // optional
}
```

A wire request without `clientName` is recorded as `legacy` and **refused**: #1111 closed the `legacy` grandfather lane in the first release on or after **2026-09-30**. Only the methods `methodCapabilityMap` marks `capability: null` still answer without one: identity bootstrap (`mcp.identify`, `mcp.declarePermissions`, `system.identify`, `system.capabilities`) and the `deck.*` commander methods, which check their own per-spawn token. Send a `clientName` and declare permissions.

### 2.3 Threat model

> **The substrate trusts the declared name. It does not verify the name.**

There is no root-of-trust today: any process holding the wmux auth token can claim any `clientName`. The current threat model accepts this because:

1. The wmux auth token is itself a local secret protected by OS file permissions; a process that has it has already cleared the substrate's authentication bar.
2. The intended security boundary is **user-driven approval** of declared capabilities, not cryptographic identity. The user reads the displayed name and decides whether to trust it.
3. Future hardening (wmux-issued plugin tokens, signed manifests) is on the v3.1+ roadmap.

Known spoofing scenarios:

| Scenario | Substrate behavior |
|---|---|
| Two processes both claim `clientName: "claude-ai"` | Both write to the same trust-DB entry; `lastSeen` reflects the most recent contact. capability declarations overwrite each other (last writer wins). |
| Plugin claims a different name in different RPCs | Each name is recorded independently. The substrate does not cross-check or pin identity within a connection in this first PR. |
| Plugin claims `wmux` (the bundled identity) | Allowed today. Future enforcement may reject reserved names. |
| Trusted plugin re-declares a widened capability set | Substrate computes `set-difference(new, old)` on the raw declaration strings. Any capability not present in the previously approved set demotes status `trusted → unconfirmed`. Same-set or narrowed re-declarations preserve `trusted`. `denied` is never re-promoted by either path. Implemented in `applyDeclaration` (`src/main/mcp/PluginIdentity.ts`). |
| Hostile `clientName` (`__proto__`, `toString`, multi-MB string) | Trust DB stores plugin records in a null-prototype map and clamps names to `MAX_PLUGIN_NAME_LEN = 256`. Prototype keys cannot collide with `Object.prototype`; oversize names are truncated, never rejected, so the audit trail is preserved. |
| Hostile churn under fresh names (a process re-handshakes with a new `clientName` every reconnect) | DB-wide LRU cap (`MAX_PLUGIN_TRUST_ENTRIES = 1024`) bounds growth. Eviction order: `legacy` first, then `unconfirmed`, both by oldest `lastSeen`. `trusted` and `denied` are **never** evicted — user-curated state is sticky even if it overflows the cap. |

Plugins SHOULD pick a stable, namespaced identity (`my-org.my-tool`, not `tool`) so user-issued trust state survives upgrades.

### 2.4 First-party recognition

wmux ships its own MCP server (`src/mcp/index.ts`, the `wmux` plugin that Claude Code talks to). It is not a third party, but under enforce mode it would be treated as one: it only ever calls `mcp.identify`, never `mcp.declarePermissions`, so it sits at `unconfirmed` forever, and several tools it exposes map to `wmux.internal` methods (`surface.list`, `surface.new`/`surface.close`, `browser.tabs`) that the grammar forbids from any declaration (`wmux.*` is reserved, §3.2) — so no amount of user approval could unblock them. Without special handling the bundled server deadlocks: every capability-bearing RPC is rejected with no path to recover.

The substrate resolves this with **source-qualified, name-recognized, scoped first-party recognition**, not a blanket trust bypass:

- The enforcer first requires positive local external-wire provenance. Only `PipeServer` supplies this non-envelope dispatch marker, after token authentication and rate limiting; raw request JSON cannot forge it. Trusted in-process surfaces use a mutually exclusive marker and therefore never enter a name-recognized wire lane.
- Within that qualified source, the enforcer recognises the bundled server by the host `clientName` it reports (`FIRST_PARTY_CLIENT_NAMES`, compiled default `{ claude-code, codex-mcp-client, opencode }`, extensible per-machine via `mcp.firstPartyClients` — see below) and allows **exactly** the curated method set the bundled server actually calls (`FIRST_PARTY_METHODS` in `src/main/mcp/firstParty.ts`) — pane/metadata/terminal/events/browser/a2a reads and writes, the pane lifecycle `pane.split`/`pane.close`/`pane.focus`, the `wmux.internal` surface lifecycle `surface.list`/`surface.new`/`surface.close` (issue #285 — so a supervisor agent can spawn/reap its own panes + terminals), and the `wmux.internal` `browser.tabs` (issue #565). A source-invariant test (`firstParty.test.ts`) keeps the allowlist a superset of the methods the bundled source calls and pins **exactly** which reserved (`wmux.internal`) methods the bypass may reach — today `surface.list`, `surface.new`, `surface.close` and `browser.tabs`, and nothing else — so any *other* reserved lifecycle/mutation (workspace, daemon, company) stays out. The same test asserts the reverse direction too: a reserved grant whose tool is removed from `src/mcp/**` must be pruned, which is how the `company.a2a.*` grants left the list when the `company_a2a_*` tools were removed.
- Four guards keep this from widening: positive local external-wire provenance is required; an explicit user `denied` still wins (operator escape hatch); a failed trust-DB read (corrupt/IO) is treated as unknown and declines the bypass (fail-closed); and any method outside the allowlist falls through to normal enforcement. So a `claude-code` impersonator can never reach `daemon.*`, `workspace.new`/`workspace.close`/`workspace.focus`, company mutation, `hooks.signal`, or `notify` through this path.

> **First-party recognition is best-effort attribution, not a security boundary against same-user code.** `clientName` is self-asserted (§2.3), and the daemon token (§5) is a shared admission gate, not a per-plugin credential. Any same-user process that holds the token can claim `clientName: "claude-code"` — but on a single-user OS that process can already call the pipe directly and do anything the user can, so recognition is no weaker than any other local secret. What the *scoped* allowlist buys over a blanket `first-party ⇒ allow` is that even a successful impersonator stays inside the curated method set — a set that is **not harmless** (it includes `input.send`/`input.sendKey`, i.e. keystroke injection into the user's panes, and `browser.evaluate`) but that never reaches daemon control, workspace lifecycle, company mutation, or `hooks.signal`. Surface lifecycle (`surface.new`/`surface.close`) is the one deliberate reserved inclusion (issue #285): a supervisor agent spawns/reaps its own terminals, and the worst an impersonator gains is creating/destroying terminals in the user's own workspaces — bounded by the same-user ceiling below, no privilege escalation. Two honest caveats: (1) omitting `clientName` no longer gets a token-holder anything — since #1111 closed the legacy grandfather lane (§4), an envelope-less request is refused before the capability gate, `wmux.internal` included. That makes the scoped allowlists (this one and the smaller `wmux-cli` / `wmux-hook-bridge` / `wmux-statusline` lanes) the real boundary for a token-holder who claims a recognised name. (2) Cryptographic first-party identity (peer-PID attestation, per-launch nonce) was evaluated and **deferred** (`plans/issue-113-mcp-identity-verification-design.md`, issue #113): neither beats the scoped allowlist on a single-user OS, and both add fragile cross-process plumbing. It is the right strengthening only when wmux grows a remote / multi-user transport, where the same-user assumption no longer holds.

#### Extending the list from config (issue #636)

The compiled set covers the agent hosts wmux ships against. An operator can recognise additional hosts on their own machine without a rebuild:

```json
// ~/.wmux/config.json
{
  "mcp": {
    "firstPartyClients": ["hermes-agent"]
  }
}
```

- **Read once at boot**, the same posture as `mcp.mode` — a config edit needs an app restart to take effect.
- **Fail-closed.** A missing file, unreadable file, invalid JSON, wrong shape, or non-string entry all resolve to "no additions"; a malformed config can never widen recognition and never blocks boot.
- **Config changes *who* is recognised, never *what* they may call.** `FIRST_PARTY_METHODS` stays compiled. A configured name gets exactly the same curated method set, and the same four guards (positive local external-wire provenance, explicit `denied` wins, failed trust read declines, method outside the set falls through).
- **Recognition also grants browser attachment metadata.** A configured first-party name that reaches `browser.cdp.info` over the qualified local wire receives `cdpPort` and `shellUrl`, just like a compiled first-party host. That is intentionally the same trust tier, but it means `mcp.firstPartyClients` should contain only hosts the operator trusts with raw CDP attachment across the local Electron process; ordinary plugins should remain on declared `browser.*` capabilities instead.

**Non-identifying names are refused** (`NON_IDENTIFYING_CLIENT_NAMES`, `src/shared/rpc.ts`), and the refusal is not overridable from config. Recognition is only meaningful if a name identifies *one* host, and two classes of name break that — both of which an operator reaches in good faith:

- **SDK defaults.** A client that never sets `clientInfo` still reports something, and that something is shared with every other client that also didn't. `mcp` is the Python MCP SDK's `DEFAULT_CLIENT_INFO` (`mcp/client/session.py` — name `mcp`, version `0.1.0`; verified against mcp 1.26.0). Allowlisting it would recognise every anonymous Python-SDK client at once. This is observed, not theoretical: a real agent (Hermes) was recorded under exactly this name, and it is precisely what an operator would copy out of the trust DB to unblock it. The TypeScript SDK requires `clientInfo` in the `Client` constructor, so it has no analogous default.
- **wmux's own internal tiers.** `wmux-cli` has a deliberately *narrower* allowlist (`WMUX_CLI_METHODS`) and is checked *after* the first-party branch, so configuring it would silently swap the CLI's curated set for the larger first-party one. `wmux-hook-bridge` (`HOOK_BRIDGE_METHODS`, exactly `hooks.signal`) and `wmux-statusline` (`STATUSLINE_PUSH_METHODS`, exactly `usage.rateLimits`) are narrower still, for the same reason. `unknown` is wmux's placeholder for envelope-less callers and appears verbatim in real trust DBs.

The gate lives in `setConfiguredFirstPartyClients` (the setter), not in the config reader, so no caller — loader, test helper, or a future Settings UI — can route around it. Refused entries are logged at boot rather than thrown: a bad name must not block startup, but must not fail silently either.

**Empirical capture moves to the operator.** The compiled entries are captured from a live `initialize` handshake and confirmed end-to-end before being added. On the config path that discipline is the operator's responsibility — wmux validates the *shape* and the denylist, not that the name belongs to the agent you think it does.

**The name you are shown is the name that matches.** `PluginTrustStore` truncates at `MAX_PLUGIN_NAME_LEN` (256) on write, so for a longer `clientName` the truncated form is the only value an operator can ever obtain. First-party recognition clamps configured names and the lookup to the same bound, so the copy-from-listing flow works for those clients too. This adds no impersonation surface: `clientName` is self-asserted (§2.3), so a caller that wanted to match could always send the exact string.

**Client-supplied identities are sanitized before display.** `clientName` and `version` are stored verbatim apart from the length bound, and both are rendered into a terminal — by RPC rejection messages and by `wmux mcp clients`. Both paths pass them through `sanitizeClientDisplayName` (`src/shared/rpc.ts`), which strips C0/DEL control characters and clips, so a connected client cannot repaint the terminal or forge output around its own row. Anything that prints a client-supplied identity must use it.

**Finding the observed name.** Identity rejections echo the `clientName` wmux actually saw, and `wmux mcp clients` lists every client in the trust DB with a `NOT CONFIGURABLE` marker on non-identifying names. Its `--json` mode distinguishes an authoritative empty list from a failure to read the trust DB, and exits non-zero on the latter — a script must not be able to mistake an unreadable trust store for "no clients have connected". Both exist because the rejection alone previously said only "plugin is unconfirmed": the operator had no supported way to learn which name to allowlist, which led a real agent to guess its own name wrong. The CLI reads `plugin-trust.json` directly so it works with the app closed — the state you are in when editing `config.json`.

Reference: `src/main/mcp/firstParty.ts` (allowlist, denylist gate, `isFirstPartyClient`), `src/main/mcp/firstPartyConfig.ts` (the config read), `src/main/mcp/rpcProvenance.ts` (the source predicate), `src/main/mcp/PermissionEnforcer.ts` (the gated bypass branch), `src/main/pipe/PipeServer.ts` and `src/main/pipe/RpcRouter.ts` (the non-envelope source marker), `src/cli/commands/mcp.ts` (`wmux mcp clients`), `plans/first-party-mcp-trust.md` (the design and why the token/declare alternatives were rejected).

---

## 3. `wmuxPermissions` grammar

### 3.1 Shape

`<capability>[:<path-glob>]`

- `capability` is drawn from a finite whitelist (§3.2).
- `path-glob` is optional and scopes the capability to a subset of the substrate surface.
- The separator is the **first** `:` in the string. Additional `:` characters inside the glob are treated as literal characters (regex-escaped during compilation), so values like `meta.write:custom.foo:bar` parse to capability `meta.write` and glob `custom.foo:bar`.

Examples:

| String | Meaning |
|---|---|
| `pane.read` | Read pane state and metadata for any pane in the plugin's workspace. |
| `meta.write` | Write any pane's metadata (top-level fields + entire `custom` object). |
| `meta.write:custom.dashboard.*` | Write only `custom.dashboard.<anything>` paths. |
| `meta.write:custom.dashboard.**` | Same, but `**` also crosses `.` so nested keys match. |
| `events.subscribe:pane.*` | Subscribe to `pane.created`, `pane.closed`, `pane.focused`, `pane.metadata.changed`. |

### 3.2 Capability whitelist (v3.1)

```
pane.read           pane.write          pane.create         pane.delete
pane.search

meta.read           meta.write

events.subscribe    notifications.read

workspace.read      workspace.claim

terminal.send       terminal.read

browser.navigate    browser.click       browser.type
browser.screenshot  browser.evaluate    browser.read
browser.cookies     browser.emulate

computer.observe    computer.control

a2a.send            a2a.execute         a2a.read

ui.sidebar          ui.statusbar        ui.pane-decoration
ui.commands

fs.read
fs.write
```

Notes:

- `notifications.read` opts in to `notification.received` events on `events.poll`. A plugin with a declared capability set that lacks it has notification events filtered out of poll results (they carry terminal-program-controlled text). Callers without a declaration are grandfathered.
- `browser.read` permits the ordinary browser read RPCs, including scoped target metadata from `browser.cdp.info`; it does **not** grant the raw `cdpPort` or app `shellUrl`. Those attach fields are reserved for the renderer operator, locally source-qualified server-pinned callers, and source-qualified first-party wire clients. This keeps a read grant from bypassing the browser tool layer and its automation lease.
- Filesystem entries include optional `mode` (lstat permission bits masked with `0o777`), permitting owner `rwx` display without guessing access.
- `fs.read` permits `fs.list`, `fs.stat` and `fs.readText`: list a local folder, stat one path, and read up to 1 MB of a text file. Paths must be absolute. The plugin can read any local text file except what wmux refuses: the app file tree's credential folders and files (`~/.ssh`, `~/.aws`, ...), plus, for plugins only, wmux's own data, `.env` files, private and SSH keys, CLI tokens and shell history (the full list is in `docs/api/inventory.md` and `fsRefusals.ts`). A refused path, and a network or device path, answers `unavailable`, exactly like a missing path. Its risk class `files` is critical and always enforced. It takes no path glob: the glob grammar treats `.` as a separator and cannot scope file paths.
- `ui.*` capabilities gate the plugin-host UI contribution points (sandboxed sidebar panels, status-bar widgets, pane decorations, palette commands). They are enforced at contribution mount time by the host — the iframe/widget is refused for non-trusted plugins — rather than per-RPC. See `docs/internal/fable-window-schema-freeze.md` §4.

Reserved prefixes (declaring these is always rejected):

- `wmux.*` — substrate-internal surface.

### 3.3 Path-glob rules

The path-glob is intentionally narrow — wmux does not import `minimatch` or any glob library to keep the substrate dependency surface small.

- `*` matches any run of characters **except** `.` (the path separator stand-in).
- `**` matches any run of characters **including** `.`.
- Everything else is a literal regex match. `.` is a literal separator.
- The match is anchored — the glob must consume the whole path.

The reference implementation is `globToRegex` in `src/main/mcp/permissionGrammar.ts`. Plugins SHOULD treat the glob as advisory in the first PR (no enforcement yet) but emit valid grammar so they're ready for the follow-up.

### 3.4 Metadata path namespace

`meta.read` and `meta.write` use dotted JSON paths into `PaneMetadata` (`src/shared/types.ts`) as the path-glob namespace:

| Path | Field | Owner |
|---|---|---|
| `label` | shared display label | shared |
| `role` | shared semantic role | shared |
| `status` | shared status string | shared |
| `custom.<key>[.<subkey>...]` | tool-owned subtree (`custom: Record<string, string>`) | declaring plugin |

Default rule:

- `meta.write` (no `:glob`) authorizes writes to **every** metadata path, including shared display fields.
- `meta.write:custom.myPlugin.*` authorizes writes to `custom.myPlugin.<single-segment>` only. Shared fields (`label`, `role`, `status`) and other plugins' `custom.*` subtrees are rejected at enforcement.
- A plugin that needs a specific shared field declares it explicitly (e.g. `meta.write:status` for a health monitor, or `meta.write:label` for a labeller). Plugins that want all shared fields request the unscoped `meta.write` and accept the broader approval prompt.
- `meta.read` follows the same namespace and default rule on the read side.

`updatedAt` is substrate-maintained and not writeable by plugins regardless of declared `meta.write` glob.

### 3.5 Event topic namespace

`events.subscribe` uses dot-separated event topic names as the path-glob namespace. The substrate intentionally uses one capability + topic glob rather than minting a new capability per event type, so the event surface can grow without expanding the whitelist.

| Glob | Matches |
|---|---|
| `events.subscribe` | every event topic (broad) |
| `events.subscribe:pane.*` | `pane.created`, `pane.closed`, `pane.focused`, `pane.metadata.changed` |
| `events.subscribe:pane.metadata.changed` | only that single topic |
| `events.subscribe:pane.metadata.**` | metadata events (depth-tolerant) |
| `events.subscribe:process.*` | `process.started`, `process.exited` |
| `events.subscribe:agent.lifecycle` | the single `agent.lifecycle` topic (sub-kind rides in payload) |

Current top-level event topics (see `src/shared/events.ts` `WmuxEventType` for the authoritative union): `pane.created`, `pane.closed`, `pane.focused`, `pane.metadata.changed`, `workspace.metadata.changed`, `process.started`, `process.exited`, `agent.lifecycle`. New topics are additive and matched by the same glob namespace; plugins SHOULD declare the broadest glob they're willing to be approved against.

### 3.6 Terminal-content risk class

`terminal.read` and `pane.search` are classified as **terminal-content** capabilities — declaring either grants the plugin visibility into user terminal sessions (`pane.search` returns matched logical lines plus up to two surrounding context lines, 500-char truncated). This risk class is categorically distinct from metadata and event access.

The future approval dialog (next PR) SHOULD surface terminal-content capabilities with stronger user-facing language than metadata or event capabilities, so the asymmetry stays visible to the user at approval time.

`terminal.send` is also high-risk (it writes input to a live pane) and gets its own approval prompt.

---

## 4. Declaration flow

### 4.1 First contact

Plugins announce themselves once per connection lifetime. The wmux-bundled MCP server does this automatically via its `oninitialized` hook; external MCP clients SHOULD call `mcp.identify` themselves right after their initialize handshake.

```
mcp.identify({
  name: "my-org.my-tool",
  version: "1.2.0"
})
```

Returns the current `PluginIdentityRecord` (creating a fresh `unconfirmed` entry if this is first contact, refreshing `lastSeen` if not).

### 4.2 Permission declaration

Plugins declare the full capability set they expect to use:

```
mcp.declarePermissions({
  permissions: [
    "pane.read",
    "meta.write:custom.my-org.*",
    "events.subscribe:pane.*"
  ],
  rationale: "Tracks pane lifecycle for the my-org dashboard."
})
```

Behaviour:

- The entire array is parsed against §3. If **any** entry is malformed, the whole declaration is rejected — plugins cannot half-declare.
- Accepted declarations overwrite any prior declaration from the same `clientName`. There is no union/merge in the first PR.
- Leading and trailing whitespace on each entry is stripped before storage so that cosmetic reformatting (e.g. trailing newlines from a codegen template) does not register as a capability change. The widening detector in §2.3 operates on the stored (trimmed) form, not the wire form.
- The persisted record preserves the (trimmed) strings the plugin sent so future parsers can re-validate against an updated grammar.
- `rationale` is optional, surfaced verbatim in the future approval dialog. Omitting it on a re-declaration **clears** any previously stored rationale — the trust DB always reflects the most recent declaration, not a cumulative history.

Result shape is a discriminated union:

```jsonc
// Acceptance — every entry parsed and the declaration was persisted.
{ "ok": true,
  "identity": { /* PluginIdentityRecord */ },
  "accepted": ["pane.read", "meta.write:custom.my-org.*"] }

// Rejection — at least one entry failed grammar; nothing was persisted.
{ "ok": false,
  "errors": [
    { "index": 1, "permission": "pane.teleport",
      "reason": "unknown capability \"pane.teleport\"" }
  ] }
```

`index` is the 0-based position in the original `permissions` array. `index: -1` is reserved for top-level shape errors (e.g. `permissions` not an array). The RPC envelope itself stays `ok: true` whenever the call reached the handler — the application-level outcome rides in `result.ok` so plugins can distinguish "wmux is unreachable" from "wmux declined our declaration."

### 4.3 Trust states

A `PluginIdentityRecord` carries a `status` field:

| Status | Meaning | Set by |
|---|---|---|
| `unconfirmed` | Identity recorded; user has not seen or approved the plugin yet. | First-contact RPC. |
| `trusted` | User approved the declared capability set. | Future PR (approval dialog). |
| `denied` | User rejected the plugin. | Future PR. |
| `legacy` | Identity inferred from RPC traffic with no `clientName` envelope (pre-v2.10 callers, non-MCP clients). | RPC dispatch fallback. |

Allowed automated transitions:

- `legacy → unconfirmed` — a previously-legacy plugin learns to send `clientName`.
- `trusted → unconfirmed` — a trusted plugin re-declares a **widened** capability set (any string not in the previously approved declaration). Same-set or narrowed re-declarations preserve `trusted`.
- Same-status `lastSeen` refresh.

Forbidden automated transitions (only the user-approval dialog can perform these — landing in a follow-up PR):

- `unconfirmed → trusted` / `unconfirmed → denied`
- `denied → anything` (never regresses)
- `trusted → trusted` after a widening (must demote and re-approve)

### 4.4 Enforcement contract (Phase 2.2)

Once a plugin has identified itself and declared its capability set, every subsequent RPC is gated against the trust record. The substrate either calls the handler (the plugin is `trusted` and the capability+path match its declaration), or it returns an `RpcResponse` failure with a structured `rejection` field carrying machine-readable detail.

**Mode flag.** `~/.wmux/config.json` carries an optional `mcp.mode` field:

```jsonc
{
  "version": 1,
  "daemon": { ... },
  "session": { ... },
  "mcp": { "mode": "enforce" }   // "shadow" | "enforce"
}
```

- Production wmux defaults to `enforce` (the v3.0 ship target).
- Dev wmux (electron-forge / `npm start` / `NODE_ENV=test`) defaults to `shadow` — rejection decisions are logged to `~/.wmux/shadow-rejections.log` but the handler still runs, so a bad delta during dogfood doesn't lock the developer out.
- Users can override either way explicitly via the config key.

The same bounded JSONL file also carries `entryKind: "browser-scope"` rows for
`#810`'s caller-derived browser workspace decision, and `mcp.mode` governs that
decision too — one switch, one rollback. Under `enforce`, a target-resolving
`browser.*` call whose scope cannot be derived fails with
`BROWSER_SCOPE_REFUSED` before any target lookup; the most common case is an
identified client that omitted its `workspaceId`, which previously fell back to
whichever surface happened to be registered first. **If your plugin calls any
`browser.*` method, send the `workspaceId` of the workspace you are calling
from.** Under `shadow` the row is still written and the call still runs on the
request-derived workspace, so the old behavior remains available for rollback.

The refusal is terminal — retrying the identical call will not succeed. Fix the
request instead: add `workspaceId`, or use the workspace your commander token is
bound to.

**Wire shape.** The `RpcResponse` failure arm carries a `rejection?: RpcRejection` discriminated union (see `src/shared/rpc.ts`):

```ts
type RpcRejection =
  | { reason: 'capability-not-declared'; method; capability }
  | { reason: 'path-not-allowed'; method; capability; path; declared }
  | { reason: 'paths-partially-allowed'; method; capability;
      allowed: string[]; rejected: { path; declared }[] }
  | { reason: 'identity-status'; method; capability; status;
      pendingApproval?: { promptId } };
```

The existing `error: string` field carries a human-readable summary suitable for log output; clients that want per-path detail or want to drive an auto-retry loop branch on `rejection.reason`.

**`pendingApproval.promptId` retry idiom.** When a plugin tries to use a declared capability before the user has approved its declaration, the rejection carries:

```jsonc
{
  "ok": false,
  "error": "pane.list: awaiting user approval (promptId=abc123)",
  "rejection": {
    "reason": "identity-status",
    "method": "pane.list",
    "capability": "pane.read",
    "status": "unconfirmed",
    "pendingApproval": { "promptId": "abc123" }
  }
}
```

This is intentionally non-blocking — the substrate doesn't pin a socket waiting for the user's response (50-connection cap + renderer-stall fault tolerance + OAuth `authorization_pending` precedent). Plugins should:

1. Surface the `pendingApproval` state to their own user (e.g. "wmux is waiting for permission approval").
2. Retry the same RPC on a small backoff (1–5 s) until the response no longer carries `pendingApproval`.
3. If `rejection.status` flips to `denied` on a retry, stop — the user explicitly rejected the declaration and the substrate will continue to deny.

The `@wmux/orchestrator` SDK ships a `withApprovalRetry()` helper that wraps this idiom; external integrators can copy the pattern from the orchestrator README.

**Worked glob example.** A plugin declaring:

```
meta.write:custom.foo
```

is authorised to write to the EXACT path `custom.foo`. It is NOT authorised to write to `custom.foo.bar` — the substrate's `*` glob stops at the path separator. To match the whole subtree, declare either:

- `meta.write:custom.foo.*` — single-segment children (`custom.foo.x`, `custom.foo.y`).
- `meta.write:custom.foo.**` — full recursive subtree (`custom.foo.x.y.z`).

`meta.write` (no `:glob`) authorises every metadata path including shared `label`/`role`/`status`. Plugins should declare the narrowest glob that covers their actual writes — the approval prompt renders the declared globs verbatim so the user can verify scope.

**Multi-path partial rejection.** `events.poll` with multiple types in `params.types` is in `partial` multi-path mode: if some topics match the declaration and some don't, the wire returns `paths-partially-allowed` on the failure arm with `allowed: [...]` and `rejected: [...]` arrays. Clients should drop the rejected topics from their next poll. `pane.setMetadata` and `pane.clearMetadata` are `all-or-nothing` — any path miss wholesale-rejects the call (writes can't silently drop fields).

**Identity bootstrap exemption.** `mcp.identify`, `mcp.declarePermissions`, `system.identify`, and `system.capabilities` are exempt from the gate — they have `capability: null` in the method table. A plugin in `unconfirmed` or `denied` state can still call these to refresh its identity or query substrate capabilities; everything else returns a structured rejection.

### 4.5 Trust DB location

`~/.wmux/plugin-trust.json` (on Windows, `%USERPROFILE%\.wmux\plugin-trust.json`).

```jsonc
{
  "schemaVersion": 1,
  "plugins": {
    "claude-ai": {
      "name": "claude-ai",
      "version": "1.0.94",
      "declaredCapabilities": ["pane.read"],
      "status": "unconfirmed",
      "firstSeen": 1715800000000,
      "lastSeen": 1715800012345
    }
  }
}
```

- Written atomically via `atomicWriteJSON` (`src/daemon/util/atomicWrite/core.ts`).
- The wmux main process owns the file; no other process should write it.
- It is **not** a credential store. Treat it as user-readable index data.
- Capped at `MAX_PLUGIN_TRUST_ENTRIES = 1024` entries. The LRU evictor runs after every mutation; eviction prefers `legacy` over `unconfirmed`, both ordered by oldest `lastSeen`. `trusted` and `denied` entries are exempt — if user-issued state alone exceeds the cap, the DB is allowed to overflow rather than discard the user's decisions.

---

## 5. Lifecycle

| Phase | First PR | Follow-up PR |
|---|---|---|
| Install / first contact | `mcp.identify` records `unconfirmed`. | (same) |
| Capability declaration | `mcp.declarePermissions` records grammar. | (same) |
| User approval | Not yet — declarations sit at `unconfirmed`. | Approval dialog prompts user; status moves to `trusted` or `denied`. |
| Enforcement at method dispatch | None. | `denied` plugins blocked at RPC dispatcher; `unconfirmed` allowed (legacy grandfather). |
| Capability revocation | Manual edit of `plugin-trust.json`. | `wmux mcp permissions <name> --revoke <capability>`. |
| Identity rotation | Not supported — `name` is the trust key. | (same) |

---

## 6. Connection caps and resource limits

- `MAX_CONNECTIONS = 50` on the wmux Named Pipe / TCP fallback (`src/main/pipe/PipeServer.ts`). Each MCP plugin opens one or more transient sockets; the trust DB has no separate cap on **plugin count**, only on **active connections**.
- Per-socket rate limit: 50 RPC calls/sec. Global rate limit: 200/sec.
- Both limits are pre-`clientName` (rate is enforced on the wire, not the identity).

---

## 7. What's not in v3.0

- **wmux-issued plugin tokens** — substrate trusts declared `clientName` only.
- **Signed manifests** — no cryptographic check on declarations.
- **WASM sandbox** — plugins run as their own OS process; wmux does not isolate them.
- **Marketplace UI** — discovery is out-of-band (GitHub topic `wmux-plugin`).
- **Capability revocation CLI** — manual file edit only.
- **Per-connection identity pinning** — a plugin may rotate `clientName` mid-session in the first PR.
- **Trust-DB migration tools** — schema v1 only; future versions will define migrators.

---

## 8. Reference implementation

Substrate side:

- `src/shared/rpc.ts` — envelope types (`RpcRequest.clientName`, `PluginIdentityRecord`).
- `src/main/mcp/PluginIdentity.ts` — domain transitions.
- `src/main/mcp/permissionGrammar.ts` — grammar parser.
- `src/main/mcp/PluginTrustStore.ts` — atomic-write CRUD.
- `src/main/pipe/handlers/mcp.rpc.ts` — `mcp.identify` and `mcp.declarePermissions` handlers.

MCP-server side (the wmux-bundled MCP server, which is itself the reference plugin host):

- `src/mcp/index.ts` — `oninitialized` hook captures `clientInfo` and fires `mcp.identify`.
- `src/mcp/wmux-client.ts` — `setClientIdentity` stamps every outbound RPC envelope.

External plugin authors building their own MCP servers can copy the pattern: capture `clientInfo` from the MCP SDK, attach `clientName`/`clientVersion` to the wmux auth-token-bearing JSON-RPC payload, then call `mcp.identify` once.

### 8.1 Transport-close contract

When the MCP transport closes (process shutdown, SIGINT, host disconnect), the wmux-bundled MCP server calls `clearClientIdentity()` from `src/mcp/wmux-client.ts`. This drops the cached `clientName`/`clientVersion` from module scope so any trailing RPC traffic (e.g. cleanup work scheduled during the shutdown handler) goes out envelope-less instead of being mis-attributed to a plugin that has already disconnected. Since #1111 the permission gate refuses such a request (identity bootstrap and a token-validated commander aside), so trailing work after a close fails rather than riding the old `legacy` lane; the bundled server's own teardown (Playwright detach, REPL disposal) makes no wmux RPC.

A reconnect MUST re-run the MCP initialize handshake to re-establish identity; there is no replay of cached identity across transport boundaries. External MCP servers SHOULD mirror this contract when implementing their own transport-close cleanup.

### Filesystem writes (experimental)

`fs.write` is unscopable, effect `write`, risk class `files-write` (critical). It permits `fs.mkdir`, `fs.rename`, `fs.copy`, `fs.move`, `fs.trash`, `fs.job.status` and `fs.job.cancel`. All paths are absolute and pass the filesystem access check; credential paths and descendants are refused. New names cannot contain `/`, `\`, NUL, or be `.` or `..`. Trash uses the OS Trash, never permanent deletion: on Windows a file larger than the Recycle Bin takes stays where it is, with the reason `too-large-for-trash`, and `trash-unknown` where that cannot be told.

Copy/move accept at most 32 sources, `destDir`, and `conflict: skip|overwrite|fail`. Symlinks are copied without traversal; folder trees are recursive and preserve mtime. Self/descendant copies are invalid. Overlapping running jobs or more than four jobs answer `busy`. Jobs expose byte/item progress, current path and path/reason errors, with state `running|done|failed|cancelled`. Completed jobs expire after ten minutes. Cancellation removes partial files. Cross-device moves remove a source only after its copy succeeds completely.
