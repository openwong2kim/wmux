// @vitest-environment jsdom
//
// A task supervisor record raises the bell count only: no toast, no
// notification (so no OS notification), and no workspace or category mute
// takes it off the count.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useStore } from '../../../stores';
import { useSupervisorRecords, useTaskSupervisorUnread } from '../useSupervisorRecords';
import { computeBellUnreadCount } from '../../StatusBar/StatusBar';
import { NOTIFICATION_CATEGORIES, type Notification, type Workspace } from '../../../../shared/types';
import type { TaskSupervisorInboxRecord } from '../../../../shared/a2aTaskSupervisor';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const record = (id: string, read: boolean): TaskSupervisorInboxRecord => ({
  id, supervisorWorkspaceId: 'ws-sup', supervisorName: 'Planner', reason: 'r', count: 1,
  byWorkspace: [{ workspaceId: 'ws-a', workspaceName: 'Build', count: 1 }], at: 1, read,
});

const MUTED_WS = { id: 'ws-a', name: 'Build', metadata: { notificationsMuted: true } } as unknown as Workspace;
const notif = (id: string, workspaceId: string): Notification => ({ id, workspaceId, type: 'info', title: 't', body: 'b', timestamp: 1, read: false });

let host: HTMLDivElement;
let root: Root;
let records: TaskSupervisorInboxRecord[];
let added: (() => void) | null;

function Probe() {
  useTaskSupervisorUnread();
  return null;
}

beforeEach(async () => {
  records = [record('r1', false), record('r2', false), record('r3', true)];
  added = null;
  vi.stubGlobal('electronAPI', {
    fanout: {
      taskSupervisorRecords: vi.fn(async () => records),
      onTaskSupervisorRecord: vi.fn((cb: () => void) => { added = cb; return () => { added = null; }; }),
    },
  });
  useStore.setState((s) => {
    s.workspaces = [MUTED_WS];
    s.mutedNotificationCategories = [...NOTIFICATION_CATEGORIES];
    s.notifications = [];
    s.toasts = [];
    s.taskSupervisorUnread = 0;
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(Probe)));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  useStore.setState((s) => {
    s.workspaces = [];
    s.mutedNotificationCategories = [];
    s.taskSupervisorUnread = 0;
  });
});

describe('the task supervisor record on the bell', () => {
  it('counts unread records with every workspace and category muted, and adds no toast or notification', async () => {
    expect(useStore.getState().taskSupervisorUnread).toBe(2);
    records = [...records, record('r4', false)];
    await act(async () => { added?.(); await new Promise((r) => setTimeout(r, 0)); });
    const st = useStore.getState();
    expect(st.taskSupervisorUnread).toBe(3);
    expect(st.notifications).toEqual([]);
    expect(st.toasts).toEqual([]);
  });

  it('adds to the bell where a muted workspace\'s notifications do not', () => {
    const st = { notifications: [notif('n1', 'ws-a'), notif('n2', 'ws-b')], workspaces: [MUTED_WS], taskSupervisorUnread: 2 };
    expect(computeBellUnreadCount(st)).toBe(3);
  });

  it('opening the Inbox keeps the count until its own read comes back, and a failed read leaves it', async () => {
    expect(useStore.getState().taskSupervisorUnread).toBe(2);
    let release: (v: TaskSupervisorInboxRecord[]) => void = () => undefined;
    const list = (globalThis as unknown as { electronAPI: { fanout: { taskSupervisorRecords: ReturnType<typeof vi.fn> } } }).electronAPI.fanout.taskSupervisorRecords;
    list.mockImplementationOnce(() => new Promise<TaskSupervisorInboxRecord[]>((r) => { release = r; }));
    function Inbox() { useSupervisorRecords(true); return null; }
    const host2 = document.createElement('div');
    const root2 = createRoot(host2);
    await act(async () => root2.render(createElement(Inbox)));
    expect(useStore.getState().taskSupervisorUnread).toBe(2);
    await act(async () => { release([...records, record('r5', false)]); await new Promise((r) => setTimeout(r, 0)); });
    expect(useStore.getState().taskSupervisorUnread).toBe(3);
    act(() => root2.unmount());
    list.mockImplementationOnce(async () => { throw new Error('gone'); });
    const root3 = createRoot(document.createElement('div'));
    await act(async () => { root3.render(createElement(Inbox)); await new Promise((r) => setTimeout(r, 0)); });
    expect(useStore.getState().taskSupervisorUnread).toBe(3);
    act(() => root3.unmount());
  });

  it('a mark made as the Inbox closes still reaches the bell', async () => {
    let marked: (() => void) | null = null;
    const fanout = (globalThis as unknown as { electronAPI: { fanout: Record<string, unknown> } }).electronAPI.fanout;
    fanout.markTaskSupervisorRecords = vi.fn((ids: string[]) => new Promise<void>((r) => {
      marked = () => { records = records.map((x) => (ids.includes(x.id) ? { ...x, read: true } : x)); r(); };
    }));
    let doMark: (ids: string[]) => void = () => undefined;
    function Inbox() { const { mark } = useSupervisorRecords(true); doMark = (ids) => mark(ids, 'read'); return null; }
    const root2 = createRoot(document.createElement('div'));
    await act(async () => { root2.render(createElement(Inbox)); await new Promise((r) => setTimeout(r, 0)); });
    expect(useStore.getState().taskSupervisorUnread).toBe(2);
    // One event marks the row and closes the Inbox (Enter opens Settings).
    act(() => { doMark(['r1']); root2.unmount(); });
    await act(async () => { marked?.(); await new Promise((r) => setTimeout(r, 0)); });
    expect(useStore.getState().taskSupervisorUnread).toBe(1);
  });
});
