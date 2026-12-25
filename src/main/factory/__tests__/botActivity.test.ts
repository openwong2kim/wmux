// What a bot did, from wmux's records: each source's rows, what counts as
// gone out, and that "Nothing went out" never stands beside something wmux
// cannot know.
import { describe, expect, it } from 'vitest';
import { BOT_ACTIVITY_MAX, wentOut, type BotActivityList } from '../../../shared/botActivity';
import type { Fact } from '../../../shared/facts';
import type { LedgerEntry } from '../../../shared/ledger';
import { dmThreadId, type RoomCard } from '../../../shared/room';
import type { ApprovalView } from '../approvals';
import { activityFact, activityText, listBotActivity, type BotActivitySources } from '../botActivity';

const BOT = 'bot-0000000a';
const NOW = new Date(2026, 11, 25, 12).getTime();
const DAY = 24 * 3600_000;
const AFTER = NOW - 30 * DAY;
type Ok = Extract<BotActivityList, { ok: true }>;

const PLAIN: BotActivitySources['bot'] = { id: BOT, engine: { kind: 'claude-sdk' }, createdAt: 1 };
const WEB = { from: 1, searches: [], pages: [] };
const PR7 = new Map([['a', { number: 7, repo: 'github.com/o/r' }]]);

const had = (repo: string, from = 1, until = Infinity) => ({ repo, from, until });
const HAD = [had('github.com/o/r')];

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

function sources(over: Partial<BotActivitySources> & { room?: RoomCard[]; whole?: boolean; lostUpTo?: number } = {}): BotActivitySources {
  const { room = [], whole = true, lostUpTo = 0, ...rest } = over;
  return {
    now: NOW, bot: PLAIN, could: { from: 1, webUses: WEB }, repos: HAD, facts: { facts: [], since: AFTER }, tasks: { rows: [], whole: true, lostUpTo: 0 }, prs: new Map(), pushed: () => null, pushedAt: () => undefined, acts: { sent: [], lostUpTo: 0 }, merges: [],
    keys: { uses: [] }, commands: { at: [] }, made: [], sizeOf: async () => 5, guests: { list: [], kept: 16, since: 0 },
    cards: (_ws, match) => ({ cards: room.filter(match), whole, lostUpTo }), ...rest,
  };
}
const list = async (over?: Parameters<typeof sources>[0]): Promise<Ok> => (await listBotActivity(sources(over))) as Ok;

const GUEST = { v: 1 as const, guestId: 'g', name: 'Ada', scope: { workspaceId: 'ws-1', threadId: 'grp:g1' as RoomCard['threadId'] }, createdAt: new Date(NOW - 40 * DAY).toISOString() };

describe('Nothing went out', () => {
  it('stands when every record is whole and nothing could have been sent', async () => {
    const r = await list({ facts: { facts: [fact('schedule.fired', NOW - DAY, { botId: BOT }, { routineId: 'r', title: 'R' })], since: AFTER + 5 } });
    expect(r.rows).toHaveLength(1);
    expect(r.notes).toEqual({});
    expect(wentOut(r)).toBe('nothing');
  });

  it('stands for a new bot though the records begin only before it was made', async () => {
    const born = NOW - DAY;
    const since = born - 1000;
    const r = await list({ bot: { ...PLAIN, createdAt: born }, could: { from: born }, facts: { facts: [], since }, acts: { sent: [], lostUpTo: since }, guests: { list: [], kept: 16, since } });
    expect(wentOut(r)).toBe('nothing');
  });

  const cases: Array<[string, Parameters<typeof sources>[0], object]> = [
    ['a finished task on websites', { facts: { facts: [task('a', ['web'])], since: AFTER } }, { tasks: ['web'] }],
    ['a research task: its worker searches the web', { facts: { facts: [task('a', ['research'])], since: AFTER } }, { tasks: ['web'] }],
    ['a task at work now with a connection', { tasks: { rows: [row('a', { origin: { kind: 'bot', botId: BOT }, preset: 'research', connectors: ['Notion'] })], whole: true, lostUpTo: 0 } }, { tasks: ['connections'] }],
    ['a code task without a known pull request', { facts: { facts: [task('a', ['code'])], since: AFTER } }, { tasks: ['code'] }],
    ['a task of before its reach was kept', { facts: { facts: [task('a')], since: AFTER } }, { unknownBefore: NOW - DAY }],
    ['a bot whose searches are counted only since yesterday', { bot: { ...PLAIN, web: true }, could: { from: 1, webUses: { ...WEB, from: NOW - DAY } } }, { searchBefore: NOW - DAY }],
    ['one of before they were counted', { bot: { ...PLAIN, web: true }, could: { from: 1 } }, { searchBefore: NOW }],
    ['a bot that did, and may no longer', { could: { from: 1, web: NOW - 2 * DAY, webUses: { ...WEB, from: NOW - DAY } } }, { searchBefore: NOW - DAY }],
    ['a bot on an engine with its own tools', { bot: { ...PLAIN, engine: { kind: 'acp', command: 'hermes', args: [], preset: 'hermes' } } }, { ownTools: true }],
    ['a bot that left such an engine', { could: { from: 1, ownTools: NOW - DAY } }, { ownTools: true }],
    ['a bot whose doings are kept only since yesterday', { could: { from: NOW - DAY } }, { unknownBefore: NOW - DAY }],
    ['panes the owner handed it', { could: { from: 1, panes: NOW - DAY } }, { panes: true }],
    ['facts that do not go back 30 days', { facts: { facts: [], since: NOW - DAY } }, { cut: [{ what: 'tasks', since: NOW - DAY }] }],
    ['a ledger that could not be read', { tasks: { rows: [], whole: false, lostUpTo: 0 } }, { cut: [{ what: 'tasks' }] }],
    ['a ledger that lost a line yesterday', { tasks: { rows: [], whole: true, lostUpTo: NOW - DAY } }, { cut: [{ what: 'tasks', since: NOW - DAY }] }],
    ['a worker that ran again after its task was forgotten', { could: { from: 1, webUses: WEB, workers: [{ taskId: 'old', at: NOW - DAY }] } }, { tasks: [] }],
    ['a push record that could not be read', { facts: { facts: [task('a', ['code'])], since: AFTER }, pushed: () => 'unknown' }, { tasks: ['code'], cut: [{ what: 'pushes' }] }],
    ['no fact log', { facts: null }, { cut: [{ what: 'tasks' }] }],
    ['approvals that could not be read', { acts: null }, { cut: [{ what: 'acts' }] }],
    ['an act outbox that could not be read', { acts: { sent: [], lostUpTo: 0, unread: true } }, { cut: [{ what: 'acts' }] }],
    ['pushes and pull requests dropped for their number', { could: { from: 1, webUses: WEB, lostUpTo: NOW - DAY } }, { cut: [{ what: 'tasks', since: NOW - DAY }] }],
    ['a worker that ran again and pushed, of when is not known', { could: { from: 1, webUses: WEB, workers: [{ taskId: 'old', at: NOW - DAY }] }, pushed: () => 'c'.repeat(40) }, { tasks: [], cut: [{ what: 'pushes' }] }],
    ['a worker that ran again and had pushed long before', { could: { from: 1, webUses: WEB, workers: [{ taskId: 'old', at: NOW - DAY }] }, pushed: () => 'c'.repeat(40), pushedAt: () => AFTER - 1 }, { tasks: [] }],
    ['a merge outbox that is not up', { merges: null }, { cut: [{ what: 'acts' }] }],
    ['requests dropped for their number', { acts: { sent: [], lostUpTo: NOW - DAY } }, { cut: [{ what: 'acts', since: NOW - DAY }] }],
    ['a guest list that was damaged', { guests: { list: [], kept: 16, since: NOW - DAY } }, { cut: [{ what: 'guests', since: NOW - DAY }] }],
    ['a daemon that does not name the guests', { guests: null }, { cut: [{ what: 'guests' }] }],
    ['a guest\'s conversation that could not be read', { whole: false, guests: { list: [GUEST], kept: 16, since: 0 } }, { cut: [{ what: 'messages' }] }],
    ['one that dropped older messages', { lostUpTo: NOW - DAY, guests: { list: [GUEST], kept: 16, since: 0 } }, { cut: [{ what: 'messages', since: NOW - DAY }] }],
  ];
  it.each(cases)('does not stand beside %s', async (_name, over, notes) => {
    const r = await list(over);
    expect(r.notes).toEqual(notes);
    expect(r.rows.some((x) => x.out)).toBe(false);
    expect(wentOut(r)).toBe('not_by_wmux');
  });

  it('stands when only keys, commands or files are not known: none of them sends', async () => {
    const r = await list({ keys: { uses: [], unread: true }, commands: { at: [], since: NOW - DAY }, made: null });
    expect(r.notes.cut).toEqual([{ what: 'keys' }, { what: 'commands', since: NOW - DAY }, { what: 'files' }]);
    expect(wentOut(r)).toBe('nothing');
  });

  it('a gap of before these 30 days is forgotten, in every record that notes one', async () => {
    const old = AFTER - 1;
    const r = await list({ facts: { facts: [], since: old }, tasks: { rows: [], whole: true, lostUpTo: old }, could: { from: 1, webUses: WEB, lostUpTo: old }, acts: { sent: [], lostUpTo: old }, keys: { uses: [], since: old }, commands: { at: [], since: old }, guests: { list: [GUEST], kept: 16, since: old }, lostUpTo: old });
    expect(r.notes).toEqual({});
    expect(wentOut(r)).toBe('nothing');
  });

  it('a record that goes back further than the list is whole', async () => {
    expect((await list({ commands: { at: [], since: AFTER - DAY }, keys: { uses: [], since: AFTER - 1 } })).notes).toEqual({});
  });
});

describe('its own searches and opened pages', () => {
  it('are one row a day with their numbers, gone out, and no note stands once they cover the 30 days', async () => {
    const r = await list({ bot: { ...PLAIN, web: true }, could: { from: 1, web: NOW - 1000, webUses: { from: AFTER - DAY, searches: [AFTER - 1, NOW - 2 * DAY, NOW - 3000, NOW - 1000], pages: [NOW - 2000] } } });
    expect(r.rows).toEqual([
      { id: expect.any(String), at: NOW - 1000, out: true, kind: 'web', searches: 2, pages: 1 },
      { id: expect.any(String), at: NOW - 2 * DAY, out: true, kind: 'web', searches: 1, pages: 0 },
    ]);
    expect(r.notes).toEqual({});
    expect((await list({ bot: { ...PLAIN, web: true } })).notes).toEqual({});
  });
});

describe('what went out', () => {
  it('a task whose pull request wmux saw is a row with it, and no longer unknown', async () => {
    const r = await list({
      facts: { facts: [task('a', ['code'])], since: AFTER }, prs: PR7,
    });
    expect(r.rows).toMatchObject([{ kind: 'task', out: true, pr: 7, url: 'https://github.com/o/r/pull/7' }]);
    expect(r.notes).toEqual({});
    expect(wentOut(r)).toBe('some');
  });

  it('a branch main pushed is a row, with no pull request seen, also of a task long forgotten', async () => {
    const pushed = (id: string) => (id === 'none' ? null : 'c'.repeat(40));
    const r = await list({ facts: { facts: [task('a', ['code'])], since: AFTER }, could: { from: 1, webUses: WEB, workers: [{ taskId: 'a', at: NOW - 9 }, { taskId: 'old', at: NOW - 5 }, { taskId: 'older', at: AFTER - 1 }] }, pushed, pushedAt: (id) => (id === 'old' ? NOW - 6 : undefined) });
    expect(r.rows).toMatchObject([{ kind: 'act', act: 'push', at: NOW - 6, out: true }, { kind: 'task', taskId: 'a', out: true, pushed: true }]);
    expect(r.rows).toHaveLength(2);
    // What the forgotten one sent besides is not known; the code of `a` is.
    expect(r.notes).toEqual({ tasks: [] });
  });

  it('its website stays unknown though its pull request is known', async () => {
    const r = await list({ facts: { facts: [task('a', ['web', 'code'])], since: AFTER }, prs: PR7 });
    expect(r.notes.tasks).toEqual(['web']);
  });

  it('a task still at work has a row once its pull request is known; one off GitHub has no link', async () => {
    const r = await list({ tasks: { rows: [row('a', { preset: 'default' })], whole: true, lostUpTo: 0 }, prs: new Map([['a', { number: 7, repo: 'gitlab.com/g/app' }]]) });
    expect(r.rows).toEqual([{ id: 'task:a', at: NOW - 1000, kind: 'task', taskId: 'a', title: 'Row a', ended: 'working', out: true, pr: 7 }]);
    expect(r.notes).toEqual({});
  });

  it('acts that were carried out, or may have been', async () => {
    const r = await list({ acts: { lostUpTo: 0, sent: [
      { request: approval({ result: { url: 'https://github.com/o/r/pull/12#c1' } }) },
      { request: approval({ action: 'merge', act: undefined, prNumber: 13 }) },
      { request: approval({ prNumber: 14 }), unconfirmed: true },
      { request: approval({ action: 'release', prNumber: undefined, act: { kind: 'release', tagName: 'v1' } as ApprovalView['act'] }), unconfirmed: true },
      { request: approval({ updatedAt: AFTER - 1 }) },
    ] } });
    expect(r.rows.map((x) => (x.kind === 'act' ? [x.act, x.number ?? x.tag, x.url, x.unconfirmed ?? false] : x.kind))).toEqual([
      ['comment', 12, 'https://github.com/o/r/pull/12#c1', false],
      ['merge', 13, 'https://github.com/o/r/pull/13', false],
      ['comment', 14, undefined, true],
      ['release', 'v1', undefined, true],
    ]);
    expect(r.rows.every((x) => x.out)).toBe(true);
    expect(JSON.stringify(r)).not.toContain('the whole text');
  });

  it('a merge by the merge lane in the bot\'s repository', async () => {
    const lane = (repoKey: string, approvedBy = 'lane') => fact('merge.done', NOW - DAY, { pr: 5, headSha: 'a' }, { approvedBy }, { repoKey });
    const match = activityFact(BOT, HAD);
    const seen = [lane('o/r'), lane('o/other'), lane('o/r', 'owner')].filter(match);
    expect(seen).toHaveLength(1);
    expect([lane('o/r')].filter(activityFact(BOT, []))).toEqual([]);
    expect((await list({ facts: { facts: seen, since: AFTER } })).rows).toMatchObject([{ kind: 'act', act: 'merge', by: 'lane', number: 5, out: true }]);
    const effect = (status: string, repoKey = 'o/r') => ({ id: `e-${status}-${repoKey}`, approvedBy: 'lane', status, repoKey, prNumber: 6, updatedAt: NOW - DAY }) as never;
    expect((await list({ merges: [effect('uncertain'), effect('refused'), effect('uncertain', 'o/other')] })).rows).toMatchObject([{ number: 6, by: 'lane', unconfirmed: true }]);
    // One that is done and lost its fact is listed; one that has its fact, once.
    const done = await list({ merges: [effect('done')] });
    expect(done.rows).toMatchObject([{ number: 6, by: 'lane', out: true }]);
    expect(done.rows[0]).not.toHaveProperty('unconfirmed');
    expect((await list({ facts: { facts: [{ ...lane('o/r'), ref: { pr: 6, headSha: 'a' } }], since: AFTER }, merges: [effect('done')] })).rows).toHaveLength(1);
  });

  it('a merge of the lane is the bot\'s only while it had the repository', async () => {
    const lane = (at: number) => fact('merge.done', at, { pr: 5, headSha: 'a' }, { approvedBy: 'lane' }, { repoKey: 'o/r' });
    const spans = [had('github.com/o/r', NOW - 5 * DAY, NOW - 2 * DAY)];
    expect([NOW - 6 * DAY, NOW - 3 * DAY, NOW - DAY].map((at) => activityFact(BOT, spans)(lane(at)))).toEqual([false, true, false]);
    const effect = (id: string, at: number) => ({ id, approvedBy: 'lane', status: 'done', repoKey: 'o/r', prNumber: at === NOW - DAY ? 7 : 6, updatedAt: at }) as never;
    expect((await list({ repos: spans, merges: [effect('a', NOW - DAY), effect('b', NOW - 3 * DAY)] })).rows).toMatchObject([{ id: 'b' }]);
  });

  it('what it said where a guest read along, only while the guest was there', async () => {
    const threadId = 'grp:g1' as RoomCard['threadId'];
    const guest = (more: object) => ({ ...GUEST, ...more });
    const room = [card({ threadId, at: NOW - 3 * DAY })];
    const during = await list({ room, guests: { list: [guest({ revokedAt: new Date(NOW - 2 * DAY).toISOString() })], kept: 16, since: 0 } });
    expect(during.rows).toMatchObject([{ kind: 'guest', name: 'Ada', out: true, at: NOW - 3 * DAY }]);
    const gone = await list({ room, guests: { list: [guest({ revokedAt: new Date(NOW - 4 * DAY).toISOString() })], kept: 16, since: 0 } });
    expect(gone.rows).toEqual([]);
    // A plan or a question of the bot's is not shown to a guest.
    const hidden = await list({ room: [card({ threadId, kind: 'plan' }), card({ threadId, kind: 'question' })], guests: { list: [guest({})], kept: 16, since: 0 } });
    expect(hidden.rows).toEqual([]);
    // As many removed ones as are kept: older ones may be missing.
    const full = await list({ guests: { list: [guest({ revokedAt: new Date(NOW - 4 * DAY).toISOString() })], kept: 1, since: 0 } });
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
      { kind: 'file', path: 'a.md', name: 'a.md', file: { mediaType: 'text/markdown', bytes: 5 } },
      { kind: 'file', path: 'b.md', name: 'b.md' },
      { kind: 'keys', keys: ['API'], signIns: ['Gmail'], title: 'Task t' },
      { kind: 'routine', routineId: 'r1', title: 'Morning report' },
      { kind: 'task', taskId: 't', title: 'Task t', ended: 'done' },
      { kind: 'commands' },
    ]);
  });

  it('hands on no fact whole: what a worker reported and its reach stay in main', async () => {
    const r = await list({ facts: { facts: [task('a', ['web'], NOW - DAY, { summary: 'what it read', taskWorkspaceId: 'ws-9' })], since: AFTER } });
    expect(Object.keys(r.rows[0]).sort()).toEqual(['at', 'ended', 'id', 'kind', 'taskId', 'title']);
  });

  it('masks a key in a title, also one broken over two lines, and flattens it', () => {
    const key = `ghp_${'a1B2'.repeat(9)}`;
    expect(activityText(`Use ${key}\n  now`)).toBe('Use [redacted] now');
    expect(activityText('x'.repeat(300)).length).toBe(200);
    // A name that would read backwards, or hides a part, does not.
    expect(activityText('bill\u202Egnp.exe')).toBe('bill gnp.exe');
    expect(activityText('a\u200Bb')).toBe('a b');
    expect(activityText(7)).toBe('');
  });

  it('shows a file by a cleaned name and opens it by its path', async () => {
    const path = 'd/bill\u202Egnp.exe';
    const r = await list({ made: [{ path, hash: null, outside: false, at: NOW - 1, made: true }] });
    expect(r.rows).toMatchObject([{ kind: 'file', path, name: 'bill gnp.exe' }]);
  });

  it('leaves older rows out past the limit, never one that went out', async () => {
    const facts = Array.from({ length: BOT_ACTIVITY_MAX + 5 }, (_, i) => fact('schedule.fired', NOW - i, { botId: BOT }, { routineId: 'r', title: 'R' }));
    const r = await list({ facts: { facts, since: AFTER }, acts: { lostUpTo: 0, sent: [{ request: approval({ updatedAt: NOW - 20 * DAY }) }] } });
    expect(r.more).toBe(true);
    expect(r.rows).toHaveLength(BOT_ACTIVITY_MAX);
    expect(r.rows.at(-1)).toMatchObject({ kind: 'act', out: true });
  });

  it('says that only the newest are shown also when it was files that were left out', async () => {
    const made = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `f${i}.md`, hash: null, outside: false, at: NOW - i, made: true as const }));
    expect(await list({ made: made(BOT_ACTIVITY_MAX) })).not.toHaveProperty('more');
    expect(await list({ made: made(BOT_ACTIVITY_MAX + 1) })).toMatchObject({ more: true });
  });
});
