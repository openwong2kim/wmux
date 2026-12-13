// @vitest-environment jsdom
// A custom agent picked from an agent picker: the pick never types a line, it
// opens a workspace whose create carries the definition; one not allowed yet
// asks main's dialog first, and a cancel starts nothing.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from '../../stores';
import { launchCustomAgentFromPicker } from '../customAgentPickerLaunch';
import { createWorkspace } from '../../../shared/types';

const ws = (id: string, cwd?: string) => ({ ...createWorkspace(id), id, metadata: cwd ? { cwd } : {} });

const tern = { name: 'Tern', command: 'tern', args: 'chat' };

function deps(answer: 'approved' | 'needs-approval' = 'approved') {
  return {
    readAgents: vi.fn(async () => [tern]),
    askApproval: vi.fn(async () => answer),
    // Like the real spawn: the new workspace exists once it returns.
    spawn: vi.fn(async () => {
      useStore.setState((st) => ({ workspaces: [...st.workspaces, ws('ws-new')] }));
      return { workspaceId: 'ws-new' };
    }),
  };
}

beforeEach(() => {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    fanout: { getCustomAgentApprovals: vi.fn(async () => ({ states: {}, persistent: true, pickers: [], unreadable: false })) },
  };
  useStore.setState({
    customAgents: [],
    customAgentPickers: [
      { stem: 'tern', name: 'Tern', state: 'ready' },
      { stem: 'kite', name: 'Kite', state: 'removed' },
    ],
    workspaces: [ws('ws-1', '/repo')],
    activeWorkspaceId: 'ws-1',
  });
});

describe('launchCustomAgentFromPicker', () => {
  it('opens a workspace whose launch carries main\'s definition, and types nothing itself', async () => {
    const d = deps();
    expect(await launchCustomAgentFromPicker('tern', d)).toEqual({ ok: true, workspaceId: 'ws-new' });
    // Asked every pick; main answers at once for the allowed definition.
    expect(d.askApproval).toHaveBeenCalledWith('tern');
    expect(d.spawn).toHaveBeenCalledWith(expect.objectContaining({
      cwd: '/repo',
      initialCommand: 'tern chat',
      agentChoice: { agent: 'tern' },
      customAgents: [tern],
    }));
    expect(useStore.getState().activeWorkspaceId).toBe('ws-new');
  });

  it('asks main\'s dialog first for one not allowed yet; a cancel starts nothing', async () => {
    useStore.setState({ customAgentPickers: [{ stem: 'tern', name: 'Tern', state: 'ask' }] });
    const cancelled = deps('needs-approval');
    expect(await launchCustomAgentFromPicker('tern', cancelled)).toEqual({ ok: false, reason: 'cancelled' });
    expect(cancelled.askApproval).toHaveBeenCalledWith('tern');
    expect(cancelled.spawn).not.toHaveBeenCalled();
    useStore.setState({ customAgentPickers: [{ stem: 'tern', name: 'Tern', state: 'ask' }] });
    const allowed = deps('approved');
    expect(await launchCustomAgentFromPicker('tern', allowed)).toMatchObject({ ok: true });
    expect(allowed.spawn).toHaveBeenCalledTimes(1);
  });

  it('one allowed when the list was read but changed since asks again; a cancel starts nothing', async () => {
    const changed = deps('needs-approval');
    expect(await launchCustomAgentFromPicker('tern', changed)).toEqual({ ok: false, reason: 'cancelled' });
    expect(changed.spawn).not.toHaveBeenCalled();
  });

  it('a removed one, or one main no longer lists, starts nothing and asks nothing', async () => {
    const d = deps();
    expect(await launchCustomAgentFromPicker('kite', d)).toEqual({ ok: false, reason: 'unavailable' });
    const gone = { ...deps(), readAgents: vi.fn(async () => []) };
    expect(await launchCustomAgentFromPicker('tern', gone)).toEqual({ ok: false, reason: 'unavailable' });
    for (const x of [d, gone]) {
      expect(x.askApproval).not.toHaveBeenCalled();
      expect(x.spawn).not.toHaveBeenCalled();
    }
  });
});
