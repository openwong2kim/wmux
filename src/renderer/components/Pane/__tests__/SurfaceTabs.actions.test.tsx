// @vitest-environment jsdom
//
// Dynamic verification for the pane-header action cluster and the new-terminal
// tab action (split right / split down / new browser / zoom).
// Mounts the REAL SurfaceTabs against the REAL zustand store, wiring the
// action callbacks to the same store actions Pane.tsx wires them to, then
// clicks each button and asserts the store effect:
//
//   • Split right → splitPane(_, 'horizontal') → root becomes a horizontal
//     branch (side-by-side columns), leaf count 1 → 2.
//   • Split down  → splitPane(_, 'vertical')   → root becomes a vertical branch
//     (stacked rows).
//   • New browser → addBrowserSurface           → a browser surface tab is added
//     to this pane.
//   • Zoom        → togglePaneZoom → zoomedPaneId toggles this pane on/off.
//   • The Settings toggle (paneActionsVisible=false) hides the whole cluster.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import SurfaceTabs from '../SurfaceTabs';
import { useStore } from '../../../stores';
import { getLeafPanes } from '../../../../shared/paneUtils';
import type { Pane, PaneLeaf, Workspace } from '../../../../shared/types';
import { formatShadowWorkspaceId } from '../../../../shared/pcRail/shadowId';
import { loadLocale } from '../../../i18n';
import { en } from '../../../i18n/locales/en';
import { ko } from '../../../i18n/locales/ko';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function activeWs(): Workspace {
  return useStore
    .getState()
    .workspaces.find((w) => w.id === useStore.getState().activeWorkspaceId)!;
}

function rootLeafId(): string {
  return activeWs().rootPane.id;
}

function branchDirection(pane: Pane): string | undefined {
  return pane.type === 'branch' ? pane.direction : undefined;
}

function mount(paneId: string, props: { actionsMode?: 'full' | 'overflow' | 'none' } = {}): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const ws = activeWs();
  act(() => {
    root.render(
      React.createElement(SurfaceTabs, {
        surfaces: [],
        activeSurfaceId: '',
        workspace: ws,
        paneId,
        paneActive: true,
        ...props,
        onSelect: () => undefined,
        onClose: () => undefined,
        onSplitHorizontal: () => useStore.getState().splitPane(paneId, 'horizontal', ws.id),
        onSplitVertical: () => useStore.getState().splitPane(paneId, 'vertical', ws.id),
        onAddTerminal: () => useStore.getState().addSurface(paneId, 'test-pty', 'Terminal', 'D:/repo', ws.id),
        onAddBrowser: () => useStore.getState().addBrowserSurface(paneId, undefined, undefined, ws.id),
      }),
    );
  });
}

function click(action: string): void {
  const btn = container.querySelector<HTMLButtonElement>(`[data-pane-action="${action}"]`);
  expect(btn, `button [data-pane-action="${action}"] should be present`).not.toBeNull();
  act(() => {
    btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

/** Open the collapsed cluster's vertical menu. */
function openOverflowMenu(): void {
  const trigger = container.querySelector<HTMLButtonElement>('[data-pane-overflow-trigger]');
  expect(trigger, 'the ⋮ trigger should be present').not.toBeNull();
  act(() => {
    trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

/** Click an item in the menu. Queries the DOCUMENT: the menu portals out of
 *  the pane (#957), which is the whole reason it can escape a narrow one. */
function clickMenu(action: string): void {
  const item = document.querySelector<HTMLButtonElement>(`[data-pane-menu-action="${action}"]`);
  expect(item, `menu item [data-pane-menu-action="${action}"] should be present`).not.toBeNull();
  act(() => {
    item!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

/** The new-terminal `+` is opt-in, so a test that wants to press it has to
 *  turn the experimental setting on. The store drives the render, so flipping
 *  it inside `act` is enough — no remount. */
function clickNewTerminal(): void {
  act(() => {
    useStore.getState().setPaneNewTerminalButton(true);
  });
  click('new-terminal');
}

beforeEach(() => {
  const state = useStore.getState();
  for (const w of [...state.workspaces]) state.removeWorkspace(w.id);
  state.addWorkspace();
  state.setPaneActionsVisible(true);
  state.setPaneNewTerminalButton(false);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe('SurfaceTabs pane action cluster', () => {
  // #451's rule, pinned: the pane offers no visible way to add a SECOND
  // terminal to itself. Splitting is the answer, and it has two buttons here.
  it('shows no new-terminal button by default', () => {
    mount(rootLeafId());
    const actions = Array.from(
      container.querySelectorAll('[data-pane-action]'),
    ).map((el) => el.getAttribute('data-pane-action'));
    expect(actions).toEqual(['split-right', 'split-down', 'new-browser', 'stash', 'zoom']);
    expect(container.querySelector('[data-pane-action="new-terminal"]')).toBeNull();
  });

  it('shows the + only once the experimental setting is on', () => {
    act(() => {
      useStore.getState().setPaneNewTerminalButton(true);
    });
    mount(rootLeafId());
    const actions = Array.from(
      container.querySelectorAll('[data-pane-action]'),
    ).map((el) => el.getAttribute('data-pane-action'));
    // On the tab strip, BEFORE the cluster — it adds a surface, it does not
    // act on the pane.
    expect(actions).toEqual(['new-terminal', 'split-right', 'split-down', 'new-browser', 'stash', 'zoom']);
    const btn = container.querySelector('[data-pane-action="new-terminal"]');
    // One click, no menu — with the browser back in the cluster there is only
    // one thing left for it to do.
    expect(btn?.getAttribute('aria-haspopup')).toBeNull();
    // The keyboard path stays advertised even to someone using the button.
    expect(btn?.getAttribute('title')).toContain('Ctrl+T');
  });

  it('Add terminal invokes the callback without selecting a tab', () => {
    const paneId = rootLeafId();
    let addTerminalCalls = 0;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const ws = activeWs();
    act(() => {
      root.render(
        React.createElement(SurfaceTabs, {
          surfaces: [],
          activeSurfaceId: '',
          workspace: ws,
          paneId,
          paneActive: true,
          onSelect: () => { throw new Error('onSelect should not run'); },
          onClose: () => undefined,
          onSplitHorizontal: () => undefined,
          onSplitVertical: () => undefined,
          onAddTerminal: () => { addTerminalCalls += 1; },
          onAddBrowser: () => undefined,
        }),
      );
    });

    clickNewTerminal();

    expect(addTerminalCalls).toBe(1);
  });

  it('Add terminal creates a terminal surface in this pane', () => {
    const paneId = rootLeafId();
    mount(paneId);

    clickNewTerminal();

    const leaf = getLeafPanes(activeWs().rootPane).find((l) => l.id === paneId)!;
    const terminals = leaf.surfaces.filter((s) => s.ptyId === 'test-pty');
    expect(terminals).toHaveLength(1);
    expect(leaf.activeSurfaceId).toBe(terminals[0].id);
  });

  it('Split right splits the pane horizontally (side-by-side columns)', () => {
    const paneId = rootLeafId();
    mount(paneId);
    expect(getLeafPanes(activeWs().rootPane)).toHaveLength(1);

    click('split-right');

    expect(getLeafPanes(activeWs().rootPane)).toHaveLength(2);
    expect(branchDirection(activeWs().rootPane)).toBe('horizontal');
  });

  it('Split down splits the pane vertically (stacked rows)', () => {
    const paneId = rootLeafId();
    mount(paneId);

    click('split-down');

    expect(getLeafPanes(activeWs().rootPane)).toHaveLength(2);
    expect(branchDirection(activeWs().rootPane)).toBe('vertical');
  });

  it('New browser adds a browser surface tab to this pane', () => {
    const paneId = rootLeafId();
    mount(paneId);

    click('new-browser');

    const leaf = getLeafPanes(activeWs().rootPane).find((l) => l.id === paneId)!;
    const browsers = leaf.surfaces.filter((s) => s.surfaceType === 'browser');
    expect(browsers).toHaveLength(1);
    expect(leaf.activeSurfaceId).toBe(browsers[0].id);
  });

  it('Zoom toggles this pane in zoomedPaneId (maximize ⇄ restore)', () => {
    const paneId = rootLeafId();
    mount(paneId);
    expect(useStore.getState().zoomedPaneId).toBeNull();

    click('zoom');
    expect(useStore.getState().zoomedPaneId).toBe(paneId);

    click('zoom');
    expect(useStore.getState().zoomedPaneId).toBeNull();
  });

  it('hides the cluster when the Settings toggle is off', () => {
    act(() => {
      useStore.getState().setPaneActionsVisible(false);
    });
    mount(rootLeafId());

    expect(container.querySelector('[data-pane-actions]')).toBeNull();
    // Nothing left: the cluster is hidden and the `+` is off by default. That
    // is the minimal-chrome setup working as asked, not a missing affordance —
    // every action here still has a key.
    expect(container.querySelectorAll('[data-pane-action]')).toHaveLength(0);
  });

  // The two toggles are independent: hiding the cluster must not take away a
  // `+` the user explicitly turned on, and vice versa.
  it('keeps the opt-in + when the cluster is hidden', () => {
    act(() => {
      useStore.getState().setPaneActionsVisible(false);
      useStore.getState().setPaneNewTerminalButton(true);
    });
    mount(rootLeafId());

    expect(container.querySelector('[data-pane-actions]')).toBeNull();
    const actions = Array.from(container.querySelectorAll('[data-pane-action]'))
      .map((el) => el.getAttribute('data-pane-action'));
    expect(actions).toEqual(['new-terminal']);
  });
});

function mountWithTerminal(paneId: string, paneActive = true): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const ws = activeWs();
  const leaf = getLeafPanes(ws.rootPane).find((l) => l.id === paneId)!;
  const surfaces = leaf.surfaces.length > 0
    ? leaf.surfaces
    : [{ id: 's1', ptyId: 'pty-1', title: 't', shell: 'bash', cwd: '/x', surfaceType: 'terminal' as const }];
  act(() => {
    root.render(
      React.createElement(SurfaceTabs, {
        surfaces,
        activeSurfaceId: surfaces[0].id,
        workspace: ws,
        paneId,
        paneActive,
        onSelect: () => undefined,
        onClose: () => undefined,
        onSplitHorizontal: () => undefined,
        onSplitVertical: () => undefined,
        onAddTerminal: () => undefined,
        onAddBrowser: () => undefined,
      }),
    );
  });
}

// The agent verbs went back to the bottom toolbar (2026-08-18), so the pane
// cluster carries split / browser / zoom only. These guard that they did not
// come back: a verb here is owned by one pane in a split, which is what the
// workspace-spanning bar exists to avoid claiming.
describe('SurfaceTabs pane cluster', () => {
  it('carries no agent verbs on the focused pane', () => {
    act(() => { useStore.getState().setAgentToolbarEnabled(true); });
    mountWithTerminal(rootLeafId(), true);
    expect(container.querySelector('[data-pane-action="attach"]')).toBeNull();
    expect(container.querySelector('[data-pane-action="compose"]')).toBeNull();
    expect(container.querySelector('[data-pane-action="new-conversation"]')).toBeNull();
    expect(container.querySelector('[data-pane-action="split-right"]')).not.toBeNull();
  });

  it('renders nothing when pane actions are hidden', () => {
    act(() => {
      useStore.getState().setAgentToolbarEnabled(true);
      useStore.getState().setPaneActionsVisible(false);
    });
    mountWithTerminal(rootLeafId(), true);
    expect(container.querySelector('[data-pane-actions]')).toBeNull();
  });

  it('is unaffected by the inject-chrome setting', () => {
    act(() => { useStore.getState().setAgentToolbarEnabled(false); });
    mountWithTerminal(rootLeafId(), true);
    expect(container.querySelector('[data-pane-action="split-right"]')).not.toBeNull();
  });
});

// ─── Narrow panes drop the cluster entirely ─────────────────────────────────
//
// Pane.tsx measures itself and combines the Settings toggle with the width
// check; SurfaceTabs just honors the answer. The fallback is the EXISTING
// cluster-off chrome (Pane's hover-revealed corner ⤢), not a new small layout.

describe('SurfaceTabs — actionsMode override', () => {
  it('renders no full cluster when the pane cannot afford it', () => {
    mount(rootLeafId(), { actionsMode: 'overflow' });

    const actions = Array.from(
      container.querySelectorAll('[data-pane-action]'),
    ).map((el) => el.getAttribute('data-pane-action'));
    expect(actions).toEqual([]);
  });

  it('still renders the tab strip — the thing the collapse exists to protect', () => {
    mount(rootLeafId(), { actionsMode: 'overflow' });
    expect(container.querySelector('[data-pane-tab]') ?? container.textContent).toBeTruthy();
  });

  it('falls back to the Settings toggle when the prop is omitted', () => {
    mount(rootLeafId());
    expect(container.querySelector('[data-pane-action="stash"]')).not.toBeNull();
  });

  it("renders nothing at `none` — the Settings toggle's mode", () => {
    mount(rootLeafId(), { actionsMode: 'none' });
    expect(container.querySelector('[data-pane-overflow-trigger]')).toBeNull();
    expect(container.querySelector('[data-pane-action]')).toBeNull();
  });
});

// ─── The collapsed cluster ──────────────────────────────────────────────────
//
// One ⋮ instead of five buttons, opening the same actions as a vertical menu.
// The menu portals to document.body (a pane owns its stacking context and
// clips its overflow, #957), so every assertion here queries the DOCUMENT, not
// the container.

describe('SurfaceTabs — the ⋮ overflow menu', () => {
  it('offers one trigger in place of the cluster', () => {
    mount(rootLeafId(), { actionsMode: 'overflow' });
    const trigger = container.querySelectorAll('[data-pane-overflow-trigger]');
    expect(trigger).toHaveLength(1);
    expect(document.querySelector('[data-pane-actions-menu]')).toBeNull();
  });

  it('opens the menu with every action the full cluster has', () => {
    mount(rootLeafId(), { actionsMode: 'overflow' });
    openOverflowMenu();

    const menu = document.querySelector('[data-pane-actions-menu]');
    expect(menu).not.toBeNull();
    const keys = Array.from(menu!.querySelectorAll('[data-pane-menu-action]')).map((el) =>
      el.getAttribute('data-pane-menu-action'),
    );
    // rename-pane is menu-only by design (#1021): the fold removed the
    // label's double-click in the single-tab case, and the menu is the
    // affordance that replaces it — the cluster stays icon-sized actions.
    // The snap-* entries (#1237) re-fit the RUNNING panes into each saved
    // layout template — the built-ins seed five of them.
    // mute-notifications is menu-only too: a per-pane setting, not a verb
    // the five-button cluster has room for.
    expect(keys.sort()).toEqual([
      'mute-notifications', 'new-browser', 'rename-pane', 'snap-builtin-2col', 'snap-builtin-2row',
      'snap-builtin-3col', 'snap-builtin-grid', 'snap-builtin-main-side',
      'split-down', 'split-right', 'stash', 'zoom',
    ]);
  });

  it('splits this pane from the menu', () => {
    mount(rootLeafId(), { actionsMode: 'overflow' });
    openOverflowMenu();
    clickMenu('split-right');

    const ws = activeWs();
    expect(getLeafPanes(ws.rootPane)).toHaveLength(2);
    expect(branchDirection(ws.rootPane)).toBe('horizontal');
  });

  // The action that had NO other entry point: the palette's Open Browser passes
  // forceNew, which splits off another pane. On a pane already too narrow to
  // hold its own buttons, that is the opposite of what was asked for.
  it('adds a browser tab to THIS pane from the menu', () => {
    const paneId = rootLeafId();
    mount(paneId, { actionsMode: 'overflow' });
    openOverflowMenu();
    clickMenu('new-browser');

    const leaf = getLeafPanes(activeWs().rootPane).find((p) => p.id === paneId);
    expect(leaf!.surfaces.some((s) => s.surfaceType === 'browser')).toBe(true);
    // Still ONE pane: the layout did not get more crowded to answer the click.
    expect(getLeafPanes(activeWs().rootPane)).toHaveLength(1);
  });

  it('zooms this pane from the menu', () => {
    const paneId = rootLeafId();
    mount(paneId, { actionsMode: 'overflow' });
    openOverflowMenu();
    clickMenu('zoom');
    expect(useStore.getState().zoomedPaneId).toBe(paneId);
  });

  it('closes after a selection', () => {
    mount(rootLeafId(), { actionsMode: 'overflow' });
    openOverflowMenu();
    clickMenu('zoom');
    expect(document.querySelector('[data-pane-actions-menu]')).toBeNull();
  });

  it('closes on Escape without acting', () => {
    const paneId = rootLeafId();
    mount(paneId, { actionsMode: 'overflow' });
    // zoomedPaneId is app-global and survives the workspace swap in beforeEach,
    // so assert this pane was never zoomed rather than that nothing is.
    expect(useStore.getState().zoomedPaneId).not.toBe(paneId);
    openOverflowMenu();
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[data-pane-actions-menu]')).toBeNull();
    expect(useStore.getState().zoomedPaneId).not.toBe(paneId);
  });

  it('opens from a right-click on a full-width header too — no ⋮ required', () => {
    mount(rootLeafId());
    expect(container.querySelector('[data-pane-overflow-trigger]')).toBeNull();
    expect(container.querySelector('[data-pane-action="stash"]')).not.toBeNull();

    act(() => {
      container.firstElementChild!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      );
    });
    expect(document.querySelector('[data-pane-actions-menu]')).not.toBeNull();
  });

  it('leaves the native context menu alone on a rename input', () => {
    // #1021 folds the label away on an unnamed single-tab pane, so name it
    // first — a labelled pane still renames the way it always did.
    useStore.getState().setPaneLabel(rootLeafId(), 'named');
    mount(rootLeafId(), { actionsMode: 'overflow' });
    // Enter pane-rename mode the way a user does: double-click the label.
    act(() => {
      container.querySelector('[data-pane-label]')!.dispatchEvent(
        new MouseEvent('dblclick', { bubbles: true }),
      );
    });
    const input = container.querySelector<HTMLInputElement>('[data-pane-label-input]');
    expect(input, 'rename input should be editing').not.toBeNull();

    let notCanceled = true;
    act(() => {
      notCanceled = input!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      );
    });
    // Not preventDefault-ed (the native cut/copy/paste menu would show), and
    // the pane menu did not open over it.
    expect(notCanceled).toBe(true);
    expect(document.querySelector('[data-pane-actions-menu]')).toBeNull();
  });

  it('moves focus into the menu and hands it back to the trigger on close', () => {
    mount(rootLeafId(), { actionsMode: 'overflow' });
    const trigger = container.querySelector<HTMLButtonElement>('[data-pane-overflow-trigger]')!;
    // A real click focuses the button before the click handler runs; jsdom's
    // dispatchEvent does not, so establish that state explicitly.
    act(() => { trigger.focus(); });
    openOverflowMenu();

    const first = document.querySelector<HTMLButtonElement>('[data-pane-menu-action]');
    expect(document.activeElement).toBe(first);

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[data-pane-actions-menu]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('lets an outside click KEEP the focus it earned — no snatch-back to the trigger', () => {
    mount(rootLeafId(), { actionsMode: 'overflow' });
    const trigger = container.querySelector<HTMLButtonElement>('[data-pane-overflow-trigger]')!;
    act(() => { trigger.focus(); });
    openOverflowMenu();

    // A real outside mousedown focuses its target BEFORE the menu's cleanup
    // runs (focus is the browser's default mousedown action). Model that
    // order: focus the outside element, then deliver the closing mousedown.
    const outside = container.querySelector<HTMLButtonElement>('[data-pane-label]')
      ? container.querySelector<HTMLElement>('[data-pane-label]')!
      : container.firstElementChild as HTMLElement;
    const outsideBtn = document.createElement('button');
    container.appendChild(outsideBtn);
    act(() => {
      outsideBtn.focus();
      outside.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });

    expect(document.querySelector('[data-pane-actions-menu]')).toBeNull();
    // Measured live before the fix: focus bounced back to the ⋮ trigger here.
    expect(document.activeElement).toBe(outsideBtn);
    outsideBtn.remove();
  });

  it('walks the items with the arrow keys, wrapping at both ends', () => {
    mount(rootLeafId(), { actionsMode: 'overflow' });
    openOverflowMenu();
    const items = [...document.querySelectorAll<HTMLButtonElement>('[data-pane-menu-action]')];
    // 7 base actions + 5 snap-to-layout entries (the built-in templates).
    expect(items.length).toBe(12);
    const press = (key: string) => act(() => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true }),
      );
    });

    expect(document.activeElement).toBe(items[0]);
    press('ArrowDown');
    expect(document.activeElement).toBe(items[1]);
    press('ArrowUp');
    press('ArrowUp'); // wraps 0 → last
    expect(document.activeElement).toBe(items[items.length - 1]);
    press('ArrowDown'); // wraps last → 0
    expect(document.activeElement).toBe(items[0]);
    press('End');
    expect(document.activeElement).toBe(items[items.length - 1]);
    press('Home');
    expect(document.activeElement).toBe(items[0]);
  });

  // The Settings toggle is a deliberate "I want no pane chrome" choice, not a
  // width accident: honour it on right-click too.
  it('stays closed on right-click when the operator turned pane actions off', () => {
    act(() => {
      useStore.getState().setPaneActionsVisible(false);
    });
    mount(rootLeafId());

    act(() => {
      container.firstElementChild!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      );
    });
    expect(document.querySelector('[data-pane-actions-menu]')).toBeNull();
  });
});

// #3547 — moving the menu's tab out of its pane: "Move tab to new pane
// right/down" and the "Move tab to pane" submenu. Real store, real moveSurface.
describe('SurfaceTabs move-tab menu entries', () => {
  let savedGate: 'pending' | 'ready';

  function leafById(id: string): PaneLeaf {
    return getLeafPanes(activeWs().rootPane).find((l) => l.id === id) as PaneLeaf;
  }

  /** Pane A holds `tabsInA` terminals; with `withB`, a second pane B with one. */
  function setup(tabsInA: number, withB = true): { a: string; b: string | null } {
    const state = useStore.getState();
    const ws = activeWs();
    const a = ws.rootPane.id;
    for (let i = 0; i < tabsInA; i++) state.addSurface(a, `pty-a${i}`, 'bash', '/tmp', ws.id);
    let b: string | null = null;
    if (withB) {
      const made = useStore.getState().splitPane(a, 'horizontal', ws.id);
      b = typeof made === 'string' ? made : null;
      if (!b) throw new Error('split failed');
      if (leafById(b).surfaces.length === 0) useStore.getState().addSurface(b, 'pty-b0', 'bash', '/tmp', ws.id);
    }
    return { a, b };
  }

  /** Mount pane `paneId` with its real tabs, as Pane.tsx does. */
  function mountPane(paneId: string, workspace: Workspace = activeWs()): void {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    renderPane(paneId, workspace);
  }

  /** (Re-)render pane `paneId` from the store's current leaf. */
  function renderPane(paneId: string, workspace: Workspace = activeWs()): void {
    const leaf = leafById(paneId);
    act(() => {
      root.render(
        React.createElement(SurfaceTabs, {
          surfaces: leaf.surfaces,
          activeSurfaceId: leaf.activeSurfaceId,
          workspace,
          paneId,
          paneActive: true,
          actionsMode: 'overflow',
          onSelect: () => undefined,
          onClose: () => undefined,
          onSplitHorizontal: () => undefined,
          onSplitVertical: () => undefined,
          onAddTerminal: () => undefined,
          onAddBrowser: () => undefined,
        }),
      );
    });
  }

  function menuItemEl(action: string): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>(`[data-pane-menu-action="${action}"]`);
  }

  function menuKeys(): string[] {
    return Array.from(document.querySelectorAll('[data-pane-menu-action]')).map((el) => el.getAttribute('data-pane-menu-action')!);
  }

  beforeEach(() => {
    savedGate = useStore.getState().paneGate;
    useStore.setState({ paneGate: 'ready' });
  });

  afterEach(() => {
    useStore.setState({ paneGate: savedGate });
    useStore.setState((s) => { s.surfaceAgent = {}; });
  });

  it('offers the three move entries right after split down', () => {
    const { a } = setup(2);
    mountPane(a);
    openOverflowMenu();
    const keys = menuKeys();
    const at = keys.indexOf('split-down');
    expect(keys.slice(at + 1, at + 4)).toEqual(['move-tab-right', 'move-tab-down', 'move-tab-to-pane']);
    for (const k of ['move-tab-right', 'move-tab-down', 'move-tab-to-pane']) {
      expect(menuItemEl(k)!.getAttribute('aria-disabled')).toBeNull();
    }
    expect(menuItemEl('move-tab-to-pane')!.getAttribute('aria-haspopup')).toBe('menu');
  });

  it('moves the tab into a new pane on the right', async () => {
    const { a } = setup(2, false);
    // No right-clicked tab: the menu acts on the active one.
    const moving = leafById(a).activeSurfaceId;
    mountPane(a);
    openOverflowMenu();
    clickMenu('move-tab-right');
    await vi.waitFor(() => expect(getLeafPanes(activeWs().rootPane)).toHaveLength(2), { timeout: 5_000 });
    expect(branchDirection(activeWs().rootPane)).toBe('horizontal');
    expect(leafById(a).surfaces.map((s) => s.id)).not.toContain(moving);
  });

  it('disables the new-pane entries on a pane\'s only tab, and says why', () => {
    const { b } = setup(1);
    mountPane(b!);
    openOverflowMenu();
    for (const k of ['move-tab-right', 'move-tab-down']) {
      const el = menuItemEl(k)!;
      expect(el.getAttribute('aria-disabled')).toBe('true');
      expect(el.getAttribute('title')).toBe('This is the only tab in the pane');
    }
    // Into ANOTHER pane is still fine: the emptied pane just closes.
    expect(menuItemEl('move-tab-to-pane')!.getAttribute('aria-disabled')).toBeNull();
  });

  it('disables every move entry on an agent tab, pointing at the pane move', () => {
    const { a } = setup(2);
    const agentPty = leafById(a).surfaces.find((s) => s.id === leafById(a).activeSurfaceId)!.ptyId;
    useStore.setState((s) => { s.surfaceAgent[agentPty] = { name: 'claude', status: 'running' } as never; });
    mountPane(a);
    openOverflowMenu();
    for (const k of ['move-tab-right', 'move-tab-down', 'move-tab-to-pane']) {
      const el = menuItemEl(k)!;
      expect(el.getAttribute('aria-disabled')).toBe('true');
      expect(el.getAttribute('title')).toBe('Move the pane instead, or stop the agent first');
    }
  });

  it('leaves the move entries out on a shadow workspace', () => {
    const { a } = setup(2);
    mountPane(a, { ...activeWs(), id: formatShadowWorkspaceId('host-1', 'remote-ws')! });
    openOverflowMenu();
    const keys = menuKeys();
    expect(keys).not.toContain('move-tab-right');
    expect(keys).not.toContain('move-tab-down');
    expect(keys).not.toContain('move-tab-to-pane');
  });

  it('lists the other panes by tag and label, and moves the tab into the chosen one', async () => {
    const { a, b } = setup(2);
    useStore.getState().setPaneLabel(b!, 'backend');
    const moving = leafById(a).activeSurfaceId;
    mountPane(a);
    openOverflowMenu();
    clickMenu('move-tab-to-pane');

    const items = Array.from(document.querySelectorAll<HTMLElement>('[data-pane-menu-action]'));
    expect(items.map((el) => el.getAttribute('data-pane-menu-action'))).toEqual([`move-to-pane:${b}`]);
    const tag = `#w${activeWs().wsOrdinal ?? 0}-${leafById(b!).ordinal ?? 0}`;
    expect(items[0]!.textContent).toContain(`${tag} · backend`);

    clickMenu(`move-to-pane:${b}`);
    await vi.waitFor(() => expect(leafById(b!).surfaces.map((s) => s.id)).toContain(moving), { timeout: 5_000 });
    // Appended: the target's own tab stays first.
    expect(leafById(b!).surfaces.at(-1)!.id).toBe(moving);
  });

  it('shows one disabled "No other panes" row when the workspace has one pane', () => {
    const { a } = setup(2, false);
    mountPane(a);
    openOverflowMenu();
    clickMenu('move-tab-to-pane');
    const items = Array.from(document.querySelectorAll<HTMLElement>('[data-pane-menu-action]'));
    expect(items).toHaveLength(1);
    expect(items[0]!.textContent).toContain('No other panes');
    expect(items[0]!.getAttribute('aria-disabled')).toBe('true');
  });

  it('closes the menu, rather than retargeting the active tab, when the right-clicked tab goes away', () => {
    const { a } = setup(3, false);
    const [first, second] = leafById(a).surfaces.map((s) => s.id);
    useStore.getState().setActiveSurface(a, first!);
    mountPane(a);
    act(() => {
      container.querySelector(`[data-surface-tab-id="${second}"]`)!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
      );
    });
    expect(menuItemEl('move-tab-right')).not.toBeNull();
    act(() => {
      useStore.setState((s) => {
        const ws = s.workspaces.find((w) => w.id === s.activeWorkspaceId)!;
        const l = getLeafPanes(ws.rootPane).find((p) => p.id === a) as PaneLeaf;
        l.surfaces = l.surfaces.filter((x) => x.id !== second);
      });
    });
    renderPane(a);
    expect(menuItemEl('move-tab-right')).toBeNull();
    expect(menuItemEl('rename-tab')).toBeNull();
  });

  it('relabels the move entries when the locale changes while the menu is open', async () => {
    await loadLocale('ko');
    const { a } = setup(2, false);
    mountPane(a);
    openOverflowMenu();
    expect(menuItemEl('move-tab-right')!.textContent).toContain(en['pane.moveTabRight']);
    try {
      act(() => { useStore.getState().setLocale('ko'); });
      expect(menuItemEl('move-tab-right')!.textContent).toContain(ko['pane.moveTabRight']);
      clickMenu('move-tab-to-pane');
      expect(menuItemEl('move-to-pane-none')!.textContent).toContain(ko['pane.moveTabNoPanes']);
      act(() => { useStore.getState().setLocale('en'); });
      expect(menuItemEl('move-to-pane-none')!.textContent).toContain(en['pane.moveTabNoPanes']);
    } finally {
      act(() => { useStore.getState().setLocale('en'); });
    }
  });

  it('disables a destination row when the tab becomes an agent while the submenu is open', () => {
    const { a, b } = setup(2);
    mountPane(a);
    openOverflowMenu();
    clickMenu('move-tab-to-pane');
    expect(menuItemEl(`move-to-pane:${b}`)!.getAttribute('aria-disabled')).toBeNull();
    const agentPty = leafById(a).surfaces.find((s) => s.id === leafById(a).activeSurfaceId)!.ptyId;
    act(() => {
      useStore.setState((s) => { s.surfaceAgent[agentPty] = { name: 'claude', status: 'running' } as never; });
    });
    const row = menuItemEl(`move-to-pane:${b}`)!;
    expect(row.getAttribute('aria-disabled')).toBe('true');
    expect(row.getAttribute('title')).toBe('Move the pane instead, or stop the agent first');
  });

  it('Escape in the submenu steps back to the main menu', () => {
    const { a } = setup(2);
    mountPane(a);
    openOverflowMenu();
    clickMenu('move-tab-to-pane');
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(menuItemEl('move-tab-to-pane')).not.toBeNull();
    expect(document.activeElement).toBe(menuItemEl('move-tab-to-pane'));
  });
});
