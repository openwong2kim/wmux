import { describe, it, expect, beforeEach } from 'vitest';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { createWorkspaceSlice, type WorkspaceSlice } from '../workspaceSlice';
import { createUISlice, type UISlice } from '../uiSlice';
import {
  createWorkspace,
  createLeafPane,
  assignPaneOrdinals,
  generateId,
  type Workspace,
  type Pane,
  type SessionData,
} from '../../../../shared/types';
import { getLeafPanes } from '../../../../shared/paneUtils';

// #1011 — Active → Archived → Permanently Deleted. Archiving snapshots the
// configuration (name, color, profile, pane arrangement) and delegates the
// teardown to removeWorkspace; restoring rebuilds with FRESH ids so a restored
// workspace can never collide with a live auto-name or A2A address.

type TestState = WorkspaceSlice & UISlice & { multiviewIds: string[] };

function createTestStore(initialWorkspaces: Workspace[], activeId: string) {
  return create<TestState>()(
    immer((...args) => ({
      // @ts-expect-error — minimal test store doesn't match full StoreState
      ...createWorkspaceSlice(...args),
      // @ts-expect-error — same
      ...createUISlice(...args),
      workspaces: initialWorkspaces,
      activeWorkspaceId: activeId,
      multiviewIds: [],
    })),
  );
}

/** A two-pane workspace with a color and a profile, as a real one would look. */
function makeWorkspace(name: string, ordinal: number): Workspace {
  const a = createLeafPane();
  const b = createLeafPane();
  const root: Pane = { id: generateId('pane'), type: 'branch', direction: 'horizontal', children: [a, b], sizes: [70, 30] };
  const ws = createWorkspace(name, ordinal);
  ws.rootPane = root;
  ws.nextPaneOrdinal = assignPaneOrdinals(root, 1);
  ws.activePaneId = a.id;
  ws.color = 'rose';
  ws.profile = { env: { PROJECT: name } };
  return ws;
}

describe('workspace archive (#1011)', () => {
  let store: ReturnType<typeof createTestStore>;
  let wsA: Workspace;
  let wsB: Workspace;

  beforeEach(() => {
    wsA = makeWorkspace('Alpha', 1);
    wsB = makeWorkspace('Beta', 2);
    store = createTestStore([wsA, wsB], wsA.id);
  });

  it('keeps the choice to resume agents after a restart through archive and restore', () => {
    store.getState().setWorkspaceResumeAgents(wsA.id, true);
    store.getState().archiveWorkspace(wsA.id);
    store.getState().restoreArchivedWorkspace(store.getState().archivedWorkspaces[0].id);
    const byName = (name: string) => store.getState().workspaces.find((w) => w.name === name);
    expect(byName('Alpha')?.resumeAgentsOnStart).toBe(true);
    expect(byName('Beta')?.resumeAgentsOnStart).toBeUndefined();
  });

  it('never recreates a closed phone request, including after session restoration', () => {
    const id = 'ws-phone-01234567-89ab-4cde-8123-456789abcdef';
    store.getState().addWorkspace('Phone', undefined, id);
    store.getState().removeWorkspace(id);
    store.getState().addWorkspace('Late retry', undefined, id);
    expect(store.getState().workspaces.some(w => w.id === id)).toBe(false);
    const saved = JSON.parse(JSON.stringify({
      workspaces: store.getState().workspaces, activeWorkspaceId: store.getState().activeWorkspaceId,
      sidebarVisible: true, phoneWorkspaceRequestIds: store.getState().phoneWorkspaceRequestIds,
    })) as SessionData;
    const reopened = createTestStore([wsA, wsB], wsA.id);
    reopened.getState().loadSession(saved);
    reopened.getState().addWorkspace('Retry after restart', undefined, id);
    expect(reopened.getState().workspaces.some(w => w.id === id)).toBe(false);
    expect(reopened.getState().phoneWorkspaceRequestIds).toContain(id);
  });

  it('backfills older phone workspaces and retains their identity after archive', () => {
    const id = 'ws-phone-01234567-89ab-4cde-8123-456789abcdef';
    wsA.id = id;
    store.getState().loadSession({workspaces:[wsA,wsB],activeWorkspaceId:id,sidebarVisible:true});
    store.getState().archiveWorkspace(id);
    store.getState().addWorkspace('Late retry', undefined, id);
    expect(store.getState().workspaces.some(w => w.id === id)).toBe(false);
    expect(store.getState().phoneWorkspaceRequestIds).toContain(id);
  });

  it('archive snapshots the config and removes the workspace', () => {
    store.getState().archiveWorkspace(wsA.id);
    const state = store.getState();
    expect(state.workspaces.map((w) => w.name)).toEqual(['Beta']);
    expect(state.archivedWorkspaces).toHaveLength(1);
    const snap = state.archivedWorkspaces[0];
    expect(snap.name).toBe('Alpha');
    expect(snap.color).toBe('rose');
    expect(snap.profile?.env?.PROJECT).toBe('Alpha');
    expect(snap.tree.type).toBe('branch');
    expect(state.activeWorkspaceId).toBe(wsB.id); // promotion like Close
  });

  it('never archives the last workspace', () => {
    store.getState().removeWorkspace(wsB.id);
    store.getState().archiveWorkspace(wsA.id);
    expect(store.getState().workspaces).toHaveLength(1);
    expect(store.getState().archivedWorkspaces).toHaveLength(0);
  });

  it('restore brings the config back as a LIVE workspace with fresh ids', () => {
    store.getState().archiveWorkspace(wsA.id);
    const archivedId = store.getState().archivedWorkspaces[0].id;
    store.getState().restoreArchivedWorkspace(archivedId);

    const state = store.getState();
    expect(state.archivedWorkspaces).toHaveLength(0);
    const restored = state.workspaces.find((w) => w.name === 'Alpha');
    expect(restored).toBeDefined();
    expect(restored!.id).not.toBe(wsA.id); // fresh identity
    expect(restored!.color).toBe('rose');
    expect(restored!.profile?.env?.PROJECT).toBe('Alpha');
    expect(getLeafPanes(restored!.rootPane)).toHaveLength(2);
    // Fresh pane ids: none of the original tree's leaves survive.
    const oldIds = new Set(getLeafPanes(wsA.rootPane).map((l) => l.id));
    for (const leaf of getLeafPanes(restored!.rootPane)) {
      expect(oldIds.has(leaf.id)).toBe(false);
    }
    // A fresh ordinal — the restored workspace cannot reuse a live w<N>.
    expect(restored!.wsOrdinal).not.toBe(wsB.wsOrdinal);
    expect(state.activeWorkspaceId).toBe(restored!.id);
  });

  it('delete permanently drops the snapshot', () => {
    store.getState().archiveWorkspace(wsA.id);
    const archivedId = store.getState().archivedWorkspaces[0].id;
    store.getState().deleteArchivedWorkspace(archivedId);
    expect(store.getState().archivedWorkspaces).toHaveLength(0);
    expect(store.getState().workspaces.map((w) => w.name)).toEqual(['Beta']);
  });

  it('hydration drops snapshots whose tree restore could not rebuild', () => {
    const base = store.getState().workspaces[0];
    const good = { id: 'arch-good', name: 'Good', archivedAt: 1, tree: { type: 'branch', direction: 'vertical', sizes: [50, 50], children: [{ type: 'leaf' }, { type: 'leaf' }] } };
    const badChild = { id: 'arch-bad-child', name: 'BadChild', archivedAt: 1, tree: { type: 'branch', direction: 'vertical', sizes: [50, 50], children: [{ type: 'leaf' }, null] } };
    const noSizes = { id: 'arch-no-sizes', name: 'NoSizes', archivedAt: 1, tree: { type: 'branch', direction: 'vertical', children: [{ type: 'leaf' }] } };
    store.getState().loadSession({
      workspaces: [base],
      activeWorkspaceId: base.id,
      sidebarVisible: true,
      archivedWorkspaces: [good, badChild, noSizes],
    } as unknown as SessionData);
    expect(store.getState().archivedWorkspaces.map((a) => a.id)).toEqual(['arch-good']);
    store.getState().restoreArchivedWorkspace('arch-good');
    expect(store.getState().workspaces.some((w) => w.name === 'Good')).toBe(true);
  });

  it('unknown ids are safe no-ops', () => {
    store.getState().archiveWorkspace('nope');
    store.getState().restoreArchivedWorkspace('nope');
    store.getState().deleteArchivedWorkspace('nope');
    expect(store.getState().workspaces).toHaveLength(2);
    expect(store.getState().archivedWorkspaces).toHaveLength(0);
  });

  it('restore reopens each pane in the directory it had, not the startup one', () => {
    // A terminal in each leaf; the right one's active tab is a browser, so its
    // terminal tab supplies the directory.
    const [left, right] = getLeafPanes(wsA.rootPane) as Array<Extract<Pane, { type: 'leaf' }>>;
    left.surfaces = [{ id: 's-l', ptyId: 'p-l', title: 'pwsh', shell: 'pwsh', cwd: 'C:/git/Alpha' }];
    left.activeSurfaceId = 's-l';
    right.surfaces = [
      { id: 's-r1', ptyId: 'p-r', title: 'pwsh', shell: 'pwsh', cwd: 'C:/git/Alpha/web' },
      { id: 's-r2', ptyId: '', title: 'Browser', shell: '', cwd: '', surfaceType: 'browser' },
    ];
    right.activeSurfaceId = 's-r2';
    store.setState({ projectPaneSeed: {} } as never);

    store.getState().archiveWorkspace(wsA.id);
    const archived = store.getState().archivedWorkspaces[0]!;
    expect(archived.leafCwds).toEqual(['C:/git/Alpha', 'C:/git/Alpha/web']);

    store.getState().restoreArchivedWorkspace(archived.id);
    const restored = store.getState().workspaces.find((w) => w.name === 'Alpha')!;
    const leaves = getLeafPanes(restored.rootPane);
    const seeds = (store.getState() as unknown as { projectPaneSeed: Record<string, { cwd?: string }> }).projectPaneSeed;
    expect(leaves.map((l) => seeds[l.id]?.cwd)).toEqual(['C:/git/Alpha', 'C:/git/Alpha/web']);
  });

  it('restore of an entry archived without directories seeds nothing', () => {
    store.setState({ projectPaneSeed: {} } as never);
    store.getState().archiveWorkspace(wsA.id);
    const archived = store.getState().archivedWorkspaces[0]!;
    store.setState({ archivedWorkspaces: [{ ...archived, leafCwds: undefined }] } as never);
    store.getState().restoreArchivedWorkspace(archived.id);
    expect((store.getState() as unknown as { projectPaneSeed: object }).projectPaneSeed).toEqual({});
  });
});
