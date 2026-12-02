// @vitest-environment jsdom
//
// #3547 — the renderer half of surface.move: find the tab across workspaces,
// keep a confined caller (and an explicit workspaceId) to the tab's own
// workspace, read the pane policies quietly, then run the store move and
// answer its MoveResult, or a refusal as { error: "surface.move: <reason>: …" }.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaneLeaf, Surface, Workspace } from '../../../shared/types';
import { getLeafPanes } from '../../../shared/paneUtils';
import { useStore } from '../../stores';
import { handleRpcMethod } from '../useRpcBridge';

function sf(id: string, surfaceType?: Surface['surfaceType']): Surface {
  return { id, ptyId: `pty-${id}`, title: id, shell: '', cwd: '', ...(surfaceType && { surfaceType }) } as Surface;
}

function leaf(id: string, ordinal: number, surfaces: Surface[]): PaneLeaf {
  return { id, type: 'leaf', ordinal, surfaces, activeSurfaceId: surfaces[0]?.id ?? '' } as PaneLeaf;
}

/** ws1: A [t1, t2] | B [t3];  ws2: C [t4]. */
function makeWorkspaces(): Workspace[] {
  return [
    {
      id: 'ws1',
      name: 'one',
      rootPane: {
        id: 'root1', type: 'branch', direction: 'horizontal', sizes: [50, 50],
        children: [leaf('A', 1, [sf('t1'), sf('t2')]), leaf('B', 2, [sf('t3')])],
      },
      activePaneId: 'A',
      nextPaneOrdinal: 3,
    },
    { id: 'ws2', name: 'two', rootPane: leaf('C', 1, [sf('t4')]), activePaneId: 'C', nextPaneOrdinal: 2 },
  ] as unknown as Workspace[];
}

let policyGet: ReturnType<typeof vi.fn>;

beforeEach(() => {
  policyGet = vi.fn(async () => ({ ok: true, policy: null }));
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    pty: { create: vi.fn(), write: vi.fn(), dispose: vi.fn(), cancelCreate: vi.fn() },
    browser: { policy: { get: policyGet } },
    session: { save: vi.fn() },
  };
  useStore.setState({
    workspaces: makeWorkspaces(),
    activeWorkspaceId: 'ws1',
    paneGate: 'ready',
    readOnly: false,
  });
});

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

const leafOf = (wsId: string, paneId: string) => {
  const ws = useStore.getState().workspaces.find((w) => w.id === wsId);
  return ws ? getLeafPanes(ws.rootPane).find((l) => l.id === paneId) : undefined;
};

describe('surface.move bridge', () => {
  it('moves the tab and returns the MoveResult (strip defaults to the tab\'s own)', async () => {
    const res = await handleRpcMethod('surface.move', {
      surfaceId: 't1', target: { kind: 'pane', paneId: 'B' },
    });
    expect(res).toEqual({ ok: true, paneId: 'B' });
    expect(leafOf('ws1', 'B')?.surfaces.map((s) => s.id)).toEqual(['t3', 't1']);
    expect(policyGet).toHaveBeenCalledWith('ws1', 'A');
    expect(policyGet).toHaveBeenCalledWith('ws1', 'B');
  });

  it('splits the tab off into a new pane', async () => {
    const res = await handleRpcMethod('surface.move', {
      workspaceId: 'ws1', surfaceId: 't1', target: { kind: 'split', paneId: 'A', edge: 'right' },
    });
    const leaves = getLeafPanes(useStore.getState().workspaces[0].rootPane);
    expect(leaves).toHaveLength(3);
    const created = leaves.find((l) => l.id !== 'A' && l.id !== 'B');
    expect(created?.surfaces.map((s) => s.id)).toEqual(['t1']);
    // The new pane's id comes back, so the agent can address it (as pane_split does).
    expect(res).toEqual({ ok: true, paneId: created?.id });
  });

  it('answers a store refusal as surface.move: <reason>: <message>', async () => {
    const res = await handleRpcMethod('surface.move', {
      surfaceId: 't3', target: { kind: 'pane', paneId: 'B' },
    });
    expect(res).toEqual({ error: "surface.move: no-op: The tab is already there" });
  });

  it('keeps a confined caller to its own workspace', async () => {
    const res = await handleRpcMethod('surface.move', {
      surfaceId: 't4', target: { kind: 'pane', paneId: 'B' }, confineWorkspaceId: 'ws1',
    });
    expect(res).toEqual({ error: 'surface.move: cross-workspace: surface t4 is outside the calling workspace' });
    expect(leafOf('ws2', 'C')?.surfaces.map((s) => s.id)).toEqual(['t4']);
    expect(policyGet).not.toHaveBeenCalled();
  });

  it('refuses when an explicit workspaceId is not the tab\'s workspace', async () => {
    const res = await handleRpcMethod('surface.move', {
      workspaceId: 'ws2', surfaceId: 't1', target: { kind: 'pane', paneId: 'B' },
    });
    expect(res).toEqual({ error: 'surface.move: cross-workspace: surface t1 is not in workspace ws2' });
    expect(leafOf('ws1', 'A')?.surfaces.map((s) => s.id)).toEqual(['t1', 't2']);
  });

  it('refuses a move into another workspace (the store\'s cross-workspace rule)', async () => {
    const res = await handleRpcMethod('surface.move', {
      surfaceId: 't1', target: { kind: 'pane', paneId: 'C' },
    }) as { error?: string };
    expect(res.error).toMatch(/^surface\.move: (cross-workspace|not-found): /);
    expect(leafOf('ws2', 'C')?.surfaces.map((s) => s.id)).toEqual(['t4']);
  });

  it('answers missing params as invalid', async () => {
    const res = await handleRpcMethod('surface.move', { surfaceId: 't1' });
    expect(res).toEqual({ error: 'surface.move: invalid: missing required params "surfaceId" and "target"' });
  });

  it('reports an unknown tab as not found', async () => {
    const res = await handleRpcMethod('surface.move', {
      surfaceId: 'nope', target: { kind: 'pane', paneId: 'B' },
    });
    expect(res).toEqual({ error: 'surface.move: not-found: surface nope not found' });
  });

  it('stays fail-safe when a policy read fails', async () => {
    policyGet.mockRejectedValue(new Error('ipc down'));
    const res = await handleRpcMethod('surface.move', {
      surfaceId: 't1', target: { kind: 'pane', paneId: 'B' },
    }) as { error?: string };
    expect(res.error).toBe("surface.move: policy-locked: Couldn't check this pane's browser protection. Try again");
    expect(leafOf('ws1', 'A')?.surfaces.map((s) => s.id)).toEqual(['t1', 't2']);
  });
});
