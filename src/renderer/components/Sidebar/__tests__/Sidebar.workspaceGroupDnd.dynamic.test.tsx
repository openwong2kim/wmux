// @vitest-environment jsdom
// #3273 — drag-and-drop filing of workspaces into sidebar groups: a row dropped
// on a group's header or among its rows is filed there, a grouped row dropped
// on the ungrouped area leaves its group, and a drop that would change nothing
// is not offered. moveWorkspaceToGroup is the only write.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import Sidebar from '../Sidebar';
import { EMPTY_FILTER } from '../workspaceFilter';
import { useStore } from '../../../stores';
import type { Pane, Workspace } from '../../../../shared/types';
import type { WorkspaceGroup } from '../../../../shared/workspaceGroups';
import type { WorkspaceSettleMap } from '../../../../shared/workspaceSettle';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function ws(id: string, groupId?: string): Workspace {
  const rootPane: Pane = {
    id: `${id}-p`, type: 'leaf', activeSurfaceId: `${id}-s`,
    surfaces: [{ id: `${id}-s`, ptyId: `pty-${id}`, title: '', shell: 'zsh', cwd: '/r', surfaceType: 'terminal' }],
  };
  return { id, name: id, rootPane, activePaneId: `${id}-p`, ...(groupId ? { groupId } : {}) };
}
// Every filing call, on top of the real action.
let filed: [string, string | undefined][] = [];
const realMove = useStore.getState().moveWorkspaceToGroup;
function seed(opts: { groups: WorkspaceGroup[]; members?: Record<string, string>; pinned?: string[]; settle?: WorkspaceSettleMap }) {
  filed = [];
  act(() => useStore.setState({
    workspaces: ['a', 'b', 'c', 'd'].map((id) => ws(id, opts.members?.[id])),
    workspaceGroups: opts.groups,
    workspaceGroupRenamingId: null,
    activeWorkspaceId: '',
    sidebarSearch: '',
    sidebarFilter: EMPTY_FILTER,
    activeRemoteKey: null,
    sidebarSortMode: 'manual',
    sidebarAttentionFirst: false,
    sidebarPinnedIds: opts.pinned ?? [],
    sidebarNewAt: {},
    missionByPaneGroup: {},
    fanoutLineage: {},
    fanoutSpawnOwner: {},
    workspaceSettle: { states: opts.settle ?? {}, idleDays: 3, hqWorkspaceId: null },
    workspaceSettleGroupsOpen: {},
    draggedWorkspaceIndex: null,
    draggedWorkspaceId: null,
    terminalTextDropDragActive: false,
  } as never));
  act(() => useStore.setState({
    moveWorkspaceToGroup: (id: string, groupId: string | undefined) => { filed.push([id, groupId]); realMove(id, groupId); },
  } as never));
}
const section = (id: string) => document.querySelector(`[data-workspace-group="${id}"]`) as HTMLElement;
const head = (id: string) => document.querySelector(`[data-workspace-group-head="${id}"]`) as HTMLButtonElement;
const ungrouped = () => document.querySelector('[data-workspace-ungrouped]') as HTMLElement;
const rowsIn = (el: Element) => [...el.querySelectorAll('.sidebar-row')].map((r) => r.textContent?.match(/^[a-z]+/)?.[0]);
const row = (id: string) => [...document.querySelectorAll('.sidebar-row')].find((r) => r.textContent?.startsWith(id)) as HTMLElement;
const groupOf = (id: string) => useStore.getState().workspaces.find((w) => w.id === id)?.groupId;
const stored = () => useStore.getState().workspaces.map((w) => w.id);
const lineShown = () => document.querySelector('.bg-\\[var\\(--accent-blue\\)\\]') !== null;

type FakeDrag = Event & { dataTransfer: { dropEffect: string } };
// jsdom rects are all zero: clientY -1 is above a row's midpoint, 1 below it.
function fireDrag(el: Element, type: string, clientY = 1): FakeDrag {
  const data: Record<string, string> = {};
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(e, 'dataTransfer', {
    value: { getData: (k: string) => data[k] ?? '', setData: (k: string, v: string) => { data[k] = v; }, dropEffect: 'none', effectAllowed: 'all' },
  });
  Object.defineProperty(e, 'clientY', { value: clientY });
  act(() => { el.dispatchEvent(e); });
  return e as FakeDrag;
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  const stub = (): unknown => new Proxy(() => Promise.resolve([]), { get: (_t, key) => (key === 'then' ? undefined : key === 'onChanged' ? () => () => undefined : stub()) });
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy({} as Record<string, unknown>, {
    get: (t, key: string) => (key in t ? t[key] : stub()),
  });
  document.elementFromPoint = () => null;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('Sidebar workspace groups — drag to file (#3273)', () => {
  it('files an ungrouped row dropped on a group header', () => {
    seed({ groups: [{ id: 'g1', name: 'Client A' }] });
    act(() => root.render(<Sidebar />));
    fireDrag(row('c'), 'dragstart');
    const over = fireDrag(head('g1'), 'dragover');
    expect(head('g1').className).toContain('is-drop');
    expect(over.dataTransfer.dropEffect).toBe('move');
    // Nothing is written before the drop.
    expect(groupOf('c')).toBeUndefined();
    fireDrag(head('g1'), 'drop');
    expect(filed).toEqual([['c', 'g1']]);
    expect(groupOf('c')).toBe('g1');
    expect(rowsIn(section('g1'))).toEqual(['c']);
    expect(head('g1').className).not.toContain('is-drop');
    // The row moved to another part and remounted: the drag is ended here.
    expect(useStore.getState().draggedWorkspaceId).toBeNull();
    expect(useStore.getState().terminalTextDropDragActive).toBe(false);
  });

  it('files a row dropped between a group\'s rows, at that position', () => {
    seed({ groups: [{ id: 'g1', name: 'Client A' }], members: { b: 'g1', c: 'g1' } });
    act(() => root.render(<Sidebar />));
    fireDrag(row('d'), 'dragstart');
    fireDrag(row('b'), 'dragover', -1);
    // The row's own line marks the place; the header steps aside.
    expect(lineShown()).toBe(true);
    expect(head('g1').className).not.toContain('is-drop');
    fireDrag(row('b'), 'drop', -1);
    expect(filed).toEqual([['d', 'g1']]);
    expect(stored()).toEqual(['a', 'd', 'b', 'c']);
    expect(rowsIn(section('g1'))).toEqual(['d', 'b', 'c']);
  });

  it('takes a grouped row out to the ungrouped area, even when that area is empty', () => {
    seed({ groups: [{ id: 'g1', name: 'Client A' }], members: { a: 'g1', b: 'g1', c: 'g1', d: 'g1' } });
    act(() => root.render(<Sidebar />));
    expect(rowsIn(ungrouped())).toEqual([]);
    // At rest the empty area takes no room; a drag gives it a row's height.
    expect(ungrouped().className).not.toContain('min-h-[24px]');
    fireDrag(row('b'), 'dragstart');
    expect(ungrouped().className).toContain('min-h-[24px]');
    const over = fireDrag(ungrouped(), 'dragover');
    expect(ungrouped().className).toContain('is-drop');
    expect(over.dataTransfer.dropEffect).toBe('move');
    fireDrag(ungrouped(), 'drop');
    expect(filed).toEqual([['b', undefined]]);
    expect(groupOf('b')).toBeUndefined();
    expect(rowsIn(ungrouped())).toEqual(['b']);
  });

  it('takes a grouped row out when dropped among the ungrouped rows, at that position', () => {
    seed({ groups: [{ id: 'g1', name: 'Client A' }], members: { a: 'g1', b: 'g1' } });
    act(() => root.render(<Sidebar />));
    fireDrag(row('a'), 'dragstart');
    fireDrag(row('d'), 'dragover', 1);
    expect(ungrouped().className).not.toContain('is-drop');
    fireDrag(row('d'), 'drop', 1);
    expect(groupOf('a')).toBeUndefined();
    expect(stored()).toEqual(['b', 'c', 'd', 'a']);
    expect(rowsIn(ungrouped())).toEqual(['c', 'd', 'a']);
  });

  it('moves a row between groups, by header or among the other group\'s rows', () => {
    seed({ groups: [{ id: 'g1', name: 'Client A' }, { id: 'g2', name: 'Infra' }], members: { a: 'g1', b: 'g1', c: 'g2' } });
    act(() => root.render(<Sidebar />));
    fireDrag(row('b'), 'dragstart');
    fireDrag(head('g2'), 'dragover');
    expect(head('g2').className).toContain('is-drop');
    fireDrag(head('g2'), 'drop');
    expect(groupOf('b')).toBe('g2');
    expect(rowsIn(section('g1'))).toEqual(['a']);
    expect(rowsIn(section('g2'))).toEqual(['b', 'c']);

    fireDrag(row('c'), 'dragstart');
    fireDrag(row('a'), 'dragover', 1);
    expect(lineShown()).toBe(true);
    fireDrag(row('a'), 'drop', 1);
    expect(groupOf('c')).toBe('g1');
    expect(rowsIn(section('g1'))).toEqual(['a', 'c']);
    expect(filed).toEqual([['b', 'g2'], ['c', 'g1']]);
  });

  it('a folded target group stays folded; only its count rises', () => {
    seed({ groups: [{ id: 'g1', name: 'Client A', collapsed: true }], members: { b: 'g1' } });
    act(() => root.render(<Sidebar />));
    expect(head('g1').textContent).toContain('1');
    fireDrag(row('c'), 'dragstart');
    fireDrag(head('g1'), 'dragover');
    fireDrag(head('g1'), 'drop');
    expect(groupOf('c')).toBe('g1');
    expect(head('g1').getAttribute('aria-expanded')).toBe('false');
    expect(head('g1').textContent).toContain('2');
    expect(rowsIn(section('g1'))).toEqual([]);
    expect(useStore.getState().workspaceGroups[0].collapsed).toBe(true);
  });

  it('a drag cancelled with Escape (dragend, no drop) changes nothing', () => {
    seed({ groups: [{ id: 'g1', name: 'Client A' }], members: { b: 'g1' } });
    act(() => root.render(<Sidebar />));
    const before = JSON.stringify(useStore.getState().workspaces);
    fireDrag(row('c'), 'dragstart');
    fireDrag(head('g1'), 'dragover');
    expect(head('g1').className).toContain('is-drop');
    fireDrag(row('c'), 'dragend');
    expect(head('g1').className).not.toContain('is-drop');
    expect(useStore.getState().draggedWorkspaceId).toBeNull();
    expect(filed).toEqual([]);
    expect(JSON.stringify(useStore.getState().workspaces)).toBe(before);
    expect(useStore.getState().workspaceGroups).toEqual([{ id: 'g1', name: 'Client A' }]);
  });

  it('does not offer a drop that would change nothing', () => {
    seed({ groups: [{ id: 'g1', name: 'Client A' }], members: { b: 'g1' }, pinned: ['d'] });
    act(() => root.render(<Sidebar />));
    const before = JSON.stringify(useStore.getState().workspaces);
    // A grouped row on its own group's header.
    fireDrag(row('b'), 'dragstart');
    let over = fireDrag(head('g1'), 'dragover');
    expect(head('g1').className).not.toContain('is-drop');
    expect(over.dataTransfer.dropEffect).toBe('none');
    fireDrag(head('g1'), 'drop');
    fireDrag(row('b'), 'dragend');
    // An ungrouped row on the ungrouped area.
    fireDrag(row('a'), 'dragstart');
    over = fireDrag(ungrouped(), 'dragover');
    expect(ungrouped().className).not.toContain('is-drop');
    expect(over.dataTransfer.dropEffect).toBe('none');
    fireDrag(ungrouped(), 'drop');
    fireDrag(row('a'), 'dragend');
    // A pinned row is never filed.
    fireDrag(row('d'), 'dragstart');
    over = fireDrag(head('g1'), 'dragover');
    expect(head('g1').className).not.toContain('is-drop');
    expect(over.dataTransfer.dropEffect).toBe('none');
    fireDrag(head('g1'), 'drop');
    fireDrag(row('d'), 'dragend');
    expect(filed).toEqual([]);
    expect(JSON.stringify(useStore.getState().workspaces)).toBe(before);
    expect(useStore.getState().sidebarPinnedIds).toEqual(['d']);
  });

  it('never files to or from a settled row, which is drawn away from its group', () => {
    seed({ groups: [{ id: 'g1', name: 'Client A' }], members: { b: 'g1' }, settle: { b: { settled: { at: 1, reason: 'manual' } } } });
    act(() => useStore.setState({ workspaceSettleGroupsOpen: { settled: true } } as never));
    act(() => root.render(<Sidebar />));
    expect(row('b').closest('[data-workspace-settle-group]')).not.toBeNull();
    // An ungrouped row onto the settled row: no line, no filing.
    fireDrag(row('a'), 'dragstart');
    fireDrag(row('b'), 'dragover');
    expect(lineShown()).toBe(false);
    fireDrag(row('b'), 'drop');
    fireDrag(row('a'), 'dragend');
    expect(groupOf('a')).toBeUndefined();
    // The settled row onto the ungrouped area: not offered.
    fireDrag(row('b'), 'dragstart');
    fireDrag(ungrouped(), 'dragover');
    expect(ungrouped().className).not.toContain('is-drop');
    fireDrag(ungrouped(), 'drop');
    fireDrag(row('b'), 'dragend');
    expect(groupOf('b')).toBe('g1');
    expect(filed).toEqual([]);
  });

  it('Manual reorder inside a group still works and keeps the row in its group', () => {
    seed({ groups: [{ id: 'g1', name: 'Client A' }], members: { b: 'g1', c: 'g1', d: 'g1' } });
    act(() => root.render(<Sidebar />));
    fireDrag(row('d'), 'dragstart');
    fireDrag(row('b'), 'dragover', -1);
    expect(lineShown()).toBe(true);
    expect(head('g1').className).not.toContain('is-drop');
    fireDrag(row('b'), 'drop', -1);
    fireDrag(row('d'), 'dragend');
    expect(filed).toEqual([]);
    expect(groupOf('d')).toBe('g1');
    expect(stored()).toEqual(['a', 'd', 'b', 'c']);
    expect(rowsIn(section('g1'))).toEqual(['d', 'b', 'c']);
  });
});
