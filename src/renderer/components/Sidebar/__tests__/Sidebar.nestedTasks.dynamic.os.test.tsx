// @vitest-environment jsdom
// #3021 — a task a task started nests under that task's row, filed by the
// pane that asked as the first level is, at any depth. At depth 1 nothing
// about the sidebar changes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import Sidebar from '../Sidebar';
import { useStore } from '../../../stores';
import type { AgentStatus, Pane, Surface, Workspace } from '../../../../shared/types';
import type { FanoutOrigin } from '../../../../shared/fanoutOrigin';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = 50_000_000;
const surface = (id: string, ptyId: string): Surface => ({ id, ptyId, title: '', shell: 'zsh', cwd: '/r', surfaceType: 'terminal' });
const leaf = (id: string, s: Surface): Pane => ({ id, type: 'leaf', ordinal: 1, surfaces: [s], activeSurfaceId: s.id }) as Pane;
const ws = (id: string, name: string): Workspace =>
  ({ id, name, wsOrdinal: 1, rootPane: leaf(`${id}-p`, surface(`${id}-s`, `pty-${id}`)), activePaneId: `${id}-p` }) as Workspace;
const askedBy = (ownerId: string): FanoutOrigin => ({ kind: 'pane', paneId: `${ownerId}-p`, surfaceId: `${ownerId}-s`, label: 'Claude Code' });

/** w1 ← t1 ← t2 ← t3 (each started by the one before), plus a plain bee. */
function seed(opts: { depth: 1 | 3; status?: Record<string, AgentStatus>; active?: string }) {
  const tasks = [ws('t1', 'wtask: one'), ws('t2', 'wtask: two'), ws('t3', 'wtask: three')];
  const lineage = opts.depth === 1 ? { t1: 'w1', t2: 'w1', t3: 'w1' } : { t1: 'w1', t2: 't1', t3: 't2' };
  const origins = opts.depth === 1
    ? { t1: askedBy('w1'), t2: askedBy('w1'), t3: askedBy('w1') }
    : { t1: askedBy('w1'), t2: askedBy('t1'), t3: askedBy('t2') };
  const status: Record<string, AgentStatus> = { w1: 'idle', bee: 'idle', t1: 'idle', t2: 'idle', t3: 'idle', ...opts.status };
  const ptys = Object.keys(status).map((k) => `pty-${k}`);
  const st = (pty: string) => status[pty.slice(4)];
  act(() => useStore.setState({
    workspaces: [ws('w1', 'Workspace 1'), ws('bee', 'bee'), ...tasks],
    activeWorkspaceId: opts.active ?? 'w1',
    sidebarSortMode: 'attention',
    sidebarAttentionFirst: true,
    sidebarPinnedIds: [],
    sidebarNewAt: {},
    sidebarTaskGroupExpanded: {},
    surfaceAgent: Object.fromEntries(ptys.map((p) => [p, { name: 'Claude Code', status: st(p) }])),
    surfaceAgentStatus: Object.fromEntries(ptys.filter((p) => !['running', 'idle'].includes(st(p))).map((p) => [p, st(p)])),
    surfaceActivityAt: Object.fromEntries(ptys.filter((p) => st(p) !== 'idle').map((p) => [p, NOW])),
    surfaceTurnOpenAt: Object.fromEntries(ptys.filter((p) => st(p) === 'running').map((p) => [p, NOW])),
    agentClockMs: NOW,
    missionByPaneGroup: {},
    fanoutLineage: lineage,
    fanoutSpawnOwner: {},
    fanoutProvenance: {},
    fanoutRefreshSettled: true,
    fanoutOrigin: origins,
  } as never));
}

const row = (id: string) => document.querySelector(`[data-sidebar-row="${id}"]`) as HTMLElement | null;
const level = (id: string) => row(id)?.getAttribute('aria-level');
/** Rows not inside any task list: the top level of the sidebar. */
const topRowIds = () => [...document.querySelectorAll('[data-sidebar-row]')]
  .filter((r) => !r.closest('[data-pane-tasks]'))
  .map((r) => r.getAttribute('data-sidebar-row'));
const group = (key: string) => document.querySelector(`[data-task-group="${key}"]`) as HTMLElement | null;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  const stub = (): unknown => new Proxy(() => Promise.resolve([]), { get: (_t, key) => (key === 'then' ? undefined : key === 'onChanged' ? () => () => undefined : stub()) });
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy({ platform: 'win32' } as Record<string, unknown>, {
    get: (t, key: string) => (key in t ? t[key] : stub()),
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('nested fan-out tasks in the sidebar (#3021)', () => {
  it('at depth 1 the sidebar is as it was: every task one level under its workspace, no task holds tasks', () => {
    seed({ depth: 1 });
    act(() => root.render(<Sidebar />));
    expect(topRowIds()).toEqual(['w1', 'bee']);
    for (const id of ['t1', 't2', 't3']) {
      expect(level(id)).toBe('2');
      expect(row(id)?.closest('[data-task-group="pane:w1:w1-p"]')).not.toBeNull();
    }
    // The only task groups are the owner's own.
    expect([...document.querySelectorAll('[data-task-group]')].map((g) => g.getAttribute('data-task-group'))).toEqual(['pane:w1:w1-p']);
  });

  it('a task started by a task nests under that task\'s row, one level further in, at every depth', () => {
    seed({ depth: 3, active: 't3' });
    act(() => root.render(<Sidebar />));
    // Only the two workspaces stand at the top; the whole tree hangs under w1.
    expect(topRowIds()).toEqual(['w1', 'bee']);
    expect(level('t1')).toBe('2');
    expect(level('t2')).toBe('3');
    expect(level('t3')).toBe('4');
    expect(row('t2')?.closest('[data-task-group="pane:t1:t1-p"]')).not.toBeNull();
    expect(row('t3')?.closest('[data-task-group="pane:t2:t2-p"]')).not.toBeNull();
    expect(row('t3')?.closest('[data-task-group="pane:w1:w1-p"]')).not.toBeNull();
  });

  it('a waiting task three levels down opens the way to it, and a folded group still shows it waiting', () => {
    seed({ depth: 3, active: 'bee', status: { bee: 'running', t3: 'awaiting_input' } });
    act(() => root.render(<Sidebar />));
    act(() => { vi.advanceTimersByTime(10_000); });
    // The waiting task lifts the workspace its tree hangs under.
    expect(topRowIds()).toEqual(['w1', 'bee']);
    expect(row('t3')).not.toBeNull();
    const toggle = group('pane:w1:w1-p')?.querySelector('[data-pane-task-toggle]') as HTMLButtonElement;
    expect(toggle.getAttribute('data-pane-task-needs-you')).toBe('1');
    // Folded at the top, the count carries the waiting task in amber.
    act(() => { toggle.click(); });
    expect(row('t3')).toBeNull();
    expect(group('pane:w1:w1-p')?.querySelector('[data-pane-task-red]')?.textContent).toBe('1');
  });

  it('a folded roster counts every task in the tree, so its need-you count never exceeds its task count', () => {
    seed({ depth: 3, active: 'bee', status: { bee: 'running', t2: 'awaiting_input', t3: 'awaiting_input' } });
    act(() => root.render(<Sidebar />));
    act(() => { vi.advanceTimersByTime(10_000); });
    const chip = document.querySelector('button[aria-controls="roster-list-w1"]') as HTMLButtonElement;
    act(() => { chip.click(); });
    const tasks = document.querySelector('[data-sidebar-row="w1"]')?.closest('.sidebar-row')?.querySelector('[data-roster-chip-tasks]');
    expect(tasks?.getAttribute('data-roster-chip-tasks')).toBe('3');
    expect(tasks?.getAttribute('data-roster-chip-needs-you')).toBe('2');
  });
});
