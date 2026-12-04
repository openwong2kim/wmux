// @vitest-environment jsdom
//
// A rail page covering the Workspaces page hides the active slot (display:none)
// so xterm's IntersectionObserver pauses rendering, while the panes keep
// isWorkspaceVisible=true: output stays on the live parse path and the
// terminals stay mounted. Settings in inspect mode floats over live panes, so
// it does not cover them.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import type { Workspace } from '../../../../shared/types';

const seen = new Map<string, boolean>();
vi.mock('../../Pane/PaneContainer', () => ({
  default: function PaneContainerMock({ workspace, isWorkspaceVisible }: { workspace: Workspace; isWorkspaceVisible: boolean }) {
    seen.set(workspace.id, isWorkspaceVisible);
    return <div data-panes={workspace.id} />;
  },
}));

import { WorkspaceViewport } from '../WorkspaceViewport';
import { useStore } from '../../../stores';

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
afterEach(() => { for (let c = cleanups.pop(); c; c = cleanups.pop()) c(); seen.clear(); });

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

    act(() => useStore.setState({ appRoute: 'fleet' } as never));
    expect(host('w1')).toBe('none');
    expect(seen.get('w1')).toBe(true);

    act(() => useStore.setState({ appRoute: 'workspaces' } as never));
    expect(host('w1')).toBe('flex');
    expect(seen.get('w1')).toBe(true);
  });

  it('keeps the active slot shown under Settings in inspect mode', () => {
    mount({ appRoute: 'settings', inspectModeActive: true });
    expect(host('w1')).toBe('flex');
    act(() => useStore.setState({ inspectModeActive: false } as never));
    expect(host('w1')).toBe('none');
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
  });
});
