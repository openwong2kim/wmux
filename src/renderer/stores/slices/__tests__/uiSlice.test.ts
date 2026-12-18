import { describe, it, expect, beforeEach, vi } from 'vitest';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { createUISlice, siteGuidesAutoEnablePatch, fleetChangedSinceSeen, type UISlice } from '../uiSlice';
import { createSchedulesSlice, type SchedulesSlice } from '../schedulesSlice';

// Mock browser APIs that uiSlice touches
vi.mock('../../../i18n', () => ({
  setLocale: vi.fn(),
}));

vi.mock('../../../themes', () => ({
  applyCustomCssVars: vi.fn(),
  clearCustomCssVars: vi.fn(),
  DEFAULT_CUSTOM_THEME: {},
}));

// Mock DOM and electronAPI globals
const mockDocument = { documentElement: { setAttribute: vi.fn() } };
Object.defineProperty(globalThis, 'document', { value: mockDocument, writable: true });
Object.defineProperty(globalThis, 'window', {
  value: {
    electronAPI: {
      settings: {
        setToastEnabled: vi.fn(),
        setAutoUpdateEnabled: vi.fn(),
        setMutedNotificationCategories: vi.fn(),
      },
    },
  },
  writable: true,
});

type TestState = UISlice;

function createTestStore() {
  return create<TestState>()(
    immer((...args) => ({
      // @ts-expect-error — minimal test store doesn't match full StoreState
      ...createUISlice(...args),
    }))
  );
}

describe('UISlice — prefix mode', () => {
  let store: ReturnType<typeof createTestStore>;

  beforeEach(() => {
    store = createTestStore();
  });

  it('setPrefixMode(true) sets prefixMode to true', () => {
    store.getState().setPrefixMode(true);
    expect(store.getState().prefixMode).toBe(true);
  });

  it('setPrefixMode(false) clears prefixMode AND prefixError', () => {
    // Set up some state first
    store.getState().setPrefixMode(true);
    store.getState().setPrefixError('unknown key');
    expect(store.getState().prefixMode).toBe(true);
    expect(store.getState().prefixError).toBe('unknown key');

    // Clearing prefix mode should also clear error
    store.getState().setPrefixMode(false);
    expect(store.getState().prefixMode).toBe(false);
    expect(store.getState().prefixError).toBeNull();
  });

  it('setPrefixError sets the error message', () => {
    store.getState().setPrefixError('bad key combo');
    expect(store.getState().prefixError).toBe('bad key combo');
  });
});

describe('UISlice — pane zoom', () => {
  let store: ReturnType<typeof createTestStore>;

  beforeEach(() => {
    store = createTestStore();
  });

  it('togglePaneZoom sets zoomedPaneId', () => {
    expect(store.getState().zoomedPaneId).toBeNull();
    store.getState().togglePaneZoom('pane-123');
    expect(store.getState().zoomedPaneId).toBe('pane-123');
  });

  it('togglePaneZoom same ID twice returns to null', () => {
    store.getState().togglePaneZoom('pane-abc');
    expect(store.getState().zoomedPaneId).toBe('pane-abc');

    store.getState().togglePaneZoom('pane-abc');
    expect(store.getState().zoomedPaneId).toBeNull();
  });
});

// First-run wizard (Plan 1.15) + cheat sheet (Plan 1.18) persistence flags.
// Mirrors the onboardingCompleted pattern: simple boolean flags backed by
// SessionData. Test the setters in isolation here; the load-back path is
// exercised via workspaceSlice.loadSession (covered separately when that
// path gets test coverage — see T5 report).
describe('UISlice — usage-limit auto-resume', () => {
  it('is on by default (owner decision 2026-10-22), and the setter turns it off', () => {
    const store = createTestStore();
    expect(store.getState().usageLimitAutoResume).toBe(true);
    store.getState().setUsageLimitAutoResume(false);
    expect(store.getState().usageLimitAutoResume).toBe(false);
  });
});

describe('UISlice — first-run + cheat sheet flags', () => {
  let store: ReturnType<typeof createTestStore>;

  beforeEach(() => {
    store = createTestStore();
  });

  it('initial state defaults firstRunCompleted and cheatSheetDismissed to false', () => {
    expect(store.getState().firstRunCompleted).toBe(false);
    expect(store.getState().cheatSheetDismissed).toBe(false);
  });

  it('setFirstRunCompleted(true) flips firstRunCompleted to true', () => {
    store.getState().setFirstRunCompleted(true);
    expect(store.getState().firstRunCompleted).toBe(true);
  });

  it('setCheatSheetDismissed(true) flips cheatSheetDismissed to true', () => {
    store.getState().setCheatSheetDismissed(true);
    expect(store.getState().cheatSheetDismissed).toBe(true);
  });

  // Settings reset path (D11 / T8b "Show keyboard cheat sheet" + Settings
  // "First-run setup" reset). The setters must accept false to undo a prior
  // dismiss/complete — otherwise the user can't reopen the cheat sheet or
  // restart the wizard.
  it('setFirstRunCompleted(false) resets firstRunCompleted after a true flip', () => {
    store.getState().setFirstRunCompleted(true);
    expect(store.getState().firstRunCompleted).toBe(true);

    store.getState().setFirstRunCompleted(false);
    expect(store.getState().firstRunCompleted).toBe(false);
  });

  it('setCheatSheetDismissed(false) resets cheatSheetDismissed after a true flip', () => {
    store.getState().setCheatSheetDismissed(true);
    expect(store.getState().cheatSheetDismissed).toBe(true);

    store.getState().setCheatSheetDismissed(false);
    expect(store.getState().cheatSheetDismissed).toBe(false);
  });

  it('flags are independent — setting one does not change the other', () => {
    store.getState().setCheatSheetDismissed(true);
    expect(store.getState().cheatSheetDismissed).toBe(true);
    expect(store.getState().firstRunCompleted).toBe(false);

    store.getState().setFirstRunCompleted(true);
    expect(store.getState().firstRunCompleted).toBe(true);
    // cheatSheetDismissed unchanged from earlier
    expect(store.getState().cheatSheetDismissed).toBe(true);
  });

  // The `?` prefix action sets cheatSheetForceShown to override a previously
  // permanent dismissal. The flag must be independently togglable and start
  // false so the overlay's default lifetime is unchanged on fresh installs.
  it('cheatSheetForceShown defaults to false and toggles via setter', () => {
    expect(store.getState().cheatSheetForceShown).toBe(false);

    store.getState().setCheatSheetForceShown(true);
    expect(store.getState().cheatSheetForceShown).toBe(true);

    store.getState().setCheatSheetForceShown(false);
    expect(store.getState().cheatSheetForceShown).toBe(false);
  });

  it('setCheatSheetForceShown does not flip the permanent dismissal flag', () => {
    store.getState().setCheatSheetDismissed(true);
    store.getState().setCheatSheetForceShown(true);
    expect(store.getState().cheatSheetDismissed).toBe(true);
    expect(store.getState().cheatSheetForceShown).toBe(true);
  });
});

// Notification surface toggles (T5). Distinct knobs so users can quiet
// individual surfaces (pane ring / ring flash / taskbar flash / sound choice)
// without flipping the underlying notification feature flag. Mirrors the
// non-persisting shape of notificationRingEnabled / notificationSoundEnabled
// rather than the IPC-persisting toastEnabled. The dispatch layer (T3/T4)
// and main flashFrame hook (T6) read these flags before firing their
// respective side effects.
describe('UISlice — notification surface toggles (T5)', () => {
  let store: ReturnType<typeof createTestStore>;

  beforeEach(() => {
    store = createTestStore();
  });

  // ─── Defaults ───────────────────────────────────────────────────────────
  // Defaults must light up every surface so notifications "just work" on a
  // fresh install. Users opt out per surface from SettingsPanel; we never
  // ship with notifications dark by default.
  it('paneRingEnabled defaults to true', () => {
    expect(store.getState().paneRingEnabled).toBe(true);
  });

  it('paneFlashEnabled defaults to true', () => {
    expect(store.getState().paneFlashEnabled).toBe(true);
  });

  it('taskbarFlashEnabled defaults to true', () => {
    expect(store.getState().taskbarFlashEnabled).toBe(true);
  });

  // #949 — the unread-glow dim ships at the historical 0.6 so existing
  // installs see no visual change until they move the slider.
  it('paneGlowOpacity defaults to 0.6', () => {
    expect(store.getState().paneGlowOpacity).toBe(0.6);
  });

  it('notificationSoundChoice defaults to \'default\'', () => {
    expect(store.getState().notificationSoundChoice).toBe('default');
  });

  // ─── Setter flips ───────────────────────────────────────────────────────
  // Each setter must accept false to actually quiet its surface — without
  // this round-trip the SettingsPanel toggle is purely cosmetic.
  it('setPaneRingEnabled(false) flips paneRingEnabled to false', () => {
    store.getState().setPaneRingEnabled(false);
    expect(store.getState().paneRingEnabled).toBe(false);
  });

  // #949 — slider round-trip plus the clamp: 1 must be reachable (that IS the
  // "disable shadowing" position) and out-of-range writes must land on the
  // nearest legal value rather than making panes dimmer than they ever were.
  it('setPaneGlowOpacity stores the value and clamps to [0.6, 1]', () => {
    store.getState().setPaneGlowOpacity(1);
    expect(store.getState().paneGlowOpacity).toBe(1);
    store.getState().setPaneGlowOpacity(0.8);
    expect(store.getState().paneGlowOpacity).toBe(0.8);
    store.getState().setPaneGlowOpacity(0.2);
    expect(store.getState().paneGlowOpacity).toBe(0.6);
    store.getState().setPaneGlowOpacity(3);
    expect(store.getState().paneGlowOpacity).toBe(1);
  });

  it('setPaneFlashEnabled(false) flips paneFlashEnabled to false', () => {
    store.getState().setPaneFlashEnabled(false);
    expect(store.getState().paneFlashEnabled).toBe(false);
  });

  it('setTaskbarFlashEnabled(false) flips taskbarFlashEnabled to false', () => {
    store.getState().setTaskbarFlashEnabled(false);
    expect(store.getState().taskbarFlashEnabled).toBe(false);
  });

  // ─── notificationSoundChoice accepts both literals ─────────────────────
  // 'none' is the user-facing "mute the cue but keep the feature on" knob;
  // 'default' returns to the bundled cue. The setter is the only path that
  // mutates this field, so both literals must round-trip cleanly.
  it('setNotificationSoundChoice(\'none\') stores \'none\'', () => {
    store.getState().setNotificationSoundChoice('none');
    expect(store.getState().notificationSoundChoice).toBe('none');
  });

  it('setNotificationSoundChoice(\'default\') restores \'default\' after \'none\'', () => {
    store.getState().setNotificationSoundChoice('none');
    expect(store.getState().notificationSoundChoice).toBe('none');

    store.getState().setNotificationSoundChoice('default');
    expect(store.getState().notificationSoundChoice).toBe('default');
  });
});

describe('UISlice — multiview', () => {
  // toggleMultiviewWorkspace reads state.activeWorkspaceId, which lives on
  // WorkspaceSlice. The test store overlays an activeWorkspaceId field after
  // slice construction so we exercise the cross-slice behavior in isolation.
  function setActive(store: ReturnType<typeof createTestStore>, id: string) {
    // @ts-expect-error — augmenting TestState with cross-slice field
    store.setState({ activeWorkspaceId: id });
  }

  it('seeds the group with active when starting fresh', () => {
    const store = createTestStore();
    setActive(store, 'A');
    store.getState().toggleMultiviewWorkspace('B');
    expect(store.getState().multiviewIds).toEqual(['A', 'B']);
  });

  it('preserves Ctrl-click order across subsequent toggles', () => {
    const store = createTestStore();
    setActive(store, 'A');
    store.getState().toggleMultiviewWorkspace('C');
    store.getState().toggleMultiviewWorkspace('B');
    // Active seeded first, then C, then B — render iterates this exact order.
    expect(store.getState().multiviewIds).toEqual(['A', 'C', 'B']);
  });

  it('reseeds with new active when toggling outside a stale saved group', () => {
    // Regression: after preserving the saved group across setActiveWorkspace,
    // starting a fresh multiview from a non-member workspace must reset to
    // [newActive, newId] — otherwise AppLayout keeps the grid hidden because
    // the active id is not in multiviewIds. Caught by Codex 2026-05-12.
    const store = createTestStore();
    setActive(store, 'A');
    store.getState().toggleMultiviewWorkspace('B'); // multiview = [A, B]
    expect(store.getState().multiviewIds).toEqual(['A', 'B']);

    setActive(store, 'C'); // user plain-clicks C; group preserved but active outside
    store.getState().toggleMultiviewWorkspace('D'); // Ctrl-click D to start new multiview

    expect(store.getState().multiviewIds).toEqual(['C', 'D']);
  });

  it('clears multiview when toggling down to a single member', () => {
    const store = createTestStore();
    setActive(store, 'A');
    store.getState().toggleMultiviewWorkspace('B');
    expect(store.getState().multiviewIds).toEqual(['A', 'B']);

    store.getState().toggleMultiviewWorkspace('B'); // toggle B off
    expect(store.getState().multiviewIds).toEqual([]);
  });

  it('clearMultiview empties the saved group', () => {
    const store = createTestStore();
    setActive(store, 'A');
    store.getState().toggleMultiviewWorkspace('B');
    store.getState().toggleMultiviewWorkspace('C');
    expect(store.getState().multiviewIds).toEqual(['A', 'B', 'C']);

    store.getState().clearMultiview();
    expect(store.getState().multiviewIds).toEqual([]);
  });

  // ─── focusMultiviewDirection (grid spatial nav) ────────────────────────
  // Regression: multiview arrow-nav was unimplemented. focusPaneDirection only
  // walks ONE workspace's pane tree (and bails at leaves<=1), so the arrows
  // were dead in the multiview grid. focusMultiviewDirection routes through
  // setActiveWorkspace, which the UISlice-only test store lacks — inject a spy
  // that also moves activeWorkspaceId so chained navigation works.
  function withMvNav(ids: string[], active: string) {
    const store = createTestStore();
    const setActiveWorkspace = vi.fn((id: string) => store.setState({
      // @ts-expect-error — cross-slice field overlaid for the test
      activeWorkspaceId: id,
    }));
    store.setState({
      multiviewIds: ids,
      // @ts-expect-error — cross-slice fields injected for the test
      activeWorkspaceId: active,
      // focusMultiviewDirection filters multiviewIds against the live
      // workspaces (a closed member lingers in multiviewIds), so every id here
      // needs a workspace unless the test is deliberately staging a ghost.
      workspaces: ids.map((id) => ({ id })),
      setActiveWorkspace,
    });
    return { store, setActiveWorkspace };
  }

  it('2-tile row: right/left move between tiles, up/down no-op', () => {
    const { store, setActiveWorkspace } = withMvNav(['A', 'B'], 'A');
    store.getState().focusMultiviewDirection('right');
    expect(setActiveWorkspace).toHaveBeenLastCalledWith('B');
    store.getState().focusMultiviewDirection('left');
    expect(setActiveWorkspace).toHaveBeenLastCalledWith('A');
    setActiveWorkspace.mockClear();
    store.getState().focusMultiviewDirection('up');
    store.getState().focusMultiviewDirection('down');
    expect(setActiveWorkspace).not.toHaveBeenCalled();
  });

  it('2x2 grid: spatial nav in all four directions', () => {
    // Layout (2 cols): A B / C D
    const { store, setActiveWorkspace } = withMvNav(['A', 'B', 'C', 'D'], 'A');
    store.getState().focusMultiviewDirection('right'); // A→B
    expect(setActiveWorkspace).toHaveBeenLastCalledWith('B');
    store.getState().focusMultiviewDirection('down');  // B→D
    expect(setActiveWorkspace).toHaveBeenLastCalledWith('D');
    store.getState().focusMultiviewDirection('left');  // D→C
    expect(setActiveWorkspace).toHaveBeenLastCalledWith('C');
    store.getState().focusMultiviewDirection('up');    // C→A
    expect(setActiveWorkspace).toHaveBeenLastCalledWith('A');
  });

  it('no-op at the top-left grid edge', () => {
    const { store, setActiveWorkspace } = withMvNav(['A', 'B', 'C', 'D'], 'A');
    store.getState().focusMultiviewDirection('left'); // col 0 → no-op
    store.getState().focusMultiviewDirection('up');   // row 0 → no-op
    expect(setActiveWorkspace).not.toHaveBeenCalled();
  });

  it('no-op when fewer than 2 tiles or active is not a member', () => {
    const single = withMvNav(['A'], 'A');
    single.store.getState().focusMultiviewDirection('right');
    expect(single.setActiveWorkspace).not.toHaveBeenCalled();

    const orphan = withMvNav(['A', 'B'], 'Z');
    orphan.store.getState().focusMultiviewDirection('right');
    expect(orphan.setActiveWorkspace).not.toHaveBeenCalled();
  });

  // Arrangement is a second input to the grid geometry (#746). The column count
  // lives in multiviewColumnCount(); these guard that arrow-nav reads the SAME
  // count the CSS does, which is the failure the shared helper exists to prevent.

  it('rows arrangement: up/down walk every tile, left/right no-op', () => {
    // Layout (1 col): A / B / C / D
    const { store, setActiveWorkspace } = withMvNav(['A', 'B', 'C', 'D'], 'A');
    store.setState({ multiviewArrangement: 'rows' });
    store.getState().focusMultiviewDirection('down'); // A→B
    expect(setActiveWorkspace).toHaveBeenLastCalledWith('B');
    store.getState().focusMultiviewDirection('down'); // B→C
    expect(setActiveWorkspace).toHaveBeenLastCalledWith('C');
    store.getState().focusMultiviewDirection('up');   // C→B
    expect(setActiveWorkspace).toHaveBeenLastCalledWith('B');
    setActiveWorkspace.mockClear();
    store.getState().focusMultiviewDirection('left');
    store.getState().focusMultiviewDirection('right');
    expect(setActiveWorkspace).not.toHaveBeenCalled();
  });

  it('skips a multiview id whose workspace is gone', () => {
    // removeWorkspace splices the workspace but leaves multiviewIds alone, so
    // 'GHOST' can outlive its workspace. The grid filters it out before laying
    // out tracks; nav must use the same list or it walks a tile that isn't on
    // screen — and could activate a workspace that no longer exists.
    const { store, setActiveWorkspace } = withMvNav(['A', 'GHOST', 'B'], 'A');
    store.setState({
      multiviewArrangement: 'columns',
      // @ts-expect-error — cross-slice field overlaid for the test
      workspaces: [{ id: 'A' }, { id: 'B' }],
    });
    // Rendered tiles are [A, B], so one step right is B, not the ghost.
    store.getState().focusMultiviewDirection('right');
    expect(setActiveWorkspace).toHaveBeenLastCalledWith('B');
    expect(setActiveWorkspace).not.toHaveBeenCalledWith('GHOST');
  });

  it('columns arrangement: left/right walk every tile, up/down no-op', () => {
    // Layout (4 cols): A B C D — note 4 tiles would be 2x2 under `auto`.
    const { store, setActiveWorkspace } = withMvNav(['A', 'B', 'C', 'D'], 'A');
    store.setState({ multiviewArrangement: 'columns' });
    store.getState().focusMultiviewDirection('right'); // A→B
    expect(setActiveWorkspace).toHaveBeenLastCalledWith('B');
    store.getState().focusMultiviewDirection('right'); // B→C
    expect(setActiveWorkspace).toHaveBeenLastCalledWith('C');
    store.getState().focusMultiviewDirection('left');  // C→B
    expect(setActiveWorkspace).toHaveBeenLastCalledWith('B');
    setActiveWorkspace.mockClear();
    store.getState().focusMultiviewDirection('up');
    store.getState().focusMultiviewDirection('down');
    expect(setActiveWorkspace).not.toHaveBeenCalled();
  });

  // ─── removeMultiviewWorkspace (close-button primitive) ─────────────────
  // Regression set for the multiview-X bug. Before the fix, the tile X
  // button called clearMultiview() so any tile collapsed the whole group.
  // The fix introduces a dedicated remove primitive so close intent cannot
  // accidentally re-add the workspace through toggle semantics.

  // #752 — dropping the ACTIVE workspace used to take the whole grid with it,
  // because the render gate needs the active workspace to be a member. The tile
  // ✕ compensated in the view; the sidebar's Ctrl+click had no equivalent and
  // silently closed the grid. The handoff now lives in the store, so both
  // entry points get it and cannot drift apart again.
  function withActiveSpy(ids: string[], active: string) {
    const store = createTestStore();
    const setActiveWorkspace = vi.fn((id: string) => store.setState({
      // @ts-expect-error — cross-slice field overlaid for the test
      activeWorkspaceId: id,
    }));
    store.setState({
      multiviewIds: ids,
      // @ts-expect-error — cross-slice fields injected for the test
      activeWorkspaceId: active,
      // The handoff only considers members that still exist, so the test store
      // needs real workspaces behind the ids.
      workspaces: ids.map((id) => ({ id })),
      setActiveWorkspace,
    });
    return { store, setActiveWorkspace };
  }

  it('toggling off the active member hands focus to a neighbour instead of closing the grid', () => {
    const { store, setActiveWorkspace } = withActiveSpy(['A', 'B', 'C'], 'A');
    store.getState().toggleMultiviewWorkspace('A');
    expect(setActiveWorkspace).toHaveBeenCalledWith('B');
    expect(store.getState().multiviewIds).toEqual(['B', 'C']);
    // The gate is `active ∈ multiviewIds`; without the handoff this is false
    // and every remaining tile disappears at once.
    // @ts-expect-error — cross-slice field overlaid for the test
    expect(store.getState().multiviewIds).toContain(store.getState().activeWorkspaceId as string);
  });

  it('removing the active tile hands focus to a neighbour too (same rule, other entry point)', () => {
    const { store, setActiveWorkspace } = withActiveSpy(['A', 'B', 'C'], 'B');
    store.getState().removeMultiviewWorkspace('B');
    expect(setActiveWorkspace).toHaveBeenCalledWith('C');
    expect(store.getState().multiviewIds).toEqual(['A', 'C']);
    // @ts-expect-error — cross-slice field overlaid for the test
    expect(store.getState().multiviewIds).toContain(store.getState().activeWorkspaceId as string);
  });

  it('falls back to the previous member when the active tile is last', () => {
    const { store, setActiveWorkspace } = withActiveSpy(['A', 'B', 'C'], 'C');
    store.getState().toggleMultiviewWorkspace('C');
    expect(setActiveWorkspace).toHaveBeenCalledWith('B');
    expect(store.getState().multiviewIds).toEqual(['A', 'B']);
  });

  it('does not hand off when the group collapses anyway', () => {
    // Two members: removing one leaves a single member, which auto-clears to
    // single view. Reassigning focus there would yank the user to a workspace
    // they did not ask for.
    const { store, setActiveWorkspace } = withActiveSpy(['A', 'B'], 'A');
    store.getState().toggleMultiviewWorkspace('A');
    expect(setActiveWorkspace).not.toHaveBeenCalled();
    expect(store.getState().multiviewIds).toEqual([]);
  });

  it('skips a dead neighbour instead of handing focus to a workspace that is gone', () => {
    // setActiveWorkspace ignores unknown ids, so choosing a stale member would
    // be a silent no-op and the grid would close anyway — the exact failure the
    // handoff exists to prevent.
    const { store, setActiveWorkspace } = withActiveSpy(['A', 'GHOST', 'B', 'C'], 'A');
    store.setState({
      // @ts-expect-error — cross-slice field overlaid for the test
      workspaces: [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
    });
    store.getState().toggleMultiviewWorkspace('A');
    expect(setActiveWorkspace).toHaveBeenCalledWith('B');
    expect(setActiveWorkspace).not.toHaveBeenCalledWith('GHOST');
  });

  it('never hands focus back to the workspace being removed', () => {
    // A duplicated id would otherwise make the neighbour of A be A itself, so
    // the grid would close on the very next line.
    const { store, setActiveWorkspace } = withActiveSpy(['A', 'A', 'B', 'C'], 'A');
    store.setState({
      // @ts-expect-error — cross-slice field overlaid for the test
      workspaces: [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
    });
    store.getState().toggleMultiviewWorkspace('A');
    expect(setActiveWorkspace).not.toHaveBeenCalledWith('A');
    expect(setActiveWorkspace).toHaveBeenCalledWith('B');
  });

  it('removeMultiviewWorkspace removes only the targeted workspace from a 3+ group', () => {
    // [A, B, C] active A. Click X on inactive B → grid stays as [A, C].
    // Pre-fix this collapsed to []; the active-tile case still collapses
    // unless AppLayout reassigns active, but the slice itself must leave
    // the remaining members alone.
    const store = createTestStore();
    setActive(store, 'A');
    store.getState().toggleMultiviewWorkspace('B');
    store.getState().toggleMultiviewWorkspace('C');
    expect(store.getState().multiviewIds).toEqual(['A', 'B', 'C']);

    store.getState().removeMultiviewWorkspace('B');
    expect(store.getState().multiviewIds).toEqual(['A', 'C']);
  });

  it('removeMultiviewWorkspace auto-collapses when only one member would remain', () => {
    // [A, B] active A. Removing either side leaves a single member, which
    // is meaningless for a multiview, so multiviewIds is cleared. The
    // render gate then falls through to single view, matching the
    // toggleMultiviewWorkspace auto-clear rule.
    const store = createTestStore();
    setActive(store, 'A');
    store.getState().toggleMultiviewWorkspace('B');
    expect(store.getState().multiviewIds).toEqual(['A', 'B']);

    store.getState().removeMultiviewWorkspace('B');
    expect(store.getState().multiviewIds).toEqual([]);
  });

  it('removeMultiviewWorkspace is a no-op for non-members', () => {
    // A stray X click on a workspace that was never in the multiview group
    // (e.g. a sidebar event firing into the slice) must not mutate state.
    const store = createTestStore();
    setActive(store, 'A');
    store.getState().toggleMultiviewWorkspace('B');
    store.getState().toggleMultiviewWorkspace('C');
    expect(store.getState().multiviewIds).toEqual(['A', 'B', 'C']);

    store.getState().removeMultiviewWorkspace('Z'); // not a member
    expect(store.getState().multiviewIds).toEqual(['A', 'B', 'C']);
  });
});

describe('UISlice — terminal text-drop trust boundary', () => {
  let store: ReturnType<typeof createTestStore>;

  beforeEach(() => {
    store = createTestStore();
  });

  it('terminalTextDropDragActive defaults to false', () => {
    expect(store.getState().terminalTextDropDragActive).toBe(false);
  });

  it('setTerminalTextDropDragActive toggles the internal drag marker', () => {
    store.getState().setTerminalTextDropDragActive(true);
    expect(store.getState().terminalTextDropDragActive).toBe(true);

    store.getState().setTerminalTextDropDragActive(false);
    expect(store.getState().terminalTextDropDragActive).toBe(false);
  });
});

// S-C1 Fleet View overlay flag. Mirrors the command-palette / settings overlay
// exclusivity: opening Fleet View tears down the other top-level overlays (and
// inspect), and opening any of them tears Fleet View down — exactly one
// top-level overlay can be visible at a time.
describe('UISlice — Fleet View overlay (S-C1)', () => {
  let store: ReturnType<typeof createTestStore>;

  beforeEach(() => {
    store = createTestStore();
  });

  it('fleetViewVisible defaults to false', () => {
    expect(store.getState().fleetViewVisible).toBe(false);
  });

  it('toggleFleetView flips the flag both ways', () => {
    store.getState().toggleFleetView();
    expect(store.getState().fleetViewVisible).toBe(true);
    store.getState().toggleFleetView();
    expect(store.getState().fleetViewVisible).toBe(false);
  });

  it('opening Fleet View closes the competing overlays', () => {
    store.setState({
      commandPaletteVisible: true,
      notificationPanelVisible: true,
      settingsPanelVisible: true,
    });
    store.getState().toggleFleetView();
    expect(store.getState().fleetViewVisible).toBe(true);
    expect(store.getState().commandPaletteVisible).toBe(false);
    expect(store.getState().notificationPanelVisible).toBe(false);
    expect(store.getState().settingsPanelVisible).toBe(false);
  });

  it('setFleetViewVisible(true) closes competitors; closing it leaves them alone', () => {
    store.setState({ commandPaletteVisible: true });
    store.getState().setFleetViewVisible(true);
    expect(store.getState().fleetViewVisible).toBe(true);
    expect(store.getState().commandPaletteVisible).toBe(false);

    store.setState({ commandPaletteVisible: true });
    store.getState().setFleetViewVisible(false);
    expect(store.getState().fleetViewVisible).toBe(false);
    expect(store.getState().commandPaletteVisible).toBe(true);
  });

  it('opening another page closes Fleet View; the palette and notifications float over it', () => {
    store.getState().setFleetViewVisible(true);
    store.getState().toggleSettingsPanel();
    expect(store.getState().settingsPanelVisible).toBe(true);
    expect(store.getState().fleetViewVisible).toBe(false);

    store.getState().setFleetViewVisible(true);
    store.getState().toggleCommandPalette();
    expect(store.getState().commandPaletteVisible).toBe(true);
    expect(store.getState().fleetViewVisible).toBe(true);

    store.getState().toggleNotificationPanel();
    expect(store.getState().notificationPanelVisible).toBe(true);
    expect(store.getState().fleetViewVisible).toBe(true);
  });

  it('fleetFocusApprovalKey is a one-shot handoff: null by default, set, then cleared', () => {
    expect(store.getState().fleetFocusApprovalKey).toBeNull();
    store.getState().setFleetFocusApprovalKey('approval:plan:p1');
    expect(store.getState().fleetFocusApprovalKey).toBe('approval:plan:p1');
    store.getState().setFleetFocusApprovalKey(null);
    expect(store.getState().fleetFocusApprovalKey).toBeNull();
  });

  it('opening Fleet View tears down inspect mode', () => {
    store.setState({ inspectModeActive: true });
    store.getState().toggleFleetView();
    expect(store.getState().inspectModeActive).toBe(false);
  });

  // #516 — per-category notification mute
  it('setNotificationCategoryMuted adds and removes without duplicating', () => {
    expect(store.getState().mutedNotificationCategories).toEqual([]);

    store.getState().setNotificationCategoryMuted('subagent', true);
    store.getState().setNotificationCategoryMuted('subagent', true);
    expect(store.getState().mutedNotificationCategories).toEqual(['subagent']);

    store.getState().setNotificationCategoryMuted('approval', true);
    store.getState().setNotificationCategoryMuted('subagent', false);
    expect(store.getState().mutedNotificationCategories).toEqual(['approval']);
  });
});

// #517 browser backend mirror. Unlike the lightweight/discard flags (which the
// SessionData allowlist persists in the renderer), main owns the authoritative
// backend value; this slice field is a NON-PERSISTED mirror that AppLayout
// hydrates from IPC on boot. These tests pin the default and the setter; the
// non-persistence is enforced by its absence from buildSessionData/loadSession
// and asserted separately below.
describe('UISlice — browser backend mirror (#517)', () => {
  let store: ReturnType<typeof createTestStore>;

  beforeEach(() => {
    store = createTestStore();
  });

  it('browserBackend defaults to \'builtin\' (preserves current behavior)', () => {
    expect(store.getState().browserBackend).toBe('builtin');
  });

  it('setBrowserBackend(\'chrome\') flips the mirror and hydrate accepts it (Phase 2)', () => {
    store.getState().setBrowserBackend('chrome');
    expect(store.getState().browserBackend).toBe('chrome');
    store.getState().hydrateBrowserBackend('chrome');
    expect(store.getState().browserBackend).toBe('chrome');
    expect(store.getState().browserBackendHydrated).toBe(true);
  });

  it('setBrowserBackend(\'external\') flips the mirror', () => {
    store.getState().setBrowserBackend('external');
    expect(store.getState().browserBackend).toBe('external');
  });

  it('setBrowserBackend(\'builtin\') restores after external', () => {
    store.getState().setBrowserBackend('external');
    expect(store.getState().browserBackend).toBe('external');

    store.getState().setBrowserBackend('builtin');
    expect(store.getState().browserBackend).toBe('builtin');
  });

  it('browserBackendHydrated starts false and hydrateBrowserBackend applies value + unlocks', () => {
    expect(store.getState().browserBackendHydrated).toBe(false);
    store.getState().hydrateBrowserBackend('external');
    expect(store.getState().browserBackend).toBe('external');
    expect(store.getState().browserBackendHydrated).toBe(true);
  });

  it('hydrateBrowserBackend(null) unlocks without touching the value (no bridge / older main)', () => {
    store.getState().hydrateBrowserBackend(null);
    expect(store.getState().browserBackend).toBe('builtin');
    expect(store.getState().browserBackendHydrated).toBe(true);
  });
});

describe('UISlice — site guides auto-enable with the Chrome backend', () => {
  let store: ReturnType<typeof createTestStore>;

  beforeEach(() => {
    store = createTestStore();
    // A settings change after boot: the saved session has already landed.
    store.getState().markSessionSettingsLoaded();
  });

  it('siteGuidesAutoEnablePatch only fires for chrome without the marker', () => {
    expect(siteGuidesAutoEnablePatch({ browserBackend: 'chrome', siteGuidesAutoEnabled: false }))
      .toEqual({ siteGuidesEnabled: true, siteGuidesAutoEnabled: true });
    expect(siteGuidesAutoEnablePatch({ browserBackend: 'chrome', siteGuidesAutoEnabled: true })).toBeNull();
    expect(siteGuidesAutoEnablePatch({ browserBackend: 'builtin', siteGuidesAutoEnabled: false })).toBeNull();
    expect(siteGuidesAutoEnablePatch({ browserBackend: 'external', siteGuidesAutoEnabled: false })).toBeNull();
  });

  it('choosing chrome turns guides on once and sets the marker', () => {
    expect(store.getState().siteGuidesEnabled).toBe(false);
    expect(store.getState().siteGuidesAutoEnabled).toBe(false);
    store.getState().setBrowserBackend('chrome');
    expect(store.getState().siteGuidesEnabled).toBe(true);
    expect(store.getState().siteGuidesAutoEnabled).toBe(true);
  });

  it('choosing builtin or external does not turn guides on', () => {
    store.getState().setBrowserBackend('external');
    store.getState().setBrowserBackend('builtin');
    expect(store.getState().siteGuidesEnabled).toBe(false);
    expect(store.getState().siteGuidesAutoEnabled).toBe(false);
  });

  it('guides turned off after the auto-enable stay off when chrome is chosen again', () => {
    store.getState().setBrowserBackend('chrome');
    store.getState().setSiteGuidesEnabled(false);
    store.getState().setBrowserBackend('builtin');
    store.getState().setBrowserBackend('chrome');
    expect(store.getState().siteGuidesEnabled).toBe(false);
    expect(store.getState().siteGuidesAutoEnabled).toBe(true);
  });

  it('switching away from chrome does not turn guides off', () => {
    store.getState().setBrowserBackend('chrome');
    store.getState().setBrowserBackend('external');
    expect(store.getState().siteGuidesEnabled).toBe(true);
    store.getState().setBrowserBackend('builtin');
    expect(store.getState().siteGuidesEnabled).toBe(true);
  });
});

describe('UISlice — built-in shortcut overrides (#1152, #1455)', () => {
  let store: ReturnType<typeof createTestStore>;
  beforeEach(() => { store = createTestStore(); });

  it('starts on the defaults', () => {
    expect(store.getState().shortcutOverrides).toEqual({});
  });

  it('switches an action off, moves one, and resets each', () => {
    store.getState().setShortcutOverride('prevWorkspace', null);
    store.getState().setShortcutOverride('nextWorkspace', 'Ctrl+Alt+J');
    expect(store.getState().shortcutOverrides).toEqual({ prevWorkspace: null, nextWorkspace: 'Ctrl+Alt+J' });
    store.getState().resetShortcut('prevWorkspace');
    expect(store.getState().shortcutOverrides).toEqual({ nextWorkspace: 'Ctrl+Alt+J' });
    store.getState().resetShortcut('nextWorkspace');
    expect(store.getState().shortcutOverrides).toEqual({});
  });

  it('refuses a combo nobody can press without eating a typed key', () => {
    store.getState().setShortcutOverride('newSurface', 'T');
    expect(store.getState().shortcutOverrides).toEqual({});
  });
});

describe('UISlice — sidebar attention-first ordering', () => {
  let store: ReturnType<typeof createTestStore>;
  beforeEach(() => { store = createTestStore(); });

  it('defaults to off — Manual is the default order (owner decision 2026-10-04)', () => {
    expect(store.getState().sidebarAttentionFirst).toBe(false);
    expect(store.getState().sidebarSortMode).toBe('manual');
  });

  it('setSidebarAttentionFirst flips the flag both ways', () => {
    store.getState().setSidebarAttentionFirst(true);
    expect(store.getState().sidebarAttentionFirst).toBe(true);
    store.getState().setSidebarAttentionFirst(false);
    expect(store.getState().sidebarAttentionFirst).toBe(false);
  });
});

describe('UISlice — Fleet "changed since you last looked" snapshot', () => {
  let store: ReturnType<typeof createTestStore>;

  beforeEach(() => {
    store = createTestStore();
  });

  it('starts with no snapshot, so nothing reads as changed', () => {
    expect(store.getState().fleetLastSeen).toBeNull();
    expect(fleetChangedSinceSeen(store.getState().fleetLastSeen, 'pty-1', 'awaiting_input', 'Deploy?')).toBe(false);
  });

  it('flags a pane whose status differs from the snapshot, or that the snapshot never saw', () => {
    store.getState().setFleetLastSeen({ 'pty-1': { status: 'running' } }, 1_000);
    const seen = store.getState().fleetLastSeen;
    expect(seen).toEqual({ statuses: { 'pty-1': { status: 'running' } }, at: 1_000 });
    expect(fleetChangedSinceSeen(seen, 'pty-1', 'awaiting_input')).toBe(true);
    expect(fleetChangedSinceSeen(seen, 'pty-2', 'error')).toBe(true);
  });

  it('flags a new question asked in the same status', () => {
    store.getState().setFleetLastSeen({ 'pty-1': { status: 'awaiting_input', question: 'Deploy to staging?' } });
    const seen = store.getState().fleetLastSeen;
    expect(fleetChangedSinceSeen(seen, 'pty-1', 'awaiting_input', 'Deploy to prod?')).toBe(true);
    expect(fleetChangedSinceSeen(seen, 'pty-1', 'awaiting_input', 'Deploy to staging?')).toBe(false);
  });

  it('does not flag a pane whose status and question are unchanged', () => {
    store.getState().setFleetLastSeen({ 'pty-1': { status: 'error' } });
    expect(fleetChangedSinceSeen(store.getState().fleetLastSeen, 'pty-1', 'error')).toBe(false);
    expect(fleetChangedSinceSeen(store.getState().fleetLastSeen, 'pty-1', 'error', '')).toBe(false);
  });

  it('copies the entries, so later edits to the caller map do not leak in', () => {
    const statuses: Record<string, { status: 'running' | 'error' }> = { 'pty-1': { status: 'running' } };
    store.getState().setFleetLastSeen(statuses);
    statuses['pty-1'].status = 'error';
    expect(store.getState().fleetLastSeen?.statuses['pty-1'].status).toBe('running');
  });
});

// The rail swaps the whole sheet to one page at a time; the old per-overlay
// flags are mirrors of that one route.
describe('UISlice — rail route', () => {
  const createRouteStore = () => create<UISlice & SchedulesSlice>()(
    immer((...args) => ({
      // @ts-expect-error — minimal test store doesn't match full StoreState
      ...createUISlice(...args),
      // @ts-expect-error — same
      ...createSchedulesSlice(...args),
    })),
  );
  let store: ReturnType<typeof createRouteStore>;

  beforeEach(() => {
    store = createRouteStore();
  });

  const mirrors = () => {
    const s = store.getState();
    return { fleet: s.fleetViewVisible, schedules: s.schedulesViewOpen, settings: s.settingsPanelVisible };
  };

  it('starts on Workspaces with every page closed', () => {
    expect(store.getState().appRoute).toBe('workspaces');
    expect(mirrors()).toEqual({ fleet: false, schedules: false, settings: false });
  });

  it('shows exactly one page and writes the mirrors from it', () => {
    store.getState().setAppRoute('fleet');
    expect(mirrors()).toEqual({ fleet: true, schedules: false, settings: false });
    store.getState().setAppRoute('schedules');
    expect(mirrors()).toEqual({ fleet: false, schedules: true, settings: false });
    store.getState().setAppRoute('remote');
    expect(mirrors()).toEqual({ fleet: false, schedules: false, settings: false });
    store.getState().setAppRoute('settings');
    expect(mirrors()).toEqual({ fleet: false, schedules: false, settings: true });
    store.getState().setAppRoute('workspaces');
    expect(mirrors()).toEqual({ fleet: false, schedules: false, settings: false });
  });

  it('lands the connectors route on Plugins with the Connectors row selected', () => {
    store.getState().setAppRoute('connectors');
    expect(store.getState().appRoute).toBe('plugins');
    expect(store.getState().pluginsSelection).toBe('connectors');
    // Already on Plugins with another entry picked, a deep link still moves the selection.
    store.getState().setPluginsSelection('office');
    store.getState().setAppRoute('connectors');
    expect(store.getState().appRoute).toBe('plugins');
    expect(store.getState().pluginsSelection).toBe('connectors');
    store.getState().togglePluginsView();
    expect(store.getState().appRoute).toBe('workspaces');
    store.getState().togglePluginsView();
    expect(store.getState().appRoute).toBe('plugins');
  });

  it('closing a page that is not shown leaves the current page alone', () => {
    store.getState().setAppRoute('remote');
    store.getState().setFleetViewVisible(false);
    store.getState().setSettingsPanelVisible(false);
    store.getState().closeSchedulesView();
    expect(store.getState().appRoute).toBe('remote');
  });

  it('routes the legacy openers and closers through the route', () => {
    store.getState().openSchedulesView('auto-1');
    expect(store.getState().appRoute).toBe('schedules');
    expect(store.getState().schedulesSelectedId).toBe('auto-1');
    store.getState().toggleSchedulesView();
    expect(store.getState().appRoute).toBe('workspaces');
    store.getState().toggleSettingsPanel();
    expect(store.getState().appRoute).toBe('settings');
    store.getState().toggleSettingsPanel();
    expect(store.getState().appRoute).toBe('workspaces');
  });

  it('a new page closes the palette and notifications; the same page does not', () => {
    store.getState().setAppRoute('fleet');
    store.setState({ commandPaletteVisible: true, notificationPanelVisible: true });
    store.getState().setAppRoute('fleet');
    expect(store.getState().commandPaletteVisible).toBe(true);
    store.getState().setAppRoute('settings');
    expect(store.getState().commandPaletteVisible).toBe(false);
    expect(store.getState().notificationPanelVisible).toBe(false);
  });

  it('leaving Settings tears inspect down; staying keeps it', () => {
    store.getState().setAppRoute('settings');
    store.setState({ inspectModeActive: true, inspectMinimized: true });
    store.getState().setAppRoute('settings');
    expect(store.getState().inspectModeActive).toBe(true);
    store.getState().setAppRoute('workspaces');
    expect(store.getState().inspectModeActive).toBe(false);
  });
});

describe('UISlice — Claude resume on start (#1826)', () => {
  it('is off by default and the setter flips it', () => {
    const store = createTestStore();
    expect(store.getState().claudeResumeOnStart).toBe(false);
    store.getState().setClaudeResumeOnStart(true);
    expect(store.getState().claudeResumeOnStart).toBe(true);
  });
});

describe('UISlice — Fleet layout', () => {
  it('is the list by default and the setter switches it', () => {
    const store = createTestStore();
    expect(store.getState().fleetLayout).toBe('list');
    store.getState().setFleetLayout('board');
    expect(store.getState().fleetLayout).toBe('board');
  });
});

// #1947: plain-drag selection under app mouse tracking is the default.
describe('UISlice — plain drag select (#1947)', () => {
  it('defaults on and toggles', () => {
    const store = createTestStore();
    expect(store.getState().plainDragSelectEnabled).toBe(true);
    store.getState().setPlainDragSelectEnabled(false);
    expect(store.getState().plainDragSelectEnabled).toBe(false);
  });
});

// Labs wongtty switch: the requested engine is saved at once; the engine in
// use and its failure start as xterm / none and are set only by their setters.
describe('UISlice — terminal engine (Labs wongtty switch)', () => {
  it('defaults to xterm with no failure, and saves the session when the switch flips', async () => {
    const { registerSessionSaver } = await import('../../../utils/sessionSaveBridge');
    const saver = vi.fn();
    registerSessionSaver(saver);
    try {
      const store = createTestStore();
      expect(store.getState().terminalWongtty).toBe(false);
      expect(store.getState().terminalEngine).toBe('xterm');
      expect(store.getState().terminalEngineFailure).toBeNull();
      store.getState().setTerminalWongtty(true);
      expect(store.getState().terminalWongtty).toBe(true);
      expect(saver).toHaveBeenCalledTimes(1);
      // The engine in use is not the request: nothing but its setter moves it.
      expect(store.getState().terminalEngine).toBe('xterm');
      store.getState().setTerminalEngine('wongtty');
      expect(store.getState().terminalEngine).toBe('wongtty');
      store.getState().setTerminalEngineFailure({ message: 'no WebGL2' });
      expect(store.getState().terminalEngineFailure).toEqual({ message: 'no WebGL2' });
      store.getState().setTerminalEngineFailure(null);
      expect(store.getState().terminalEngineFailure).toBeNull();
    } finally {
      registerSessionSaver(null);
    }
  });
});
