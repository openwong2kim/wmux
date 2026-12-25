// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import DaemonLinkNotice from '../DaemonLinkNotice';
import { useStore } from '../../../stores';
import type { PaneLinkNotice } from '../../../daemon/daemonLinkNotice';
import type { Workspace } from '../../../../shared/types';

const leaf = (n: number) => ({
  id: `p-${n}`, type: 'leaf' as const, activeSurfaceId: `s-${n}`,
  surfaces: [{ id: `s-${n}`, ptyId: `pty-${n}`, title: `${n}`, shell: 'pwsh.exe', cwd: 'Z:\\' }],
});
/** Its first pane is the active one. */
const workspace = (id: string, ...panes: number[]): Workspace => ({
  id, name: id, activePaneId: `p-${panes[0]}`,
  rootPane: { id: `split-${id}`, type: 'branch', direction: 'horizontal', children: panes.map(leaf) },
});
const TITLE = 'Waiting for drive Z:, which does not answer.';
const HINT = 'All panes are paused until it does. Programs in them keep running, and what you type reaches them then. If it takes long, check your network or VPN.';

describe('the row at the top of a pane', () => {
  let at: HTMLElement;
  let root: Root;
  beforeEach(() => {
    useStore.setState({ workspaces: [workspace('w-1', 1, 2), workspace('w-2', 3)], activeWorkspaceId: 'w-1' });
    at = document.createElement('div');
    root = createRoot(at);
  });
  afterEach(() => { act(() => { root.unmount(); }); });

  const show = (notice: Partial<PaneLinkNotice> & Pick<PaneLinkNotice, 'state'>): void => act(() => {
    root.render([1, 2, 3].map((n) => createElement('section', { key: n, id: `row-${n}` },
      createElement(DaemonLinkNotice, { surfaceId: `s-${n}`, notice: { attempt: 0, inputLost: false, ...notice } }))));
  });
  const words = (n: number): string[] => [...at.querySelectorAll(`#row-${n} .ui-row-title, #row-${n} .ui-row-detail`)].map((p) => p.textContent ?? '');

  it('names the drive the daemon waits for, says what becomes of the panes and what to check, and asks for nothing', () => {
    show({ state: 'waiting', drive: 'Z:' });
    expect(words(1)).toEqual([TITLE, HINT]);
    // Said once, in the quiet look, not as an alarm.
    expect([...at.querySelectorAll('[role]')].map((r) => [r.closest('section')?.id, r.getAttribute('role')])).toEqual([['row-1', 'status']]);
    expect([...at.querySelectorAll<HTMLElement>('.ui-notice')].map((r) => r.dataset.tone)).toEqual(['neutral', 'neutral', 'neutral']);
    expect(at.querySelector('button')).toBeNull();
  });

  it('says only that it waits in every other pane, also beside another workspace, and all of it once that pane is in front', () => {
    show({ state: 'waiting', drive: 'Z:' });
    expect([words(2), words(3)]).toEqual([[TITLE], [TITLE]]);
    // Cut in a narrow pane, whole on hover.
    expect(at.querySelector('#row-2 .ui-row-title')?.getAttribute('title')).toBe(TITLE);
    act(() => { useStore.setState({ workspaces: [{ ...workspace('w-1', 1, 2), activePaneId: 'p-2' }, workspace('w-2', 3)] }); });
    expect([words(1), words(2)]).toEqual([[TITLE], [TITLE, HINT]]);
    act(() => { useStore.setState({ activeWorkspaceId: 'w-2' }); });
    expect([words(1), words(2), words(3)]).toEqual([[TITLE], [TITLE], [TITLE, HINT]]);
  });

  it('says in every pane that its input was lost, and that the connection is', () => {
    show({ state: 'waiting', drive: 'Z:', inputLost: true });
    for (const n of [1, 2, 3]) expect(words(n)).toHaveLength(2);
    show({ state: 'gave-up' });
    for (const n of [1, 2, 3]) expect(words(n)).toHaveLength(2);
    expect(at.querySelectorAll('[role="alert"]')).toHaveLength(3);
  });
});
