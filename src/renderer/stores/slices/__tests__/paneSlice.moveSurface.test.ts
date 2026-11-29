import { describe, it, expect, beforeEach, vi } from 'vitest';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { createPaneSlice, type PaneSlice, MAX_PANES_PER_WORKSPACE } from '../paneSlice';
import type { Pane, PaneBranch, PaneLeaf, Surface, Workspace } from '../../../../shared/types';
import type { MoveTarget } from '../moveSurfaceRefusal';
import { findPane, findParent, getLeafPanes } from '../../../../shared/paneUtils';
import { paneTaskFoldKey } from '../../../utils/sidebarLayout';

// Issue #3547 — moveSurface: a tab moves to another pane (or out into a new
// one) in a single set(), with no respawn. What these tests pin down:
//   • strip-relative index → leaf.surfaces position, per strip
//   • a single-tab pane dropped on another pane's edge is a PANE move (id kept)
//   • an emptied source pane is removed with its per-pane state, but the
//     per-ptyId maps stay: the PTY is still alive, in its new pane
//   • no empty leaf ever exists (EmptyLeafFunnel would spawn a shell into it)
//   • every refusal leaves the state untouched, saves nothing, emits nothing
//   • focus follows the tab only in the active workspace (#236)

const saveSessionNow = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/sessionSaveBridge', () => ({ saveSessionNow }));

const pub = vi.hoisted(() => ({
  publishPaneCreated: vi.fn(),
  publishPaneClosed: vi.fn(),
  publishPaneFocused: vi.fn(),
  publishPaneStashed: vi.fn(),
  publishPaneUnstashed: vi.fn(),
  publishSurfaceMoved: vi.fn(),
}));
vi.mock('../../../events/publisher', () => pub);

type TestState = PaneSlice & {
  workspaces: Workspace[];
  activeWorkspaceId: string;
  pushToast: ReturnType<typeof vi.fn>;
  zoomedPaneId: string | null;
  readOnly: boolean;
  paneGate: 'pending' | 'ready';
  a2aRemote: { links: unknown[]; offers: unknown[] };
  sidebarTaskGroupExpanded: Record<string, boolean>;
};

function sf(id: string, surfaceType?: Surface['surfaceType']): Surface {
  return { id, ptyId: surfaceType === 'browser' ? '' : `pty-${id}`, title: '', shell: '', cwd: '', ...(surfaceType ? { surfaceType } : {}) };
}

function leaf(id: string, ordinal: number, surfaces: Surface[], active?: string): PaneLeaf {
  return { id, type: 'leaf', ordinal, surfaces, activeSurfaceId: active ?? surfaces[0]?.id ?? '' };
}

/**
 * ws1 (active):  root(h) ── A [t1, t2, b1]   (terminals t1,t2; work b1)
 *                       └─ B [t3]
 * ws2:           C [t4]
 */
function makeWorkspaces(): Workspace[] {
  const root: PaneBranch = {
    id: 'root', type: 'branch', direction: 'horizontal', sizes: [50, 50],
    children: [leaf('A', 1, [sf('t1'), sf('t2'), sf('b1', 'browser')]), leaf('B', 2, [sf('t3')])],
  };
  return [
    { id: 'ws1', name: 'one', rootPane: root, activePaneId: 'A', nextPaneOrdinal: 3 },
    { id: 'ws2', name: 'two', rootPane: leaf('C', 1, [sf('t4')]), activePaneId: 'C', nextPaneOrdinal: 2 },
  ];
}

function createTestStore() {
  return create<TestState>()(
    immer((...args) => ({
      workspaces: makeWorkspaces(),
      activeWorkspaceId: 'ws1',
      pushToast: vi.fn(),
      zoomedPaneId: null,
      readOnly: false,
      paneGate: 'ready' as const,
      a2aRemote: { links: [], offers: [] },
      sidebarTaskGroupExpanded: {},
      // @ts-expect-error — minimal test store doesn't match full StoreState
      ...createPaneSlice(...args),
    })),
  );
}

type Store = ReturnType<typeof createTestStore>;

function ws1(store: Store): Workspace {
  return store.getState().workspaces.find((w) => w.id === 'ws1')!;
}
function getLeaf(store: Store, id: string): PaneLeaf {
  const p = findPane(ws1(store).rootPane, id);
  if (!p || p.type !== 'leaf') throw new Error(`no leaf ${id}`);
  return p;
}
function ids(l: PaneLeaf): string[] {
  return l.surfaces.map((s) => s.id);
}
function allLeaves(store: Store): PaneLeaf[] {
  return store.getState().workspaces.flatMap((w) => getLeafPanes(w.rootPane));
}
/** Replace a leaf's surfaces on the draft. */
function setSurfaces(store: Store, paneId: string, surfaces: Surface[], active?: string): void {
  store.setState((s) => {
    const p = findPane(s.workspaces[0].rootPane, paneId) as PaneLeaf;
    p.surfaces = surfaces;
    p.activeSurfaceId = active ?? surfaces[0].id;
  });
}

describe('moveSurface (#3547)', () => {
  let store: Store;

  beforeEach(() => {
    store = createTestStore();
    saveSessionNow.mockClear();
    for (const fn of Object.values(pub)) fn.mockClear();
  });

  describe('into a tab strip', () => {
    it('moves a terminal into another pane and makes it that pane\'s active tab', () => {
      const r = store.getState().moveSurface('ws1', 't1', { kind: 'pane', paneId: 'B', strip: 'terminal', index: 0 });
      expect(r).toEqual({ ok: true });
      expect(ids(getLeaf(store, 'B'))).toEqual(['t1', 't3']);
      expect(getLeaf(store, 'B').activeSurfaceId).toBe('t1');
      expect(ids(getLeaf(store, 'A'))).toEqual(['t2', 'b1']);
      // The source re-picks its neighbour, as closeSurface does.
      expect(getLeaf(store, 'A').activeSurfaceId).toBe('t2');
      expect(ws1(store).activePaneId).toBe('B');
    });

    it('moves a browser tab into the work strip', () => {
      store.getState().moveSurface('ws1', 'b1', { kind: 'pane', paneId: 'B', strip: 'work' });
      expect(ids(getLeaf(store, 'B'))).toEqual(['t3', 'b1']);
      expect(ids(getLeaf(store, 'A'))).toEqual(['t1', 't2']);
    });

    it.each([
      ['terminal', 0, ['X', 't5', 'b2', 't6', 'b3']],
      ['terminal', 1, ['t5', 'b2', 'X', 't6', 'b3']],
      ['terminal', 2, ['t5', 'b2', 't6', 'X', 'b3']],
      ['terminal', undefined, ['t5', 'b2', 't6', 'X', 'b3']],
      ['terminal', 99, ['t5', 'b2', 't6', 'X', 'b3']],
      ['work', 0, ['t5', 'X', 'b2', 't6', 'b3']],
      ['work', 1, ['t5', 'b2', 't6', 'X', 'b3']],
      ['work', undefined, ['t5', 'b2', 't6', 'b3', 'X']],
    ] as const)('maps %s strip index %s to the leaf position', (strip, index, expected) => {
      setSurfaces(store, 'B', [sf('t5'), sf('b2', 'browser'), sf('t6'), sf('b3', 'browser')]);
      const moving = strip === 'terminal' ? sf('X') : sf('X', 'browser');
      setSurfaces(store, 'A', [sf('t1'), moving]);
      const r = store.getState().moveSurface('ws1', 'X', { kind: 'pane', paneId: 'B', strip, index });
      expect(r).toEqual({ ok: true });
      expect(ids(getLeaf(store, 'B'))).toEqual(expected);
    });

    it('appends a work tab to a terminal-only pane (it becomes a split pane)', () => {
      store.getState().moveSurface('ws1', 'b1', { kind: 'pane', paneId: 'B', strip: 'work', index: 0 });
      expect(ids(getLeaf(store, 'B'))).toEqual(['t3', 'b1']);
    });

    it('reorders inside the same pane', () => {
      const r = store.getState().moveSurface('ws1', 't1', { kind: 'pane', paneId: 'A', strip: 'terminal' });
      expect(r).toEqual({ ok: true });
      expect(ids(getLeaf(store, 'A'))).toEqual(['t2', 't1', 'b1']);
      expect(getLeaf(store, 'A').activeSurfaceId).toBe('t1');
      expect(pub.publishSurfaceMoved).toHaveBeenCalledWith('ws1', 't1', 'pty-t1', 'A', 'A', false);
    });

    it('clears the source splitTerminalId when it names the moved tab', () => {
      store.setState((s) => {
        const a = findPane(s.workspaces[0].rootPane, 'A') as PaneLeaf;
        a.activeSurfaceId = 'b1';
        a.splitTerminalId = 't1';
      });
      store.getState().moveSurface('ws1', 't1', { kind: 'pane', paneId: 'B', strip: 'terminal' });
      expect(getLeaf(store, 'A').splitTerminalId).toBeUndefined();
      expect(getLeaf(store, 'A').activeSurfaceId).toBe('b1');
    });
  });

  describe('into a new pane (split)', () => {
    it.each([
      ['left', 'horizontal', true],
      ['right', 'horizontal', false],
      ['top', 'vertical', true],
      ['bottom', 'vertical', false],
    ] as const)('edge %s builds a %s branch (new pane first: %s)', (edge, direction, newFirst) => {
      const r = store.getState().moveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge });
      expect(r).toEqual({ ok: true });
      const newLeaf = allLeaves(store).find((l) => l.surfaces.some((s) => s.id === 't1'))!;
      expect(newLeaf.id).not.toBe('A');
      expect(ids(newLeaf)).toEqual(['t1']);
      expect(newLeaf.activeSurfaceId).toBe('t1');
      const parent = findParent(ws1(store).rootPane, newLeaf.id)!;
      expect(parent.direction).toBe(direction);
      expect(parent.sizes).toEqual([50, 50]);
      expect(parent.children.map((c: Pane) => c.id)).toEqual(newFirst ? [newLeaf.id, 'A'] : ['A', newLeaf.id]);
      expect(ids(getLeaf(store, 'A'))).toEqual(['t2', 'b1']);
      expect(ws1(store).activePaneId).toBe(newLeaf.id);
    });

    it('splits beside ANOTHER pane', () => {
      store.getState().moveSurface('ws1', 't1', { kind: 'split', paneId: 'B', edge: 'bottom' });
      const newLeaf = allLeaves(store).find((l) => l.surfaces.some((s) => s.id === 't1'))!;
      const parent = findParent(ws1(store).rootPane, newLeaf.id)!;
      expect(parent.children.map((c: Pane) => c.id)).toEqual(['B', newLeaf.id]);
    });

    it('gives the new pane the next ordinal and bumps the counter', () => {
      store.getState().moveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' });
      const newLeaf = allLeaves(store).find((l) => l.surfaces.some((s) => s.id === 't1'))!;
      expect(newLeaf.ordinal).toBe(3);
      expect(ws1(store).nextPaneOrdinal).toBe(4);
    });

    it('falls back to the leaves\' high-water ordinal when nextPaneOrdinal is missing', () => {
      store.setState((s) => {
        delete s.workspaces[0].nextPaneOrdinal;
        (findPane(s.workspaces[0].rootPane, 'B') as PaneLeaf).ordinal = 7;
      });
      store.getState().moveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' });
      const newLeaf = allLeaves(store).find((l) => l.surfaces.some((s) => s.id === 't1'))!;
      expect(newLeaf.ordinal).toBe(8);
      expect(ws1(store).nextPaneOrdinal).toBe(9);
    });

    it('emits pane.created, then surface.moved, and saves', () => {
      store.getState().moveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' });
      const newLeaf = allLeaves(store).find((l) => l.surfaces.some((s) => s.id === 't1'))!;
      const branchId = findParent(ws1(store).rootPane, newLeaf.id)!.id;
      expect(pub.publishPaneCreated).toHaveBeenCalledWith('ws1', newLeaf.id, branchId);
      expect(pub.publishSurfaceMoved).toHaveBeenCalledWith('ws1', 't1', 'pty-t1', 'A', newLeaf.id, false);
      expect(pub.publishPaneFocused).toHaveBeenCalledWith('ws1', newLeaf.id, 'A');
      expect(pub.publishPaneClosed).not.toHaveBeenCalled();
      expect(pub.publishPaneCreated.mock.invocationCallOrder[0])
        .toBeLessThan(pub.publishSurfaceMoved.mock.invocationCallOrder[0]);
      expect(saveSessionNow).toHaveBeenCalledTimes(1);
    });
  });

  describe('whole-pane shortcut', () => {
    it('a single-tab pane dropped on another pane\'s edge moves the pane itself (id kept)', () => {
      // Even an agent tab may go this way: the pane identity is preserved.
      store.setState((s) => { s.surfaceAgent['pty-t3'] = { name: 'claude', status: 'running' } as never; });
      const r = store.getState().moveSurface('ws1', 't3', { kind: 'split', paneId: 'A', edge: 'left' });
      expect(r).toEqual({ ok: true });
      expect(ids(getLeaf(store, 'B'))).toEqual(['t3']);
      expect(getLeafPanes(ws1(store).rootPane).map((l) => l.id)).toEqual(['B', 'A']);
      expect(ws1(store).activePaneId).toBe('B');
      // A pane move: no pane was created or closed, and the tab kept its pane.
      expect(pub.publishPaneCreated).not.toHaveBeenCalled();
      expect(pub.publishPaneClosed).not.toHaveBeenCalled();
      expect(pub.publishSurfaceMoved).not.toHaveBeenCalled();
      expect(saveSessionNow).toHaveBeenCalledTimes(1);
    });

    it('does not take focus in a background workspace', () => {
      store.setState((s) => { s.activeWorkspaceId = 'ws2'; });
      store.getState().moveSurface('ws1', 't3', { kind: 'split', paneId: 'A', edge: 'left' });
      expect(getLeafPanes(ws1(store).rootPane).map((l) => l.id)).toEqual(['B', 'A']);
      expect(pub.publishPaneFocused).not.toHaveBeenCalled();
      expect(ws1(store).activePaneId).toBe('A');
    });
  });

  describe('source pane emptied', () => {
    beforeEach(() => {
      store.setState((s) => {
        s.paneLabel.B = 'backend';
        s.paneRole.B = 'reviewer';
        s.paneNotificationRing.B = 'flash';
        s.splitCwdSeed.B = '/tmp';
        s.sidebarTaskGroupExpanded[paneTaskFoldKey('ws1', 'B')] = true;
        s.surfaceActivity['pty-t3'] = 'reading';
        s.paneLabel.A = 'keep';
      });
    });

    it('removes the source pane and its per-pane state, but keeps per-ptyId state', () => {
      const r = store.getState().moveSurface('ws1', 't3', { kind: 'pane', paneId: 'A', strip: 'terminal' });
      expect(r).toEqual({ ok: true });
      expect(findPane(ws1(store).rootPane, 'B')).toBeNull();
      // root(h)[A, B] collapsed to the A leaf.
      expect(ws1(store).rootPane.id).toBe('A');
      expect(ids(getLeaf(store, 'A'))).toEqual(['t1', 't2', 't3', 'b1']);
      const s = store.getState();
      expect(s.paneLabel).toEqual({ A: 'keep' });
      expect(s.paneRole.B).toBeUndefined();
      expect(s.paneNotificationRing.B).toBeUndefined();
      expect(s.splitCwdSeed.B).toBeUndefined();
      expect(s.sidebarTaskGroupExpanded[paneTaskFoldKey('ws1', 'B')]).toBeUndefined();
      expect(s.surfaceActivity['pty-t3']).toBe('reading');
    });

    it('emits surface.moved then pane.closed', () => {
      store.setState((s) => { s.workspaces[0].activePaneId = 'B'; });
      store.getState().moveSurface('ws1', 't3', { kind: 'pane', paneId: 'A', strip: 'terminal' });
      expect(pub.publishSurfaceMoved).toHaveBeenCalledWith('ws1', 't3', 'pty-t3', 'B', 'A', true);
      expect(pub.publishPaneClosed).toHaveBeenCalledWith('ws1', 'B');
      expect(pub.publishSurfaceMoved.mock.invocationCallOrder[0])
        .toBeLessThan(pub.publishPaneClosed.mock.invocationCallOrder[0]);
      expect(pub.publishPaneFocused).toHaveBeenCalledWith('ws1', 'A', 'B');
      expect(saveSessionNow).toHaveBeenCalledTimes(1);
    });

    it('in a background workspace, a removed active pane hands the selection to the destination', () => {
      store.setState((s) => {
        s.activeWorkspaceId = 'ws2';
        s.workspaces[0].activePaneId = 'B';
      });
      store.getState().moveSurface('ws1', 't3', { kind: 'pane', paneId: 'A', strip: 'terminal' });
      expect(ws1(store).activePaneId).toBe('A');
    });
  });

  it('never leaves an empty leaf', () => {
    const s = store.getState();
    s.moveSurface('ws1', 't3', { kind: 'pane', paneId: 'A', strip: 'terminal' });
    store.getState().moveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' });
    store.getState().moveSurface('ws1', 'b1', { kind: 'split', paneId: 'A', edge: 'bottom' });
    for (const l of allLeaves(store)) expect(l.surfaces.length).toBeGreaterThan(0);
  });

  describe('zoom', () => {
    it.each(['A', 'B'])('clears the zoom when pane %s is zoomed', (zoomed) => {
      store.setState((s) => { s.zoomedPaneId = zoomed; });
      store.getState().moveSurface('ws1', 't1', { kind: 'pane', paneId: 'B', strip: 'terminal' });
      expect(store.getState().zoomedPaneId).toBeNull();
    });

    it('clears the zoom on a third pane of the workspace on a split move', () => {
      store.setState((s) => {
        const root = s.workspaces[0].rootPane as PaneBranch;
        root.children.push(leaf('Z', 3, [sf('tz')]));
        root.sizes = [34, 33, 33];
        s.zoomedPaneId = 'Z';
      });
      const r = store.getState().moveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' });
      expect(r).toEqual({ ok: true });
      expect(store.getState().zoomedPaneId).toBeNull();
    });

    it('clears the zoom on a third pane of the workspace on a strip move', () => {
      store.setState((s) => {
        const root = s.workspaces[0].rootPane as PaneBranch;
        root.children.push(leaf('Z', 3, [sf('tz')]));
        root.sizes = [34, 33, 33];
        s.zoomedPaneId = 'Z';
      });
      store.getState().moveSurface('ws1', 't1', { kind: 'pane', paneId: 'B', strip: 'terminal' });
      expect(store.getState().zoomedPaneId).toBeNull();
    });

    it('keeps the zoom on a same-pane reorder (the layout does not change)', () => {
      store.setState((s) => { s.zoomedPaneId = 'A'; });
      const r = store.getState().moveSurface('ws1', 't1', { kind: 'pane', paneId: 'A', strip: 'terminal' });
      expect(r).toEqual({ ok: true });
      expect(store.getState().zoomedPaneId).toBe('A');
    });

    it('leaves a zoom outside this workspace alone (background move)', () => {
      store.setState((s) => { s.activeWorkspaceId = 'ws2'; s.zoomedPaneId = 'C'; });
      store.getState().moveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' });
      expect(store.getState().zoomedPaneId).toBe('C');
    });

    it('clears the zoom on a split of the zoomed pane', () => {
      store.setState((s) => { s.zoomedPaneId = 'A'; });
      store.getState().moveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' });
      expect(store.getState().zoomedPaneId).toBeNull();
    });
  });

  describe('background workspace (#236)', () => {
    beforeEach(() => {
      store.setState((s) => { s.activeWorkspaceId = 'ws2'; });
    });

    it('a strip move changes neither the active pane nor the destination\'s active tab', () => {
      store.getState().moveSurface('ws1', 't1', { kind: 'pane', paneId: 'B', strip: 'terminal' });
      expect(ids(getLeaf(store, 'B'))).toEqual(['t3', 't1']);
      expect(getLeaf(store, 'B').activeSurfaceId).toBe('t3');
      expect(ws1(store).activePaneId).toBe('A');
      expect(pub.publishPaneFocused).not.toHaveBeenCalled();
      expect(pub.publishSurfaceMoved).toHaveBeenCalledTimes(1);
    });

    it('a strip move into a destination with no valid active tab makes the moved tab active there', () => {
      // A stale selection would leave the moved tab in the strip with nothing drawn.
      store.setState((s) => {
        const b = findPane(s.workspaces[0].rootPane, 'B') as PaneLeaf;
        b.activeSurfaceId = 'gone';
      });
      store.getState().moveSurface('ws1', 't1', { kind: 'pane', paneId: 'B', strip: 'terminal' });
      expect(getLeaf(store, 'B').activeSurfaceId).toBe('t1');
      expect(ws1(store).activePaneId).toBe('A');
      expect(pub.publishPaneFocused).not.toHaveBeenCalled();
    });

    it('a split does not focus the new pane', () => {
      store.getState().moveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' });
      expect(ws1(store).activePaneId).toBe('A');
      expect(pub.publishPaneFocused).not.toHaveBeenCalled();
      expect(pub.publishPaneCreated).toHaveBeenCalledTimes(1);
    });
  });

  describe('refusals leave state untouched', () => {
    type Setup = (s: TestState) => void;
    const cases: Array<[string, Setup, MoveTarget, string]> = [
      ['read-only', (s) => { s.readOnly = true; }, { kind: 'pane', paneId: 'B', strip: 'terminal' }, 't1'],
      ['not-ready', (s) => { s.paneGate = 'pending'; }, { kind: 'pane', paneId: 'B', strip: 'terminal' }, 't1'],
      ['not-found', () => undefined, { kind: 'pane', paneId: 'B', strip: 'terminal' }, 'nope'],
      ['surface-type', (s) => {
        (findPane(s.workspaces[0].rootPane, 'A') as PaneLeaf).surfaces.push(sf('e1', 'editor'));
      }, { kind: 'pane', paneId: 'B', strip: 'work' }, 'e1'],
      ['agent', (s) => { s.surfaceAgent['pty-t1'] = { name: 'claude', status: 'running' } as never; },
        { kind: 'pane', paneId: 'B', strip: 'terminal' }, 't1'],
      ['chat', (s) => { (findPane(s.workspaces[0].rootPane, 'A') as PaneLeaf).surfaces[0].viewMode = 'chat'; },
        { kind: 'pane', paneId: 'B', strip: 'terminal' }, 't1'],
      ['remote-shared', (s) => {
        s.a2aRemote.links.push({ state: 'active', local: { kind: 'pane', workspaceId: 'ws1', paneId: 'A' } });
      }, { kind: 'pane', paneId: 'B', strip: 'terminal' }, 't1'],
      ['stashed', (s) => { s.workspaces[0].stashedPanes = [{ stashedAt: 0, pane: leaf('S', 9, [sf('t9')]) }]; },
        { kind: 'pane', paneId: 'S', strip: 'terminal' }, 't1'],
      ['strip-mismatch', () => undefined, { kind: 'pane', paneId: 'B', strip: 'work' }, 't1'],
      ['cross-workspace', () => undefined, { kind: 'pane', paneId: 'C', strip: 'terminal' }, 't1'],
      ['pane-cap', (s) => {
        s.workspaces[0].stashedPanes = Array.from({ length: MAX_PANES_PER_WORKSPACE - 2 }, (_, i) => ({ stashedAt: 0, pane: leaf(`S${i}`, 10 + i, [sf(`s${i}`)]) }));
      }, { kind: 'split', paneId: 'A', edge: 'right' }, 't1'],
      ['no-op', () => undefined, { kind: 'split', paneId: 'B', edge: 'right' }, 't3'],
    ];

    it.each(cases)('%s', (reason, setup, target, surfaceId) => {
      store.setState((s) => { setup(s); });
      const before = store.getState();
      const r = store.getState().moveSurface('ws1', surfaceId, target);
      expect(r).toEqual({ ok: false, reason });
      expect(store.getState()).toBe(before);
      expect(saveSessionNow).not.toHaveBeenCalled();
      for (const fn of Object.values(pub)) expect(fn).not.toHaveBeenCalled();
    });

    it('policy-locked (policies supplied by the caller)', () => {
      const before = store.getState();
      const r = store.getState().moveSurface('ws1', 'b1', { kind: 'split', paneId: 'A', edge: 'right' }, {
        policies: { A: { workspaceId: 'ws1', paneId: 'A', profileId: 'p', protected: true, hosts: { mode: 'allowlist', allow: [], block: [] } } },
      });
      expect(r).toEqual({ ok: false, reason: 'policy-locked' });
      expect(store.getState()).toBe(before);
    });

    it('not-ready when the tab left the pane whose policy was fetched', () => {
      // Policies fetched while t1 sat in A; then t1 moved to B before the store ran.
      const ctx = { policies: { A: null } };
      expect(store.getState().moveSurface('ws1', 't1', { kind: 'pane', paneId: 'B', strip: 'terminal' })).toEqual({ ok: true });
      saveSessionNow.mockClear();
      for (const fn of Object.values(pub)) fn.mockClear();
      const before = store.getState();
      const r = store.getState().moveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' }, ctx);
      expect(r).toEqual({ ok: false, reason: 'not-ready' });
      expect(store.getState()).toBe(before);
      expect(saveSessionNow).not.toHaveBeenCalled();
    });
  });
});
