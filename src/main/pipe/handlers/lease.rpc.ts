// ─── lease.claim / lease.release / lease.list — named resource leases ───────
//
// The pipe surface over the daemon's lease table (daemon/leases/LeaseService,
// contract in shared/leases.ts). The holder is the CALLING PANE, resolved
// server-side and never taken from params beyond the MCP server's own
// PID-walked senderPtyId (resolvePaneCaller):
//   - a bound workspace claim that names a pane is that pane; a senderPtyId
//     that disagrees with it is refused, and a stale claim is refused;
//   - a brain (commander token, bot binding) or a hosted plugin has no pane
//     and cannot claim or release (NOT_A_PANE); a fenced bot worker is a
//     real pane and may — a lease starts no process;
//   - the pane must resolve to a workspace through the mirror/renderer.
// Advisory like flock: senderPtyId is forgeable by a same-user process (the
// #113 ceiling), so a lease coordinates cooperating agents and is not a
// security boundary. The list is fleet-wide (names and panes only) and gets
// each pane's `#tag` from the workspace mirror.

import type { BrowserWindow } from 'electron';
import type { RpcRouter } from '../RpcRouter';
import type { RpcContext, RpcMethod } from '../../../shared/rpc';
import { LEASE_RPC, type LeaseHolder, type LeaseListResult } from '../../../shared/leases';
import type { DaemonClient } from '../../DaemonClient';
import { resolvePtyOwnerWorkspace } from '../../workspace/ptyOwnership';
import { getWorkspaceMirror } from '../../workspace/WorkspaceMirror';
import { resolvePaneCaller } from '../paneCaller';

type GetWindow = () => BrowserWindow | null;

export interface LeaseRpcDeps {
  getDaemonClient: () => Pick<DaemonClient, 'rpc' | 'isConnected'> | null;
  /** Injected in tests; defaults to the mirror/renderer resolution. */
  resolvePtyWorkspace?: (ptyId: string) => Promise<string | null>;
  /** Injected in tests; defaults to the workspace mirror's tag. */
  paneTagOf?: (ptyId: string) => string | null;
}

type Denial = { ok: false; error: { code: string; message: string } };

function deny(code: string, message: string): Denial {
  return { ok: false, error: { code, message } };
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function defaultPaneTag(ptyId: string): string | null {
  const mirror = getWorkspaceMirror();
  const paneId = mirror.peekPaneForPty(ptyId)?.paneId;
  return paneId ? mirror.getPaneTag(paneId) : null;
}

export function registerLeaseRpc(router: RpcRouter, getWindow: GetWindow, deps: LeaseRpcDeps): void {
  const resolvePtyWorkspace =
    deps.resolvePtyWorkspace ??
    (async (ptyId: string) => {
      try {
        return await resolvePtyOwnerWorkspace(getWindow, ptyId);
      } catch {
        return null;
      }
    });
  const paneTagOf = deps.paneTagOf ?? defaultPaneTag;

  /** The calling pane's pty, or a denial. */
  const holderOf = async (method: string, params: Record<string, unknown>, ctx?: RpcContext): Promise<string | Denial> => {
    // A caller on another PC has no pane here: leases are per machine.
    if (ctx?.origin !== 'local') return deny('NOT_AUTHORIZED', `${method} is local-origin only`);
    if (ctx?.bot) return deny('NOT_A_PANE', `${method}: a bot has no pane to hold a lease`);
    const claim = ctx?.workspaceClaim;
    if (claim?.kind === 'stale') return deny('NOT_AUTHORIZED', `${method}: your workspace claim is no longer valid`);
    const sender = str(params.senderPtyId);
    let ptyId = sender;
    if (claim?.kind === 'bound' && claim.ptyId) {
      if (sender && sender !== claim.ptyId) return deny('NOT_AUTHORIZED', `${method}: the calling pane does not match your workspace claim`);
      ptyId = claim.ptyId;
    }
    const who = await resolvePaneCaller({ resolvePtyWorkspace, paneCwd: () => '' }, { ...params, senderPtyId: ptyId }, ctx);
    if (!who) return deny('NOT_A_PANE', `${method}: only an agent in a wmux pane can hold a lease`);
    if (claim?.kind === 'bound' && claim.workspaceId !== who.asker.workspaceId) {
      return deny('NOT_AUTHORIZED', `${method}: the calling pane is not in your claimed workspace`);
    }
    return who.asker.ptyId;
  };

  const forward = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    const dc = deps.getDaemonClient();
    if (!dc?.isConnected) return deny('UNAVAILABLE', 'the background service is not connected');
    try {
      return await dc.rpc(method as RpcMethod, params);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('Unknown method')) {
        return deny('UNAVAILABLE', 'the running wmux background service predates leases; restart wmux to use them');
      }
      throw err;
    }
  };

  router.register('lease.claim', async (params, ctx) => {
    const holder = await holderOf('lease.claim', params, ctx);
    if (typeof holder !== 'string') return holder;
    return forward(LEASE_RPC.claim, {
      name: params.name,
      holderPtyId: holder,
      ...(params.ttlSec !== undefined ? { ttlSec: params.ttlSec } : {}),
      ...(params.waitSec !== undefined ? { waitSec: params.waitSec } : {}),
    });
  });

  router.register('lease.release', async (params, ctx) => {
    const holder = await holderOf('lease.release', params, ctx);
    if (typeof holder !== 'string') return holder;
    return forward(LEASE_RPC.release, {
      name: params.name,
      holderPtyId: holder,
      ...(params.rev !== undefined ? { rev: params.rev } : {}),
      ...(params.force === true ? { force: true } : {}),
    });
  });

  router.register('lease.list', async (params) => {
    const res = await forward(LEASE_RPC.list, params.name !== undefined ? { name: params.name } : {});
    const list = res as Partial<LeaseListResult> | null;
    if (!list || list.ok !== true || !Array.isArray(list.rows)) return res;
    const tagged = <T extends LeaseHolder | null | undefined>(h: T): T => {
      if (!h) return h;
      const tag = paneTagOf(h.ptyId);
      return (tag ? { ...h, paneTag: tag } : h) as T;
    };
    return {
      ...list,
      rows: list.rows.map((r) => ({
        ...r,
        holder: tagged(r.holder),
        ...(r.reservedFor ? { reservedFor: tagged(r.reservedFor) } : {}),
        waiters: r.waiters.map((w) => tagged(w)),
      })),
    };
  });
}
