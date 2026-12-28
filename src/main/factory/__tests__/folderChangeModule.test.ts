// The owner's card of a proposed folder change, and who may answer it.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false, on: vi.fn() }, ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() }, BrowserWindow: class {}, shell: {} }));

import type { FolderChangeView } from '../../../shared/botFolderChange';
import * as guard from '../../ipc/mainWindowSender';
import { changeNotice, folderChangeHandlers, reconcileCards, showChange, type FolderChangeHandlerDeps } from '../folderChangeModule';
import type { FolderChanges } from '../folderChanges';

const BOT = { id: 'bot-0000000a', name: 'Desk', workspaceId: 'ws1' };
const ID = 'chg-00000000000000aa';
const change = (over: Partial<FolderChangeView> = {}): FolderChangeView => ({
  id: ID, botId: BOT.id, at: 1, state: 'pending', outside: false, hash: 'h', canFinish: false, reason: 'secret words',
  steps: [
    { op: 'move', from: '/h/Downloads/a.pdf', to: '/h/Documents/b.pdf', fromFolder: '~/Downloads', toFolder: '~/Documents', size: 1, newFolder: false, outside: false, runs: false, done: false },
    { op: 'put', from: 'n.md', to: '/h/Documents/n.md', fromFolder: '', toFolder: '~/Documents', size: 1, newFolder: false, outside: false, runs: false, done: false },
  ], ...over,
});

/** A room that keeps its cards, one per clientPostId. */
const room = () => {
  const cards: Array<Record<string, unknown> & { id: string; state?: string }> = [];
  return {
    cards,
    post: vi.fn((c: Record<string, unknown>) => {
      const had = cards.find((o) => o.clientPostId === c.clientPostId);
      if (had) return { ok: true, card: had, duplicate: true };
      const card = { ...c, id: `c${cards.length}` };
      cards.push(card);
      return { ok: true, card };
    }),
    touch: vi.fn((_ws: string, id: string, o: { state?: string }) => Object.assign(cards.find((c) => c.id === id) ?? { id }, o)),
    ownerCards: (_ws: string, match: (c: never) => boolean) => ({ cards: cards.filter((c) => match(c as never)), whole: true }),
  };
};
type Rooms = Parameters<typeof reconcileCards>[0];

describe('the card', () => {
  it('is one per change, in the bot\'s 1:1, with counts and no name or word of the bot, open while the owner is needed', () => {
    const r = room();
    expect(showChange(r as unknown as Rooms, BOT, change())).toBe(true);
    expect(r.cards).toMatchObject([{ kind: 'folder_change', threadId: `dm:${BOT.id}`, actor: { kind: 'system' }, state: 'open', refs: { folderChangeId: ID }, notice: { code: 'folder.change', args: { bot: 'Desk', puts: 1, moves: 1 } } }]);
    expect(JSON.stringify(r.cards)).not.toMatch(/Documents|n\.md|secret words/);
    for (const [state, card] of [['applying', 'resolved'], ['stopped', 'open'], ['applied', 'resolved']] as const) {
      expect(showChange(r as unknown as Rooms, BOT, change({ state }))).toBe(true);
      expect(r.cards.map((c) => c.state), state).toEqual([card]);
    }
    expect([showChange(null, BOT, change()), showChange(r as unknown as Rooms, null, change())]).toEqual([false, false]);
  });

  it('counts what goes to the Trash first', () => {
    const r = room();
    const gone = { ...change().steps[0], op: 'trash' as const, to: '/h/Downloads/a.pdf' };
    showChange(r as unknown as Rooms, BOT, change({ steps: [...change().steps, gone] }));
    expect(r.cards[0]).toMatchObject({ title: expect.stringContaining('1 to the Trash, 2 other'), notice: { code: 'folder.changeTrash', args: { bot: 'Desk', trash: 1, others: 2 } } });
  });

  it('after a start is there for each change that waits, and open for no other', () => {
    const r = room();
    showChange(r as unknown as Rooms, BOT, change());
    reconcileCards(r as unknown as Rooms, [BOT], [change({ state: 'expired' }), change({ id: 'chg-00000000000000bb', state: 'stopped' }), change({ id: 'chg-00000000000000cc', state: 'applied' })]);
    expect(r.cards.map((c) => [(c.refs as { folderChangeId: string }).folderChangeId, c.state])).toEqual([[ID, 'resolved'], ['chg-00000000000000bb', 'open']]);
  });

  it('tells the bot what became of it, with no name', () => {
    expect(changeNotice(change())).toBeNull();
    expect(changeNotice(change({ state: 'applied' }))).toContain('it was done');
    expect(changeNotice(change({ state: 'applied', message: '1 of 2 could not be put back' }))).toContain('in part');
    for (const state of ['applied', 'denied', 'refused', 'expired', 'undone'] as const) expect(changeNotice(change({ state, message: '/h/Documents/b.pdf' }))).not.toContain('Documents');
  });
});

describe('the owner\'s handlers', () => {
  const window = { sender: 'main' } as never;
  const all = {
    get: vi.fn((id: string) => (id === ID ? change({ steps: [{ ...change().steps[0], done: true }, change().steps[1]] }) : null)),
    approve: vi.fn(async () => ({ ok: true, change: change({ state: 'applied' }) })),
    putBack: vi.fn(async () => ({ ok: true, change: change({ state: 'undone' }) })),
    list: () => [change(), change({ state: 'stopped' }), change({ state: 'applied' }), change({ state: 'applied', message: 'x' }), change({ state: 'applied', botId: 'bot-0000000b' })],
    unreadableRecords: () => [{ id: 'chg-00000000000000dd', path: '/d' }],
    dismissUnreadable: vi.fn(async () => false),
  };
  const showInFolder = vi.fn();
  const make = (over: Partial<FolderChangeHandlerDeps> = {}) => folderChangeHandlers(() => null, { changes: async () => all as unknown as FolderChanges, botName: (id) => (id === BOT.id ? 'Desk' : null), hasCard: (v) => v.botId === BOT.id, showInFolder, ...over });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(guard, 'isMainWindowSender').mockImplementation((e) => e === window);
  });

  it('answer the main window alone', async () => {
    const h = make();
    for (const run of Object.values(h)) expect(await (run as (e: unknown, r: unknown) => Promise<unknown>)({ sender: 'pane' }, { id: ID, hash: 'h', step: 0 })).toMatchObject({ ok: false });
    expect([all.approve, all.putBack, all.dismissUnreadable, showInFolder].map((f) => f.mock.calls.length)).toEqual([0, 0, 0, 0]);
  });

  it('take a change by its id and what was shown by its hash, and a file by its step, never by a path', async () => {
    const h = make();
    await h.approve(window, { id: ID, hash: 'h' });
    await h.approve(window, { id: ID });
    expect(all.approve.mock.calls).toEqual([[ID, 'h'], [ID, '']]);
    expect(await h.show(window, { id: ID, step: 0, path: '/etc/passwd' })).toEqual({ ok: true });
    expect(showInFolder.mock.calls).toEqual([['/h/Documents/b.pdf']]);
    // Not made yet; not a step; not a change.
    for (const req of [{ id: ID, step: 1 }, { id: ID, step: 9 }, { id: 'x', step: 0 }, undefined]) expect(await h.show(window, req)).toMatchObject({ ok: false });
    expect(await h.get(window, { id: 'x' })).toMatchObject({ ok: false, gone: true });
  });

  it('show a file for the Trash where it is, and nothing once it is gone', async () => {
    const to = '/h/Downloads/a.pdf';
    const at = (done: boolean) => make({ changes: async () => ({ get: () => change({ steps: [{ ...change().steps[0], op: 'trash', to, done }] }) }) as unknown as FolderChanges }).show(window, { id: ID, step: 0 });
    expect(await at(false)).toEqual({ ok: true });
    expect(await at(true)).toMatchObject({ ok: false });
    expect(showInFolder.mock.calls).toEqual([[to]]);
  });

  it('list what has no other place: stopped, taken back in part, done by a removed bot, not readable', async () => {
    const r = await make().open(window);
    expect(r).toMatchObject({ ok: true, unreadable: [{ path: '/d' }] });
    expect(r.ok && r.changes.map((c) => [c.state, c.message, c.bot])).toEqual([['stopped', undefined, 'Desk'], ['applied', 'x', 'Desk'], ['applied', undefined, null]]);
    // Its card was let go, by an older wmux say.
    const r2 = await make({ hasCard: () => false }).open(window);
    expect(r2.ok && r2.changes).toHaveLength(4);
    expect(await make({ changes: async () => { throw new Error('disk'); } }).approve(window, { id: ID, hash: 'h' })).toMatchObject({ ok: false });
    expect(await make({ changes: async () => { throw new Error('disk'); } }).get(window, { id: ID })).not.toHaveProperty('gone');
  });
});
