// The workspace an `a2a.task.*` call (or an `a2a.broadcast`) acts as, taken
// from the server side.
//
// A task call names its caller's workspace in `params.workspaceId`, and the
// task log decides what that workspace may do (send as it, read its tasks,
// update or cancel them) and records the action under it. So the name is
// checked against what main knows about the caller, as the channel handlers
// already do (a2a.channel.rpc.ts): a commander token's workspace, the plugin
// host's binding, a workspace claim main issued, or the workspace that owns
// the caller's pane. A name that differs, or a caller none of those
// identifies, is refused.
//
// The operator lane (the renderer and main's own dispatches) and in-process
// first-party dispatches are main itself and keep naming the workspace.

import type { BrowserWindow } from 'electron';
import { hostedBindingOf, isHostedCaller, type RpcContext } from '../../../shared/rpc';
import { resolvePtyOwnerWorkspace } from '../../workspace/ptyOwnership';
import type { McpParentClass } from '../../../mcp/codexThreadIdentity';

export type A2aCaller =
  | { ok: true; trusted: true }
  | { ok: true; trusted: false; workspaceId: string }
  | { ok: false; error: string };

/** main itself: the operator lane, or an in-process first-party dispatch that is not a plugin host. */
export function isTrustedA2aLane(ctx: RpcContext | undefined): boolean {
  return ctx?.operator === true || (ctx?.firstParty === true && !isHostedCaller(ctx));
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * The caller's workspace for `method`, or a refusal. The refusals say the
 * caller is "not owned by workspace" or that "no workspace" was found for it:
 * the MCP server drops a cached workspace id on those words and finds its
 * workspace again (src/mcp/index.ts isStaleIdentityResult).
 */
export async function a2aCallerWorkspace(
  getWindow: () => BrowserWindow | null,
  method: string,
  params: Record<string, unknown>,
  ctx: RpcContext | undefined,
): Promise<A2aCaller> {
  if (isTrustedA2aLane(ctx)) return { ok: true, trusted: true };
  const named = text(params.workspaceId);
  let derived: string | null = null;
  // The plugin host first: its binding is the whole of its identity, and a
  // plugin host with no binding is refused whatever else its call carries.
  if (isHostedCaller(ctx)) {
    derived = hostedBindingOf(ctx) ?? null;
  } else if (ctx?.commanderWorkspace) {
    derived = ctx.commanderWorkspace;
  } else if (ctx?.workspaceClaim?.kind === 'bound') {
    derived = ctx.workspaceClaim.workspaceId;
  } else if (ctx?.workspaceClaim?.kind === 'stale') {
    return { ok: false, error: `${method}: the workspace you claimed is gone` };
  } else {
    const pty = text(params.senderPtyId) || text(ctx?.callerPtyId);
    if (pty) {
      derived = await resolvePtyOwnerWorkspace(getWindow, pty, named ? { expected: named } : {}).catch(() => null);
    }
  }
  if (!derived) return { ok: false, error: `${method}: no workspace found for the calling pane` };
  if (named && named !== derived) return { ok: false, error: `${method}: the calling pane is not owned by workspace ${named}` };
  return { ok: true, trusted: false, workspaceId: derived };
}

export type A2aSupervisorCaller =
  | { ok: true; workspaceId: string; ptyId: string }
  | { ok: false; error: string };

/**
 * The calling pane on the task supervisor path, from a verified source only:
 * a pane claim main bound, or the pane main's own walk finds from the
 * connection's peer pid. Advisory pty ids never decide it, and a
 * `senderPtyId` that differs from the envelope's is refused. Every other kind
 * of caller is refused, and so is Windows, where no peer pid is read and a
 * pane claim is minted from a pid taken as sent (peerPidShadow.checkClaim).
 * A session of a shared Codex app-server is refused too: its calls do not name
 * the pane that made them (a thread claim is not checked against the peer, and
 * the walk names the pane that started the server).
 */
export async function a2aSupervisorCaller(
  method: string,
  params: Record<string, unknown>,
  ctx: RpcContext | undefined,
  deps: {
    paneOfPeer(ctx: RpcContext): Promise<{ workspaceId: string; ptyId: string } | null>;
    /** Who started the connection's peer process (classifyMcpParent over its parent chain); 'unknown' when it can't be told. */
    peerClass(ctx: RpcContext & { peerPid: number }): Promise<McpParentClass>;
    platform?: NodeJS.Platform;
  },
): Promise<A2aSupervisorCaller> {
  const refuse = (why: string): A2aSupervisorCaller => ({ ok: false, error: `${method}: as the task supervisor, ${why}` });
  if ((deps.platform ?? process.platform) === 'win32') return refuse('not available on Windows yet: wmux can\'t verify which pane asked');
  if (!ctx || ctx.origin !== 'local' || ctx.operator === true || ctx.firstParty === true || isHostedCaller(ctx) || ctx.bot || ctx.commanderWorkspace || ctx.fencedWorker) {
    return refuse('only an agent pane may call');
  }
  if (ctx.workspaceClaim?.kind === 'stale') return refuse('the workspace you claimed is gone');
  // A browser-only claim speaks for a browser grant, not for an agent pane.
  if (ctx.workspaceClaim?.kind === 'bound' && ctx.workspaceClaim.browserOnly) return refuse('a browser-only claim may not call');
  const sender = text(params.senderPtyId);
  if (sender && sender !== text(ctx.callerPtyId)) return refuse('senderPtyId does not match the calling pane');
  const sharedServer = 'not available from a shared Codex app-server session; run Codex in this pane without the shared background server';
  if (params.codexThreadId !== undefined || params.codexCallerPid !== undefined) return refuse(sharedServer);
  if (typeof ctx.peerPid !== 'number') return refuse('wmux could not read which process is calling');
  const cls = await deps.peerClass(ctx as RpcContext & { peerPid: number }).catch((): McpParentClass => 'unknown');
  if (cls === 'shared-server') return refuse(sharedServer);
  if (cls !== 'other') return refuse('wmux could not check which process is calling; retry in a minute');
  let pane: { workspaceId: string; ptyId: string } | null = null;
  const claim = ctx.workspaceClaim;
  if (claim?.kind === 'bound' && claim.ptyId) {
    pane = { workspaceId: claim.workspaceId, ptyId: claim.ptyId };
  } else {
    pane = await deps.paneOfPeer(ctx).catch(() => null);
    if (!pane) return refuse('wmux could not trace this process to a wmux pane; run it from a wmux pane terminal');
  }
  const named = text(params.workspaceId);
  if (named && named !== pane.workspaceId) return refuse(`the calling pane is not owned by workspace ${named}`);
  return { ok: true, workspaceId: pane.workspaceId, ptyId: pane.ptyId };
}
