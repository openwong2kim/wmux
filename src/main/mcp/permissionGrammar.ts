// wmuxPermissions grammar: `<capability>[:<path-glob>]`
//
// Substrate-side parser for the declared permission strings that plugins
// (external MCP clients) send via `mcp.declarePermissions`. Pattern is
// inspired by VS Code's `activationEvents` and Zellij's plugin-permission
// RFC: a finite capability whitelist plus an optional path/topic glob.
//
// This module is pure data → grammar validation only. Enforcement (matching
// declared permissions against incoming RPC calls) lives in the follow-up PR
// alongside the user-approval dialog.

const KNOWN_CAPABILITIES = new Set<string>([
  // Pane lifecycle and content
  'pane.read',
  'pane.write',
  'pane.create',
  'pane.delete',
  'pane.search',
  // Metadata
  'meta.read',
  'meta.write',
  // Events
  'events.subscribe',
  // Workspaces
  'workspace.read',
  'workspace.claim',
  // Terminal IO (input.send / terminal.readEvents)
  'terminal.send',
  'terminal.read',
  // Browser tools (Playwright)
  'browser.navigate',
  'browser.click',
  'browser.type',
  'browser.screenshot',
  'browser.evaluate',
  'browser.read',
  // Raw cookie access via the CDP Network domain. Kept distinct from
  // browser.evaluate on purpose: CDP reads/writes HttpOnly cookies (and the
  // whole cookie jar) that document.cookie can never reach, so it grants
  // strictly more than page-JS execution and must be declared/approved on its
  // own rather than riding on browser.evaluate.
  'browser.cookies',
  // Browser-state emulation via CDP: offline mode, extra request headers,
  // timezone/locale/device overrides, and Browser.grantPermissions/
  // resetPermissions. These mutate browser state in ways page JS cannot, so it is
  // declared/approved on its own rather than riding on browser.evaluate.
  'browser.emulate',
  // Setting a page's file inputs from files on disk (the uploads root only).
  // Declared on its own: no click, keystroke or page script reaches the disk.
  'browser.upload',
  // Desktop computer use. `observe` reads other apps (accessibility tree,
  // screenshots); `control` injects mouse and keyboard input into them. Split
  // so an approval to look never covers an approval to act.
  'computer.observe',
  'computer.control',
  // Agent-to-agent
  'a2a.send',
  'a2a.execute',
  'a2a.read',
  // A2A channels (a2a-channels). Two-capability split mirrors the read/send
  // pattern above: `read` covers list/get/getMessages/getMembers, `send`
  // covers create/post/join/leave/invite (archive + kick are humans-only and
  // never reach the pipe/MCP). A channel post is a
  // fan-out operation that hits every member workspace, so the gate must
  // not be sneaked in through a permissive a2a.send — that capability
  // is bounded to a single peer (a2a.task.send) and a different shape
  // of risk.
  'a2a.channel.read',
  'a2a.channel.send',
  // Task ledger (ledger.list / ledger.update). Its own pair rather than a
  // ride on a2a.channel.*: a channel-send approval must not silently cover
  // rewriting task status, and a ledger grant must not open channel posts.
  'ledger.read',
  'ledger.write',
  // Named resource leases (lease.claim / lease.release / lease.list). Its own
  // pair: holding a lock blocks other panes, which no ledger or channel grant
  // should cover.
  'lease.read',
  'lease.write',
  // wmux_search_history: what agents said in the caller's workspace, closed
  // panes included. Its own id: no terminal or pane.search grant covers it.
  'history.read',
  // Task lifecycle (task.gate.* / task.adopt / task.close / task.pr and the
  // read-only git/gh views). Its own pair rather than a ride on ledger.*: the
  // ledger records what happened to a task, these RUN a gate, write to a
  // repository and remove a worktree, and one approval must not cover both.
  'task.read',
  'task.write',
  // Scheduled runs (automation.list / automation.runs / automation.propose).
  // Its own pair: a draft persists and later runs unattended once a human
  // enables it, which neither a ledger nor a task grant should cover.
  'automation.read',
  'automation.write',
  // Plugin host UI contribution points (B-1). Enforced at contribution
  // registration time — the host refuses to mount the iframe/widget when
  // the capability is missing or the plugin isn't trusted; per-RPC
  // enforcement stays with the regular method capabilities above.
  'ui.rail-page',
  'agent.state.read',
  // The same agent-state projection for every local workspace, not just the
  // one the host binds the plugin to. Its own grant so an approval of
  // `agent.state.read` never widens to the other workspaces.
  'agent.state.read.all',
  'ui.sidebar',
  'ui.statusbar',
  'ui.pane-decoration',
  'ui.commands',
  // Opt-in for notification.received events on events.poll. Bare
  // events.subscribe deliberately does NOT include notification events —
  // they carry terminal-program-controlled text (schema-freeze §4).
  'notifications.read',
  // Read-only filesystem access (fs.list / fs.stat / fs.readText) for a
  // file-manager plugin. Its own capability, never implied by another: it
  // reads files the user owns, not wmux state.
  'fs.read',
  'fs.write',
]);

// Reserved capability prefix — substrate-internal surface, never grantable
// to a plugin. Future hardening can extend this list (e.g. 'system.*').
const RESERVED_PREFIXES = ['wmux.'];

export interface ParsedPermission {
  capability: string;
  pathGlob?: string;
  pathRegex?: RegExp;
}

export type PermissionParseResult =
  | { ok: true; permission: ParsedPermission }
  | { ok: false; error: string };

export function listKnownCapabilities(): string[] {
  return Array.from(KNOWN_CAPABILITIES).sort();
}

// Convert a wmuxPermissions path-glob into a RegExp.
//
// Rules (intentionally narrow so substrate doesn't import a glob library):
//   - `*`  matches any run of characters except `.` (path separator stand-in)
//   - `**` matches any run of characters including `.`
//   - All other regex metacharacters are escaped — `.` is a literal separator
//   - Anchored to start and end (whole-path match)
const DOUBLE_STAR_SENTINEL = '__WMUX_GLOB_DOUBLESTAR__';

export function globToRegex(glob: string): RegExp {
  // 1. Escape regex metacharacters except `*` so the glob substitution below
  //    is the only thing that matters for star handling.
  let pattern = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  // 2. Stash `**` behind a sentinel BEFORE single-star expansion, so the
  //    single-star pass below doesn't double-expand it.
  pattern = pattern.replace(/\*\*/g, DOUBLE_STAR_SENTINEL);
  // 3. Single-star: anything except `.`
  pattern = pattern.replace(/\*/g, '[^.]*');
  // 4. Restore double-star to `.*` (anything, including `.`)
  pattern = pattern.split(DOUBLE_STAR_SENTINEL).join('.*');
  return new RegExp(`^${pattern}$`);
}

/**
 * Capabilities whose methods carry no path the enforcer could match a glob
 * against. A scoped grant for one would read as narrower than it is, so the
 * grammar refuses it rather than letting it pass as unrestricted.
 */
const UNSCOPABLE_CAPABILITIES: ReadonlySet<string> = new Set(['automation.read', 'automation.write', 'agent.state.read', 'agent.state.read.all', 'ui.rail-page', 'fs.read', 'fs.write', 'lease.read', 'lease.write', 'history.read']);

export function parsePermission(spec: unknown): PermissionParseResult {
  if (typeof spec !== 'string') {
    return { ok: false, error: 'permission must be a string' };
  }
  const trimmed = spec.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'permission must not be empty' };
  }

  const colonIdx = trimmed.indexOf(':');
  const capability = colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx);
  const pathGlob = colonIdx === -1 ? undefined : trimmed.slice(colonIdx + 1);

  if (capability.length === 0) {
    return { ok: false, error: `permission "${spec}" has empty capability` };
  }
  if (RESERVED_PREFIXES.some((p) => capability.startsWith(p))) {
    return { ok: false, error: `capability "${capability}" is reserved` };
  }
  if (!KNOWN_CAPABILITIES.has(capability)) {
    return { ok: false, error: `unknown capability "${capability}"` };
  }
  if (pathGlob !== undefined && pathGlob.length === 0) {
    return { ok: false, error: `permission "${spec}" has empty path glob` };
  }
  if (pathGlob !== undefined && UNSCOPABLE_CAPABILITIES.has(capability)) {
    return { ok: false, error: `capability "${capability}" takes no path glob` };
  }

  const parsed: ParsedPermission = { capability };
  if (pathGlob !== undefined) {
    parsed.pathGlob = pathGlob;
    try {
      parsed.pathRegex = globToRegex(pathGlob);
    } catch (err) {
      return {
        ok: false,
        error: `permission "${spec}" path glob invalid: ${String(err)}`,
      };
    }
  }
  return { ok: true, permission: parsed };
}

// Per-entry rejection emitted by `parsePermissionList`. Carries enough
// detail for the caller to point at the offending element in the original
// input — the position survives across the wire so plugins can render
// "permission #2 is unknown" instead of guessing.
export interface PermissionParseError {
  /**
   * Index into the original input array. `-1` is reserved for the
   * top-level "input is not an array" error which has no per-entry context.
   */
  index: number;
  /** The original input value, unchanged — `unknown` to surface non-strings. */
  permission: unknown;
  /** Human-readable explanation from `parsePermission`. */
  reason: string;
}

export interface PermissionListParseResult {
  parsed: ParsedPermission[];
  errors: PermissionParseError[];
}

export function parsePermissionList(input: unknown): PermissionListParseResult {
  if (!Array.isArray(input)) {
    return {
      parsed: [],
      errors: [{ index: -1, permission: input, reason: 'permissions must be an array' }],
    };
  }
  const parsed: ParsedPermission[] = [];
  const errors: PermissionParseError[] = [];
  for (let i = 0; i < input.length; i++) {
    const entry = input[i];
    const result = parsePermission(entry);
    if (result.ok) parsed.push(result.permission);
    else errors.push({ index: i, permission: entry, reason: result.error });
  }
  return { parsed, errors };
}
