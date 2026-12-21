// The Needs you home lists exactly what the badges count: its total is the
// rail badge's number and each bot's section holds as many things as its
// row says.
import { describe, expect, it } from 'vitest';
import { DEFAULT_BOT_BUDGETS, type BotProfile } from '../../../../shared/bot';
import type { BotTaskView } from '../../../../shared/botTask';
import type { RoomCard, ThreadId } from '../../../../shared/room';
import { buildBots, type BotsInput } from '../botsModel';
import { needsYouHome, needsYouSummary } from '../botsNeedsYou';

const LEAD = 'bot-0000000a';
const DEV = 'bot-0000000b';
const row = (id: string, name: string, tasks: BotTaskView[] = []) => ({
  bot: { version: 1, id, workspaceId: 'w1', role: 'lead', name, engine: { kind: 'claude-sdk' }, triggers: [], budget: DEFAULT_BOT_BUDGETS.lead, enabled: true, createdAt: 1, updatedAt: 1 } as BotProfile,
  status: null,
  tasks,
});
const task = (taskId: string, over: Partial<BotTaskView> = {}): BotTaskView => ({
  taskId, botId: LEAD, workspaceId: 'w1', title: taskId, status: 'input_required', stage: 'needs_input', taskWorkspaceId: `ws-${taskId}`, updatedAt: 1, ...over,
} as BotTaskView);
let seq = 0;
const card = (botId: string, p: Partial<RoomCard>): RoomCard => {
  seq += 1;
  return { version: 1, id: `c${seq}`, seq, workspaceId: 'w1', threadId: `dm:${botId}` as ThreadId, kind: 'proposal', state: 'open', at: seq, title: 't', actor: { kind: 'bot', workspaceId: 'w1', botId }, ...p };
};
const build = (over: Partial<BotsInput>) => buildBots({
  bots: [row(LEAD, 'Lead'), row(DEV, 'Dev')], cards: new Map(), threads: {}, botTaskOf: {}, workerClass: {}, workspaceName: (id) => id, ...over,
});

const CASES: Array<[string, Partial<BotsInput>, number]> = [
  ['only a waiting worker', { bots: [row(LEAD, 'Lead', [task('a')])] }, 1],
  ['a worker in error', { botTaskOf: { t9: LEAD }, workerClass: { t9: 'error' } }, 1],
  ['a question and the worker it asks about: one thing', { bots: [row(LEAD, 'Lead', [task('a')])], cards: new Map([['w1', [card(LEAD, { kind: 'question', refs: { taskId: 'a' } })]]]) }, 1],
  ['a proposal naming a task, and that task\'s waiting worker: two things', { bots: [row(LEAD, 'Lead', [task('a')])], cards: new Map([['w1', [card(LEAD, { refs: { taskId: 'a' } })]]]) }, 2],
  // The worker moved to a pane of its own; the task's first workspace still
  // reads Needs you in the tree, and is no worker the badge counts.
  ['a task\'s leftover workspace is not a waiting worker', { bots: [row(LEAD, 'Lead', [task('a', { workerWorkspaceId: 'ws-new' })])], botTaskOf: { 'ws-a': LEAD }, workerClass: { 'ws-a': 'needsYou' } }, 1],
  ['an access request, a plan and another bot\'s approval', { cards: new Map([['w1', [
    card(LEAD, { kind: 'access_request', actor: { kind: 'system' } }), card(LEAD, { kind: 'plan' }), card(LEAD, { kind: 'plan' }), card(DEV, { kind: 'approval' }),
  ]]]) }, 3],
];

describe('needsYouHome', () => {
  for (const [name, over, total] of CASES) {
    it(`holds what the badges count: ${name}`, () => {
      const model = build(over);
      const home = needsYouHome(model.conversations);
      expect(model.needsYou).toBe(total);
      expect(home.total).toBe(total);
      for (const b of home.bots) expect([b.conversation.id, b.waiting.length + b.workers.length]).toEqual([b.conversation.id, b.count]);
    });
  }

  it('is empty while the bots are paused', () => {
    const model = build({ bots: [row(LEAD, 'Lead', [task('a')])], cards: new Map([['w1', [card(LEAD, {})]]]), readOnly: true });
    expect(needsYouHome(model.conversations)).toEqual({ bots: [], total: 0 });
    expect(model.needsYou).toBe(0);
  });

  it('names up to three bots, then how many more', () => {
    const ids = ['1', '2', '3', '4'].map((n) => `bot-0000000${n}`);
    const model = build({ bots: ids.map((id) => row(id, id)), cards: new Map([['w1', ids.map((id) => card(id, {}))]]) });
    const t = (key: string, vars?: Record<string, string | number>) => `${key} ${JSON.stringify(vars ?? {})}`;
    const line = needsYouSummary(needsYouHome(model.conversations), (c) => c.row.bot.name, t);
    expect(line).toContain('bot-00000004, bot-00000003, bot-00000002');
    expect(line).toContain('\\"count\\":1');
  });
});
