// ─── Pane + surface lifecycle tools for the bundled MCP server ───────────
//
// Five MCP tools that expose the pane/surface lifecycle pipe-RPC surface to
// first-party MCP clients (Claude Code, Codex CLI), so an external supervisor
// agent can spawn and reap its own panes/surfaces through the official MCP
// instead of a hand-written daemon JSON-RPC client. Issue #285 — a follow-up
// to the #236 workspace-scoping family (#238 pane.split, #256 pane.close /
// surface.new, #257 pane.focus / surface.focus).
//
// Design notes:
//  - Tool names follow `pane_*` / `surface_*` (mirrors pane_list / surface_list
//    / pane_set_metadata already in index.ts).
//  - Two param contracts, matching the underlying RPCs EXACTLY:
//      * CREATE family (pane_split, surface_new) takes an explicit, OPTIONAL
//        `workspaceId`. Omitted ⇒ the caller's OWN workspace is resolved
//        (resolveCallerWorkspaceId, the fail-soft read resolver) and
//        forwarded; on a true identity miss ('') nothing is forwarded and the
//        renderer falls back to the active workspace (human-keybind / CLI
//        parity). The renderer fails CLOSED on an explicit-but-unknown id.
//      * ADDRESS family (pane_close, pane_focus, surface_close) takes a single
//        globally-unique id and the renderer resolves it across ALL
//        workspaces — no workspaceId, no MCP-layer ownership re-check. The
//        first-party permission model is method-level, not workspace-scoped,
//        so a workspaceId param would be a false boundary; ids are unguessable
//        UUIDs and the OS-user account is the trust ceiling (issue #113 /
//        trust-root epic). This mirrors the daemon RPC contract 1:1.
//  - pane_focus is NON-YANK: it marks a background pane active without moving
//    the on-screen workspace. workspace.focus is the screen-switch RPC.
//  - callRpc + resolveCallerWorkspaceId are INJECTED (not imported) so the
//    behavioral test can capture each handler and assert its RPC mapping
//    against a mock, without booting the PID-map walk (mirrors channels.ts).
//
// Capability + allowlist: pane.* are pane.create / pane.read; surface.* are
// wmux.internal (reserved). All five are gated upstream in RpcRouter via
// methodCapabilityMap.ts and granted to the bundled server through
// FIRST_PARTY_METHODS (firstParty.ts) — the surface.* reserved entries also
// require ALLOWED_RESERVED_FIRST_PARTY (firstParty.test.ts); see the security
// review in plans/issue-285-pane-lifecycle-mcp-tools.md §6. The MCP tool layer
// does not re-check capability.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { RpcMethod } from '../shared/rpc';
import {
  defineWmuxTool,
  registerWmuxTools,
  type RegisterWmuxToolsOptions,
} from './toolCatalog';

/** Resolvers/helpers the parent module injects so the behavioral test can
 *  capture each tool handler and assert its RPC mapping without booting the
 *  PID-map walk (src/mcp/index.ts wires its own callRpc + read resolver). */
export interface PaneLifecycleDeps {
  /** index.ts's callRpc: issues the pipe RPC and wraps the result as an MCP
   *  tool result (with stale-identity self-heal). */
  callRpc: (
    method: RpcMethod,
    params?: Record<string, unknown>,
  ) => Promise<{ content: { type: 'text'; text: string }[]; isError?: true }>;
  /** Fail-soft caller-own-workspace resolver for the CREATE family
   *  (= resolveScopedReadWorkspaceId): returns the caller's verified workspace
   *  id, or '' on a true identity miss (never throws — a create degrades to
   *  the renderer's active-ws fallback, matching pane_list / surface_list). */
  resolveCallerWorkspaceId: () => Promise<string>;
  /** A paneId that may be a pane name (`#w1-2`) → the paneId (paneTarget.ts).
   *  Runs before the RPC, so the renderer still checks the id it receives.
   *  Omitted ⇒ ids only. */
  resolvePaneId?: (paneId: string, workspaceId?: string) => Promise<string>;
}

// Module-scope parameter shapes: hoisted out of the per-registration path so
// every createWmuxServer() instance shares one set of zod schema objects. The
// shapes carry no per-call state — the handlers (which close over `deps`) are
// created by createPaneLifecycleToolCatalog.
const PANE_SPLIT_SHAPE = {
  workspaceId: z
    .string()
    .optional()
    .describe("Target workspace by id. Omit to use your own (the caller's) workspace."),
  direction: z
    .enum(['horizontal', 'vertical'])
    .optional()
    .describe('Split direction. Default: horizontal.'),
};

const PANE_CLOSE_SHAPE = {
  paneId: z.string().describe('Leaf pane id (pane_list) or #pane name.'),
};

const PANE_FOCUS_SHAPE = {
  paneId: z.string().describe('Leaf pane id (pane_list) or #pane name.'),
};

const SURFACE_NEW_SHAPE = {
  workspaceId: z
    .string()
    .optional()
    .describe("Target workspace by id. Omit to use your own (the caller's) workspace."),
  shell: z.string().optional().describe('Shell override. Omit for the workspace default.'),
  cwd: z.string().optional().describe('Working directory. Omit for the workspace default.'),
};

const SURFACE_CLOSE_SHAPE = {
  surfaceId: z.string().describe('Surface id to close (from surface_list).'),
};

const PANE_STASH_SHAPE = {
  paneId: z.string().describe('Leaf pane id (pane_list) or #pane name.'),
  restore: z
    .boolean()
    .optional()
    .describe('true to put a stashed pane back into the layout instead of stashing it. Idempotent: an already-visible pane is success.'),
};

const PANE_UNSTASH_SHAPE = {
  paneId: z
    .string()
    .describe('Stashed pane id — pane_list({includeStashed:true}), or a PANE_STASHED recovery payload.'),
};

// #3547 — kept flat and short: the core profile's byte budget is nearly full.
const SURFACE_MOVE_SHAPE = {
  surfaceId: z.string().describe('Tab id (surface_list).'),
  toPaneId: z.string().describe('Target pane id or #pane name.'),
  strip: z.enum(['terminal', 'work']).optional(),
  index: z.number().int().min(0).optional(),
  edge: z.enum(['left', 'right', 'top', 'bottom']).optional().describe('Split into a new pane on this side of toPaneId.'),
};

/**
 * Build the first typed-catalog domain. The ordering is the public MCP ordering
 * and must remain stable: the raw protocol probe pins it for both profiles.
 */
export function createPaneLifecycleToolCatalog(
  deps: PaneLifecycleDeps,
) {
  const { callRpc, resolveCallerWorkspaceId } = deps;
  const paneRef = deps.resolvePaneId ?? ((paneId: string) => Promise.resolve(paneId));

  return Object.freeze([
    // ── pane_split (CREATE family) ──────────────────────────────────
    defineWmuxTool({
      name: 'pane_split',
      description:
        'Split a leaf pane, creating a new sibling pane. Returns the new paneId (and a ptyWarning if a background PTY could not be pre-spawned). Omit workspaceId to split inside your own (the caller\'s) workspace; pass it to target a specific one — an unknown id is rejected, never silently redirected to the on-screen workspace.',
      inputSchema: PANE_SPLIT_SHAPE,
      profiles: ['full', 'core', 'commander'],
      invoke: async ({ workspaceId, direction }) => {
        const resolved = workspaceId || (await resolveCallerWorkspaceId());
        const params: Record<string, unknown> = { direction: direction ?? 'horizontal' };
        if (resolved) params['workspaceId'] = resolved;
        return callRpc('pane.split', params);
      },
    }),

    // ── pane_close (ADDRESS family) ─────────────────────────────────
    defineWmuxTool({
      name: 'pane_close',
      description:
        'Close a leaf pane and dispose its surfaces\' PTYs. paneId is globally unique and resolved across all workspaces, so a supervisor can reap a worker pane it created in a background workspace. Rejects branch (non-leaf) panes and the root pane.',
      inputSchema: PANE_CLOSE_SHAPE,
      profiles: ['full', 'core'],
      invoke: async ({ paneId }) => callRpc('pane.close', { id: await paneRef(paneId) }),
    }),

    // ── pane_focus (ADDRESS family, non-yank) ───────────────────────
    defineWmuxTool({
      name: 'pane_focus',
      description:
        'Focus a leaf pane. Does NOT switch the on-screen workspace (non-yank): focusing a pane in a background workspace marks it active there without stealing the user\'s screen. Use workspace.focus to switch screens. paneId is resolved across all workspaces.',
      inputSchema: PANE_FOCUS_SHAPE,
      profiles: ['full', 'core', 'commander'],
      invoke: async ({ paneId }) => callRpc('pane.focus', { id: await paneRef(paneId) }),
    }),

    // ── surface_new (CREATE family) ─────────────────────────────────
    defineWmuxTool({
      name: 'surface_new',
      description:
        'Open a new surface (terminal) in the active pane of a workspace. Returns the new surfaceId + ptyId. Omit workspaceId to open in your own (the caller\'s) workspace; an explicit unknown id is rejected.',
      inputSchema: SURFACE_NEW_SHAPE,
      profiles: ['full', 'core', 'commander'],
      invoke: async ({ workspaceId, shell, cwd }) => {
        const resolved = workspaceId || (await resolveCallerWorkspaceId());
        const params: Record<string, unknown> = {};
        if (resolved) params['workspaceId'] = resolved;
        if (shell !== undefined) params['shell'] = shell;
        if (cwd !== undefined) params['cwd'] = cwd;
        return callRpc('surface.new', params);
      },
    }),

    // ── surface_close (ADDRESS family) ──────────────────────────────
    defineWmuxTool({
      name: 'surface_close',
      description:
        'Close a surface and dispose its PTY. surfaceId is globally unique and resolved across all workspaces.',
      inputSchema: SURFACE_CLOSE_SHAPE,
      profiles: ['full', 'core'],
      invoke: async ({ surfaceId }) => callRpc('surface.close', { id: surfaceId }),
    }),

    // ── pane_stash / pane_unstash (LAYOUT family, #977) ──────────────
    // Appended after the original five so the public ordering stays a stable
    // prefix. Neither destroys anything, which is why both are in the commander
    // profile alongside pane_split while pane_close is not: they move a pane
    // between the layout and the workspace's stash, and the session runs either
    // way.
    defineWmuxTool({
      name: 'pane_stash',
      description:
        'Take a leaf pane out of the layout without killing it, or put one back with restore:true. The session keeps running, so terminal_send / terminal_read / pane_close / A2A still reach it; pane_focus is refused with PANE_STASHED naming pane_stash {restore:true}. restore is idempotent: an already-visible pane is success, so the retry PANE_STASHED asks for is always safe. Refusals explain themselves.',
      inputSchema: PANE_STASH_SHAPE,
      profiles: ['full', 'core', 'commander'],
      invoke: async ({ paneId, restore }) =>
        callRpc(restore ? 'pane.unstash' : 'pane.stash', { id: await paneRef(paneId) }),
    }),

    defineWmuxTool({
      name: 'pane_unstash',
      description:
        'Put a stashed pane back into the layout, next to its former neighbour. Idempotent: an already-visible pane is success, so the retry PANE_STASHED asks for is always safe.',
      inputSchema: PANE_UNSTASH_SHAPE,
      profiles: ['full', 'core', 'commander'],
      invoke: async ({ paneId }) => callRpc('pane.unstash', { id: await paneRef(paneId) }),
    }),

    // ── surface_move (LAYOUT family, #3547) ──────────────────────────
    // Not in the commander profile: surface.move is in COMMANDER_TEARDOWN_DENY
    // (moving a pane's last tab out closes that pane). Pinned to the caller's
    // own workspace when that resolves; otherwise the tab's own workspace
    // applies (the store refuses a cross-workspace move either way).
    defineWmuxTool({
      name: 'surface_move',
      description: 'Move a tab to another pane in its workspace, or split it off with edge.',
      inputSchema: SURFACE_MOVE_SHAPE,
      profiles: ['full', 'core'],
      invoke: async ({ surfaceId, toPaneId, strip, index, edge }) => {
        if (edge && (strip !== undefined || index !== undefined)) {
          return { content: [{ type: 'text' as const, text: 'surface.move: invalid: strip and index apply without edge only' }], isError: true as const };
        }
        const workspaceId = await resolveCallerWorkspaceId();
        // A #name is looked up in the caller's workspace when that is known.
        const paneId = await paneRef(toPaneId, workspaceId || undefined);
        const params: Record<string, unknown> = {};
        if (workspaceId) params['workspaceId'] = workspaceId;
        params['surfaceId'] = surfaceId;
        if (edge) {
          params['split'] = { paneId, edge };
        } else {
          params['toPaneId'] = paneId;
          if (strip !== undefined) params['strip'] = strip;
          if (index !== undefined) params['index'] = index;
        }
        return callRpc('surface.move', params);
      },
    }),
  ]);
}

/** Register the five pane/surface lifecycle tools on the selected surface. */
export function registerPaneLifecycleTools(
  server: McpServer,
  deps: PaneLifecycleDeps,
  options: RegisterWmuxToolsOptions,
): void {
  registerWmuxTools(server, createPaneLifecycleToolCatalog(deps), options);
}
