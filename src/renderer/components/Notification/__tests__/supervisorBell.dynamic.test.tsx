// @vitest-environment jsdom
//
// A task supervisor record raises the bell count only: no toast, no
// notification (so no OS notification), and no workspace or category mute
// takes it off the count.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useStore } from '../../../stores';
import { useTaskSupervisorUnread } from '../useSupervisorRecords';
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
});
