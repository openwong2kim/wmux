// @vitest-environment jsdom
//
// The task supervisor's Inbox record: its own row (who, why, what), read and
// archived through main's records, never snoozed, opening Roles & fan-out.
// The reason is the supervisor's own words: plain text, one cut line.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import NotificationPanel from '../NotificationPanel';
import { useStore } from '../../../stores';
import type { TaskSupervisorInboxRecord } from '../../../../shared/a2aTaskSupervisor';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REASON = `**urgent** see [click](https://evil.example) <img src=x onerror=alert(1)> ${'x'.repeat(300)}`;

const record = (over: Partial<TaskSupervisorInboxRecord> = {}): TaskSupervisorInboxRecord => ({
  id: 'rpc-1',
  supervisorWorkspaceId: 'ws-sup',
  supervisorName: 'Planner',
  reason: REASON,
  count: 3,
  byWorkspace: [{ workspaceId: 'ws-a', workspaceName: 'Build', count: 2 }, { workspaceId: 'ws-b', workspaceName: 'Docs', count: 1 }],
  at: 1_000,
  read: false,
  ...over,
});

let host: HTMLDivElement;
let root: Root;
let records: TaskSupervisorInboxRecord[];
let added: (() => void) | null;
const fanout = {
  taskSupervisorRecords: vi.fn(async () => records),
  markTaskSupervisorRecords: vi.fn(async () => true),
  onTaskSupervisorRecord: vi.fn((cb: () => void) => { added = cb; return () => { added = null; }; }),
};
const factory = {
  inboxList: vi.fn(async () => ({ ok: true as const, items: [], marks: {} })),
  inboxMark: vi.fn(async () => ({ ok: true as const, results: [] })),
  onBotEvent: vi.fn(() => () => undefined),
};

const KEY = 'supervisor:rpc-1';
const item = (key: string): HTMLElement | null => host.querySelector(`[data-inbox-key="${key}"]`);
const rowEl = (key: string): HTMLElement => item(key)?.querySelector<HTMLElement>('[data-inbox-row]') as HTMLElement;
const press = (target: Element, init: KeyboardEventInit): void => {
  act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })); });
};
const settle = async (): Promise<void> => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

beforeEach(async () => {
  records = [record()];
  added = null;
  for (const f of [...Object.values(fanout), ...Object.values(factory)]) f.mockClear();
  vi.stubGlobal('electronAPI', { factory, fanout, rooms: { onEvent: () => () => undefined } });
  useStore.setState((s) => {
    s.locale = 'en';
    s.notifications = [];
    s.securityNotices = [];
    s.a2aTasks = {};
    s.settingsInitialTab = null;
    s.notificationPanelVisible = true;
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(NotificationPanel)));
  await settle();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  useStore.setState((s) => {
    s.notificationPanelVisible = false;
    s.settingsPanelVisible = false;
    s.settingsInitialTab = null;
  });
});

describe('the task supervisor record in the Inbox', () => {
  it('is news that names who canceled, why and how many per workspace', () => {
    const row = rowEl(KEY);
    expect(row.getAttribute('data-inbox-source')).toBe('supervisor');
    expect(host.querySelector('[data-inbox-group="news"]')?.contains(row)).toBe(true);
    expect(row.textContent).toContain('Planner · Task supervisor');
    expect(row.textContent).toContain('Canceled 3: Build 2, Docs 1');
  });

  it('renders markdown- and link-looking reason text literally, as one cut line', () => {
    const row = rowEl(KEY);
    expect(row.querySelector('a, strong, img, b, em')).toBeNull();
    const body = [...row.querySelectorAll('p')].find((p) => p.textContent?.startsWith('**urgent**'));
    expect(body).toBeDefined();
    // A text node: the markup arrives escaped.
    expect(body?.innerHTML).toContain('&lt;img src=x onerror=alert(1)&gt;');
    const text = body?.textContent ?? '';
    expect(text).toContain('[click](https://evil.example) <img src=x onerror=alert(1)>');
    expect(Array.from(text)).toHaveLength(200);
    expect(text.endsWith('…')).toBe(true);
    // The tooltip, too, is the same plain line, never the full reason.
    expect(body?.getAttribute('title')).toBe(text);
  });

  it('opens Roles & fan-out and reads the record there', async () => {
    press(rowEl(KEY), { key: 'Enter', code: 'Enter' });
    await settle();
    expect(fanout.markTaskSupervisorRecords).toHaveBeenCalledWith(['rpc-1'], 'read');
    expect(useStore.getState().settingsInitialTab).toBe('roles');
  });

  it('closes the Inbox when Settings is already the page', async () => {
    useStore.getState().setAppRoute('settings');
    useStore.getState().setNotificationPanelVisible(true);
    press(rowEl(KEY), { key: 'Enter', code: 'Enter' });
    await settle();
    expect(useStore.getState().settingsInitialTab).toBe('roles');
    expect(useStore.getState().notificationPanelVisible).toBe(false);
  });

  it('archives through main, and cannot be snoozed', async () => {
    press(rowEl(KEY), { key: 's', code: 'KeyS' });
    expect(host.textContent).toContain('Only bot items and tasks can be snoozed here.');
    press(rowEl(KEY), { key: 'e', code: 'KeyE' });
    await settle();
    expect(fanout.markTaskSupervisorRecords).toHaveBeenCalledWith(['rpc-1'], 'archive');
  });

  it('lists a record main adds while the Inbox is open', async () => {
    records = [record(), record({ id: 'rpc-2', at: 2_000, reason: 'second', count: 1, byWorkspace: [{ workspaceId: 'ws-b', workspaceName: 'Docs', count: 1 }] })];
    await act(async () => { added?.(); });
    await settle();
    expect(item('supervisor:rpc-2')).not.toBeNull();
  });
});
