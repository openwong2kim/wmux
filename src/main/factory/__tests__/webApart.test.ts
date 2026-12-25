import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BotProfile } from '../../../shared/bot';
import type { Fact } from '../../../shared/facts';
import type { LedgerEntry } from '../../../shared/ledger';
import { phoneRoomCard } from '../../../shared/phoneRooms';
import type { WakeItem } from '../../../shared/wake';
import { __resetConversationMarksForTesting, cardMarkNews, conversationMarks, conversationTainted, setConversationMarkSaver, setSignedInStaysOut, startConversation } from '../conversationMarks';
import { RoomWriter, type RoomPostInput } from '../roomWriter';
import { markHermesWebUse, noteWebApart, postApartResults } from '../webApart';

const BOT = 'bot-0a1b2c3d';
const profile = { id: BOT, name: 'Hermes', workspaceId: 'ws1', role: 'lead' } as BotProfile;
const item = { id: 'w-1', reason: { kind: 'facts', factIds: [], trigger: { kind: 'task.done' } } } as unknown as WakeItem;

afterEach(() => {
  setConversationMarkSaver(null);
  __resetConversationMarksForTesting();
  vi.restoreAllMocks();
});

describe('markHermesWebUse', () => {
  it('marks at once, in memory, and says whether that was saved; no other tool and no other bot', async () => {
    startConversation(BOT, { tainted: false, signedIn: false }, { fresh: true });
    expect(markHermesWebUse(BOT, 'todo_list', () => true)).toBeUndefined();
    expect(markHermesWebUse(BOT, 'web_search', () => false)).toBeUndefined();
    expect(conversationTainted(BOT)).toBe(false);
    let saved = 0;
    setConversationMarkSaver(async () => { saved += 1; });
    const first = markHermesWebUse(BOT, 'web_extract', () => true);
    expect(conversationTainted(BOT)).toBe(true);
    expect(await first).toBe(true);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    setConversationMarkSaver(async () => { throw new Error('disk full'); });
    expect(await markHermesWebUse(BOT, 'web_search', () => true)).toBe(false);
    expect(saved).toBe(1);
    expect(conversationMarks(BOT)).toEqual({ tainted: true, signedIn: false });
  });
});

describe('postApartResults', () => {
  const rig = () => {
    const cards: RoomPostInput[] = [];
    const removed: string[] = [];
    const post = vi.fn((input: RoomPostInput) => {
      const duplicate = cards.some((c) => c.clientPostId === input.clientPostId);
      if (!duplicate) cards.push(input);
      return { ok: true as const, card: input as never, ...(duplicate ? { duplicate: true as const } : {}) };
    });
    const rows: Record<string, Partial<LedgerEntry>> = {
      mail: { id: 'mail', title: 'Read the mail', status: 'completed', summary: 'Two invoices are due.' },
      busy: { id: 'busy', title: 'Look it up', status: 'working' },
      none: { id: 'none', title: 'Nothing', status: 'failed' },
    };
    const ports = {
      writer: () => ({ post }),
      factTask: (id: string) => (id === 'pane.idle:p:1' ? 'busy' : null),
      task: (id: string) => (rows[id] as LedgerEntry | undefined) ?? null,
      fileStore: () => ({
        copyIn: (_ws: string, source: string) => (source.endsWith('bad') ? { ok: false, reason: 'outside', message: 'no' } : { ok: true, file: { id: `f-${source}`, name: 'x', size: 1, mediaType: 'text/plain' } }) as never,
        remove: (_ws: string, ids: readonly string[]) => { removed.push(...ids); },
      }),
      taskRoot: () => '/research',
    };
    return { cards, ports, removed, post };
  };

  it('puts the report and its files in the bot\'s 1:1 for the owner, with marks no bot reads past', () => {
    const { cards, ports, removed } = rig();
    const files = new Map([['mail', { files: ['/research/report.md', '/research/bad'] }]]);
    postApartResults(ports, profile, item, ['task.done:mail@2'], files);
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({ threadId: `dm:${BOT}`, actor: { kind: 'system' }, body: 'Two invoices are due.\n\n/research/bad', notice: { code: 'task.apart', args: { title: 'Read the mail' } } });
    expect(cards[1]).toMatchObject({ threadId: `dm:${BOT}`, actor: { kind: 'bot', botId: BOT }, title: 'Read the mail', files: [{ id: 'f-/research/report.md' }] });
    // The bot itself reads neither, now or on another engine; nor does another bot unmarked.
    startConversation(BOT, { tainted: false, signedIn: false }, { fresh: true });
    for (const c of cards) {
      expect(cardMarkNews(BOT, c.marks ?? undefined)).toBe('signedIn');
      setSignedInStaysOut((id) => id === BOT);
      expect(cardMarkNews(BOT, c.marks ?? undefined)).toBe('signedIn');
      setSignedInStaysOut(null);
      expect(cardMarkNews('bot-ffffffff', c.marks ?? undefined)).toBe('signedIn');
    }
    // Told again (reported, then completed): the same cards, and no copy left over.
    postApartResults(ports, profile, { ...item, id: 'w-2' }, ['task.done:mail@3'], files);
    expect(cards).toHaveLength(2);
    expect(removed).toEqual(['f-/research/report.md']);
  });

  it('the owner reads the report on the computer and on the phone, from the room itself', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-apart-'));
    try {
      const { ports } = rig();
      const writer = new RoomWriter({ dir, log: () => undefined });
      const summary = `Two invoices are due.\n${'x'.repeat(1900)}`;
      postApartResults({ ...ports, writer: () => writer, task: () => ({ id: 'mail', title: 'Read the mail', status: 'completed', summary }) as LedgerEntry, fileStore: () => null }, profile, item, ['task.done:mail@2'], new Map());
      const [card] = writer.read('ws1', { threadId: `dm:${BOT}`, owner: true }).cards;
      expect(card).toMatchObject({ body: summary, marks: { signedIn: true } });
      const phone = phoneRoomCard(card, () => null);
      expect(phone).toMatchObject({ body: summary, notice: { code: 'task.apart', args: { title: 'Read the mail' } } });
      expect(phone).not.toHaveProperty('marks');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a worker that waits for an answer is said to wait, with its question', () => {
    const { cards, ports } = rig();
    postApartResults({ ...ports, task: () => ({ id: 'q', title: 'Pay it', status: 'input_required', summary: 'Which invoice?' }) as LedgerEntry }, profile, item, ['task.input_required:q@2'], new Map());
    expect(cards).toEqual([expect.objectContaining({ body: 'Which invoice?', notice: { code: 'task.apartWaiting', args: { title: 'Pay it' } } })]);
  });

  it('more files than one card carries go on the next', () => {
    const { cards, ports } = rig();
    postApartResults(ports, profile, item, ['task.gated:mail@2'], new Map([['mail', { files: Array.from({ length: 10 }, (_, i) => `/research/${i}`) }]]));
    expect(cards.map((c) => c.files?.length ?? 0)).toEqual([0, 8, 2]);
  });

  it('says so when there is no report or no task to name, and fails when a card is not written', () => {
    const { cards, ports } = rig();
    postApartResults(ports, profile, item, ['task.failed:none@1', 'gone', 'pane.idle:p:1'], new Map());
    expect(cards.map((c) => c.notice?.code)).toEqual(['task.apartEmpty', 'task.apartUnknown', 'task.apartWaiting']);
    expect(() => postApartResults({ ...ports, writer: () => null }, profile, item, ['gone'], new Map())).toThrow();
  });

  it('the note of a refused wake is one for each, but for a routine one for each conversation, with what its facts told', () => {
    const { cards, post } = rig();
    const human = (id: string) => ({ id, threadId: 'general', reason: { kind: 'human', text: 'x', source: 'desktop' } }) as unknown as WakeItem;
    const answer = { ...human('h'), reason: { kind: 'handoff', handoffId: 'h-1' } } as unknown as WakeItem;
    const routine = (id: string) => ({ ...human(id), reason: { kind: 'routine', routineId: 'r', dueAt: 1 } }) as unknown as WakeItem;
    for (const w of [human('a'), human('b'), answer, routine('r1'), routine('r2')]) noteWebApart({ post }, profile, w, 'c-1');
    expect(cards).toHaveLength(4);
    const facts = [{ kind: 'pr.opened', ref: { pr: 12 }, payload: { title: 'Fix it' } }, { kind: 'task.done', ref: { taskId: 't' }, payload: { title: 'Build', summary: 'All  green.' } }] as unknown as Fact[];
    noteWebApart({ post }, profile, item, 'c-1', facts);
    noteWebApart({ post }, profile, { ...item, id: 'w-9' }, 'c-1', facts.slice(1));
    expect(cards.slice(4).map((c) => c.body)).toEqual(['- pr.opened #12: Fix it\n- task.done: Build\n  All green.', '- task.done: Build\n  All green.']);
    expect(cards[0].notice).toEqual({ code: 'wake.apart', args: { bot: 'Hermes' } });
  });
});
