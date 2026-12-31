// @vitest-environment jsdom
// A bot's Work panel in its 1:1's side panel: opened from the chat head,
// list → detail → back, the comment, Cancel all stale and snooze.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useStore } from '../../../stores';
import { ALL_THREADS, timelineKey } from '../../../stores/slices/roomSlice';
import { setRoomsApiForTests, type RoomsApi } from '../../../hooks/useRoomSync';
import { setFactoryBotPort, type FactoryBotPort, type FactoryBotRow } from '../../Room/factoryPorts';
import { setBotGroupPort, type BotGroupPort } from '../../Room/botGroups';
import { DEFAULT_BOT_BUDGETS, type BotProfile } from '../../../../shared/bot';
import type { WorkItemStatus, WorkItemView } from '../../../../shared/botWorkItem';
import type { InboxRow } from '../../../../shared/inbox';
import type { Pane, Workspace } from '../../../../shared/types';
import BotsPage from '../BotsPage';

vi.mock('../../Terminal/Terminal', () => ({ default: () => null }));
vi.mock('../../Preview/PdfView', () => ({ default: () => null, PdfView: () => null }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LEAD = 'bot-0000000a';
const leaf = (id: string): Pane => ({ id: `${id}-p`, type: 'leaf', ordinal: 1, surfaces: [], activeSurfaceId: '' }) as unknown as Pane;
const ws = (id: string, name: string): Workspace => ({ id, name, wsOrdinal: 1, rootPane: leaf(id), activePaneId: `${id}-p` }) as Workspace;

const item = (n: number, status: WorkItemStatus, over: Partial<WorkItemView> = {}): WorkItemView => ({
  n, title: `Item ${n}`, status, revision: n * 10, links: [], createdAt: 1, updatedAt: 1_000 + n, events: [], stale: false, ...over,
});
const inboxRow = (n: number, snoozed: boolean): InboxRow => ({
  key: `item:${LEAD}:${n}`, kind: 'item', todo: false, at: 1, sig: 's', title: 't', botId: LEAD, workspaceId: 'w1',
  target: { kind: 'item', botId: LEAD, n }, read: false, snoozed,
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let items: WorkItemView[] = [];
let rows: InboxRow[] = [];
const factory = {
  workItemsList: vi.fn(async () => ({ ok: true as const, items })),
  workItemsStatus: vi.fn(async () => ({ ok: true as const, items })),
  workItemsComment: vi.fn(async () => ({ ok: true as const, items })),
  inboxList: vi.fn(async () => ({ ok: true as const, items: rows, marks: {} })),
  inboxMark: vi.fn(async (patches: Array<{ key: string }>) => ({ ok: true as const, results: patches.map((p) => ({ key: p.key, ok: true as const })) })),
  onBotEvent: vi.fn((_cb: () => void) => () => undefined),
};

beforeEach(() => {
  for (const f of Object.values(factory)) f.mockClear();
  items = [];
  rows = [];
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  container?.remove();
  setFactoryBotPort(null);
  setBotGroupPort(null);
  setRoomsApiForTests(undefined);
  vi.unstubAllGlobals();
});

const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };
const q = <E extends Element = HTMLElement>(sel: string) => container!.querySelector<E & HTMLElement>(sel);
const click = async (sel: string) => {
  const el = q(sel);
  if (!el) throw new Error(`no ${sel}`);
  await act(async () => { el.click(); });
  await flush();
};

async function openChat(opts: { groups?: () => Promise<unknown>; open?: boolean; tasks?: FactoryBotRow['tasks'] } = {}): Promise<void> {
  const bot: BotProfile = {
    version: 1, id: LEAD, workspaceId: 'w1', role: 'lead', name: 'Lead', engine: { kind: 'claude-sdk' }, triggers: [],
    budget: DEFAULT_BOT_BUDGETS.lead, enabled: true, createdAt: 2, updatedAt: 2,
  };
  const bots: FactoryBotRow[] = [{ bot, status: { botId: LEAD, presence: 'idle', queueDepth: 0, budgetLeft: { turnsHour: 5, turnsDay: 30, workerHoursDay: 4 } }, ...(opts.tasks ? { tasks: opts.tasks } : {}) }];
  setFactoryBotPort({ available: true, list: async () => bots, subscribe: () => () => undefined, act: async () => ({ ok: true }) } as FactoryBotPort);
  setBotGroupPort({ available: true, list: opts.groups ?? (async () => ({ ok: true, groups: [] })) } as unknown as BotGroupPort);
  setRoomsApiForTests({
    status: vi.fn(async () => ({ running: true, enabled: true, hqWorkspaceId: 'hq' })),
    read: vi.fn(async (p: { workspaceId: string }) => ({ ok: true as const, workspaceId: p.workspaceId, threadId: null, cards: [], nextSinceSeq: 0, hasMore: false })),
    threads: vi.fn(async (workspaceId: string) => ({ ok: true as const, workspaceId, threads: [] })),
    decision: vi.fn(async () => ({ decision: null })),
    actors: vi.fn(async () => ({ actors: {} })),
    onEvent: vi.fn(() => () => undefined),
  } as unknown as RoomsApi);
  vi.stubGlobal('electronAPI', { web: { status: vi.fn(async () => ({ running: false })) }, factory });
  act(() => useStore.setState({
    roomStatus: { running: true, enabled: true, hqWorkspaceId: 'hq' },
    workspaces: [ws('hq', 'Headquarters'), ws('w1', 'api')],
    activeWorkspaceId: 'hq',
    activeRemoteKey: null,
    appRoute: 'bots',
    roomThreads: { hq: [], w1: [] },
    roomTimelines: {
      [timelineKey('hq', ALL_THREADS)]: { cards: [], nextSinceSeq: 0, hasMore: false },
      [timelineKey('w1', ALL_THREADS)]: { cards: [], nextSinceSeq: 0, hasMore: false },
    },
    roomActors: {},
    fanoutOrigin: {},
    surfaceAgentStatus: {},
    botsWorkerPanel: null,
  } as never));
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<BotsPage />); });
  await flush();
  if (opts.open !== false) await click(`[data-bots-row="bot:${LEAD}"]`);
}

it('opens from the chat head with the groups, five rows and Show N more; Closed stays folded', async () => {
  items = [
    ...Array.from({ length: 7 }, (_, i) => item(i + 1, 'working')),
    item(20, 'needs_you'),
    item(21, 'waiting', { waitingOn: 'the API key' }),
    item(30, 'done'),
  ];
  await openChat();
  expect(q('[data-bots-work-panel]')).toBeNull();
  await click('[data-bots-panel-open]');
  expect(q('[data-bots-work-panel]')).not.toBeNull();
  expect(factory.workItemsList).toHaveBeenCalledWith({ botId: LEAD, workspaceId: 'w1' });
  expect(factory.inboxList).toHaveBeenCalled();
  const groups = [...container!.querySelectorAll('[data-bots-work-group]')].map((g) => g.getAttribute('data-bots-work-group'));
  expect(groups).toEqual(['needs_you', 'working', 'waiting', 'closed']);
  expect(container!.querySelectorAll('[data-bots-work-group="working"] [data-bots-work-item]')).toHaveLength(5);
  expect(q('[data-bots-work-more="working"]')!.textContent).toBe('Show 2 more');
  // Closed is folded: no rows until opened.
  expect(container!.querySelectorAll('[data-bots-work-group="closed"] [data-bots-work-item]')).toHaveLength(0);
  await click('[data-bots-work-fold="closed"]');
  expect(container!.querySelectorAll('[data-bots-work-group="closed"] [data-bots-work-item]')).toHaveLength(1);
  // A status group's rows don't repeat its name; a waiting row says what it waits on.
  const row = (n: number) => q(`[data-bots-work-item="${n}"]`)!;
  expect(row(7).textContent).toBe('Item 7');
  expect(row(20).textContent).toBe('Item 20');
  expect(row(21).textContent).toBe('Item 21the API key');
  // A folded group mixes states, so each row keeps its status word.
  expect(row(30).textContent).toBe('Item 30Done');
  await click('[data-bots-work-more="working"]');
  expect(container!.querySelectorAll('[data-bots-work-group="working"] [data-bots-work-item]')).toHaveLength(7);
  // The status word carries the colour, where a row shows it.
  expect(q('[data-bots-work-group="needs_you"] [data-bots-work-status]')).toBeNull();
  expect(q('[data-bots-work-group="closed"] [data-bots-work-status="done"]')!.className).toContain('accent-green');
  // The head control closes it again.
  await click('[data-bots-panel-open]');
  expect(q('[data-bots-work-panel]')).toBeNull();
});

it('a system check-back event is never listed as activity', async () => {
  items = [item(3, 'waiting', { waitingOn: 'Vendor', events: [{ at: 5, by: 'bot', kind: 'made' }, { at: 9, by: 'system', kind: 'checked_back' }] })];
  await openChat();
  await click('[data-bots-panel-open]');
  await click('[data-bots-work-item="3"]');
  const events = [...container!.querySelectorAll('[data-bots-work-events] li')].map((li) => li.textContent);
  expect(events).toHaveLength(1);
  expect(events[0]).toContain('Lead · Added');
});

it('list → detail → back; a comment names the revision and one id, kept for a retry of the same words', async () => {
  items = [item(3, 'working', { doneMeans: 'Tests pass', note: 'Halfway', events: [{ at: 5, by: 'bot', kind: 'made' }, { at: 9, by: 'owner', kind: 'comment' }] })];
  await openChat();
  await click('[data-bots-panel-open]');
  await click('[data-bots-work-item="3"]');
  expect(q('[data-bots-work-detail="3"]')).not.toBeNull();
  expect(q('[data-bots-work-detail]')!.textContent).toContain('Tests pass');
  const events = [...container!.querySelectorAll('[data-bots-work-events] li')].map((li) => li.textContent);
  expect(events[0]).toContain('You · Commented');
  expect(events[1]).toContain('Lead · Added');

  const box = q<HTMLTextAreaElement>('[data-bots-work-comment]')!;
  const type = async (v: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => { setter.call(box, v); box.dispatchEvent(new Event('input', { bubbles: true })); });
  };
  await type('Please split it');
  factory.workItemsComment.mockResolvedValueOnce({ ok: false, code: 'post_failed' } as never);
  await click('[data-bots-work-send]');
  expect(q('[data-bots-work-note]')!.textContent).toContain("wasn't sent");
  await click('[data-bots-work-send]');
  const calls = factory.workItemsComment.mock.calls as unknown as Array<[{ n: number; expectedRevision: number; text: string; clientPostId: string }]>;
  expect(calls).toHaveLength(2);
  expect(calls[0][0]).toMatchObject({ botId: LEAD, workspaceId: 'w1', n: 3, expectedRevision: 30, text: 'Please split it' });
  expect(calls[0][0].clientPostId).toBeTruthy();
  expect(calls[1][0].clientPostId).toBe(calls[0][0].clientPostId);
  expect(box.value).toBe('');

  await click('[data-bots-work-back]');
  expect(q('[data-bots-work-detail]')).toBeNull();
  expect(q('[data-bots-work-item="3"]')).not.toBeNull();
});

it('every raised question links to its card, and a bot event reads the list and the inbox again', async () => {
  items = [item(7, 'needs_you', { links: [
    { kind: 'ask', id: 'h1', cardId: 'c1' }, { kind: 'ask', id: 'h2', cardId: 'c2' }, { kind: 'ask', id: 'h3', gone: true },
    { kind: 'task', id: 't1', pr: { number: 12, state: 'merged' } },
  ] })];
  await openChat();
  await click('[data-bots-panel-open]');
  await click('[data-bots-work-item="7"]');
  expect(container!.querySelectorAll('button[data-bots-work-link="ask"]')).toHaveLength(2);
  expect(q('span[data-bots-work-link="ask"]')!.getAttribute('data-gone')).toBe('true');
  expect(q('[data-bots-work-link="task"]')!.textContent).toBe('PR #12 · merged');
  const lists = factory.workItemsList.mock.calls.length;
  const inbox = factory.inboxList.mock.calls.length;
  const onEvent = factory.onBotEvent.mock.calls.at(-1)![0];
  await act(async () => { onEvent(); });
  await flush();
  expect(factory.workItemsList.mock.calls.length).toBeGreaterThan(lists);
  expect(factory.inboxList.mock.calls.length).toBeGreaterThan(inbox);
});

it('a changed item reads the list again and says so', async () => {
  items = [item(3, 'working')];
  await openChat();
  await click('[data-bots-panel-open]');
  await click('[data-bots-work-item="3"]');
  const before = factory.workItemsList.mock.calls.length;
  factory.workItemsStatus.mockResolvedValueOnce({ ok: false, code: 'revision_conflict' } as never);
  await click('[data-bots-work-cancel]');
  expect(factory.workItemsStatus).toHaveBeenCalledWith({ botId: LEAD, workspaceId: 'w1', items: [{ n: 3, expectedRevision: 30 }], status: 'cancelled' });
  expect(factory.workItemsList.mock.calls.length).toBeGreaterThan(before);
  expect(q('[data-bots-work-note]')!.textContent).toContain('changed meanwhile');
});

it('Cancel all stale asks in place, then cancels every stale item at its revision in one call', async () => {
  items = [item(1, 'working', { stale: true }), item(2, 'planned', { stale: true }), item(3, 'working')];
  await openChat();
  await click('[data-bots-panel-open]');
  expect(container!.querySelectorAll('[data-bots-work-group="working"] [data-bots-work-item]')).toHaveLength(1);
  expect(q('[data-bots-work-group="stale"]')).not.toBeNull();
  await click('[data-bots-work-cancel-stale]');
  expect(factory.workItemsStatus).not.toHaveBeenCalled();
  await click('[data-testid="bots-work-cancel-stale-confirm"]');
  expect(factory.workItemsStatus).toHaveBeenCalledTimes(1);
  expect(factory.workItemsStatus).toHaveBeenCalledWith({
    botId: LEAD, workspaceId: 'w1', status: 'cancelled',
    items: expect.arrayContaining([{ n: 1, expectedRevision: 10 }, { n: 2, expectedRevision: 20 }]),
  });
});

it('snooze is offered only on an item the inbox lists: a timed snooze, until it changes, and unsnooze', async () => {
  items = [item(4, 'waiting', { waitingOn: 'review' }), item(5, 'working'), item(6, 'waiting')];
  rows = [inboxRow(4, false), inboxRow(6, true)];
  await openChat();
  await click('[data-bots-panel-open]');
  // A snoozed item sits in Snoozed.
  await click('[data-bots-work-fold="snoozed"]');
  expect(q('[data-bots-work-group="snoozed"] [data-bots-work-item="6"]')).not.toBeNull();

  await click('[data-bots-work-item="5"]');
  expect(q('[data-bots-work-snooze]')).toBeNull();
  await click('[data-bots-work-back]');

  await click('[data-bots-work-item="4"]');
  await click('[data-bots-work-snooze]');
  const now = Date.now();
  await click('[data-bots-work-snooze-choice="day"]');
  const first = (factory.inboxMark.mock.calls[0] as unknown as [Array<{ key: string; op: string; until?: number }>])[0];
  expect(first).toHaveLength(1);
  expect(first[0]).toMatchObject({ key: `item:${LEAD}:4`, op: 'snooze' });
  expect(first[0].until!).toBeGreaterThanOrEqual(now + 24 * 3_600_000 - 1_000);
  await click('[data-bots-work-snooze]');
  await click('[data-bots-work-snooze-choice="change"]');
  const second = (factory.inboxMark.mock.calls[1] as unknown as [Array<{ key: string; op: string; until?: number }>])[0];
  expect(second).toEqual([{ key: `item:${LEAD}:4`, op: 'snooze' }]);
  await click('[data-bots-work-back]');

  await click('[data-bots-work-item="6"]');
  await click('[data-bots-work-unsnooze]');
  const third = (factory.inboxMark.mock.calls[2] as unknown as [Array<{ key: string; op: string }>])[0];
  expect(third).toEqual([{ key: `item:${LEAD}:6`, op: 'unsnooze' }]);
});

it('a failed refresh after a good read says the list may be out of date, in the list and in a detail', async () => {
  items = [item(3, 'working')];
  await openChat();
  await click('[data-bots-panel-open]');
  expect(q('[data-bots-work-refresh-failed]')).toBeNull();
  factory.workItemsList.mockResolvedValueOnce({ ok: false, code: 'unavailable' } as never);
  const onEvent = factory.onBotEvent.mock.calls.at(-1)![0];
  await act(async () => { onEvent(); });
  await flush();
  // The rows read before stay, with a word that they may be old.
  expect(q('[data-bots-work-item="3"]')).not.toBeNull();
  expect(q('[data-bots-work-refresh-failed]')!.textContent).toContain('out of date');
  await click('[data-bots-work-item="3"]');
  expect(q('[data-bots-work-refresh-failed]')).not.toBeNull();
  // A good read clears it.
  await act(async () => { onEvent(); });
  await flush();
  expect(q('[data-bots-work-refresh-failed]')).toBeNull();
});

it('an open Cancel all stale confirm goes away when Bots pause, so nothing is cancelled from a read-only view', async () => {
  items = [item(1, 'working', { stale: true })];
  await openChat();
  await click('[data-bots-panel-open]');
  await click('[data-bots-work-cancel-stale]');
  expect(q('[data-testid="bots-work-cancel-stale-confirm"]')).not.toBeNull();
  act(() => useStore.setState({ roomStatus: { running: true, enabled: false, hqWorkspaceId: 'hq' } } as never));
  await flush();
  expect(q('[data-testid="bots-work-cancel-stale-confirm"]')).toBeNull();
  expect(factory.workItemsStatus).not.toHaveBeenCalled();
});

it('a draft typed while a comment sends is kept; only the sent words are cleared', async () => {
  items = [item(3, 'working')];
  await openChat();
  await click('[data-bots-panel-open]');
  await click('[data-bots-work-item="3"]');
  const box = q<HTMLTextAreaElement>('[data-bots-work-comment]')!;
  const type = async (v: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => { setter.call(box, v); box.dispatchEvent(new Event('input', { bubbles: true })); });
  };
  let finish: (v: unknown) => void = () => undefined;
  factory.workItemsComment.mockImplementationOnce(() => new Promise((res) => { finish = res; }) as never);
  await type('First note');
  await act(async () => { q('[data-bots-work-send]')!.click(); });
  await type('Second thought');
  await act(async () => { finish({ ok: true, items }); });
  await flush();
  expect(box.value).toBe('Second thought');
});

it("the Inbox's Enter on a work item opens the bot's Work panel on that item, once", async () => {
  items = [item(4, 'waiting', { waitingOn: 'review' })];
  await openChat();
  expect(q('[data-bots-work-panel]')).toBeNull();
  await act(async () => { useStore.getState().openBotFromInbox({ botId: LEAD, workItem: 4 }); });
  await flush();
  expect(useStore.getState().botsOpenAsk).toBeNull();
  expect(q('[data-bots-work-panel]')).not.toBeNull();
  expect(q('[data-bots-work-detail="4"]')).not.toBeNull();
  // The detail came after the list loaded: its Back still takes focus.
  expect(document.activeElement).toBe(q('[data-bots-work-back]'));
  // Closing Work forgets the ask: opened again, it shows the list.
  await click('[data-bots-panel-open]');
  await click('[data-bots-panel-open]');
  expect(q('[data-bots-work-panel]')).not.toBeNull();
  expect(q('[data-bots-work-detail]')).toBeNull();
});

it('an item opened by an ask, then left, does not open again on the way back from Files', async () => {
  items = [item(4, 'waiting', { waitingOn: 'review' })];
  await openChat();
  await act(async () => { useStore.getState().openBotFromInbox({ botId: LEAD, workItem: 4 }); });
  await flush();
  await click('[data-bots-work-back]');
  for (const _ of ['to Files', 'to Items']) await click('[data-testid="bots-side-view"] [aria-checked="false"]');
  expect(q('[data-bots-work-item="4"]')).not.toBeNull();
  expect(q('[data-bots-work-detail]')).toBeNull();
});

it('an Inbox ask made before the Bots page has its bots waits for them', async () => {
  items = [item(4, 'waiting', { waitingOn: 'review' })];
  act(() => { useStore.setState({ botsOpenAsk: { botId: LEAD, workItem: 4, nonce: 1 } } as never); });
  await openChat();
  expect(useStore.getState().botsOpenAsk).toBeNull();
  expect(q('[data-bots-work-detail="4"]')).not.toBeNull();
});

it('an Inbox ask for an item the shown list predates reads the list again and opens it', async () => {
  items = [item(3, 'working')];
  await openChat();
  await click('[data-bots-panel-open]');
  items = [item(3, 'working'), item(4, 'waiting', { waitingOn: 'review' })];
  await act(async () => { useStore.getState().openBotFromInbox({ botId: LEAD, workItem: 4 }); });
  await flush();
  expect(q('[data-bots-work-detail="4"]')).not.toBeNull();
});

it('an Inbox ask is not taken again when the chat comes back from settings', async () => {
  items = [item(4, 'waiting', { waitingOn: 'review' })];
  await openChat();
  await act(async () => { useStore.getState().openBotFromInbox({ botId: LEAD, workItem: 4 }); });
  await flush();
  await click('[data-bots-panel-open]');
  expect(q('[data-bots-work-panel]')).toBeNull();
  await click('[data-bots-settings]');
  await click('[data-bot-settings-back]');
  expect(q(`[data-bots-chat="bot:${LEAD}"]`)).not.toBeNull();
  expect(q('[data-bots-work-panel]')).toBeNull();
});

it('an Inbox ask held by unsaved settings opens its item once the owner discards them', async () => {
  items = [item(4, 'waiting', { waitingOn: 'review' })];
  await openChat();
  await click('[data-bots-settings]');
  const name = q<HTMLInputElement>('[data-testid="bot-settings-name"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'Leader');
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { useStore.getState().openBotFromInbox({ botId: LEAD, workItem: 4 }); });
  await flush();
  expect(q(`[data-bot-settings="${LEAD}"]`)).not.toBeNull();
  await click('[data-testid="bot-settings-leave-confirm"]');
  expect(q('[data-bots-work-detail="4"]')).not.toBeNull();
});

it("an Inbox ask for a group chat's card waits for the groups before choosing the chat", async () => {
  const group = { id: 'grp-000000a1', workspaceId: 'w1', name: 'Crew', memberIds: [LEAD], threadId: 'group:grp-000000a1', createdAt: 1, updatedAt: 1 };
  let answer: (v: unknown) => void = () => undefined;
  const groups = new Promise((r) => { answer = r; });
  act(() => { useStore.setState({ botsOpenAsk: { botId: LEAD, thread: { workspaceId: 'w1', threadId: 'group:grp-000000a1' }, nonce: 1 } } as never); });
  await openChat({ groups: () => groups, open: false });
  expect(useStore.getState().botsOpenAsk).not.toBeNull();
  await act(async () => { answer({ ok: true, groups: [group] }); });
  await flush();
  expect(useStore.getState().botsOpenAsk).toBeNull();
  expect(q('[data-bots-chat="group:grp-000000a1"]')).not.toBeNull();
});

it("an item whose worker's pane hit a usage limit reads Waiting with the reset, and goes back when it lifts", async () => {
  items = [item(1, 'working', { links: [{ kind: 'task', id: 't1' }] }), item(2, 'working')];
  await openChat({ tasks: [{ taskId: 't1', taskWorkspaceId: 'wk', ownerWorkspaceId: 'w1', botId: LEAD, title: 'Fix', status: 'in_progress', stage: 'working' } as never] });
  const worker = { ...ws('wk', 'worker'), rootPane: { ...leaf('wk'), surfaces: [{ id: 's1', ptyId: 'pty-w', title: 'w' }], activeSurfaceId: 's1' } } as unknown as Workspace;
  const resetsAt = new Date(2026, 11, 9, 14, 0).getTime();
  act(() => useStore.setState((st) => ({ workspaces: [...st.workspaces, worker], usageLimits: { 'pty-w': { ptyId: 'pty-w', provider: 'claude', detectedAt: 1, resetsAt, source: 'hook' } }, usageLimitWaiting: { 'pty-w': true } }) as never));
  await click('[data-bots-panel-open]');
  expect(q('[data-bots-work-group="waiting"] [data-bots-work-item="1"]')!.textContent).toMatch(/^Item 1usage limit until /);
  expect(q('[data-bots-work-group="working"] [data-bots-work-item="2"]')).not.toBeNull();
  await click('[data-bots-work-item="1"]');
  expect(q('[data-bots-work-detail] [data-bots-work-held="limit"]')!.textContent).toBe('Waiting');
  await click('[data-bots-work-back]');
  // A provider wait reads so; the limit lifting puts it back in progress.
  // A limit kept on record after its hold ended holds nothing.
  act(() => useStore.setState({ usageLimitWaiting: {} } as never));
  await flush();
  expect(q('[data-bots-work-group="working"] [data-bots-work-item="1"]')).not.toBeNull();
  act(() => useStore.setState({ usageLimits: {}, providerWaits: { 'pty-w': {} }, providerWaiting: { 'pty-w': true } } as never));
  await flush();
  expect(q('[data-bots-work-item="1"]')!.textContent).toBe('Item 1provider');
  act(() => useStore.setState({ providerWaits: {}, providerWaiting: {} } as never));
  await flush();
  expect(q('[data-bots-work-group="working"] [data-bots-work-item="1"]')).not.toBeNull();
});

it('a snoozed item whose worker is held stays in Snoozed with its status word', async () => {
  items = [item(1, 'working', { links: [{ kind: 'task', id: 't1' }], stale: true })];
  rows = [inboxRow(1, true)];
  await openChat({ tasks: [{ taskId: 't1', taskWorkspaceId: 'wk', ownerWorkspaceId: 'w1', botId: LEAD, title: 'Fix', status: 'in_progress', stage: 'working' } as never] });
  const worker = { ...ws('wk', 'worker'), rootPane: { ...leaf('wk'), surfaces: [{ id: 's1', ptyId: 'pty-w', title: 'w' }], activeSurfaceId: 's1' } } as unknown as Workspace;
  act(() => useStore.setState((st) => ({ workspaces: [...st.workspaces, worker], usageLimits: { 'pty-w': { ptyId: 'pty-w', provider: 'claude', detectedAt: 1, source: 'hook' } }, usageLimitWaiting: { 'pty-w': true } }) as never));
  await click('[data-bots-panel-open]');
  await click('[data-bots-work-fold="snoozed"]');
  expect(q('[data-bots-work-group="snoozed"] [data-bots-work-item="1"] [data-bots-work-status="working"]')).not.toBeNull();
  expect(q('[data-bots-work-group="snoozed"] [data-bots-work-stale]')).not.toBeNull();
});

it('the 1:1 shows each open item as a card in the chat; Open in Work opens its detail beside it', async () => {
  items = [item(3, 'working', { createdAt: 50 }), item(4, 'needs_you', { createdAt: 60 }), item(9, 'done', { createdAt: 70 })];
  await openChat();
  // No history read: the closed item stays in the panel only.
  const cards = [...container!.querySelectorAll<HTMLElement>('[data-bots-messages] [data-bots-item]')].map((c) => [c.dataset.botsItem, c.dataset.itemStatus]);
  expect(cards).toEqual([['3', 'working'], ['4', 'needs_you']]);
  expect(q('[data-bots-messages] [data-bots-item="4"] [data-bots-item-title]')!.textContent).toBe('Item 4');
  expect(q('[data-bots-work-panel]')).toBeNull();
  await click('[data-bots-messages] [data-bots-item-open="4"]');
  expect(q('[data-bots-work-panel]')).not.toBeNull();
  expect(q('[data-bots-work-back]')).not.toBeNull();
  expect(q('[data-bots-work-panel] .wmux-bots-worker-head')!.textContent).toContain('#4');
});

it('See the question on an item whose question card is not read yet opens the item in Work instead', async () => {
  items = [item(5, 'needs_you', { createdAt: 50, links: [{ kind: 'ask', id: 'h-9', cardId: 'card-not-read' }] })];
  await openChat();
  expect(q('[data-bots-work-panel]')).toBeNull();
  await click('[data-bots-messages] [data-bots-item="5"] [data-bots-item-ask]');
  expect(q('[data-bots-work-panel] .wmux-bots-worker-head')!.textContent).toContain('#5');
});

it('a report is two clicks from the chat; Back, the filter and the panel\'s own control keep their places', async () => {
  const files = vi.fn(async () => ({ ok: true as const, rows: ['report.md', 'other.md'].map((name, i) => ({ ref: { kind: 'folder' as const, path: name }, file: { name, mediaType: 'text/markdown', bytes: 3 }, at: 10 - i })) }));
  const fileRead = vi.fn(async () => ({ ok: true as const, file: { id: 'x', name: 'report.md', mediaType: 'text/markdown', bytes: 3 }, text: 'last week' }));
  (factory as { workFolder?: unknown }).workFolder = { files, fileRead };
  try {
    items = [item(1, 'working')];
    await openChat();
    await click('[data-bots-panel-open]');
    await click('[data-testid="bots-side-view"] [role="radio"]:nth-child(2)');
    await click('[data-bots-files-row]');
    expect(q('[data-bots-file-panel]')?.textContent).toContain('last week');
    await click('[data-bots-file-back]');
    expect(document.activeElement).toBe(q('[data-bots-files-row]'));
    const box = q<HTMLInputElement>('[data-bots-files-filter]')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, 'report'); box.dispatchEvent(new Event('input', { bubbles: true })); });
    expect(container!.querySelectorAll('[data-bots-files-row]')).toHaveLength(1);
    await click('[data-bots-files-row]');
    await click('[data-bots-file-back]');
    expect(q<HTMLInputElement>('[data-bots-files-filter]')!.value).toBe('report');
    // The panel's control leads to the items, with the focus still in it, and the header follows.
    await click('[data-testid="bots-side-view"] [aria-checked="false"]');
    expect(q('[data-bots-work-item="1"]')).not.toBeNull();
    expect(q('[data-testid="bots-side-view"]')!.contains(document.activeElement)).toBe(true);
    // One button in the header for all of it: it closes the panel, and opens the tab last used.
    expect(container!.querySelectorAll('.wmux-bots-hero-end [aria-pressed]')).toHaveLength(1);
    await click('[data-testid="bots-side-view"] [role="radio"]:nth-child(2)');
    await click('[data-bots-panel-open]');
    expect([q('[data-bots-files-panel]'), q('[data-bots-panel-open]')!.getAttribute('aria-pressed')]).toEqual([null, 'false']);
    await click('[data-bots-panel-open]');
    expect(q('[data-bots-files-panel]')).not.toBeNull();
    await click('[data-bots-panel-open]');
    expect(q('[data-bots-files-panel]')).toBeNull();
  } finally {
    delete (factory as { workFolder?: unknown }).workFolder;
  }
});
