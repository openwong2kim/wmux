// What a bot did, from wmux's records: each source's rows, what counts as
// gone out, and that "Nothing went out" never stands beside something wmux
// cannot know.
import { describe, expect, it } from 'vitest';
import { BOT_ACTIVITY_MAX, wentOut, type BotActivityList } from '../../../shared/botActivity';
import type { Fact } from '../../../shared/facts';
import type { LedgerEntry } from '../../../shared/ledger';
import { dmThreadId, type RoomCard } from '../../../shared/room';
import { APPROVAL_LIMITS, type ApprovalView } from '../approvals';
import { activityFact, activityText, listBotActivity, type BotActivitySources } from '../botActivity';

const BOT = 'bot-0000000a';
const NOW = new Date(2026, 11, 25, 12).getTime();
const DAY = 24 * 3600_000;
const AFTER = NOW - 30 * DAY;
type Ok = Extract<BotActivityList, { ok: true }>;

let seq = 0;
const fact = (kind: Fact['kind'], at: number, ref: Fact['ref'], payload: Record<string, unknown>, more: Partial<Fact> = {}): Fact =>
  ({ id: `f-${seq += 1}`, seq, kind, at, dedupeKey: `${kind}:${seq}`, ref, payload, ...more });
const task = (taskId: string, reach?: string[], at = NOW - DAY, payload: Record<string, unknown> = {}): Fact =>
  fact('task.done', at, { taskId, botId: BOT }, { title: `Task ${taskId}`, ...(reach ? { reach } : {}), ...payload });
const row = (id: string, dispatch: Record<string, unknown>, more: Partial<LedgerEntry> = {}): LedgerEntry =>
  ({ id, title: `Row ${id}`, status: 'working', updatedAt: NOW - 1000, dispatch: { origin: { kind: 'bot', botId: BOT }, ...dispatch }, ...more }) as LedgerEntry;
const approval = (more: Partial<ApprovalView>): ApprovalView =>
  ({ requestId: `apr-${seq += 1}`, action: 'comment', repoKey: 'github.com/o/r', botId: BOT, state: 'executed', prNumber: 12, act: { kind: 'comment', target: 'pr', number: 12, targetNodeId: 'n', title: 't', body: 'the whole text' }, updatedAt: NOW - DAY, createdAt: NOW - DAY, ...more }) as ApprovalView;
const card = (more: Partial<RoomCard>): RoomCard =>
  ({ id: `c-${seq += 1}`, threadId: dmThreadId(BOT), kind: 'status', actor: { kind: 'bot', botId: BOT }, title: 'x', at: NOW - DAY, ...more }) as RoomCard;

function sources(over: Partial<BotActivitySources> & { room?: RoomCard[]; whole?: boolean } = {}): BotActivitySources {
  const { room = [], whole = true, ...rest } = over;
  return {
    now: NOW, bot: { id: BOT, engine: { kind: 'claude-sdk' } }, facts: { facts: [], since: AFTER }, tasks: [], prs: new Map(), approvals: [],
    keys: { uses: [] }, commands: { at: [] }, made: [], sizeOf: async () => 5, guests: { list: [], kept: 16 },
    cards: (_ws, match) => ({ cards: room.filter(match), whole }), workspaceId: 'ws-1', handPrefix: 'hand:', ...rest,
  };
}
const list = async (over?: Parameters<typeof sources>[0]): Promise<Ok> => (await listBotActivity(sources(over))) as Ok;

describe('Nothing went out', () => {
  it('stands when every record is whole and nothing could have been sent', async () => {
    const r = await list({ facts: { facts: [task('a', ['research'])], since: AFTER } });
    expect(r.rows).toMatchObject([{ kind: 'task', title: 'Task a', ended: 'done' }]);
    expect(r.notes).toEqual({});
    expect(wentOut(r)).toBe('nothing');
  });

  const cases: Array<[string, Parameters<typeof sources>[0], object]> = [
    ['a finished task on websites', { facts: { facts: [task('a', ['web'])], since: AFTER } }, { tasks: ['web'] }],
    ['a task at work now with a connection', { tasks: [row('a', { preset: 'research', connectors: ['Notion'] })] }, { tasks: ['connections'] }],
    ['a code task without a known pull request', { facts: { facts: [task('a', ['code'])], since: AFTER } }, { tasks: ['code'] }],
    ['a task of before its reach was kept', { facts: { facts: [task('a')], since: AFTER } }, { unknownBefore: NOW - DAY }],
    ['a bot that searches the web itself', { bot: { id: BOT, engine: { kind: 'claude-sdk' }, web: true } }, { search: true }],
    ['a bot that did, and may no longer', { lastWeb: NOW - DAY }, { search: true }],
    ['a bot on an engine with its own tools', { bot: { id: BOT, engine: { kind: 'acp', command: 'hermes', args: [], preset: 'hermes' } } }, { ownTools: true }],
    ['panes the owner handed it', { room: [card({ kind: 'fact', actor: { kind: 'system' }, clientPostId: 'hand:1' })] }, { panes: true }],
    ['facts that do not go back 30 days', { facts: { facts: [], since: NOW - DAY } }, { cut: [{ what: 'tasks', since: NOW - DAY }] }],
    ['no fact log', { facts: null }, { cut: [{ what: 'tasks' }] }],
    ['approvals that could not be read', { approvals: null }, { cut: [{ what: 'acts' }] }],
    ['a daemon that does not name the guests', { guests: null }, { cut: [{ what: 'guests' }] }],
    ['a room that could not be read', { whole: false }, { cut: [{ what: 'messages' }] }],
  ];
  it.each(cases)('does not stand beside %s', async (_name, over, notes) => {
    const r = await list(over);
    expect(r.notes).toEqual(notes);
    expect(r.rows.some((x) => x.out)).toBe(false);
    expect(wentOut(r)).toBe('not_by_wmux');
  });

  it('does not stand when more approvals were made than main keeps', async () => {
    const others = Array.from({ length: APPROVAL_LIMITS.REQUESTS_MAX }, (_, i) => approval({ botId: 'bot-0000000b', updatedAt: NOW - i }));
    const r = await list({ approvals: others });
    expect(r.rows).toEqual([]);
    expect(r.notes.cut).toEqual([{ what: 'acts', since: NOW - APPROVAL_LIMITS.REQUESTS_MAX + 1 }]);
    expect(wentOut(r)).toBe('not_by_wmux');
  });

  it('stands when only keys, commands or files are not known: none of them sends', async () => {
    const r = await list({ keys: { uses: [], unread: true }, commands: { at: [], since: NOW - DAY }, made: null });
    expect(r.notes.cut).toEqual([{ what: 'keys' }, { what: 'commands', since: NOW - DAY }, { what: 'files' }]);
    expect(wentOut(r)).toBe('nothing');
  });

  it('a record that goes back further than the list is whole', async () => {
    expect((await list({ commands: { at: [], since: AFTER - DAY }, keys: { uses: [], since: AFTER - 1 } })).notes).toEqual({});
  });
});

describe('what went out', () => {
  it('a task whose pull request wmux saw is a row with it, and no longer unknown', async () => {
    const r = await list({
      facts: { facts: [task('a', ['code'])], since: AFTER }, prs: new Map([['a', { number: 7 }]]),
      tasks: [row('a', { repoKey: 'github.com/o/r' }, { status: 'completed' })],
    });
    expect(r.rows).toMatchObject([{ kind: 'task', out: true, pr: 7, url: 'https://github.com/o/r/pull/7' }]);
    expect(r.notes).toEqual({});
    expect(wentOut(r)).toBe('some');
  });

  it('its website stays unknown though its pull request is known', async () => {
    const r = await list({ facts: { facts: [task('a', ['web', 'code'])], since: AFTER }, prs: new Map([['a', { number: 7 }]]) });
    expect(r.notes.tasks).toEqual(['web']);
  });

  it('acts that were carried out, or may have been; not those that were not', async () => {
    const r = await list({ approvals: [
      approval({ result: { url: 'https://github.com/o/r/pull/12#c1' } }),
      approval({ action: 'merge', act: undefined, prNumber: 13 }),
      approval({ state: 'approved', actStatus: 'uncertain', prNumber: 14 }),
      approval({ state: 'refused', refusal: 'release-tag', result: { url: 'https://github.com/o/r/releases/1' }, action: 'release', prNumber: undefined, act: { kind: 'release', tagName: 'v1' } as ApprovalView['act'] }),
      approval({ state: 'approved', actStatus: 'pending' }),
      approval({ state: 'refused', refusal: 'head-moved' }),
      approval({ state: 'denied' }),
      approval({ act: undefined }),
      approval({ action: 'skill', act: undefined }),
      approval({ botId: 'bot-0000000b' }),
      approval({ updatedAt: AFTER - 1 }),
    ] });
    expect(r.rows.map((x) => (x.kind === 'act' ? [x.act, x.number ?? x.tag, x.url, x.unconfirmed ?? false] : x.kind))).toEqual([
      ['comment', 12, 'https://github.com/o/r/pull/12#c1', false],
      ['merge', 13, 'https://github.com/o/r/pull/13', false],
      ['comment', 14, undefined, true],
      ['release', 'v1', 'https://github.com/o/r/releases/1', true],
    ]);
    expect(r.rows.every((x) => x.out)).toBe(true);
    expect(JSON.stringify(r)).not.toContain('the whole text');
  });

  it('a merge by the merge lane in the bot\'s repository', async () => {
    const lane = (repoKey: string, approvedBy = 'lane') => fact('merge.done', NOW - DAY, { pr: 5, headSha: 'a' }, { approvedBy }, { repoKey });
    const match = activityFact(BOT, 'github.com/o/r');
    const seen = [lane('o/r'), lane('o/other'), lane('o/r', 'owner')].filter(match);
    expect(seen).toHaveLength(1);
    expect([lane('o/r')].filter(activityFact(BOT, null))).toEqual([]);
    expect((await list({ facts: { facts: seen, since: AFTER } })).rows).toMatchObject([{ kind: 'act', act: 'merge', by: 'lane', number: 5, out: true }]);
  });

  it('what it said where a guest read along, only while the guest was there', async () => {
    const threadId = 'grp:g1' as RoomCard['threadId'];
    const guest = (more: object) => ({ v: 1 as const, guestId: 'g', name: 'Ada', scope: { workspaceId: 'ws-1', threadId }, createdAt: new Date(NOW - 40 * DAY).toISOString(), ...more });
    const room = [card({ threadId, at: NOW - 3 * DAY })];
    const during = await list({ room, guests: { list: [guest({ revokedAt: new Date(NOW - 2 * DAY).toISOString() })], kept: 16 } });
    expect(during.rows).toMatchObject([{ kind: 'guest', name: 'Ada', out: true, at: NOW - 3 * DAY }]);
    const gone = await list({ room, guests: { list: [guest({ revokedAt: new Date(NOW - 4 * DAY).toISOString() })], kept: 16 } });
    expect(gone.rows).toEqual([]);
    // As many removed ones as are kept: older ones may be missing.
    const full = await list({ guests: { list: [guest({ revokedAt: new Date(NOW - 4 * DAY).toISOString() })], kept: 1 } });
    expect(full.notes.cut).toEqual([{ what: 'guests', since: NOW - 4 * DAY }]);
  });
});

describe('the other rows', () => {
  it('a task shows once, as it last ended, and one the owner stopped says so', async () => {
    const failed = (id: string, payload: object) => fact('task.failed', NOW - 1000, { taskId: id, botId: BOT }, { title: id, reach: ['research'], ...payload });
    const r = await list({ facts: { facts: [task('a', ['research']), failed('a', {}), failed('b', { summary: 'stopped by owner' })], since: AFTER } });
    expect(r.rows.map((x) => (x.kind === 'task' ? [x.taskId, x.ended] : x.kind))).toEqual([['a', 'failed'], ['b', 'stopped']]);
  });

  it('routines, keys by task, a day\'s commands, and files with those that are gone', async () => {
    const r = await list({
      facts: { facts: [fact('schedule.fired', NOW - 5000, { botId: BOT, scheduleId: 'routine:r1@1' }, { routineId: 'r1', title: 'Morning report' }), task('t', ['research'], NOW - 9000)], since: AFTER },
      keys: { uses: [{ at: NOW - 4000, taskId: 't', items: [], signIns: ['Gmail'] }, { at: NOW - 4100, taskId: 't', title: 'words', items: ['API'], signIns: [] }] },
      commands: { at: [NOW - 1000, NOW - 2000, NOW - 3 * DAY] },
      made: [{ path: 'a.md', hash: null, outside: false, at: NOW - 3000, made: true }, { path: 'b.md', hash: null, outside: false, at: NOW - 3001, made: true }],
      sizeOf: async (p) => (p === 'a.md' ? 5 : null),
    });
    expect(r.rows.map(({ id: _id, at: _at, ...x }) => x)).toEqual([
      { kind: 'commands' },
      { kind: 'file', path: 'a.md', file: { mediaType: 'text/markdown', bytes: 5 } },
      { kind: 'file', path: 'b.md' },
      { kind: 'keys', keys: ['API'], signIns: ['Gmail'], title: 'Task t' },
      { kind: 'routine', routineId: 'r1', title: 'Morning report' },
      { kind: 'task', taskId: 't', title: 'Task t', ended: 'done' },
      { kind: 'commands' },
    ]);
    expect(wentOut(r)).toBe('nothing');
  });

  it('hands on no fact whole: what a worker reported and its reach stay in main', async () => {
    const r = await list({ facts: { facts: [task('a', ['web'], NOW - DAY, { summary: 'what it read', taskWorkspaceId: 'ws-9' })], since: AFTER } });
    expect(Object.keys(r.rows[0]).sort()).toEqual(['at', 'ended', 'id', 'kind', 'taskId', 'title']);
  });

  it('masks a key in a title, also one broken over two lines, and flattens it', () => {
    const key = `ghp_${'a1B2'.repeat(9)}`;
    expect(activityText(`Use ${key}\n  now`)).toBe('Use [redacted] now');
    expect(activityText('x'.repeat(300)).length).toBe(200);
    expect(activityText(7)).toBe('');
  });

  it('leaves older rows out past the limit, never one that went out', async () => {
    const facts = Array.from({ length: BOT_ACTIVITY_MAX + 5 }, (_, i) => fact('schedule.fired', NOW - i, { botId: BOT }, { routineId: 'r', title: 'R' }));
    const r = await list({ facts: { facts, since: AFTER }, approvals: [approval({ updatedAt: NOW - 20 * DAY })] });
    expect(r.more).toBe(true);
    expect(r.rows).toHaveLength(BOT_ACTIVITY_MAX);
    expect(r.rows.at(-1)).toMatchObject({ kind: 'act', out: true });
  });
});
