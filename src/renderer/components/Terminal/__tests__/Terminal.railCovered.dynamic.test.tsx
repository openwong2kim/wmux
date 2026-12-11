// @vitest-environment jsdom
//
// A terminal under a rail page (Fleet, Git, Settings...) is not visible: it
// takes the hidden path a background workspace's terminal takes, and is
// visible again once the Workspaces page is back. The daemon's viewer report
// (deskVisible) keeps the uncovered value. The Bots page's own terminals are
// on screen on a rail page: they sit outside the covered slot and stay visible.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useStore } from '../../../stores';
import { selectRailCovered } from '../../Layout/WorkspaceViewport';
import { RailCoveredContext } from '../../Pane/railCovered';

const seen: Array<{ isVisible?: boolean; deskVisible?: boolean }> = [];
vi.mock('../../../hooks/useTerminal', () => ({
  useTerminal: (_ref: unknown, options: { isVisible?: boolean; deskVisible?: boolean }) => {
    seen.push({ isVisible: options.isVisible, deskVisible: options.deskVisible });
    return {
      terminal: { current: null },
      terminalInstance: null,
      fit: vi.fn(),
      searchAddonRef: { current: null },
      findNext: vi.fn(),
      findPrevious: vi.fn(),
      clearSearch: vi.fn(),
      getScrollPosition: () => 0,
      scrollToLine: vi.fn(),
      retryConnection: vi.fn(),
    };
  },
  copySelectionWithFeedback: vi.fn(),
  getPaneSyncUi: () => null,
  subscribePaneSyncUi: () => (): void => undefined,
}));
vi.mock('../SearchBar', () => ({ default: () => null }));
vi.mock('../ViCopyMode', () => ({ default: () => null }));
vi.mock('../BookmarkIndicator', () => ({ default: () => null }));
vi.mock('../ContextMenu', () => ({ default: () => null }));
vi.mock('../ScrollToBottomButton', () => ({ default: () => null }));
// WorkspaceViewport is imported for its selector only.
vi.mock('../../Pane/PaneContainer', () => ({ default: () => null }));

import TerminalComponent from '../Terminal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

/** The covered slot's provider, as WorkspaceSlot wires it from the store. */
function CoveredSlot({ children }: { children: React.ReactNode }) {
  const covered = useStore(selectRailCovered);
  return <RailCoveredContext.Provider value={covered}>{children}</RailCoveredContext.Provider>;
}

const terminal = <TerminalComponent ptyId="pty-1" isWorkspaceVisible />;
const last = () => seen[seen.length - 1];
const route = (appRoute: string, inspectModeActive = false) =>
  act(() => useStore.setState({ appRoute, inspectModeActive } as never));

beforeEach(() => {
  seen.length = 0;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  (window as unknown as { electronAPI: unknown }).electronAPI = { pty: {} };
  route('workspaces');
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('a terminal under a rail page', () => {
  it('is not visible while a rail page covers the Workspaces page, and visible again on return', () => {
    act(() => root.render(<CoveredSlot>{terminal}</CoveredSlot>));
    expect(last()).toEqual({ isVisible: true, deskVisible: true });
    for (const page of ['fleet', 'bots', 'git', 'settings', 'plugin:example']) {
      route(page);
      expect(last(), page).toEqual({ isVisible: false, deskVisible: true });
    }
    route('workspaces');
    expect(last()).toEqual({ isVisible: true, deskVisible: true });
  });

  it('stays visible under Settings in inspect mode (the page shrinks to a floating bar)', () => {
    act(() => root.render(<CoveredSlot>{terminal}</CoveredSlot>));
    route('settings', true);
    expect(last()).toEqual({ isVisible: true, deskVisible: true });
  });

  it('a background workspace stays hidden on either page', () => {
    act(() => root.render(<CoveredSlot><TerminalComponent ptyId="pty-1" isWorkspaceVisible={false} /></CoveredSlot>));
    expect(last()).toEqual({ isVisible: false, deskVisible: false });
    route('fleet');
    expect(last()).toEqual({ isVisible: false, deskVisible: false });
  });

  it("the Bots page's own terminals stay visible on its rail page", () => {
    // BotsWorkerPanel mounts its PaneContainer outside any covered slot.
    route('bots');
    act(() => root.render(terminal));
    expect(last()).toEqual({ isVisible: true, deskVisible: true });
  });
});
