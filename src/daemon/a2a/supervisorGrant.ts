// The daemon's copy of the task supervisor grant (shared/a2aTaskSupervisor.ts).
// Held in memory only: a daemon that starts has no supervisor until main sends
// the grant again, which it does after every identify. Main is the only
// writer, so the last write from the app's own connection wins.

import { A2A_SUPERVISOR_RPC, parseTaskSupervisorGrant, type A2aSupervisorSetResult, type TaskSupervisorGrant } from '../../shared/a2aTaskSupervisor';
import type { RpcClientContext } from '../DaemonPipeServer';

type RpcHandler = (params: Record<string, unknown>, ctx: RpcClientContext) => Promise<unknown>;

/** The part of the daemon's pipe server this RPC uses. */
export interface SupervisorGrantRpcPipe {
  onRpc(method: string, handler: RpcHandler): void;
  isFirstParty(clientId: string): boolean;
}

export class DaemonSupervisorGrant {
  private grant: TaskSupervisorGrant = null;

  get(): TaskSupervisorGrant {
    return this.grant;
  }

  set(grant: TaskSupervisorGrant): void {
    this.grant = grant;
  }
}

export function registerSupervisorGrantRpc(
  pipe: SupervisorGrantRpcPipe,
  holder: DaemonSupervisorGrant,
  log?: (message: string) => void,
): void {
  pipe.onRpc(A2A_SUPERVISOR_RPC.set, async (p, ctx): Promise<A2aSupervisorSetResult> => {
    if (!pipe.isFirstParty(ctx.clientId)) {
      log?.(`refused ${A2A_SUPERVISOR_RPC.set} from non-first-party client ${ctx.clientId}`);
      return { ok: false, error: `${A2A_SUPERVISOR_RPC.set}: answered for the app only` };
    }
    const grant = parseTaskSupervisorGrant(p.grant);
    if (grant === undefined) return { ok: false, error: `${A2A_SUPERVISOR_RPC.set}: grant must be null or { workspaceId, epoch }` };
    holder.set(grant);
    return { ok: true };
  });
}
