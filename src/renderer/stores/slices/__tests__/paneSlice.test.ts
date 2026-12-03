import { describe, it, expect, beforeEach, vi } from 'vitest';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { createPaneSlice, type PaneSlice, MAX_PANES_PER_WORKSPACE, teardownPaneScopedState } from '../paneSlice';
import { paneTaskFoldKey } from '../../../utils/sidebarLayout';
import { createWorkspace, type Workspace, type Surface, type SessionData } from '../../../../shared/types';
import { findPane, getLeafPanes } from '../../../../shared/paneUtils';
import { surfaceAttentionStatus } from '../../selectors/fleet';

// Minimal store that satisfies PaneSlice dependencies. Includes a `pushToast`
// stub because splitPane calls it via get() when the leaf cap is hit.
type TestState = PaneSlice & {
  workspaces: Workspace[];
  activeWorkspaceId: string;
  pushToast: ReturnType<typeof vi.fn>;
  // uiSlice field that splitPane/closePane mutate for zoom coherence (#182).
  zoomedPaneId: string | null;
};

function createTestStore() {
  const ws = createWorkspace('Test');
  return create<TestState>()(
    immer((...args) => ({
      workspaces: [ws],
      activeWorkspaceId: ws.id,
      pushToast: vi.fn(),
      zoomedPaneId: null,
      // @ts-expect-error — minimal test store doesn't match full StoreState
      ...createPaneSlice(...args),
    }))
  );
}

function getActiveWorkspace(store: ReturnType<typeof createTestStore>): Workspace {
  const state = store.getState();
  return state.workspaces.find((w) => w.id === state.activeWorkspaceId)!;
}

describe('PaneSlice', () => {
  let store: ReturnType<typeof createTestStore>;

  beforeEach(() => {
    store = createTestStore();
  });

  describe('updatePaneSizes', () => {
    it('writes to the named workspace, not the active one (a multiview tile)', () => {
      const other = createWorkspace('Other');
      store.setState((s) => { s.workspaces.push(other); });
      store.getState().splitPane(other.rootPane.id, 'horizontal', other.id);
      const otherRoot = store.getState().workspaces.find((w) => w.id === other.id)!.rootPane;
      if (otherRoot.type !== 'branch') throw new Error('expected the split to create a branch');

      store.getState().updatePaneSizes(otherRoot.id, [30, 70], other.id);

      const after = store.getState().workspaces.find((w) => w.id === other.id)!.rootPane;
      expect(after.type === 'branch' && after.sizes).toEqual([30, 70]);
      expect(getActiveWorkspace(store).rootPane.type).toBe('leaf');
    });
  });

  describe('splitPane', () => {
    it('creates a branch with 2 children from a leaf', () => {
      const ws = getActiveWorkspace(store);
      const rootId = ws.rootPane.id;

      store.getState().splitPane(rootId, 'horizontal');

      const wsAfter = getActiveWorkspace(store);
      expect(wsAfter.rootPane.type).toBe('branch');
      if (wsAfter.rootPane.type === 'branch') {
        expect(wsAfter.rootPane.children).toHaveLength(2);
        expect(wsAfter.rootPane.children[0].type).toBe('leaf');
        expect(wsAfter.rootPane.children[1].type).toBe('leaf');
      }
    });

    it('with horizontal creates a horizontal branch', () => {
      const ws = getActiveWorkspace(store);
      store.getState().splitPane(ws.rootPane.id, 'horizontal');

      const wsAfter = getActiveWorkspace(store);
      if (wsAfter.rootPane.type === 'branch') {
        expect(wsAfter.rootPane.direction).toBe('horizontal');
      }
    });

    it('with vertical creates a vertical branch', () => {
      const ws = getActiveWorkspace(store);
      store.getState().splitPane(ws.rootPane.id, 'vertical');

      const wsAfter = getActiveWorkspace(store);
      if (wsAfter.rootPane.type === 'branch') {
        expect(wsAfter.rootPane.direction).toBe('vertical');
      }
    });

    // Regression: AppLayout's auto-PTY effect uses the joined empty-leaf id list as
    // its dep signature so split-induced empty leaves trigger PTY creation. If split
    // ever stops producing an empty leaf as the new active pane (or that leaf already
    // carries surfaces), the effect would silently miss it and the new pane would
    // stay as the "빈 창" placeholder forever. Lock both invariants here.
    it('split produces a new empty leaf and makes it active', () => {
      const ws = getActiveWorkspace(store);
      const rootId = ws.rootPane.id;
      store.getState().splitPane(rootId, 'horizontal');

      const wsAfter = getActiveWorkspace(store);
      const emptyLeafIds: string[] = [];
      const walk = (p: typeof wsAfter.rootPane): void => {
        if (p.type === 'leaf') {
          if (p.surfaces.length === 0) emptyLeafIds.push(p.id);
        } else {
          p.children.forEach(walk);
        }
      };
      walk(wsAfter.rootPane);

      expect(emptyLeafIds.length).toBeGreaterThanOrEqual(1);
      expect(emptyLeafIds).toContain(wsAfter.activePaneId);
    });

    // Issue #173: splitting a pane whose active surface has an OSC 7-tracked
    // cwd records a transient seed for the new pane; the AppLayout funnel
    // consumes it as the new PTY's starting directory.
    describe('splitCwdSeed (#173)', () => {
      function seedSurface(cwd: string, surfaceType?: 'terminal' | 'browser' | 'editor') {
        store.setState((s) => {
          const root = s.workspaces[0].rootPane;
          if (root.type !== 'leaf') throw new Error('expected leaf root');
          root.surfaces.push({ id: 's1', ptyId: 'pty-1', title: 't', shell: 'pwsh', cwd, ...(surfaceType ? { surfaceType } : {}) });
          root.activeSurfaceId = 's1';
        });
      }

      it('captures the active surface cwd for the new pane', () => {
        const rootId = getActiveWorkspace(store).rootPane.id;
        seedSurface('D:\\proj');
        store.getState().splitPane(rootId, 'horizontal');

        const wsAfter = getActiveWorkspace(store);
        expect(store.getState().splitCwdSeed[wsAfter.activePaneId]).toBe('D:\\proj');
      });

      it('records no seed when the active surface has no cwd yet', () => {
        const rootId = getActiveWorkspace(store).rootPane.id;
        seedSurface('');
        store.getState().splitPane(rootId, 'horizontal');
        expect(Object.keys(store.getState().splitCwdSeed)).toHaveLength(0);
      });

      it('records no seed for a browser surface', () => {
        const rootId = getActiveWorkspace(store).rootPane.id;
        seedSurface('D:\\proj', 'browser');
        store.getState().splitPane(rootId, 'horizontal');
        expect(Object.keys(store.getState().splitCwdSeed)).toHaveLength(0);
      });

      it('clearSplitCwdSeed consumes the entry', () => {
        const rootId = getActiveWorkspace(store).rootPane.id;
        seedSurface('D:\\proj');
        store.getState().splitPane(rootId, 'horizontal');
        const newPaneId = getActiveWorkspace(store).activePaneId;
        store.getState().clearSplitCwdSeed(newPaneId);
        expect(store.getState().splitCwdSeed[newPaneId]).toBeUndefined();
      });

      it('closePane drops a dangling seed', () => {
        const rootId = getActiveWorkspace(store).rootPane.id;
        seedSurface('D:\\proj');
        store.getState().splitPane(rootId, 'horizontal');
        const newPaneId = getActiveWorkspace(store).activePaneId;
        expect(store.getState().splitCwdSeed[newPaneId]).toBe('D:\\proj');
        store.getState().closePane(newPaneId);
        expect(store.getState().splitCwdSeed[newPaneId]).toBeUndefined();
      });
    });

    // 4-way directional split (Ctrl+Shift+Arrow): position drives which slot
    // the new pane lands in. Right/Down → 'after', Left/Up → 'before'.
    it('position "after" (default) puts the new pane second (right/below)', () => {
      const ws = getActiveWorkspace(store);
      const rootId = ws.rootPane.id;
      store.getState().splitPane(rootId, 'horizontal'); // default position 'after'
      const wsAfter = getActiveWorkspace(store);
      expect(wsAfter.rootPane.type).toBe('branch');
      if (wsAfter.rootPane.type === 'branch') {
        // original stays in slot 0, new (active) pane lands in slot 1
        expect(wsAfter.rootPane.children[0].id).toBe(rootId);
        expect(wsAfter.rootPane.children[1].id).toBe(wsAfter.activePaneId);
      }
    });

    it('position "before" puts the new pane first (left/above)', () => {
      const ws = getActiveWorkspace(store);
      const rootId = ws.rootPane.id;
      store.getState().splitPane(rootId, 'vertical', undefined, 'before');
      const wsAfter = getActiveWorkspace(store);
      expect(wsAfter.rootPane.type).toBe('branch');
      if (wsAfter.rootPane.type === 'branch') {
        // new (active) pane lands in slot 0, original moves to slot 1
        expect(wsAfter.rootPane.children[0].id).toBe(wsAfter.activePaneId);
        expect(wsAfter.rootPane.children[1].id).toBe(rootId);
      }
    });
  });

  describe('splitPane — background workspace targeting (#236)', () => {
    // ws1 stays active; ws2 is split DIRECTLY via the workspaceId arg without
    // ever being activated — exactly what the pane.split RPC does for an
    // external multi-agent caller whose workspace isn't the one on screen.
    function twoWorkspaces() {
      const ws1 = getActiveWorkspace(store);
      const ws2 = createWorkspace('Background');
      store.setState((s) => { s.workspaces.push(ws2); });
      return { ws1, ws2 };
    }

    it('splits the explicit background workspace while another ws stays active', () => {
      const { ws1, ws2 } = twoWorkspaces();
      const newPaneId = store.getState().splitPane(ws2.rootPane.id, 'horizontal', ws2.id);

      const ws2After = store.getState().workspaces.find((w) => w.id === ws2.id)!;
      expect(ws2After.rootPane.type).toBe('branch'); // ws2 got the split
      // The returned id is the exact new leaf — for a background split it is NOT
      // the (unmoved) activePaneId, so the caller must use the return value.
      const leaves = getLeafPanes(ws2After.rootPane);
      expect(leaves).toHaveLength(2);
      const newLeaf = leaves.find((l) => l.id !== ws2.rootPane.id)!;
      expect(newPaneId).toBe(newLeaf.id);
      const ws1After = store.getState().workspaces.find((w) => w.id === ws1.id)!;
      expect(ws1After.rootPane.type).toBe('leaf');    // ws1 untouched
      expect(store.getState().activeWorkspaceId).toBe(ws1.id); // global focus didn't move
    });

    it('does NOT change the active ws activePaneId when splitting a background ws', () => {
      const { ws1, ws2 } = twoWorkspaces();
      const activeBefore = ws1.activePaneId;
      store.getState().splitPane(ws2.rootPane.id, 'horizontal', ws2.id);
      const ws1After = store.getState().workspaces.find((w) => w.id === ws1.id)!;
      expect(ws1After.activePaneId).toBe(activeBefore);
    });

    it('leaves the background ws own activePaneId untouched (focus-scoping); new empty leaf is locatable', () => {
      const { ws2 } = twoWorkspaces();
      const ws2ActiveBefore = ws2.activePaneId;
      store.getState().splitPane(ws2.rootPane.id, 'horizontal', ws2.id);
      const ws2After = store.getState().workspaces.find((w) => w.id === ws2.id)!;
      // The RPC handler locates the fresh empty leaf structurally, so the slice
      // does not need to (and must not) move the background ws's selection.
      expect(ws2After.activePaneId).toBe(ws2ActiveBefore);
      const emptyLeaves = getLeafPanes(ws2After.rootPane).filter((l) => l.surfaces.length === 0);
      expect(emptyLeaves.length).toBeGreaterThanOrEqual(1);
    });

    it('still records the splitCwdSeed for a background split (the PTY funnel / eager-spawn needs it)', () => {
      const { ws2 } = twoWorkspaces();
      store.setState((s) => {
        const w = s.workspaces.find((x) => x.id === ws2.id)!;
        if (w.rootPane.type !== 'leaf') throw new Error('expected leaf');
        w.rootPane.surfaces.push({ id: 's-bg', ptyId: 'pty-bg', title: 't', shell: 'pwsh', cwd: 'D:\\bg' });
        w.rootPane.activeSurfaceId = 's-bg';
      });
      store.getState().splitPane(ws2.rootPane.id, 'horizontal', ws2.id);
      const ws2After = store.getState().workspaces.find((w) => w.id === ws2.id)!;
      const newLeaf = getLeafPanes(ws2After.rootPane).find((l) => l.surfaces.length === 0)!;
      expect(store.getState().splitCwdSeed[newLeaf.id]).toBe('D:\\bg');
    });

    it('no-workspaceId split still targets the active ws (human-path regression guard)', () => {
      const { ws1, ws2 } = twoWorkspaces();
      store.getState().splitPane(ws1.activePaneId, 'horizontal'); // omit workspaceId
      const ws1After = store.getState().workspaces.find((w) => w.id === ws1.id)!;
      const ws2After = store.getState().workspaces.find((w) => w.id === ws2.id)!;
      expect(ws1After.rootPane.type).toBe('branch'); // active ws split
      expect(ws2After.rootPane.type).toBe('leaf');    // background untouched
    });
  });

  describe('closePane', () => {
    it('keeps sizes[] aligned with children when a 3-child branch loses its middle pane', () => {
      // A 3-child branch is the only shape where the misalignment is visible:
      // 2 children collapse the branch away, so `sizes` is discarded with it.
      const ws = getActiveWorkspace(store);
      const a = ws.rootPane.id;
      const b = store.getState().splitPane(a, 'horizontal') as string;
      store.getState().splitPane(b, 'horizontal');

      // Flatten to one branch with three leaves and uneven sizes, which is what
      // a user produces by dragging the separators after two splits.
      const rootBranchId = getActiveWorkspace(store).rootPane.id;
      const leaves = getLeafPanes(getActiveWorkspace(store).rootPane).map((l) => l.id);
      store.setState((s) => {
        const w = s.workspaces.find((x) => x.id === s.activeWorkspaceId)!;
        w.rootPane = {
          id: rootBranchId,
          type: 'branch',
          direction: 'horizontal',
          children: leaves.map((id) => findPane(w.rootPane, id)!),
          sizes: [20, 50, 30],
        };
      });

      store.getState().closePane(leaves[1]);

      const root = getActiveWorkspace(store).rootPane;
      expect(root.type).toBe('branch');
      if (root.type === 'branch') {
        expect(root.children.map((c) => c.id)).toEqual([leaves[0], leaves[2]]);
        expect(root.sizes).toHaveLength(2);
        expect(root.sizes!.reduce((sum, s) => sum + s, 0)).toBeCloseTo(100);
        // The survivors keep their 20:30 ratio, renormalized to 40:60.
        expect(root.sizes![0]).toBeCloseTo(40);
        expect(root.sizes![1]).toBeCloseTo(60);
      }
    });

    it('closes a pane in a non-active workspace via the workspaceId parameter', () => {
      const ws1 = getActiveWorkspace(store);
      const ws2 = createWorkspace('Other');
      store.setState((s) => { s.workspaces.push(ws2); });

      // Build a 2-pane tree inside ws2 (splitPane operates on the active
      // workspace), then return focus to ws1 so ws2 is a background workspace.
      store.setState((s) => { s.activeWorkspaceId = ws2.id; });
      store.getState().splitPane(ws2.rootPane.id, 'horizontal');
      store.setState((s) => { s.activeWorkspaceId = ws1.id; });

      const ws2Split = store.getState().workspaces.find((w) => w.id === ws2.id)!;
      expect(ws2Split.rootPane.type).toBe('branch');
      if (ws2Split.rootPane.type !== 'branch') return;
      const childId = ws2Split.rootPane.children[0].id;

      store.getState().closePane(childId, ws2.id);

      const ws2After = store.getState().workspaces.find((w) => w.id === ws2.id)!;
      expect(ws2After.rootPane.type).toBe('leaf');
      // The active workspace must be untouched.
      expect(store.getState().activeWorkspaceId).toBe(ws1.id);
      expect(getActiveWorkspace(store).rootPane.type).toBe('leaf');
    });

    it('without workspaceId, a non-active workspace pane is a no-op (the asymmetry guard)', () => {
      const ws1 = getActiveWorkspace(store);
      const ws2 = createWorkspace('Other');
      store.setState((s) => { s.workspaces.push(ws2); });
      store.setState((s) => { s.activeWorkspaceId = ws2.id; });
      store.getState().splitPane(ws2.rootPane.id, 'horizontal');
      store.setState((s) => { s.activeWorkspaceId = ws1.id; });

      const ws2Split = store.getState().workspaces.find((w) => w.id === ws2.id)!;
      if (ws2Split.rootPane.type !== 'branch') throw new Error('expected branch');

      store.getState().closePane(ws2Split.rootPane.children[0].id);

      const ws2After = store.getState().workspaces.find((w) => w.id === ws2.id)!;
      expect(ws2After.rootPane.type).toBe('branch');
    });

    it('removes a leaf and collapses the parent branch', () => {
      const ws = getActiveWorkspace(store);
      const originalLeafId = ws.rootPane.id;

      // Split to create 2 panes
      store.getState().splitPane(originalLeafId, 'horizontal');
      const wsAfterSplit = getActiveWorkspace(store);
      expect(wsAfterSplit.rootPane.type).toBe('branch');

      // Close the first child (original leaf copy)
      if (wsAfterSplit.rootPane.type === 'branch') {
        const firstChildId = wsAfterSplit.rootPane.children[0].id;
        store.getState().closePane(firstChildId);

        const wsAfterClose = getActiveWorkspace(store);
        // Parent branch should have been collapsed, leaving the remaining leaf as root
        expect(wsAfterClose.rootPane.type).toBe('leaf');
      }
    });

    it('clears ring and cwd seed for EVERY leaf of a closed branch subtree, not just the branch id', () => {
      const ws = getActiveWorkspace(store);
      const a = ws.rootPane.id;
      const b = store.getState().splitPane(a, 'horizontal') as string;
      // Split b the other way so b becomes a nested branch with two leaves.
      const c = store.getState().splitPane(b, 'vertical') as string;
      const root = getActiveWorkspace(store).rootPane;
      if (root.type !== 'branch') throw new Error('expected a branch root');
      const subtree = root.children.find((ch) => ch.type === 'branch');
      if (!subtree) throw new Error('expected a nested branch');
      const subtreeLeafIds = getLeafPanes(subtree).map((l) => l.id);
      expect(subtreeLeafIds).toEqual(expect.arrayContaining([b, c]));

      store.setState((s) => {
        for (const id of [a, ...subtreeLeafIds]) {
          s.paneNotificationRing[id] = 'glow';
          s.splitCwdSeed[id] = 'D:\\seed';
        }
      });

      store.getState().closePane(subtree.id);

      for (const id of subtreeLeafIds) {
        expect(store.getState().paneNotificationRing[id]).toBeUndefined();
        expect(store.getState().splitCwdSeed[id]).toBeUndefined();
      }
      // The surviving pane's state is untouched.
      expect(store.getState().paneNotificationRing[a]).toBe('glow');
      expect(store.getState().splitCwdSeed[a]).toBe('D:\\seed');
    });

    it('on root pane does nothing (cannot close root)', () => {
      const ws = getActiveWorkspace(store);
      const rootId = ws.rootPane.id;

      store.getState().closePane(rootId);

      const wsAfter = getActiveWorkspace(store);
      expect(wsAfter.rootPane.id).toBe(rootId);
      expect(wsAfter.rootPane.type).toBe('leaf');
    });
  });

  describe('focusPaneDirection', () => {
    it('does nothing with only 1 pane', () => {
      const ws = getActiveWorkspace(store);
      const activeId = ws.activePaneId;

      store.getState().focusPaneDirection('right');

      const wsAfter = getActiveWorkspace(store);
      expect(wsAfter.activePaneId).toBe(activeId);
    });

    it('moves to adjacent sibling in aligned direction', () => {
      const ws = getActiveWorkspace(store);
      store.getState().splitPane(ws.rootPane.id, 'horizontal');

      const wsAfterSplit = getActiveWorkspace(store);
      const leaves = getLeafPanes(wsAfterSplit.rootPane);
      expect(leaves).toHaveLength(2);

      // After split, active pane should be the new (second) pane
      const activeBeforeMove = wsAfterSplit.activePaneId;
      expect(activeBeforeMove).toBe(leaves[1].id);

      // Move left should go to the first pane
      store.getState().focusPaneDirection('left');
      const wsAfterMove = getActiveWorkspace(store);
      expect(wsAfterMove.activePaneId).toBe(leaves[0].id);
    });

    it('stays at current pane when no neighbor in direction (no wrap)', () => {
      const ws = getActiveWorkspace(store);
      store.getState().splitPane(ws.rootPane.id, 'vertical');

      const wsAfterSplit = getActiveWorkspace(store);
      const leaves = getLeafPanes(wsAfterSplit.rootPane);

      // Active is leaves[1] (last pane). Move down should stay (no wrap-around)
      store.getState().focusPaneDirection('down');
      const wsAfterMove = getActiveWorkspace(store);
      expect(wsAfterMove.activePaneId).toBe(leaves[1].id);
    });

    // #1147 — the repro: a 2×2 grid built as two vertical columns. The old
    // tree-order walk sent focusLeft from TR to the sibling column's LAST
    // leaf (BL); geometric navigation must land on the row-aligned TL.
    const build2x2 = (): { tl: string; bl: string; tr: string; br: string } => {
      const ws = getActiveWorkspace(store);
      store.getState().splitPane(ws.rootPane.id, 'horizontal'); // [L, R]
      let leaves = getLeafPanes(getActiveWorkspace(store).rootPane);
      const [left, right] = [leaves[0].id, leaves[1].id];
      store.getState().splitPane(left, 'vertical');  // L → [TL, BL]
      store.getState().splitPane(right, 'vertical'); // R → [TR, BR]
      leaves = getLeafPanes(getActiveWorkspace(store).rootPane);
      expect(leaves).toHaveLength(4);
      return { tl: left, bl: leaves[1].id, tr: right, br: leaves[3].id };
    };

    it('#1147 repro: focusLeft from TR of a 2×2 grid lands on TL, not BL', () => {
      const { tl, tr } = build2x2();
      store.getState().setActivePane(tr);
      store.getState().focusPaneDirection('left');
      expect(getActiveWorkspace(store).activePaneId).toBe(tl);
    });

    it('#1147: focusRight from BL lands on BR; focusDown from TR lands on BR', () => {
      const { bl, tr, br } = build2x2();
      store.getState().setActivePane(bl);
      store.getState().focusPaneDirection('right');
      expect(getActiveWorkspace(store).activePaneId).toBe(br);

      store.getState().setActivePane(tr);
      store.getState().focusPaneDirection('down');
      expect(getActiveWorkspace(store).activePaneId).toBe(br);
    });

    it('#1147: custom sizes shift the perpendicular-overlap pick', () => {
      // Left column split 80/20, right column 20/80: from BR (tall, y 20–100)
      // moving left, BL (y 80–100, overlap 20) loses to TL? No — TL spans
      // y 0–80, overlap with BR (20–100) is 60 → TL wins. The tree-order
      // walk would have picked BL (last leaf) regardless.
      const { tl, bl, br } = build2x2();
      const ws = getActiveWorkspace(store);
      const root = ws.rootPane;
      if (root.type !== 'branch') throw new Error('expected branch root');
      const [leftCol, rightCol] = root.children;
      if (leftCol.type !== 'branch' || rightCol.type !== 'branch') throw new Error('expected column branches');
      store.getState().updatePaneSizes(leftCol.id, [80, 20]);
      store.getState().updatePaneSizes(rightCol.id, [20, 80]);

      store.getState().setActivePane(br);
      store.getState().focusPaneDirection('left');
      expect(getActiveWorkspace(store).activePaneId).toBe(tl);

      store.getState().setActivePane(bl);
      store.getState().focusPaneDirection('right');
      expect(getActiveWorkspace(store).activePaneId).toBe(br);
    });

    it('#1147: sizes that do not sum to 100 are treated as ratios (flexGrow parity)', () => {
      // The screen renders sizes as flexGrow RATIOS, so [150, 50] means 75/25
      // — the rects must agree or the far neighbour falls out of the
      // direction filter and focus gets stuck.
      const { tl, tr } = build2x2();
      const ws = getActiveWorkspace(store);
      const root = ws.rootPane;
      if (root.type !== 'branch') throw new Error('expected branch root');
      store.getState().updatePaneSizes(root.id, [150, 50]);

      store.getState().setActivePane(tr);
      store.getState().focusPaneDirection('left');
      expect(getActiveWorkspace(store).activePaneId).toBe(tl);
    });

    it('#1147: moveActivePaneDirection shares the geometric pick (TR moved left displaces TL)', () => {
      const { tl, tr } = build2x2();
      store.getState().setActivePane(tr);
      const moved = store.getState().moveActivePaneDirection('left');
      expect(moved).toBe(true);
      // The displaced neighbour must have been TL (row-aligned), not BL: the
      // moved pane lands on TL's left edge, so TL is now to its right.
      store.getState().focusPaneDirection('right');
      expect(getActiveWorkspace(store).activePaneId).toBe(tl);
    });
  });

  describe('cyclePane', () => {
    it('does nothing with only 1 pane', () => {
      const ws = getActiveWorkspace(store);
      const activeId = ws.activePaneId;

      store.getState().cyclePane('next');
      expect(getActiveWorkspace(store).activePaneId).toBe(activeId);

      store.getState().cyclePane('prev');
      expect(getActiveWorkspace(store).activePaneId).toBe(activeId);
    });

    it('next moves to the next leaf in tree order', () => {
      const ws = getActiveWorkspace(store);
      const rootId = ws.rootPane.id;

      // Split twice → 3 leaves total. Tree shape after each split:
      //   Step 1 (split rootId horizontally):  [originalCopy, A]    active = A
      //   Step 2 (split A horizontally):       [originalCopy, [A, B]]  active = B
      store.getState().splitPane(rootId, 'horizontal');
      const wsAfterFirst = getActiveWorkspace(store);
      store.getState().splitPane(wsAfterFirst.activePaneId, 'horizontal');

      const wsAfter = getActiveWorkspace(store);
      const leaves = getLeafPanes(wsAfter.rootPane);
      expect(leaves).toHaveLength(3);

      // Active is the last leaf (B). next → wrap to leaves[0].
      expect(wsAfter.activePaneId).toBe(leaves[2].id);
      store.getState().cyclePane('next');
      expect(getActiveWorkspace(store).activePaneId).toBe(leaves[0].id);

      // next again → leaves[1], then leaves[2].
      store.getState().cyclePane('next');
      expect(getActiveWorkspace(store).activePaneId).toBe(leaves[1].id);
      store.getState().cyclePane('next');
      expect(getActiveWorkspace(store).activePaneId).toBe(leaves[2].id);
    });

    it('prev cycles backwards and wraps from first to last', () => {
      const ws = getActiveWorkspace(store);
      const rootId = ws.rootPane.id;

      store.getState().splitPane(rootId, 'horizontal');
      const wsAfterFirst = getActiveWorkspace(store);
      store.getState().splitPane(wsAfterFirst.activePaneId, 'vertical');

      const wsAfter = getActiveWorkspace(store);
      const leaves = getLeafPanes(wsAfter.rootPane);
      expect(leaves).toHaveLength(3);

      // Snap to leaves[0] then go prev → wraps to leaves[leaves.length - 1].
      store.getState().setActivePane(leaves[0].id);
      store.getState().cyclePane('prev');
      expect(getActiveWorkspace(store).activePaneId).toBe(leaves[leaves.length - 1].id);

      // prev again walks toward the front.
      store.getState().cyclePane('prev');
      expect(getActiveWorkspace(store).activePaneId).toBe(leaves[leaves.length - 2].id);
    });
  });

  describe('splitPane — leaf cap', () => {
    // Workspace starts with 1 leaf; each split adds exactly 1 leaf, so
    // (MAX_PANES_PER_WORKSPACE - 1) splits brings us right to the cap.
    it('allows splits up to MAX_PANES_PER_WORKSPACE leaves', () => {
      for (let i = 0; i < MAX_PANES_PER_WORKSPACE - 1; i++) {
        const ws = getActiveWorkspace(store);
        const ok = store.getState().splitPane(ws.activePaneId, 'horizontal');
        // Active-ws split: the new leaf becomes the active pane, so the returned
        // id equals the post-split activePaneId.
        expect(ok).toBe(getActiveWorkspace(store).activePaneId);
      }
      const wsAfter = getActiveWorkspace(store);
      expect(getLeafPanes(wsAfter.rootPane)).toHaveLength(MAX_PANES_PER_WORKSPACE);
      expect(store.getState().pushToast).not.toHaveBeenCalled();
    });

    it('returns false, no-ops the tree, and toasts once at the cap', () => {
      for (let i = 0; i < MAX_PANES_PER_WORKSPACE - 1; i++) {
        const ws = getActiveWorkspace(store);
        store.getState().splitPane(ws.activePaneId, 'horizontal');
      }
      const wsAtCap = getActiveWorkspace(store);
      const leavesAtCap = getLeafPanes(wsAtCap.rootPane).map((l) => l.id);

      const ok = store.getState().splitPane(wsAtCap.activePaneId, 'horizontal');
      expect(ok).toBe(false);

      const wsAfter = getActiveWorkspace(store);
      const leavesAfter = getLeafPanes(wsAfter.rootPane).map((l) => l.id);
      expect(leavesAfter).toEqual(leavesAtCap); // tree unchanged
      expect(store.getState().pushToast).toHaveBeenCalledTimes(1);
      const arg = store.getState().pushToast.mock.calls[0][0] as { level: string; message: string };
      expect(arg.level).toBe('warn');
      expect(arg.message).toContain(String(MAX_PANES_PER_WORKSPACE));
    });
  });

  describe('surfaceStoppedBy (an interrupted turn\'s "stopped by")', () => {
    it('stands through idle, waiting, byte-rate running and the focus clear, and goes with the next turn', () => {
      const st = () => store.getState();
      st().setSurfaceAgentStatus('pty-1', 'idle');
      st().setSurfaceStoppedBy('pty-1', 'session');
      st().setSurfaceAgentStatus('pty-1', 'waiting');
      st().setSurfaceAgentStatus('pty-1', null);
      // Typing the next prompt echoes bytes: a byte-rate running, no turn.
      st().setSurfaceAgentStatus('pty-1', 'running');
      st().setSurfaceAgentStatus('pty-1', 'idle');
      expect(st().surfaceStoppedBy['pty-1']).toBe('session');
      st().markSurfaceTurnOpen('pty-1');
      expect(st().surfaceStoppedBy['pty-1']).toBeUndefined();

      st().setSurfaceStoppedBy('pty-1', 'user');
      st().setSurfaceAgentStatus('pty-1', 'complete');
      expect(st().surfaceStoppedBy['pty-1']).toBeUndefined();
    });
  });

  describe('setSurfaceAgentStatus (B8: completed-terminal blink)', () => {
    it('stores attention statuses (complete / waiting / awaiting_input / error)', () => {
      store.getState().setSurfaceAgentStatus('pty-1', 'complete');
      store.getState().setSurfaceAgentStatus('pty-2', 'waiting');
      store.getState().setSurfaceAgentStatus('pty-3', 'awaiting_input');
      // 'error' is a turn that DIED on an API error. Dropping it here made a
      // background worker's failed turn invisible: the fleet selector read the
      // pane as idle and the deck's level snapshot never saw it.
      store.getState().setSurfaceAgentStatus('pty-4', 'error');
      const map = store.getState().surfaceAgentStatus;
      expect(map['pty-1']).toBe('complete');
      expect(map['pty-2']).toBe('waiting');
      expect(map['pty-3']).toBe('awaiting_input');
      expect(map['pty-4']).toBe('error');
    });

    it('stamps the turn end once per turn, keeps it through the focus clear, drops it when a turn opens', () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_000);
        store.getState().setSurfaceAgentStatus('pty-1', 'complete');
        vi.setSystemTime(5_000);
        store.getState().setSurfaceAgentStatus('pty-1', null);
        store.getState().setSurfaceAgentStatus('pty-1', 'complete');
        expect(store.getState().surfaceTurnEndAt['pty-1']).toBe(1_000);
        store.getState().markSurfaceTurnOpen('pty-1');
        expect(store.getState().surfaceTurnEndAt['pty-1']).toBeUndefined();
        vi.setSystemTime(9_000);
        store.getState().setSurfaceAgentStatus('pty-1', 'complete');
        expect(store.getState().surfaceTurnEndAt['pty-1']).toBe(9_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('clears the entry on running / idle (non-attention statuses)', () => {
      store.getState().setSurfaceAgentStatus('pty-1', 'complete');
      store.getState().setSurfaceAgentStatus('pty-1', 'running');
      expect(store.getState().surfaceAgentStatus['pty-1']).toBeUndefined();

      store.getState().setSurfaceAgentStatus('pty-2', 'awaiting_input');
      store.getState().setSurfaceAgentStatus('pty-2', 'idle');
      expect(store.getState().surfaceAgentStatus['pty-2']).toBeUndefined();
    });

    it('clears the entry on null (pane focused / seen)', () => {
      store.getState().setSurfaceAgentStatus('pty-1', 'complete');
      store.getState().setSurfaceAgentStatus('pty-1', null);
      expect(store.getState().surfaceAgentStatus['pty-1']).toBeUndefined();
    });

    it('ignores an empty ptyId', () => {
      store.getState().setSurfaceAgentStatus('', 'complete');
      expect(store.getState().surfaceAgentStatus['']).toBeUndefined();
    });

    it('markSurfaceRunning stamps the freshness clock WITHOUT an activity string', () => {
      // Byte-based 'running' has no tool name — it must light the dot (via
      // surfaceActivityAt) but leave surfaceActivity empty (raw-tail fallback).
      store.getState().markSurfaceRunning('pty-b');
      expect(store.getState().surfaceActivityAt['pty-b']).toBeGreaterThan(0);
      expect(store.getState().surfaceActivity['pty-b']).toBeUndefined();
    });

    it('markSurfaceRunning ignores an empty ptyId', () => {
      store.getState().markSurfaceRunning('');
      expect(store.getState().surfaceActivityAt['']).toBeUndefined();
    });

    it('overwrites an existing attention status with a newer attention status', () => {
      store.getState().setSurfaceAgentStatus('pty-1', 'waiting');
      store.getState().setSurfaceAgentStatus('pty-1', 'complete');
      expect(store.getState().surfaceAgentStatus['pty-1']).toBe('complete');
    });
  });

  // Issue #182: split/close must keep the zoom state coherent. zoomedPaneId
  // lives in uiSlice; the pane mutations below clear it via the shared
  // StoreState, so the test store injects it with setState.
  describe('pane zoom coherence (issue #182)', () => {
    it('splitPane un-zooms when the zoomed pane is in the target workspace', () => {
      const ws = getActiveWorkspace(store);
      const rootId = ws.rootPane.id;
      store.setState({ zoomedPaneId: rootId });

      store.getState().splitPane(rootId, 'horizontal');

      expect(store.getState().zoomedPaneId).toBeNull();
    });

    it('splitPane keeps a zoom that belongs to a different workspace', () => {
      const ws = getActiveWorkspace(store);
      store.setState({ zoomedPaneId: 'pane-elsewhere' });

      store.getState().splitPane(ws.rootPane.id, 'horizontal');

      expect(store.getState().zoomedPaneId).toBe('pane-elsewhere');
    });

    it('closePane clears the zoom when closing the zoomed pane', () => {
      const ws = getActiveWorkspace(store);
      store.getState().splitPane(ws.rootPane.id, 'horizontal');
      const leaves = getLeafPanes(getActiveWorkspace(store).rootPane);
      const target = leaves[1].id;
      store.setState({ zoomedPaneId: target });

      store.getState().closePane(target);

      expect(store.getState().zoomedPaneId).toBeNull();
    });

    it('closePane keeps the zoom when closing a different pane', () => {
      const ws = getActiveWorkspace(store);
      store.getState().splitPane(ws.rootPane.id, 'horizontal');
      const leaves = getLeafPanes(getActiveWorkspace(store).rootPane);
      store.setState({ zoomedPaneId: leaves[0].id });

      store.getState().closePane(leaves[1].id);

      expect(store.getState().zoomedPaneId).toBe(leaves[0].id);
    });
  });

  // Part A — per-surface agent identity map.
  describe('surfaceAgent', () => {
    it('stores name + status keyed by ptyId', () => {
      store.getState().setSurfaceAgent('pty-1', 'Claude Code', 'waiting');
      expect(store.getState().surfaceAgent['pty-1']).toEqual({ name: 'Claude Code', status: 'waiting' });
    });

    it('keeps the known name when a later update carries an empty name (running broadcast)', () => {
      store.getState().setSurfaceAgent('pty-1', 'Codex CLI', 'running');
      store.getState().setSurfaceAgent('pty-1', '', 'running'); // ActivityMonitor running, name not yet gated
      expect(store.getState().surfaceAgent['pty-1']).toEqual({ name: 'Codex CLI', status: 'running' });
    });

    it('updates only the status when a status-only update arrives for a known agent', () => {
      store.getState().setSurfaceAgent('pty-1', 'Claude Code', 'running');
      store.getState().setSurfaceAgent('pty-1', undefined, 'complete');
      expect(store.getState().surfaceAgent['pty-1']).toEqual({ name: 'Claude Code', status: 'complete' });
    });

    it('does nothing when no name is known yet (no entry created)', () => {
      store.getState().setSurfaceAgent('pty-x', '', 'running');
      store.getState().setSurfaceAgent('pty-x', undefined, 'waiting');
      expect(store.getState().surfaceAgent['pty-x']).toBeUndefined();
    });

    it('clearSurfaceAgent removes the entry', () => {
      store.getState().setSurfaceAgent('pty-1', 'Claude Code', 'running');
      store.getState().clearSurfaceAgent('pty-1');
      expect(store.getState().surfaceAgent['pty-1']).toBeUndefined();
    });

    it('closePane auto-clears surfaceAgent for every surface under the closed subtree (leak-prevention)', () => {
      const ws = getActiveWorkspace(store);
      const rootLeafId = getLeafPanes(ws.rootPane)[0].id;
      store.getState().splitPane(rootLeafId, 'horizontal');
      const closing = getLeafPanes(getActiveWorkspace(store).rootPane)[1];
      // Give the closing pane a terminal surface with a known ptyId (a freshly
      // split leaf is empty until AppLayout funnels a PTY in the real app).
      store.setState((s) => {
        const leaf = getLeafPanes(s.workspaces[0].rootPane).find((l) => l.id === closing.id);
        if (leaf) leaf.surfaces.push({ id: 'surf-ct', ptyId: 'pty-closetest', title: 'x', shell: '', cwd: '', surfaceType: 'terminal' } as Surface);
      });
      store.getState().setSurfaceAgent('pty-closetest', 'Claude Code', 'running');
      expect(store.getState().surfaceAgent['pty-closetest']).toBeTruthy();
      store.getState().closePane(closing.id);
      expect(store.getState().surfaceAgent['pty-closetest']).toBeUndefined();
    });
  });

  // Fleet View per-pane activity line (fleet-activity-line-hook). Transient
  // per-ptyId map; main supplies an already-sanitized + throttled string.
  describe('surfaceActivity', () => {
    it('stores the activity string keyed by ptyId', () => {
      store.getState().setSurfaceActivity('pty-1', '✎ fleet.ts');
      expect(store.getState().surfaceActivity['pty-1']).toBe('✎ fleet.ts');
    });

    it('overwrites an existing entry with a newer activity', () => {
      store.getState().setSurfaceActivity('pty-1', '→ types.ts');
      store.getState().setSurfaceActivity('pty-1', '$ npm test');
      expect(store.getState().surfaceActivity['pty-1']).toBe('$ npm test');
    });

    it('clears the entry on null or empty string', () => {
      store.getState().setSurfaceActivity('pty-1', '$ build');
      store.getState().setSurfaceActivity('pty-1', null);
      expect(store.getState().surfaceActivity['pty-1']).toBeUndefined();

      store.getState().setSurfaceActivity('pty-2', '$ build');
      store.getState().setSurfaceActivity('pty-2', '');
      expect(store.getState().surfaceActivity['pty-2']).toBeUndefined();
    });

    it('ignores an empty ptyId', () => {
      store.getState().setSurfaceActivity('', '$ ghost');
      expect(store.getState().surfaceActivity['']).toBeUndefined();
    });

    it('closePane auto-clears surfaceActivity for every surface under the closed subtree (the real teardown site)', () => {
      const ws = getActiveWorkspace(store);
      const rootLeafId = getLeafPanes(ws.rootPane)[0].id;
      store.getState().splitPane(rootLeafId, 'horizontal');
      const closing = getLeafPanes(getActiveWorkspace(store).rootPane)[1];
      store.setState((s) => {
        const leaf = getLeafPanes(s.workspaces[0].rootPane).find((l) => l.id === closing.id);
        if (leaf) leaf.surfaces.push({ id: 'surf-act', ptyId: 'pty-act', title: 'x', shell: '', cwd: '', surfaceType: 'terminal' } as Surface);
      });
      store.getState().setSurfaceActivity('pty-act', '✎ fleet.ts');
      expect(store.getState().surfaceActivity['pty-act']).toBe('✎ fleet.ts');
      store.getState().closePane(closing.id);
      expect(store.getState().surfaceActivity['pty-act']).toBeUndefined();
      expect(store.getState().surfaceLastActivity['pty-act']).toBeUndefined();
    });

    it('keeps the last activity past the turn-boundary clear, so a finished row can say what it did', () => {
      store.getState().setSurfaceActivity('pty-1', '→ types.ts');
      store.getState().setSurfaceActivity('pty-1', '$ npm test');
      // Stop / SessionStart / StopFailure send '' — the live line goes, the last one stays.
      store.getState().setSurfaceActivity('pty-1', '');
      expect(store.getState().surfaceActivity['pty-1']).toBeUndefined();
      expect(store.getState().surfaceLastActivity['pty-1']).toBe('$ npm test');
      // The next turn's first tool replaces it.
      store.getState().setSurfaceActivity('pty-1', '✎ fleet.ts');
      expect(store.getState().surfaceLastActivity['pty-1']).toBe('✎ fleet.ts');
    });

    it('a session start (/clear, a restarted agent) drops the retained line', () => {
      store.getState().setSurfaceActivity('pty-1', '$ npm test');
      store.getState().setSurfaceActivity('pty-1', '');
      store.getState().clearSurfaceLastActivity('pty-1');
      expect(store.getState().surfaceLastActivity['pty-1']).toBeUndefined();
    });
  });

  // The two transient maps that were still leaking at this teardown site: a
  // closed subtree left dead surfacePorts / surfaceAgentStatus entries behind,
  // so a REUSED ptyId inherited the previous pane's status.
  describe('surfacePorts / surfaceAgentStatus teardown', () => {
    it('closePane clears BOTH maps for every surface under the closed subtree', () => {
      const ws = getActiveWorkspace(store);
      const rootLeafId = getLeafPanes(ws.rootPane)[0].id;
      store.getState().splitPane(rootLeafId, 'horizontal');
      const closing = getLeafPanes(getActiveWorkspace(store).rootPane)[1];
      store.setState((s) => {
        const leaf = getLeafPanes(s.workspaces[0].rootPane).find((l) => l.id === closing.id);
        if (leaf) {
          leaf.surfaces.push({ id: 'surf-p1', ptyId: 'pty-leak-1', title: 'x', shell: '', cwd: '', surfaceType: 'terminal' } as Surface);
          leaf.surfaces.push({ id: 'surf-p2', ptyId: 'pty-leak-2', title: 'y', shell: '', cwd: '', surfaceType: 'terminal' } as Surface);
        }
        s.surfacePorts['pty-leak-1'] = [5173];
        s.surfacePorts['pty-leak-2'] = [8080];
        s.surfaceAgentStatus['pty-leak-1'] = 'awaiting_input';
        s.surfaceAgentStatus['pty-leak-2'] = 'running';
        // A surface OUTSIDE the closed subtree must survive.
        s.surfacePorts['pty-keep'] = [4000];
        s.surfaceAgentStatus['pty-keep'] = 'complete';
      });

      store.getState().closePane(closing.id);

      const state = store.getState();
      expect(state.surfacePorts['pty-leak-1']).toBeUndefined();
      expect(state.surfacePorts['pty-leak-2']).toBeUndefined();
      expect(state.surfaceAgentStatus['pty-leak-1']).toBeUndefined();
      expect(state.surfaceAgentStatus['pty-leak-2']).toBeUndefined();
      expect(state.surfacePorts['pty-keep']).toEqual([4000]);
      expect(state.surfaceAgentStatus['pty-keep']).toBe('complete');
    });
  });

  // [REGRESSION] surfaceActivity must NEVER be persisted. buildSessionData
  // (AppLayout.tsx) is an allowlist-by-construction whose return type is
  // SessionData; a field absent from SessionData therefore cannot be written to
  // session.json. This pins the contract two ways: (1) the SessionData type has
  // no `surfaceActivity` key (a @ts-expect-error fires if one is ever added),
  // mirroring how surfaceAgent / surfacePorts / surfaceAgentStatus are excluded;
  // (2) a representative persisted snapshot has no such key at runtime. If a
  // future edit adds surfaceActivity to either the allowlist or the type, this
  // breaks — exactly the regression the plan asks for.
  describe('surfaceActivity persistence exclusion (regression)', () => {
    it('is not a member of the SessionData persistence allowlist', () => {
      // A representative persisted snapshot (what buildSessionData returns, which
      // is typed SessionData). The transient per-ptyId maps — surfaceActivity,
      // surfaceAgent, surfacePorts, surfaceAgentStatus — must not appear here.
      const persisted: SessionData = {
        workspaces: [],
        activeWorkspaceId: '',
        sidebarVisible: true,
      };
      expect(Object.keys(persisted)).not.toContain('surfaceActivity');
      expect(Object.keys(persisted)).not.toContain('surfaceAgent');
      expect(Object.keys(persisted)).not.toContain('surfacePorts');
    });

    it('is rejected by the SessionData type (compile-time allowlist guard)', () => {
      const probe = (): SessionData => ({
        workspaces: [],
        activeWorkspaceId: '',
        sidebarVisible: true,
        // @ts-expect-error — surfaceActivity is transient store state, NOT a
        // SessionData field. If this stops erroring, the transient map became
        // persistable (the regression this guard exists to catch).
        surfaceActivity: { 'pty-1': '✎ fleet.ts' },
      });
      expect(typeof probe).toBe('function');
    });
  });
});

// A pane blocked on a question must stop reading as blocked the moment it is
// demonstrably working again. Both review models flagged the original version,
// where the flag survived until the NEXT stop: a cross-pane orchestrator
// polling mid-turn would see one pane reported as running AND blocked.
describe('surfacePendingQuestion lifecycle', () => {
  it('is cleared when tool activity shows the agent resumed', () => {
    const store = createTestStore();
    store.getState().setSurfacePendingQuestion('pty-1', '머지할까요');
    expect(store.getState().surfacePendingQuestion['pty-1']).toBe('머지할까요');

    store.getState().setSurfaceActivity('pty-1', '✎ fleet.ts');
    expect(store.getState().surfacePendingQuestion['pty-1']).toBeUndefined();
  });

  it('is cleared by the byte-based running signal (agents with no tool hooks)', () => {
    const store = createTestStore();
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    store.getState().markSurfaceRunning('pty-1');
    expect(store.getState().surfacePendingQuestion['pty-1']).toBeUndefined();
  });

  it('is kept by an Agent Teams teammate\'s stamp, which touches nothing of the lead\'s', () => {
    const store = createTestStore();
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    store.getState().setSurfaceAgentStatus('pty-1', 'complete');
    store.getState().markSurfaceTeammatesWorking('pty-1');
    expect(store.getState().surfaceTeammatesAt['pty-1']).toBeGreaterThan(0);
    expect(store.getState().surfaceActivityAt['pty-1']).toBeUndefined();
    expect(store.getState().surfacePendingQuestion['pty-1']).toBe('Shall I merge?');
    expect(store.getState().surfaceAgentStatus['pty-1']).toBe('complete');
  });

  it('an empty write clears it (every stop writes the field)', () => {
    const store = createTestStore();
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    store.getState().setSurfacePendingQuestion('pty-1', '');
    expect(store.getState().surfacePendingQuestion['pty-1']).toBeUndefined();
  });

  it('clearing activity does NOT clear it — a finished turn can still be asking', () => {
    // `activity: ''` is the turn-end clear; the question set by that same stop
    // must survive it.
    const store = createTestStore();
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    store.getState().setSurfaceActivity('pty-1', '');
    expect(store.getState().surfacePendingQuestion['pty-1']).toBe('Shall I merge?');
  });

  // #1176 — seen markers ride the question lifecycle.
  it('markSurfaceQuestionSeen records the CURRENT question text only', () => {
    const store = createTestStore();
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    store.getState().markSurfaceQuestionSeen('pty-1');
    expect(store.getState().surfaceQuestionSeen['pty-1']).toBe('Shall I merge?');
    // A no-op without a live question — a stale marker would glow-drop a
    // FUTURE question the user never saw.
    store.getState().markSurfaceQuestionSeen('pty-2');
    expect(store.getState().surfaceQuestionSeen['pty-2']).toBeUndefined();
  });

  it('a NEW question text is unseen again (the marker still names the old one)', () => {
    const store = createTestStore();
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    store.getState().markSurfaceQuestionSeen('pty-1');
    store.getState().setSurfacePendingQuestion('pty-1', 'Delete the repo?');
    expect(store.getState().surfaceQuestionSeen['pty-1']).toBe('Shall I merge?');
    // Text mismatch → the selector treats the new question as unseen.
  });

  it('the marker dies with the question on every clear path', () => {
    const store = createTestStore();
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    store.getState().markSurfaceQuestionSeen('pty-1');

    store.getState().setSurfaceActivity('pty-1', '✎ fleet.ts');
    expect(store.getState().surfaceQuestionSeen['pty-1']).toBeUndefined();

    store.getState().setSurfacePendingQuestion('pty-1', 'Again?');
    store.getState().markSurfaceQuestionSeen('pty-1');
    store.getState().markSurfaceRunning('pty-1');
    expect(store.getState().surfaceQuestionSeen['pty-1']).toBeUndefined();

    store.getState().setSurfacePendingQuestion('pty-1', 'Once more?');
    store.getState().markSurfaceQuestionSeen('pty-1');
    store.getState().setSurfacePendingQuestion('pty-1', '');
    expect(store.getState().surfaceQuestionSeen['pty-1']).toBeUndefined();
  });
});

// Needs you → Dismiss: a question that needs no answer can be dismissed, and
// a re-delivery of the same text (reconnect, a re-read of the transcript after
// an app restart, a repeated stop payload) must not bring it back.
describe('dismissPendingQuestion', () => {
  it('clears the question and its seen marker, and records the dismissed text', () => {
    const store = createTestStore();
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    store.getState().markSurfaceQuestionSeen('pty-1');
    store.getState().dismissPendingQuestion('pty-1');
    expect(store.getState().surfacePendingQuestion['pty-1']).toBeUndefined();
    expect(store.getState().surfaceQuestionSeen['pty-1']).toBeUndefined();
    expect(store.getState().surfaceDismissedQuestion['pty-1']).toBe('Shall I merge?');
  });

  it('is a no-op without a pending question', () => {
    const store = createTestStore();
    store.getState().dismissPendingQuestion('pty-1');
    expect(store.getState().surfaceDismissedQuestion['pty-1']).toBeUndefined();
  });

  it('ignores a later delivery of the SAME question', () => {
    const store = createTestStore();
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    store.getState().dismissPendingQuestion('pty-1');
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    expect(store.getState().surfacePendingQuestion['pty-1']).toBeUndefined();
    expect(store.getState().surfaceDismissedQuestion['pty-1']).toBe('Shall I merge?');
  });

  it('shows a DIFFERENT question and drops the record', () => {
    const store = createTestStore();
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    store.getState().dismissPendingQuestion('pty-1');
    store.getState().setSurfacePendingQuestion('pty-1', 'Delete the branch?');
    expect(store.getState().surfacePendingQuestion['pty-1']).toBe('Delete the branch?');
    expect(store.getState().surfaceDismissedQuestion['pty-1']).toBeUndefined();
  });

  it("an empty-string clear drops the record, so the same text asked later shows", () => {
    const store = createTestStore();
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    store.getState().dismissPendingQuestion('pty-1');
    store.getState().setSurfacePendingQuestion('pty-1', '');
    expect(store.getState().surfaceDismissedQuestion['pty-1']).toBeUndefined();
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    expect(store.getState().surfacePendingQuestion['pty-1']).toBe('Shall I merge?');
  });

  it('shows the SAME question again when it is asked in a new turn', () => {
    const store = createTestStore();
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    store.getState().dismissPendingQuestion('pty-1');
    store.getState().markSurfaceTurnOpen('pty-1');
    expect(store.getState().surfaceDismissedQuestion['pty-1']).toBeUndefined();
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    expect(store.getState().surfacePendingQuestion['pty-1']).toBe('Shall I merge?');
  });

  it('keeps the SAME question dismissed when it is re-delivered without a new turn', () => {
    const store = createTestStore();
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    store.getState().dismissPendingQuestion('pty-1');
    // A reconnect redraw: byte-rate running, no prompt submit.
    store.getState().markSurfaceRunning('pty-1');
    store.getState().setSurfaceAgentStatus('pty-1', 'running');
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    expect(store.getState().surfacePendingQuestion['pty-1']).toBeUndefined();
    expect(store.getState().surfaceDismissedQuestion['pty-1']).toBe('Shall I merge?');
  });

  it('touches only the dismissed pane', () => {
    const store = createTestStore();
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    store.getState().setSurfacePendingQuestion('pty-2', 'Shall I merge?');
    store.getState().dismissPendingQuestion('pty-1');
    expect(store.getState().surfacePendingQuestion['pty-2']).toBe('Shall I merge?');
  });

  it('leaves a live permission dialog (awaiting_input) needing you', () => {
    const store = createTestStore();
    store.getState().setSurfaceAgent('pty-1', 'Claude Code', 'awaiting_input');
    store.getState().setSurfaceAgentStatus('pty-1', 'awaiting_input');
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    store.getState().dismissPendingQuestion('pty-1');
    const state = store.getState();
    expect(state.surfaceAgent['pty-1']?.status).toBe('awaiting_input');
    expect(state.surfaceAgentStatus['pty-1']).toBe('awaiting_input');
    expect(surfaceAttentionStatus({ ...state, usageLimitWaiting: {} }, 'pty-1')).toBe('awaiting_input');
  });
});

describe('surfaceLastMessage', () => {
  it('stores the text per ptyId, clears on an empty write, and dies with closePane', () => {
    const store = createTestStore();
    store.getState().setSurfaceLastMessage('pty-1', 'Merged as 08be43f.');
    expect(store.getState().surfaceLastMessage['pty-1']).toBe('Merged as 08be43f.');
    // Every turn boundary writes the field; '' is the clear.
    store.getState().setSurfaceLastMessage('pty-1', '');
    expect(store.getState().surfaceLastMessage['pty-1']).toBeUndefined();

    const ws = getActiveWorkspace(store);
    const rootLeafId = getLeafPanes(ws.rootPane)[0].id;
    store.getState().splitPane(rootLeafId, 'horizontal');
    const closing = getLeafPanes(getActiveWorkspace(store).rootPane)[1];
    store.setState((s) => {
      const leaf = getLeafPanes(s.workspaces[0].rootPane).find((l) => l.id === closing.id);
      if (leaf) leaf.surfaces.push({ id: 'surf-lm', ptyId: 'pty-lm', title: 'x', shell: '', cwd: '', surfaceType: 'terminal' } as Surface);
    });
    store.getState().setSurfaceLastMessage('pty-lm', 'Done.');
    store.getState().closePane(closing.id);
    // A reused ptyId must not inherit a closed pane's text.
    expect(store.getState().surfaceLastMessage['pty-lm']).toBeUndefined();
  });
});

describe('teardownPaneScopedState', () => {
  function makeState() {
    return {
      paneLabel: { 'p-1': 'label', 'p-2': 'other' } as Record<string, string>,
      paneRole: { 'p-1': 'role' } as Record<string, string>,
      sidebarTaskGroupExpanded: {
        [paneTaskFoldKey('ws-1', 'p-1')]: true,
        [paneTaskFoldKey('ws-1', 'p-2')]: true,
      } as Record<string, boolean>,
      paneNotificationRing: { 'p-1': 'flash' } as Record<string, 'flash' | 'glow'>,
      splitCwdSeed: { 'p-1': 'D:\\proj' } as Record<string, string>,
      zoomedPaneId: 'p-1' as string | null,
      surfaceAgent: { 'pty-1': { name: 'Claude Code', status: 'running' } } as Record<string, unknown>,
      surfaceActivity: { 'pty-1': 'reading' } as Record<string, string>,
    };
  }

  it('drops per-pane state for the leaf and leaves per-ptyId maps intact', () => {
    const state = makeState();
    teardownPaneScopedState(state as never, 'ws-1', 'p-1');

    expect(state.paneLabel).toEqual({ 'p-2': 'other' });
    expect(state.paneRole).toEqual({});
    expect(state.sidebarTaskGroupExpanded).toEqual({ [paneTaskFoldKey('ws-1', 'p-2')]: true });
    expect(state.paneNotificationRing).toEqual({});
    expect(state.splitCwdSeed).toEqual({});
    expect(state.zoomedPaneId).toBeNull();
    // Per-ptyId state belongs to the surface, not the pane — a moved tab keeps it.
    expect(state.surfaceAgent['pty-1']).toBeTruthy();
    expect(state.surfaceActivity['pty-1']).toBe('reading');
  });

  it('keeps the zoom when another pane is zoomed', () => {
    const state = makeState();
    state.zoomedPaneId = 'p-2';
    teardownPaneScopedState(state as never, 'ws-1', 'p-1');
    expect(state.zoomedPaneId).toBe('p-2');
  });

  it('tolerates a state with none of the maps (minimal test harnesses)', () => {
    const state: Record<string, unknown> = {};
    expect(() => teardownPaneScopedState(state as never, 'ws-1', 'p-1')).not.toThrow();
    expect(state).toEqual({});
  });
});
