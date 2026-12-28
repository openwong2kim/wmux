// The Needs you home lists exactly what the badges count: its total is the
// rail badge's number and each bot's section holds as many things as its
// row says.
import { describe, expect, it } from 'vitest';
import { DEFAULT_BOT_BUDGETS, type BotProfile } from '../../../../shared/bot';
import type { BotTaskView } from '../../../../shared/botTask';
import type { RoomCard, ThreadId } from '../../../../shared/room';
import type { WorkflowView } from '../../../../shared/botWorkflow';
import { buildBots, stoppedByError, type BotsInput } from '../botsModel';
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

const parkedRow = (parked: BotProfile['parked'], over: Partial<BotProfile> = {}) => {
  const r = row(LEAD, 'Lead');
  return { ...r, bot: { ...r.bot, ...over, ...(parked ? { parked } : {}) } };
};
const flow = (id: string, over: Partial<WorkflowView> = {}): WorkflowView => ({
  id, clientWorkflowId: id, botId: LEAD, workspaceId: 'w1', repoKey: 'r', threadId: `dm:${LEAD}` as ThreadId, tainted: false, title: id,
  steps: [{ title: 's', prompt: 'p', state: 'blocked', dispatchKey: 'k', taskId: `task-${id}`, error: 'x' }],
  state: 'blocked', revision: 1, createdAt: 1, updatedAt: 1, blockedReason: 'x', lastVerifiedResult: null, ...over,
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
  ['a bot an error stopped', { bots: [parkedRow({ reason: 'error', at: 5 })] }, 1],
  ['a bot at its usage limit comes back by itself', { bots: [parkedRow({ reason: 'error', at: 5, until: 99 })] }, 0],
  ['a bot out of turns comes back by itself', { bots: [parkedRow({ reason: 'budget', at: 5 })] }, 0],
  ['a bot the owner paused, its blocked workflow with it', { bots: [parkedRow({ reason: 'human', at: 5 })], workflows: [flow('a')] }, 0],
  ['a bot turned off after an error', { bots: [parkedRow({ reason: 'error', at: 5 }, { enabled: false })], workflows: [flow('a')] }, 0],
  ['a blocked workflow', { workflows: [flow('a')] }, 1],
  ['a stopped bot and its blocked workflow: two things', { bots: [parkedRow({ reason: 'error', at: 5 })], workflows: [flow('a')] }, 2],
  ['a workflow running, done, cancelled by the owner, or superseded by a newer one there', { workflows: [
    flow('a'), flow('b', { state: 'active', createdAt: 2 }), flow('c', { state: 'completed', threadId: 'general' }), flow('d', { stoppedByOwner: true, threadId: 'task:x' as ThreadId }),
  ] }, 0],
  ['a blocked workflow whose resumed worker waits: the worker, once', { bots: [row(LEAD, 'Lead', [task('task-a')])], workflows: [flow('a')] }, 1],
  ['a blocked workflow of a group the bot is not in', { workflows: [flow('a', { threadId: 'group:grp-000000c9' as ThreadId })] }, 0],
  ['a blocked workflow whose task the bot already asks about: one thing', { workflows: [flow('a')], cards: new Map([['w1', [card(LEAD, { kind: 'question', refs: { taskId: 'task-a' } })]]]) }, 1],
];

describe('needsYouHome', () => {
  for (const [name, over, total] of CASES) {
    it(`holds what the badges count: ${name}`, () => {
      const model = build(over);
      const home = needsYouHome(model.conversations);
      expect(model.needsYou).toBe(total);
      expect(home.total).toBe(total);
      for (const b of home.bots) expect([b.conversation.id, b.waiting.length + b.workers.length + (b.stopped ? 1 : 0) + b.workflows.length]).toEqual([b.conversation.id, b.count]);
    });
  }

  it('puts the bot that stopped last first', () => {
    const model = build({ bots: [parkedRow({ reason: 'error', at: 1e6 }), row(DEV, 'Dev')], cards: new Map([['w1', [card(DEV, {})]]]) });
    expect(needsYouHome(model.conversations).bots.map((b) => b.conversation.row.bot.id)).toEqual([LEAD, DEV]);
  });

  it('a stopped bot\'s row leads to its own chat, where its line is, and a group\'s blocked workflow to that group', () => {
    const group = { id: 'grp-000000c1', workspaceId: 'w1', name: 'G', memberIds: [LEAD, DEV], threadId: 'group:grp-000000c1' as ThreadId, createdAt: 1, updatedAt: 1 };
    const lead = (over: Partial<BotsInput>) => build({ groups: [group], workflows: [flow('a', { threadId: group.threadId })], ...over })
      .conversations.find((c) => c.id === `bot:${LEAD}`) as { needsAt?: { conversationId: string } };
    // A group's workflow leads there.
    expect(lead({}).needsAt?.conversationId).toBe('group:grp-000000c1');
    expect(lead({ bots: [parkedRow({ reason: 'error', at: 5 })] }).needsAt).toBeUndefined();
  });

  it('only an error park with no time is stopped for the owner', () => {
    expect(stoppedByError({ enabled: true, parked: { reason: 'error', at: 1 } })).toBe(true);
    expect(stoppedByError({ enabled: true })).toBe(false);
  });

  it('is empty while the bots are paused', () => {
    const model = build({ bots: [{ ...row(LEAD, 'Lead', [task('a')]), bot: parkedRow({ reason: 'error', at: 5 }).bot }], workflows: [flow('a')], cards: new Map([['w1', [card(LEAD, {})]]]), readOnly: true });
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
