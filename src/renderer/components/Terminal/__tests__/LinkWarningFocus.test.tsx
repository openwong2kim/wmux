// @vitest-environment jsdom
// A link clicked in an inactive pane: xterm raises the warning on mouseup, and
// the click that follows makes that pane active. The pane focus driver must not
// then pull the keyboard out of the dialog into the shell behind it.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useActivePaneFocus } from '../../../hooks/useActivePaneFocus';
import { terminalRegistry } from '../../../hooks/useTerminal';
import { useStore } from '../../../stores';
import type { Workspace } from '../../../../shared/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const leaf = (id: string, ptyId: string) => ({
  id, type: 'leaf' as const, activeSurfaceId: `s-${id}`,
  surfaces: [{ id: `s-${id}`, ptyId, title: id, shell: 'bash', cwd: '.' }],
});
const workspace: Workspace = {
  id: 'w1', name: 'w1', activePaneId: 'p1',
  rootPane: { id: 'split', type: 'branch', direction: 'horizontal', children: [leaf('p1', 'pty-1'), leaf('p2', 'pty-2')] },
};

function Harness() {
  useActivePaneFocus();
  return null;
}

let root: Root;
const focus = vi.fn();

beforeEach(() => {
  useStore.setState({ workspaces: [structuredClone(workspace)], activeWorkspaceId: 'w1', appRoute: 'workspaces', linkWarning: null });
  terminalRegistry.set('pty-2', { focus } as never);
  root = createRoot(document.createElement('div'));
  act(() => root.render(<Harness />));
  focus.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  terminalRegistry.delete('pty-2');
  useStore.setState({ linkWarning: null });
});

const activateSecondPane = () => act(() => useStore.setState((s) => {
  s.workspaces[0].activePaneId = 'p2';
}));

describe('pane focus while the link warning is open', () => {
  it('moves focus to the newly active pane when no warning is open', () => {
    activateSecondPane();
    expect(focus).toHaveBeenCalled();
  });

  it('leaves focus in the dialog when the click activates another pane', () => {
    act(() => useStore.getState().showLinkWarning({ href: 'https://example.com/', kind: 'local', open: vi.fn() }));
    activateSecondPane();
    expect(focus).not.toHaveBeenCalled();
  });
});
