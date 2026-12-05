// ─── lease — named resource leases for the bundled MCP server ───────────────
//
// One tool, three actions, over the `lease.*` pipe RPCs (pipe/handlers/
// lease.rpc.ts → the daemon's table, shared/leases.ts). One tool rather than
// three because every profile's tools/list is byte-budgeted.
//
// claim never blocks a pipe RPC: with wait_timeout it takes a FIFO ticket and
// this handler claims again (the ticket stays fresh) until it is granted or
// the in-call wait ends — at most LEASE_MAX_BLOCK_MS. After that the ticket
// lives on until wait_timeout; if the lease frees then, the pane is told with
// one fixed line and has a short window to claim it.
//
// Identity is this server's own PID-walked senderPtyId, as for ledger_update;
// main resolves the pane and refuses a caller without one.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { RpcMethod } from '../shared/rpc';
import type { LeaseClaimResult } from '../shared/leases';

/** The longest one claim call waits in-call before it answers `queued`. */
export const LEASE_MAX_BLOCK_MS = 120_000;
const MIN_POLL_MS = 500;
const MAX_POLL_MS = 2_000;
const STILL_QUEUED = 'still queued; if it frees before wait_timeout you get one line and a short window to claim again';

export interface LeaseToolDeps {
  sendRpc: (method: RpcMethod, params: Record<string, unknown>) => Promise<unknown>;
  /** The server's OWN verified senderPtyId (PID-map walk hit, '' on miss). */
  getSenderPtyId: () => string;
  /** Warms the walk that populates the ptyId above. */
  resolveWorkspaceId?: () => Promise<string>;
  /** Throws for a call the server cannot tie to its own pane (claim / release only). */
  refuseUnattributed?: () => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const LEASE_SHAPE = {
  action: z.enum(['claim', 'release', 'list']),
  name: z.string().max(64).optional().describe('e.g. sim:ios, port:5173'),
  ttl: z.number().optional().describe('idle seconds before release'),
  wait_timeout: z.number().optional().describe('seconds to queue'),
  rev: z.string().optional(),
  force: z.boolean().optional(),
};

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: true };

function toResult(result: unknown, extra?: Record<string, unknown>): ToolResult {
  const r = result as { ok?: boolean } | undefined;
  const body = extra && result && typeof result === 'object' ? { ...(result as object), ...extra } : result ?? {};
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(body, null, 2) }],
    ...(r && r.ok === false ? { isError: true as const } : {}),
  };
}

function errorResult(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: 'text' as const, text: `Error: ${message}` }], isError: true };
}

export async function runLeaseTool(
  input: { action: 'claim' | 'release' | 'list'; name?: string; ttl?: number; wait_timeout?: number; rev?: string; force?: boolean },
  deps: LeaseToolDeps,
): Promise<ToolResult> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  try {
    if (input.action === 'list') {
      return toResult(await deps.sendRpc('lease.list', input.name !== undefined ? { name: input.name } : {}));
    }
    if (!input.name) return { content: [{ type: 'text', text: 'Error: name is required' }], isError: true };
    if (deps.resolveWorkspaceId) {
      try {
        await deps.resolveWorkspaceId();
      } catch {
        // main refuses an unresolvable caller with its own message.
      }
    }
    await deps.refuseUnattributed?.();
    const identity: Record<string, unknown> = {};
    const pty = deps.getSenderPtyId();
    if (pty) identity['senderPtyId'] = pty;

    if (input.action === 'release') {
      return toResult(await deps.sendRpc('lease.release', {
        name: input.name,
        ...(input.rev !== undefined ? { rev: input.rev } : {}),
        ...(input.force === true ? { force: true } : {}),
        ...identity,
      }));
    }

    const waitSec = typeof input.wait_timeout === 'number' && input.wait_timeout > 0 ? input.wait_timeout : 0;
    const params = {
      name: input.name,
      ...(input.ttl !== undefined ? { ttlSec: input.ttl } : {}),
      ...(waitSec > 0 ? { waitSec } : {}),
      ...identity,
    };
    const deadline = now() + Math.min(waitSec * 1000, LEASE_MAX_BLOCK_MS);
    let first: string | undefined;
    let delay = MIN_POLL_MS;
    for (;;) {
      const res = (await deps.sendRpc('lease.claim', params)) as LeaseClaimResult;
      first ??= res?.bootId;
      // The daemon restarted under us: every lease and ticket is gone. Say so
      // instead of quietly re-queueing on a table that forgot the wait.
      if (first && res?.bootId && res.bootId !== first) {
        return toResult(res, { daemonRestarted: true });
      }
      if (!res || res.ok !== true || res.granted || !res.queued) return toResult(res);
      // No waiting claim goes out at or after the deadline: once the ticket
      // has lapsed, one would queue the pane again with a fresh full wait.
      if (now() < deadline) await sleep(Math.min(delay, deadline - now()));
      if (now() >= deadline) return toResult(res, { note: STILL_QUEUED });
      delay = Math.min(MAX_POLL_MS, delay * 2);
    }
  } catch (err) {
    return errorResult(err);
  }
}

/** Register `lease` (full + core). */
export function registerLeaseTool(server: McpServer, deps: LeaseToolDeps): void {
  server.tool(
    'lease',
    "Named lock your pane holds on a shared resource (simulator, port, test DB). Freed on release, when your agent ends, or after ttl idle. Advisory.",
    LEASE_SHAPE,
    async (input) => runLeaseTool(input, deps),
  );
}
