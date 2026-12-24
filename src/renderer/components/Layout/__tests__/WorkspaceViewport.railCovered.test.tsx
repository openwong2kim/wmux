// @vitest-environment jsdom
//
// A rail page covering the Workspaces page hides the active slot (display:none)
// so xterm's IntersectionObserver pauses rendering, while the panes keep
// isWorkspaceVisible=true and stay mounted. The slot tells its terminals they
// are covered (RailCoveredContext), which parks them like a background
// workspace's. Settings in inspect mode floats over live panes, so it does not
// cover them.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act, useContext } from 'react';
import type { Workspace } from '../../../../shared/types';
import { RailCoveredContext } from '../../Pane/railCovered';

const seen = new Map<string, boolean>();
const covered = new Map<string, boolean>();
vi.mock('../../Pane/PaneContainer', () => ({
  default: function PaneContainerMock({ workspace, isWorkspaceVisible }: { workspace: Workspace; isWorkspaceVisible: boolean }) {
    seen.set(workspace.id, isWorkspaceVisible);
    covered.set(workspace.id, useContext(RailCoveredContext));
    return <div data-panes={workspace.id} />;
  },
}));

import { WorkspaceViewport } from '../WorkspaceViewport';
import { useStore } from '../../../stores';
import { __setOpenBrowserTasksForTesting } from '../../../hooks/useOpenBrowserTasks';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function ws(id: string): Workspace {
  return {
    id,
    name: id,
    rootPane: { type: 'leaf', id: `${id}-root`, surfaces: [], activeSurfaceId: '' } as unknown as Workspace['rootPane'],
    activePaneId: `${id}-root`,
  } as Workspace;
}

const cleanups: Array<() => void> = [];
afterEach(() => { for (let c = cleanups.pop(); c; c = cleanups.pop()) c(); seen.clear(); covered.clear(); });

function mount(state: Record<string, unknown>) {
  act(() => useStore.setState({
    workspaces: [ws('w1'), ws('w2')],
    activeWorkspaceId: 'w1',
    multiviewIds: [],
    parkedWorkspaceIds: {},
    paneGate: 'ready',
    appRoute: 'workspaces',
    inspectModeActive: false,
    botsWorkerPanel: null,
    ...state,
  } as never));
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  act(() => root.render(<WorkspaceViewport />));
  cleanups.push(() => { act(() => root.unmount()); el.remove(); });
}

// The element whose inline display decides whether the panes are laid out.
const host = (id: string) => (document.querySelector(`[data-panes="${id}"]`)?.parentElement as HTMLElement).style.display;

describe('WorkspaceViewport under a rail page', () => {
  it('hides the active slot while a rail page covers it, and keeps its panes visible to the data path', () => {
    mount({});
    expect(host('w1')).toBe('flex');
    expect(host('w2')).toBe('none');

    expect(covered.get('w1')).toBe(false);

    act(() => useStore.setState({ appRoute: 'fleet' } as never));
    expect(host('w1')).toBe('none');
    expect(seen.get('w1')).toBe(true);
    expect(covered.get('w1')).toBe(true);
    // A background slot is hidden by its own flag, not by the page.
    expect(covered.get('w2')).toBe(false);

    act(() => useStore.setState({ appRoute: 'workspaces' } as never));
    expect(host('w1')).toBe('flex');
    expect(seen.get('w1')).toBe(true);
    expect(covered.get('w1')).toBe(false);
  });

  it('keeps the active slot shown under Settings in inspect mode', () => {
    mount({ appRoute: 'settings', inspectModeActive: true });
    expect(host('w1')).toBe('flex');
    expect(covered.get('w1')).toBe(false);
    act(() => useStore.setState({ inspectModeActive: false } as never));
    expect(host('w1')).toBe('none');
    expect(covered.get('w1')).toBe(true);
  });

  it('hides the multiview tiles under a rail page and keeps them visible to the data path', () => {
    // jsdom has no scrollIntoView; the active tile calls it on mount.
    const proto = Element.prototype as { scrollIntoView?: () => void };
    const had = proto.scrollIntoView;
    proto.scrollIntoView = vi.fn();
    cleanups.unshift(() => { proto.scrollIntoView = had; });
    mount({ multiviewIds: ['w1', 'w2'] });
    expect([host('w1'), host('w2')]).toEqual(['flex', 'flex']);
    act(() => useStore.setState({ appRoute: 'git' } as never));
    expect([host('w1'), host('w2')]).toEqual(['none', 'none']);
    expect([seen.get('w1'), seen.get('w2')]).toEqual([true, true]);
    expect([covered.get('w1'), covered.get('w2')]).toEqual([true, true]);
  });

  it('a workspace nobody looks at keeps its layout, unseen, while it holds a bot\'s own tab, tiles or not', () => {
    const proto = Element.prototype as { scrollIntoView?: () => void };
    const had = proto.scrollIntoView;
    proto.scrollIntoView = vi.fn();
    cleanups.unshift(() => { proto.scrollIntoView = had; });
    const holding = (id: string, browserPartition: string): Workspace => ({
      ...ws(id), rootPane: { type: 'leaf', id: `${id}-root`, surfaces: [{ id: `${id}-tab`, ptyId: '', surfaceType: 'browser', browserPartition }], activeSurfaceId: `${id}-tab` } as unknown as Workspace['rootPane'],
    });
    const style = (id: string) => { const s = (document.querySelector(`[data-panes="${id}"]`)?.parentElement as HTMLElement | undefined)?.style; return s && [s.display, s.opacity]; };
    __setOpenBrowserTasksForTesting(['bot']);
    cleanups.unshift(() => __setOpenBrowserTasksForTesting([]));
    mount({ workspaces: [ws('w1'), ws('w2'), holding('bot', 'persist:wmux-bot-0000beef'), holding('own', 'persist:wmux-default')] });
    expect([style('bot'), style('own'), style('w2')]).toEqual([['flex', '0.001'], ['none', ''], ['none', '']]);
    expect(seen.get('bot')).toBe(false);
    act(() => useStore.setState({ activeWorkspaceId: 'bot' } as never));
    expect(style('bot')).toEqual(['flex', '']);
    act(() => useStore.setState({ appRoute: 'bots' } as never));
    expect(style('bot')).toEqual(['flex', '0.001']);
    act(() => useStore.setState({ appRoute: 'workspaces', activeWorkspaceId: 'w1', multiviewIds: ['w1', 'w2'] } as never));
    expect([style('bot'), style('own')]).toEqual([['flex', '0.001'], undefined]);
    // The task ended: like any other workspace.
    act(() => __setOpenBrowserTasksForTesting([]));
    expect(style('bot')).toBeUndefined();
    act(() => useStore.setState({ multiviewIds: [] } as never));
    expect(style('bot')).toEqual(['none', '']);
  });
});
