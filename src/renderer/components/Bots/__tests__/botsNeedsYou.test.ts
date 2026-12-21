// The Needs you home: one section per bot its row counts, the same number
// as the rail badge, newest waiting thing first.
import { describe, expect, it } from 'vitest';
import type { RoomCard, ThreadId } from '../../../../shared/room';
import { botsNeedsYou, type BotConversation, type BotWorker, type Conversation } from '../botsModel';
import { needsYouHome, needsYouSummary } from '../botsNeedsYou';

const card = (id: string, at: number): RoomCard => ({ version: 1, id, seq: 1, workspaceId: 'w1', threadId: 'dm:bot-0000000a' as ThreadId, kind: 'question', state: 'open', at, actor: { kind: 'bot', workspaceId: 'w1', botId: 'bot-0000000a' }, title: id });
const worker = (workspaceId: string, cls: BotWorker['cls']): BotWorker => ({ workspaceId, botId: 'b', name: `task ${workspaceId}`, cls, waiting: true });

function bot(id: string, p: Partial<BotConversation>): BotConversation {
  return {
    kind: 'bot', id: `bot:${id}`, workspaceId: 'w1', row: { bot: { id, name: id } } as BotConversation['row'],
    last: null, lastAt: 0, needsYou: 0, openQuestions: 0, openApprovals: 0, workers: [], tree: [], lone: false, ...p,
  };
}

const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key}(${Object.values(vars).join('|')})` : key);

describe('needsYouHome', () => {
  it('its total is the rail badge: every counted bot has a section, waiting workers (errors too) included', () => {
    const a = bot('a', { needsYou: 2, waiting: [{ card: card('q1', 100), conversationId: 'bot:a' }], waitingWorkers: [worker('t1', 'error')] });
    // Counted on its row, but its card is not read here: still a section.
    const b = bot('b', { needsYou: 1 });
    const c = bot('c', { needsYou: 0 });
    const gone = bot('d', { needsYou: 3, removed: true });
    const list: Conversation[] = [b, a, c, gone];
    const home = needsYouHome(list);
    expect(home.bots.map((x) => [x.conversation.id, x.count, x.waiting.length, x.workers.length])).toEqual([['bot:a', 2, 1, 1], ['bot:b', 1, 0, 0]]);
    expect(home.total).toBe(botsNeedsYou([b, a, c]));
  });

  it('says how many wait and from whom, three names then "N more"', () => {
    const many = ['a', 'b', 'c', 'd'].map((id) => bot(id, { needsYou: 1 }));
    expect(needsYouSummary(needsYouHome(many), (c) => c.row.bot.name, t)).toBe('botsPage.needsYou.summary(4|botsPage.needsYou.fromMore(a, b, c|1))');
    expect(needsYouSummary(needsYouHome([]), (c) => c.row.bot.name, t)).toBe('botsPage.needsYou.none');
  });
});
