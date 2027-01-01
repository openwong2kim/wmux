// @vitest-environment jsdom
//
// The notification panel as the Inbox: Needs you (bot to-dos and A2A tasks
// waiting on input) above everything else (notifications and bot news);
// the row keys on `e.code` with IME composition ignored; archive moves focus
// on; a to-do is never read, archived or picked; picks act in bulk through
// inboxMark; Enter jumps to the source; an opened to-do lingers once it left.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import NotificationPanel from '../NotificationPanel';
import { useStore } from '../../../stores';
import type { InboxMark, InboxRow } from '../../../../shared/inbox';
import type { Notification, Surface, Task, Workspace } from '../../../../shared/types';
import type { RoomActorEntry } from '../../../stores/slices/roomSlice';
import type { PlanApprovalView } from '../../../../shared/planApproval';
import * as notificationListener from '../../../hooks/useNotificationListener';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LEAD = 'bot-0000000a';
const CARD = 'card:w1:c1';
const LOOK = `look:${LEAD}:s1`;
const ITEM = `item:${LEAD}:4`;

const row = (over: Partial<InboxRow> & Pick<InboxRow, 'key' | 'kind'>): InboxRow => ({
  todo: false, at: 1, sig: 's', title: 't', botId: LEAD, workspaceId: 'w1', read: false, snoozed: false,
  target: { kind: 'look', botId: LEAD, suggestionId: 's1' },
  ...over,
});

const baseRows = (): InboxRow[] => [
  row({
    key: CARD, kind: 'card', todo: true, at: 300, title: 'Ship it?', cardKind: 'question',
    workItem: { n: 3, title: 'Ship the release' },
    target: { kind: 'card', workspaceId: 'w1', threadId: 'issue:o/r#7', cardId: 'c1' },
  }),
  row({ key: LOOK, kind: 'look', at: 200, title: 'Flaky test in CI', outside: true }),
  row({ key: ITEM, kind: 'item', at: 100, title: 'Tidy the docs', read: true, itemState: { waitingOn: 'CI on PR #412' }, target: { kind: 'item', botId: LEAD, n: 4 } }),
  row({ key: 'routine:w1:c9', kind: 'routine', at: 150, title: 'Snoozed one', snoozed: true, snoozeUntil: Date.UTC(2026, 11, 20, 9, 0) }),
];

const task = (id: string, state: Task['status']['state'], at: number, text = ''): Task => ({
  kind: 'task',
  id,
  status: {
    state,
    timestamp: new Date(at).toISOString(),
    ...(text ? { message: { kind: 'message', messageId: `m-${id}`, role: 'agent', parts: [{ kind: 'text', text }] } } : {}),
  },
  history: [],
  artifacts: [],
  metadata: {
    title: `Task ${id}`,
    from: { workspaceId: 'ws-b', name: 'ws-b' },
    to: { workspaceId: 'ws-a', name: 'ws-a', displayName: 'ws-a.claude', surfaceId: 'surf-a' },
    createdAt: new Date(at).toISOString(),
    updatedAt: new Date(at).toISOString(),
  },
});

const notif = (id: string, timestamp: number, read: boolean): Notification => ({
  id, workspaceId: 'ws-a', type: 'info', title: `Notif ${id}`, body: `body ${id}`, timestamp, read,
});

let host: HTMLDivElement;
let root: Root;
let rows: InboxRow[];
let marks: Record<string, InboxMark>;
let botEvent: (() => void) | null;
let plans: PlanApprovalView[] = [];
let planChanged: (() => void) | null = null;
const planApprovals = {
  list: vi.fn(async () => plans),
  answer: vi.fn(async () => ({ ok: true as const })),
  onChanged: vi.fn((cb: () => void) => { planChanged = cb; return () => { planChanged = null; }; }),
};
const browserHelp = { resolve: vi.fn(async () => undefined) };
const factory = {
  inboxList: vi.fn(async () => ({ ok: true as const, items: rows, marks })),
  inboxMark: vi.fn(async (patches: Array<{ key: string }>) => ({ ok: true as const, results: patches.map((p) => ({ key: p.key, ok: true as const })) })),
  lookDismiss: vi.fn(async () => ({ ok: true as const })),
  onBotEvent: vi.fn((cb: () => void) => { botEvent = cb; return () => { botEvent = null; }; }),
};

const keysIn = (group: 'todo' | 'news'): string[] =>
  [...host.querySelectorAll(`[data-inbox-group="${group}"] [data-inbox-key]`)].map((el) => el.getAttribute('data-inbox-key') ?? '');
const item = (key: string): HTMLElement | null => host.querySelector(`[data-inbox-key="${key}"]`);
const rowEl = (key: string): HTMLElement => item(key)?.querySelector<HTMLElement>('[data-inbox-row]') as HTMLElement;
const press = (target: Element, init: KeyboardEventInit): void => {
  act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })); });
};
const button = (text: string): HTMLButtonElement | undefined =>
  [...host.querySelectorAll('button')].find((b) => b.textContent === text);
const settle = async (): Promise<void> => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

beforeEach(async () => {
  rows = baseRows();
  // t2 is snoozed until it changes: its mark holds its current signature.
  marks = { 'a2a:t2': { at: 1, snoozeSig: `input-required:${new Date(500).toISOString()}` } };
  botEvent = null;
  for (const f of Object.values(factory)) f.mockClear();
  factory.inboxList.mockImplementation(async () => ({ ok: true as const, items: rows, marks }));
  plans = [];
  planChanged = null;
  for (const f of [...Object.values(planApprovals), browserHelp.resolve]) f.mockClear();
  vi.stubGlobal('electronAPI', { factory, planApprovals, browserHelp, rooms: { onEvent: () => () => undefined } });
  useStore.setState((s) => {
    s.notifications = [notif('n1', 250, false), notif('n2', 50, true)];
    s.unreadBySurfaceId = {};
    s.securityNotices = [];
    s.a2aTasks = {
      t1: task('t1', 'input-required', 400, 'Which branch?'),
      t2: task('t2', 'input-required', 500),
      t3: task('t3', 'working', 600),
    };
    s.roomActors = { [LEAD]: { role: 'lead', name: 'Lead' } as unknown as RoomActorEntry };
    s.botsOpenAsk = null;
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
    s.notifications = [];
    s.browserHelpRequests = {};
    s.browserHelpOrder = [];
    s.fleetFocusApprovalKey = null;
    s.fleetViewVisible = false;
    s.a2aTasks = {};
    s.roomActors = {};
    s.botsOpenAsk = null;
    s.appRoute = 'workspaces';
    s.roomStatus = null;
    s.notificationPanelVisible = false;
  });
});

describe('the Inbox', () => {
  it('lists to-dos under Needs you above everything else, newest first, unread news above read', () => {
    expect(keysIn('todo')).toEqual(['a2a:t1', CARD]);
    expect(keysIn('news')).toEqual(['notif:n1', LOOK, ITEM, 'notif:n2']);
    expect(host.textContent).toContain('Needs you');
    expect(host.textContent).toContain('Everything else');
    // Snoozed rows and tasks that do not wait on input are not listed.
    expect(item('routine:w1:c9')).toBeNull();
    expect(item('a2a:t2')).toBeNull();
    expect(item('a2a:t3')).toBeNull();
  });

  it('labels a question with the work item that waits on its answer, and marks outside text', () => {
    expect(item(CARD)?.querySelector('[data-inbox-work-item]')?.textContent).toBe('#3 Ship the release');
    expect(item(CARD)?.textContent).toContain('Lead · Question');
    expect(item(LOOK)?.querySelector('[data-inbox-outside]')?.textContent).toBe('outside');
    expect(item(CARD)?.querySelector('[data-inbox-outside]')).toBeNull();
    // A work item's row says why it is news.
    expect(item(ITEM)?.querySelector('[data-inbox-work-item]')?.textContent).toBe('Waiting · CI on PR #412');
  });

  it('draws an A2A task waiting on input as a to-do, with what it asks', () => {
    expect(item('a2a:t1')?.textContent).toContain('ws-a.claude · Task');
    expect(item('a2a:t1')?.textContent).toContain('Which branch?');
    expect(item('a2a:t1')?.querySelector('[data-inbox-pick]')).toBeNull();
  });

  it('j and k move by e.code, whatever letter the layout types; composition is ignored', () => {
    rowEl('notif:n1').focus();
    press(rowEl('notif:n1'), { key: 'ㅓ', code: 'KeyJ' });
    expect(document.activeElement).toBe(rowEl(LOOK));
    press(rowEl(LOOK), { key: 'k', code: 'KeyK', isComposing: true });
    expect(document.activeElement).toBe(rowEl(LOOK));
    press(rowEl(LOOK), { key: 'Process', code: 'KeyK' });
    expect(document.activeElement).toBe(rowEl(LOOK));
    press(rowEl(LOOK), { key: 'k', code: 'KeyK' });
    expect(document.activeElement).toBe(rowEl('notif:n1'));
    press(rowEl('notif:n1'), { key: 'End', code: 'End' });
    expect(document.activeElement).toBe(rowEl('notif:n2'));
    // A modifier leaves the key to the app's own shortcuts.
    press(rowEl('notif:n2'), { key: 'k', code: 'KeyK', ctrlKey: true });
    expect(document.activeElement).toBe(rowEl('notif:n2'));
  });

  it('e and x do nothing on a to-do, and say so', () => {
    rowEl(CARD).focus();
    press(rowEl(CARD), { key: 'e', code: 'KeyE' });
    press(rowEl(CARD), { key: 'x', code: 'KeyX' });
    press(rowEl(CARD), { key: 'u', code: 'KeyU' });
    expect(factory.inboxMark).not.toHaveBeenCalled();
    expect(item(CARD)).not.toBeNull();
    expect(host.querySelector('[data-inbox-bulk]')).toBeNull();
    expect(host.querySelector('[data-inbox-note]')?.textContent).toContain('Answer it where it waits');
  });

  it('e archives bot news through inboxMark and moves focus to the next row', async () => {
    rowEl(LOOK).focus();
    press(rowEl(LOOK), { key: 'e', code: 'KeyE' });
    expect(factory.inboxMark).toHaveBeenCalledWith([{ key: LOOK, op: 'archive' }]);
    expect(item(LOOK)).toBeNull();
    // A suggestion archived here is dismissed at its source too.
    expect(factory.lookDismiss).toHaveBeenCalledWith(LEAD, 's1');
    expect(document.activeElement).toBe(rowEl(ITEM));
    await settle();
  });

  it('e archives a notification from the store, focus moving on', () => {
    rowEl('notif:n1').focus();
    press(rowEl('notif:n1'), { key: 'e', code: 'KeyE' });
    expect(useStore.getState().notifications.map((n) => n.id)).toEqual(['n2']);
    expect(document.activeElement).toBe(rowEl(LOOK));
  });

  it('archiving the last row leaves focus in the panel', async () => {
    rows = [];
    act(() => { useStore.setState((s) => { s.notifications = [notif('n1', 250, false)]; s.a2aTasks = {}; }); });
    act(() => { botEvent?.(); });
    await vi.waitFor(() => expect(host.querySelectorAll('[data-inbox-key]')).toHaveLength(1), { timeout: 5_000 });
    rowEl('notif:n1').focus();
    press(rowEl('notif:n1'), { key: 'e', code: 'KeyE' });
    expect(useStore.getState().notifications).toEqual([]);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Close inbox');
  });

  it('u toggles read on a notification and on bot news', () => {
    rowEl('notif:n2').focus();
    press(rowEl('notif:n2'), { key: 'u', code: 'KeyU' });
    expect(useStore.getState().notifications.find((n) => n.id === 'n2')?.read).toBe(false);
    press(rowEl(ITEM), { key: 'u', code: 'KeyU' });
    expect(factory.inboxMark).toHaveBeenLastCalledWith([{ key: ITEM, op: 'unread' }]);
  });

  it('x picks, Shift+x a range; the header acts on the picks and skips to-dos', () => {
    rowEl('notif:n1').focus();
    press(rowEl('notif:n1'), { key: 'x', code: 'KeyX' });
    press(rowEl(ITEM), { key: 'X', code: 'KeyX', shiftKey: true });
    expect(host.querySelector('[data-inbox-bulk]')?.textContent).toContain('3 picked');
    act(() => { button('Mark read')?.click(); });
    expect(factory.inboxMark).toHaveBeenLastCalledWith([{ key: LOOK, op: 'read' }]);
    expect(useStore.getState().notifications.find((n) => n.id === 'n1')?.read).toBe(true);
    act(() => { button('Archive')?.click(); });
    expect(factory.inboxMark).toHaveBeenLastCalledWith([{ key: LOOK, op: 'archive' }, { key: ITEM, op: 'archive' }]);
    expect(useStore.getState().notifications.map((n) => n.id)).toEqual(['n2']);
    expect(item(CARD)).not.toBeNull();
    // The picks left with their rows.
    expect(host.querySelector('[data-inbox-bulk]')).toBeNull();
  });

  it('Esc drops the picks first and keeps the panel; the next Esc closes it', () => {
    rowEl(LOOK).focus();
    press(rowEl(LOOK), { key: 'x', code: 'KeyX' });
    expect(host.querySelector('[data-inbox-bulk]')).not.toBeNull();
    press(rowEl(LOOK), { key: 'Escape', code: 'Escape' });
    expect(host.querySelector('[data-inbox-bulk]')).toBeNull();
    expect(useStore.getState().notificationPanelVisible).toBe(true);
    press(rowEl(LOOK), { key: 'Escape', code: 'Escape' });
    expect(useStore.getState().notificationPanelVisible).toBe(false);
  });

  it('Shift+Esc marks every notification and unread bot news read, and keeps the panel', () => {
    rowEl(CARD).focus();
    press(rowEl(CARD), { key: 'Escape', code: 'Escape', shiftKey: true });
    expect(useStore.getState().notifications.every((n) => n.read)).toBe(true);
    expect(factory.inboxMark).toHaveBeenLastCalledWith([{ key: LOOK, op: 'read' }]);
    expect(useStore.getState().notificationPanelVisible).toBe(true);
  });

  it('Enter on a bot to-do asks the Bots page for its thread; once answered it lingers as no longer needing you', async () => {
    // Already on Bots: the jump changes no page, so the panel stays open.
    useStore.setState((s) => { s.appRoute = 'bots'; s.roomStatus = { enabled: true } as typeof s.roomStatus; });
    rowEl(CARD).focus();
    press(rowEl(CARD), { key: 'Enter', code: 'Enter' });
    expect(useStore.getState().botsOpenAsk).toMatchObject({ botId: LEAD, thread: { workspaceId: 'w1', threadId: 'issue:o/r#7' } });
    rows = rows.filter((r) => r.key !== CARD);
    act(() => { botEvent?.(); });
    // A bot event reads the list again a moment later (coalesced).
    await vi.waitFor(() => expect(item(CARD)?.querySelector('[data-inbox-gone]')).toBeTruthy(), { timeout: 5_000 });
    expect(useStore.getState().notificationPanelVisible).toBe(true);
    expect(item(CARD)?.textContent).toContain('No longer needs you.');
  });

  it('a question main words shows its words from the notice, not the stored title', async () => {
    rows = rows.map((r) => (r.key === CARD ? { ...r, title: 'stored English', notice: { code: 'gate.stopped', args: { title: 'Fix the README' } } } : r));
    act(() => { botEvent?.(); });
    await vi.waitFor(() => expect(item(CARD)?.textContent).toContain('Same failure twice, stopped: Fix the README'), { timeout: 5_000 });
    expect(item(CARD)?.textContent).not.toContain('stored English');
  });

  it('Enter on bot news reads it and opens the work item in its Work panel', async () => {
    rows = rows.map((r) => (r.key === ITEM ? { ...r, read: false } : r));
    act(() => { botEvent?.(); });
    // Unread once the coalesced read lands (its dot is drawn).
    await vi.waitFor(() => expect(rowEl(ITEM).getAttribute('aria-label')).toContain('unread'), { timeout: 5_000 });
    rowEl(ITEM).focus();
    press(rowEl(ITEM), { key: 'Enter', code: 'Enter' });
    expect(factory.inboxMark).toHaveBeenLastCalledWith([{ key: ITEM, op: 'read' }]);
    expect(useStore.getState().botsOpenAsk).toMatchObject({ botId: LEAD, workItem: 4 });
  });

  it('opening bot news keeps the answered to-do lingering', async () => {
    useStore.setState((s) => { s.appRoute = 'bots'; s.roomStatus = { enabled: true } as typeof s.roomStatus; });
    rowEl(CARD).focus();
    press(rowEl(CARD), { key: 'Enter', code: 'Enter' });
    rows = rows.filter((r) => r.key !== CARD);
    act(() => { botEvent?.(); });
    await vi.waitFor(() => expect(item(CARD)?.querySelector('[data-inbox-gone]')).toBeTruthy(), { timeout: 5_000 });
    rowEl(LOOK).focus();
    press(rowEl(LOOK), { key: 'Enter', code: 'Enter' });
    expect(item(CARD)?.querySelector('[data-inbox-gone]')).toBeTruthy();
  });

  it('Enter that confirms an IME candidate does not open a row', () => {
    rowEl(CARD).focus();
    press(rowEl(CARD), { key: 'Enter', code: 'Enter', isComposing: true });
    press(rowEl('notif:n1'), { key: 'Enter', code: 'Enter', isComposing: true });
    expect(useStore.getState().botsOpenAsk).toBeNull();
    expect(useStore.getState().notifications.find((n) => n.id === 'n1')?.read).toBe(false);
  });

  it('Space on a focused pick box picks its row', () => {
    const box = item(LOOK)?.querySelector<HTMLButtonElement>('[data-inbox-pick]') as HTMLButtonElement;
    box.focus();
    press(box, { key: ' ', code: 'Space' });
    expect(box.getAttribute('aria-checked')).toBe('true');
    expect(host.querySelector('[data-inbox-bulk]')?.textContent).toContain('1 picked');
    // Shift+click picks a range from it.
    const last = item('notif:n2')?.querySelector<HTMLButtonElement>('[data-inbox-pick]') as HTMLButtonElement;
    act(() => { last.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })); });
    expect(host.querySelector('[data-inbox-bulk]')?.textContent).toContain('3 picked');
  });

  it('row words follow a locale change', async () => {
    expect(item(CARD)?.textContent).toContain('Lead · Question');
    await act(async () => { useStore.getState().setLocale('ko'); });
    await vi.waitFor(() => expect(useStore.getState().locale).toBe('ko'), { timeout: 5_000 });
    expect(item(CARD)?.textContent).toContain('Lead · 질문');
    await act(async () => { useStore.getState().setLocale('en'); });
    await vi.waitFor(() => expect(useStore.getState().locale).toBe('en'), { timeout: 5_000 });
  });

  it('a list read that started before a mark does not bring the row back', async () => {
    const held: Array<(v: unknown) => void> = [];
    factory.inboxList.mockImplementation(() => new Promise((resolve) => { held.push(resolve as (v: unknown) => void); }) as never);
    const before = rows;
    act(() => { botEvent?.(); });
    await vi.waitFor(() => expect(held).toHaveLength(1), { timeout: 5_000 });
    rows = rows.filter((r) => r.key !== LOOK);
    rowEl(LOOK).focus();
    press(rowEl(LOOK), { key: 'e', code: 'KeyE' });
    expect(item(LOOK)).toBeNull();
    await act(async () => { held[0]({ ok: true, items: before, marks }); await new Promise((r) => setTimeout(r, 0)); });
    expect(item(LOOK)).toBeNull();
    factory.inboxList.mockImplementation(async () => ({ ok: true as const, items: rows, marks }));
  });

  it('Enter on an A2A task jumps to the pane that asks, on its surface', () => {
    const surface = (id: string) => ({ id, ptyId: `pty-${id}`, title: id, shell: '', cwd: '' });
    const ws = (id: string, surfaces: ReturnType<typeof surface>[]): Workspace => ({
      id, name: id,
      rootPane: { id: `${id}-pane`, type: 'leaf', surfaces, activeSurfaceId: surfaces[0]?.id ?? '' },
      activePaneId: `${id}-pane`,
    }) as Workspace;
    useStore.setState((s) => {
      s.workspaces = [ws('ws-b', []), ws('ws-a', [surface('surf-other'), surface('surf-a')])];
      s.activeWorkspaceId = 'ws-b';
    });
    rowEl('a2a:t1').focus();
    press(rowEl('a2a:t1'), { key: 'Enter', code: 'Enter' });
    expect(useStore.getState().activeWorkspaceId).toBe('ws-a');
    const pane = useStore.getState().workspaces.find((w) => w.id === 'ws-a')?.rootPane as { activeSurfaceId: string };
    expect(pane.activeSurfaceId).toBe('surf-a');
  });

  it('with nothing to focus yet (bot rows still loading), focus goes to Close', async () => {
    act(() => root.unmount());
    factory.inboxList.mockImplementation(() => new Promise(() => undefined) as never);
    useStore.setState((s) => { s.notifications = []; s.a2aTasks = {}; s.notificationPanelVisible = true; });
    root = createRoot(host);
    await act(async () => root.render(createElement(NotificationPanel)));
    await act(async () => { await new Promise<void>((r) => requestAnimationFrame(() => r())); });
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Close inbox');
    factory.inboxList.mockImplementation(async () => ({ ok: true as const, items: rows, marks }));
  });
  describe('snooze', () => {
    const choose = (label: string) => act(() => { [...host.querySelectorAll<HTMLButtonElement>('[data-inbox-snooze-choice]')].find((b) => b.textContent === label)?.click(); });

    it('s opens the Worktrees choices under the row; a timed snooze sends its end, and the row leaves', () => {
      rowEl(LOOK).focus();
      press(rowEl(LOOK), { key: 's', code: 'KeyS' });
      expect(item(LOOK)?.querySelector('[data-inbox-snooze-choices]')?.textContent).toBe('1 hour1 day1 week' + 'Until it changesCancel');
      const before = Date.now();
      choose('1 hour');
      const [[patches]] = factory.inboxMark.mock.calls.slice(-1) as unknown as Array<[Array<{ key: string; op: string; until?: number }>]>;
      expect(patches).toHaveLength(1);
      expect(patches[0]).toMatchObject({ key: LOOK, op: 'snooze' });
      expect(patches[0].until).toBeGreaterThanOrEqual(before + 3_600_000);
      expect(host.querySelector('[data-inbox-snooze-choices]')).toBeNull();
    });

    it('a to-do can be snoozed until it changes; an A2A task carries its signature', () => {
      rowEl(CARD).focus();
      press(rowEl(CARD), { key: 's', code: 'KeyS' });
      choose('Until it changes');
      expect(factory.inboxMark).toHaveBeenLastCalledWith([{ key: CARD, op: 'snooze' }]);
      rowEl('a2a:t1').focus();
      press(rowEl('a2a:t1'), { key: 's', code: 'KeyS' });
      choose('Until it changes');
      expect(factory.inboxMark).toHaveBeenLastCalledWith([{ key: 'a2a:t1', op: 'snooze', sig: `input-required:${new Date(400).toISOString()}` }]);
    });

    it('s on a notification does nothing and says so; Esc closes the choices, not the panel', () => {
      rowEl('notif:n1').focus();
      press(rowEl('notif:n1'), { key: 's', code: 'KeyS' });
      expect(host.querySelector('[data-inbox-snooze-choices]')).toBeNull();
      expect(host.querySelector('[data-inbox-note]')?.textContent).toContain('Only bot items and tasks');
      rowEl(LOOK).focus();
      press(rowEl(LOOK), { key: 's', code: 'KeyS' });
      press(host.querySelector('[data-inbox-snooze-choice]')!, { key: 'Escape', code: 'Escape' });
      expect(host.querySelector('[data-inbox-snooze-choices]')).toBeNull();
      expect(useStore.getState().notificationPanelVisible).toBe(true);
      expect(factory.inboxMark).not.toHaveBeenCalled();
    });

    it('Esc closes open choices first even with focus moved off them, and focus returns to the row', async () => {
      rowEl(LOOK).focus();
      press(rowEl(LOOK), { key: 's', code: 'KeyS' });
      // J from a choice moves focus to the next row; the choices stay open.
      rowEl(ITEM).focus();
      press(rowEl(ITEM), { key: 'Escape', code: 'Escape' });
      expect(host.querySelector('[data-inbox-snooze-choices]')).toBeNull();
      expect(useStore.getState().notificationPanelVisible).toBe(true);
      press(rowEl(LOOK), { key: 's', code: 'KeyS' });
      act(() => { [...host.querySelectorAll<HTMLButtonElement>('[data-inbox-snooze-choices] button')].find((b) => b.textContent === 'Cancel')?.click(); });
      await act(async () => { await new Promise<void>((r) => requestAnimationFrame(() => r())); });
      expect(document.activeElement).toBe(rowEl(LOOK));
    });

    it('the snoozed sit in a folded Snoozed group at the end, woken by Unsnooze or s', () => {
      const fold = host.querySelector<HTMLButtonElement>('[data-inbox-snoozed-fold]')!;
      expect(fold.textContent).toContain('Snoozed');
      expect(fold.textContent).toContain('2');
      expect(fold.getAttribute('aria-expanded')).toBe('false');
      expect(item('routine:w1:c9')).toBeNull();
      act(() => { fold.click(); });
      expect(item('routine:w1:c9')).not.toBeNull();
      expect(item('a2a:t2')).not.toBeNull();
      // Each says until when, without an unread dot.
      expect(item('a2a:t2')?.querySelector('[data-inbox-work-item]')?.textContent).toBe('Snoozed until it changes');
      const end = new Date(Date.UTC(2026, 11, 20, 9, 0)).toLocaleString(useStore.getState().locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      expect(item('routine:w1:c9')?.querySelector('[data-inbox-work-item]')?.textContent).toBe(`Snoozed until ${end}`);
      // Not counted in the header, and not pickable.
      expect(item('routine:w1:c9')?.querySelector('[data-inbox-pick]')).toBeNull();
      act(() => { item('routine:w1:c9')!.querySelector<HTMLButtonElement>('[data-inbox-unsnooze]')!.click(); });
      expect(factory.inboxMark).toHaveBeenLastCalledWith([{ key: 'routine:w1:c9', op: 'unsnooze' }]);
      rowEl('a2a:t2').focus();
      press(rowEl('a2a:t2'), { key: 's', code: 'KeyS' });
      expect(factory.inboxMark).toHaveBeenLastCalledWith([{ key: 'a2a:t2', op: 'unsnooze' }]);
    });

    it('the picks snooze together from the header; a notification among them is left as it is', () => {
      rowEl('notif:n1').focus();
      press(rowEl('notif:n1'), { key: 'x', code: 'KeyX' });
      press(rowEl(ITEM), { key: 'X', code: 'KeyX', shiftKey: true });
      act(() => { host.querySelector<HTMLButtonElement>('[data-inbox-bulk-snooze]')!.click(); });
      choose('1 day');
      const [[patches]] = factory.inboxMark.mock.calls.slice(-1) as unknown as Array<[Array<{ key: string; op: string; until?: number }>]>;
      expect(patches.map((p) => [p.key, p.op])).toEqual([[LOOK, 'snooze'], [ITEM, 'snooze']]);
      expect(patches.every((p) => typeof p.until === 'number')).toBe(true);
      expect(host.querySelector('[data-inbox-bulk]')).toBeNull();
    });
  });

  describe('plan dialogs and browser help requests', () => {
    const plan: PlanApprovalView = {
      id: 'plan-1', sessionId: 'pty-p', workspaceId: 'ws-a', agent: 'Claude Code', summary: 'Refactor\nthe parser',
      actions: [], answered: false, stopped: false, createdAt: 450,
    };
    const count = (): string | null => host.querySelector('.ui-badge')?.textContent ?? null;
    const showPlan = async (): Promise<void> => {
      plans = [plan];
      await act(async () => { planChanged?.(); });
      await settle();
    };

    it('a browser help request appears while the panel is open and leaves when it closes, with no reopen', () => {
      act(() => useStore.getState().addBrowserHelpRequest({ requestId: 'r1', workspaceId: 'ws-a', prompt: 'Sign in,\nthen press Done', deadlineAt: Date.now() + 60_000 }));
      expect(keysIn('todo')).toContain('approval:help:r1');
      expect(rowEl('approval:help:r1').textContent).toContain('Browser help');
      // The agent's words as one plain line.
      expect(rowEl('approval:help:r1').textContent).toContain('Sign in, then press Done');
      // As main's BROWSER_HELP_CLOSED does.
      act(() => useStore.getState().removeBrowserHelpRequest('r1'));
      expect(item('approval:help:r1')).toBeNull();
    });

    it('a plan dialog is a to-do that stands for its pane\'s newest Needs-you notification, and leaves when the feed drops it', async () => {
      act(() => useStore.setState((s) => {
        s.notifications = [
          ...s.notifications,
          { id: 'na', workspaceId: 'ws-a', type: 'agent', title: 'Claude Code: Awaiting input', body: '', timestamp: 440, read: false, ptyId: 'pty-p', category: 'approval' },
        ];
      }));
      expect(item('notif:na')).not.toBeNull();
      expect(count()).toBe('5');
      await showPlan();
      expect(keysIn('todo')).toEqual(['approval:plan:plan-1', 'a2a:t1', CARD]);
      expect(rowEl('approval:plan:plan-1').textContent).toContain('Claude Code · Plan');
      expect(rowEl('approval:plan:plan-1').textContent).toContain('Refactor the parser');
      expect(item('notif:na')).toBeNull();
      // The plan counts once; the notification it stands for does not.
      expect(count()).toBe('5');
      // Answered in the terminal or on the phone: the feed drops it.
      plans = [];
      await act(async () => { planChanged?.(); });
      await settle();
      expect(item('approval:plan:plan-1')).toBeNull();
      expect(item('notif:na')).not.toBeNull();
    });

    it('a plan names its agent by display name, and a plan with no text reads as ready for review', async () => {
      plans = [{ ...plan, agent: 'claude', summary: undefined, question: undefined }];
      await act(async () => { planChanged?.(); });
      await settle();
      expect(rowEl('approval:plan:plan-1').textContent).toContain('Claude Code · Plan');
      expect(rowEl('approval:plan:plan-1').textContent).toContain('Plan ready for review');
    });

    it('Enter opens Fleet\'s approvals tab on that item and answers nothing', async () => {
      await showPlan();
      rowEl('approval:plan:plan-1').focus();
      press(rowEl('approval:plan:plan-1'), { key: 'Enter' });
      const st = useStore.getState();
      expect(st.fleetFocusApprovalKey).toBe('approval:plan:plan-1');
      expect(st.fleetActiveTab).toBe('approvals');
      expect(st.fleetViewVisible).toBe(true);
      expect(st.notificationPanelVisible).toBe(false);
      expect(planApprovals.answer).not.toHaveBeenCalled();
      expect(browserHelp.resolve).not.toHaveBeenCalled();
    });

    it('Enter on a browser help row names that request', () => {
      act(() => useStore.getState().addBrowserHelpRequest({ requestId: 'r2', workspaceId: 'ws-a', prompt: 'Solve it', deadlineAt: Date.now() + 60_000 }));
      act(() => { rowEl('approval:help:r2').click(); });
      expect(useStore.getState().fleetFocusApprovalKey).toBe('approval:help:r2');
      expect(useStore.getState().browserHelpOrder).toEqual(['r2']);
      expect(browserHelp.resolve).not.toHaveBeenCalled();
    });

    it('a focused row that leaves hands focus to the row now in its place, not the page', () => {
      act(() => useStore.getState().addBrowserHelpRequest({ requestId: 'r3', workspaceId: 'ws-a', prompt: 'Sign in', deadlineAt: Date.now() + 60_000 }));
      const keys = keysIn('todo');
      const at = keys.indexOf('approval:help:r3');
      act(() => rowEl('approval:help:r3').focus());
      // Answered in Fleet, or timed out: main's BROWSER_HELP_CLOSED.
      act(() => useStore.getState().removeBrowserHelpRequest('r3'));
      expect(item('approval:help:r3')).toBeNull();
      expect(document.activeElement).toBe(rowEl(keysIn('todo')[at]));
    });

    it('e, u and x do nothing on them, and say so', async () => {
      await showPlan();
      rowEl('approval:plan:plan-1').focus();
      for (const [key, code] of [['e', 'KeyE'], ['u', 'KeyU'], ['x', 'KeyX']]) press(rowEl('approval:plan:plan-1'), { key, code });
      expect(item('approval:plan:plan-1')).not.toBeNull();
      expect(host.querySelector('[data-inbox-pick]:checked')).toBeNull();
      expect(host.querySelector('[data-inbox-note]')?.textContent).toContain('Answer it where it waits');
    });

    it('a closed panel holds no plan subscription', async () => {
      act(() => useStore.setState({ notificationPanelVisible: false }));
      await settle();
      expect(planChanged).toBeNull();
    });
  });

  describe('terminal prompts', () => {
    const surface = (id: string, ptyId: string): Surface => ({ id, ptyId, title: id, shell: 'zsh', cwd: '/' }) as Surface;
    const ws = (id: string, name: string, surfaces: Surface[]): Workspace => ({
      id, name, activePaneId: `${id}-p`, rootPane: { id: `${id}-p`, type: 'leaf', surfaces, activeSurfaceId: surfaces[0].id },
    }) as Workspace;
    const KEY = 'prompt:pty-w';
    const count = (): string | null => host.querySelector('.ui-badge')?.textContent ?? null;
    let saved: Pick<ReturnType<typeof useStore.getState>, 'workspaces' | 'surfaceAgent' | 'surfaceAgentStatus'>;
    const waitOn = (pty: string, status: 'awaiting_input' | 'running' = 'awaiting_input'): void => {
      act(() => useStore.setState((s) => { s.surfaceAgent = { ...s.surfaceAgent, [pty]: { name: 'Claude Code', status } }; }));
    };
    const approvalRow = (id: string, ptyId: string, timestamp: number): Notification => ({
      id, workspaceId: 'ws-a', type: 'agent', title: 'Claude Code: Awaiting input', body: '', timestamp, read: false, ptyId, category: 'approval',
    });

    beforeEach(() => {
      const st = useStore.getState();
      saved = { workspaces: st.workspaces, surfaceAgent: st.surfaceAgent, surfaceAgentStatus: st.surfaceAgentStatus };
      act(() => useStore.setState((s) => {
        s.workspaces = [ws('ws-a', 'alpha', [surface('surf-w', 'pty-w'), surface('surf-x', 'pty-x')]), ws('ws-b', 'beta', [surface('surf-p', 'pty-p')])];
        s.surfaceAgent = {};
        s.surfaceAgentStatus = {};
      }));
    });
    afterEach(() => {
      useStore.setState((s) => {
        s.workspaces = saved.workspaces;
        s.surfaceAgent = saved.surfaceAgent;
        s.surfaceAgentStatus = saved.surfaceAgentStatus;
      });
    });

    it('a waiting pane is a Needs you to-do with a fixed line, and its approval row stands aside', () => {
      act(() => useStore.setState((s) => { s.notifications = [...s.notifications, approvalRow('na', 'pty-w', 440)]; }));
      expect(count()).toBe('5');
      waitOn('pty-w');
      expect(keysIn('todo')).toEqual([KEY, 'a2a:t1', CARD]);
      expect(rowEl(KEY).textContent).toContain('alpha · Claude Code · Prompt');
      expect(rowEl(KEY).textContent).toContain('Waiting on you in its terminal.');
      expect(rowEl(KEY).getAttribute('aria-label')).toContain('alpha · Claude Code · Prompt, Waiting on you in its terminal.');
      expect(item('notif:na')).toBeNull();
      // The pane counts once: the to-do, not the row it stands for.
      expect(count()).toBe('5');
    });

    it('it stays after the focus clears the unread map, and leaves once the pane runs again, handing focus on', () => {
      act(() => useStore.setState((s) => { s.surfaceAgentStatus = { 'pty-w': 'awaiting_input' }; }));
      waitOn('pty-w');
      // Pane.tsx clears the unread map while the pane is focused.
      act(() => useStore.setState((s) => { s.surfaceAgentStatus = {}; }));
      expect(item(KEY)).not.toBeNull();
      act(() => rowEl(KEY).focus());
      waitOn('pty-w', 'running');
      expect(item(KEY)).toBeNull();
      expect(document.activeElement).toBe(rowEl(keysIn('todo')[0]));
    });

    it('Enter goes to the pane and closes the Inbox, answering nothing', () => {
      const jump = vi.spyOn(notificationListener, 'focusNotificationTarget').mockReturnValue(true);
      waitOn('pty-w');
      rowEl(KEY).focus();
      press(rowEl(KEY), { key: 'Enter', code: 'Enter' });
      expect(jump).toHaveBeenCalledWith(expect.any(Function), { ptyId: 'pty-w', surfaceId: 'surf-w', workspaceId: 'ws-a' });
      expect(useStore.getState().notificationPanelVisible).toBe(false);
      expect(planApprovals.answer).not.toHaveBeenCalled();
      jump.mockRestore();
    });

    it('no prompt row shows before the plans read answers; a plan pane then shows only its Plan row', async () => {
      act(() => useStore.setState({ notificationPanelVisible: false }));
      await settle();
      let answer: (v: PlanApprovalView[]) => void = () => undefined;
      planApprovals.list.mockImplementationOnce(() => new Promise<PlanApprovalView[]>((res) => { answer = res; }));
      act(() => useStore.setState((s) => {
        s.notifications = [...s.notifications, approvalRow('np', 'pty-p', 440)];
        s.surfaceAgent = { 'pty-p': { name: 'Claude Code', status: 'awaiting_input' }, 'pty-w': { name: 'Claude Code', status: 'awaiting_input' } };
      }));
      act(() => useStore.setState({ notificationPanelVisible: true }));
      expect(item('prompt:pty-p')).toBeNull();
      expect(item(KEY)).toBeNull();
      // Its notification row stays until then.
      expect(item('notif:np')).not.toBeNull();
      await act(async () => {
        answer([{ id: 'plan-9', sessionId: 'pty-p', workspaceId: 'ws-b', agent: 'claude', actions: [], answered: false, stopped: false, createdAt: 450 }]);
      });
      await settle();
      expect(item('prompt:pty-p')).toBeNull();
      expect(item('approval:plan:plan-9')).not.toBeNull();
      expect(item(KEY)).not.toBeNull();
      expect(item('notif:np')).toBeNull();
    });

    it('a pane with no named agent and a turn-end question get no prompt row', () => {
      act(() => useStore.setState((s) => {
        s.surfaceAgentStatus = { 'pty-x': 'awaiting_input' };
        s.surfacePendingQuestion = { 'pty-w': 'Which file?' };
        s.surfaceAgent = { 'pty-w': { name: 'Claude Code', status: 'complete' } };
      }));
      expect(item('prompt:pty-x')).toBeNull();
      expect(item(KEY)).toBeNull();
      act(() => useStore.setState((s) => { s.surfacePendingQuestion = {}; }));
    });

    it('e, u, x and s do nothing on it, and say so', () => {
      waitOn('pty-w');
      rowEl(KEY).focus();
      for (const [key, code] of [['e', 'KeyE'], ['u', 'KeyU'], ['x', 'KeyX']]) press(rowEl(KEY), { key, code });
      expect(item(KEY)).not.toBeNull();
      expect(host.querySelector('[data-inbox-pick]:checked')).toBeNull();
      expect(host.querySelector('[data-inbox-note]')?.textContent).toContain('Answer it where it waits');
      press(rowEl(KEY), { key: 's', code: 'KeyS' });
      expect(host.querySelector('[data-inbox-note]')?.textContent).toContain('Only bot items and tasks can be snoozed here.');
      expect(item(KEY)).not.toBeNull();
    });
  });
});
