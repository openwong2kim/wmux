import { A2A_HELD_RPC } from '../../shared/heldDelivery';
import type { RpcClientContext } from '../DaemonPipeServer';
import { parseHeldOpts, parseHeldRecord, type HeldDeliveryStore } from './heldDeliveryStore';

type RpcHandler = (params: Record<string, unknown>, ctx: RpcClientContext) => Promise<unknown>;

/** The part of the daemon's pipe server the held-delivery RPCs use. */
export interface HeldDeliveryRpcPipe {
  onRpc(method: string, handler: RpcHandler): void;
  isFirstParty(clientId: string): boolean;
}

/**
 * The daemon's copy of the deliveries main held for a busy pane
 * (shared/heldDelivery.ts). Only the app's main process is answered: it is
 * the one that types them.
 */
export function registerHeldDeliveryRpc(pipe: HeldDeliveryRpcPipe, store: HeldDeliveryStore | null): void {
  const refused = (method: string) => ({ ok: false, reason: 'not-allowed', error: `${method}: answered for the app only` });
  const bad = (error: string) => ({ ok: false, reason: 'bad-request', error: `bad-request: ${error}` });
  const unavailable = { ok: false, reason: 'unavailable', error: 'held deliveries: store unavailable' };
  const idOf = (p: Record<string, unknown>): string => (typeof p.id === 'string' && p.id.length <= 256 ? p.id : '');

  pipe.onRpc(A2A_HELD_RPC.put, async (p, ctx) => {
    if (!pipe.isFirstParty(ctx.clientId)) return refused(A2A_HELD_RPC.put);
    const rec = parseHeldRecord(p);
    if (!rec) return bad('a held delivery needs id, taskId, ptyId, text, agent, opts, agentName, incarnationId, sessionStartAt, storedAt and reason');
    const attemptedAt = p.attemptedAt;
    if (attemptedAt !== undefined && (typeof attemptedAt !== 'number' || !Number.isFinite(attemptedAt) || attemptedAt < 0)) return bad('attemptedAt must be a time');
    if (!store) return unavailable;
    return store.put(rec, attemptedAt);
  });

  pipe.onRpc(A2A_HELD_RPC.attempt, async (p, ctx) => {
    if (!pipe.isFirstParty(ctx.clientId)) return refused(A2A_HELD_RPC.attempt);
    const id = idOf(p);
    if (!id) return bad('id is required');
    if (!store) return unavailable;
    return store.attempt(id);
  });

  pipe.onRpc(A2A_HELD_RPC.settle, async (p, ctx) => {
    if (!pipe.isFirstParty(ctx.clientId)) return refused(A2A_HELD_RPC.settle);
    const id = idOf(p);
    if (!id) return bad('id is required');
    if (typeof p.reason !== 'string' || !p.reason || p.reason.length > 64) return bad('reason is required');
    const opts = p.opts === undefined ? undefined : parseHeldOpts(p.opts);
    if (opts === null) return bad('opts is malformed');
    if (!store) return unavailable;
    return store.settle(id, p.reason, opts);
  });

  pipe.onRpc(A2A_HELD_RPC.remove, async (p, ctx) => {
    if (!pipe.isFirstParty(ctx.clientId)) return refused(A2A_HELD_RPC.remove);
    const id = idOf(p);
    const taskId = typeof p.taskId === 'string' && p.taskId.length <= 256 ? p.taskId : '';
    if (!id === !taskId) return bad('give exactly one of id, taskId');
    if (!store) return unavailable;
    const removed = store.remove(id ? { id } : { taskId });
    return removed === null ? unavailable : { ok: true, removed };
  });

  pipe.onRpc(A2A_HELD_RPC.list, async (p, ctx) => {
    if (!pipe.isFirstParty(ctx.clientId)) return refused(A2A_HELD_RPC.list);
    const cursor = p.cursor === undefined ? 0 : p.cursor;
    if (typeof cursor !== 'number' || !Number.isInteger(cursor) || cursor < 0) return bad('cursor must be a whole number');
    if (!store) return { ok: true, entries: [] };
    return { ok: true, ...store.list(cursor) };
  });
}
