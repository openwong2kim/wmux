import { describe, expect, it } from 'vitest';
import { A2A_SUPERVISOR_RPC } from '../../../shared/a2aTaskSupervisor';
import { DaemonSupervisorGrant, registerSupervisorGrantRpc, type SupervisorGrantRpcPipe } from '../supervisorGrant';

type Handler = Parameters<SupervisorGrantRpcPipe['onRpc']>[1];

function fakePipe(firstParty: Set<string>) {
  const handlers = new Map<string, Handler>();
  const pipe: SupervisorGrantRpcPipe = {
    onRpc: (method, handler) => { handlers.set(method, handler); },
    isFirstParty: (clientId) => firstParty.has(clientId),
  };
  const call = (params: Record<string, unknown>, clientId: string) =>
    handlers.get(A2A_SUPERVISOR_RPC.set)!(params, { clientId } as never);
  return { pipe, call };
}

describe('a2a.supervisor.set', () => {
  it('is refused from a non-first-party connection and changes nothing', async () => {
    const holder = new DaemonSupervisorGrant();
    const { pipe, call } = fakePipe(new Set(['app']));
    registerSupervisorGrantRpc(pipe, holder);
    await call({ grant: { workspaceId: 'ws-a', epoch: 1 } }, 'app');
    const result = await call({ grant: { workspaceId: 'ws-x', epoch: 2 } }, 'cli');
    expect(result).toEqual({ ok: false, error: expect.stringContaining('app only') });
    expect(holder.get()).toEqual({ workspaceId: 'ws-a', epoch: 1 });
    expect(await call({ grant: null }, 'cli')).toMatchObject({ ok: false });
    expect(holder.get()).toEqual({ workspaceId: 'ws-a', epoch: 1 });
  });

  it('holds nothing after a daemon restart until main sends the grant again', async () => {
    const before = new DaemonSupervisorGrant();
    const first = fakePipe(new Set(['app']));
    registerSupervisorGrantRpc(first.pipe, before);
    await first.call({ grant: { workspaceId: 'ws-a', epoch: 3 } }, 'app');
    expect(before.get()).toEqual({ workspaceId: 'ws-a', epoch: 3 });

    // A new daemon process: a new holder, nothing read from anywhere.
    const after = new DaemonSupervisorGrant();
    const second = fakePipe(new Set(['app2']));
    registerSupervisorGrantRpc(second.pipe, after);
    expect(after.get()).toBeNull();
    expect(await second.call({ grant: { workspaceId: 'ws-a', epoch: 3 } }, 'app2')).toEqual({ ok: true });
    expect(after.get()).toEqual({ workspaceId: 'ws-a', epoch: 3 });
  });

  it('takes the latest first-party value, a lower epoch or none included', async () => {
    const holder = new DaemonSupervisorGrant();
    const { pipe, call } = fakePipe(new Set(['app']));
    registerSupervisorGrantRpc(pipe, holder);
    await call({ grant: { workspaceId: 'ws-a', epoch: 5 } }, 'app');
    await call({ grant: { workspaceId: 'ws-b', epoch: 1 } }, 'app');
    expect(holder.get()).toEqual({ workspaceId: 'ws-b', epoch: 1 });
    await call({ grant: null }, 'app');
    expect(holder.get()).toBeNull();
  });

  it('refuses a malformed grant and keeps the one it holds', async () => {
    const holder = new DaemonSupervisorGrant();
    const { pipe, call } = fakePipe(new Set(['app']));
    registerSupervisorGrantRpc(pipe, holder);
    await call({ grant: { workspaceId: 'ws-a', epoch: 1 } }, 'app');
    for (const grant of [undefined, 'ws-b', { workspaceId: '', epoch: 1 }, { workspaceId: 'ws-b', epoch: -1 }, { workspaceId: 'ws-b' }]) {
      expect(await call({ grant }, 'app')).toMatchObject({ ok: false });
    }
    expect(holder.get()).toEqual({ workspaceId: 'ws-a', epoch: 1 });
  });
});
