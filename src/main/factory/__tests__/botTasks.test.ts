// A bot's tasks with their stage: coded (reported), checked (system gate
// passed → completed), waiting to merge (its branch's PR is open), merged;
// from the ledger row, the mission's branch and repo-watch PR facts.
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));

import type { Fact } from '../../../shared/facts';
import type { LedgerEntry, LedgerGateResult } from '../../../shared/ledger';
import { BOT_TASK_SUMMARY_MAX, botTaskStage, isSystemGatePass } from '../../../shared/botTask';
import { BOT_TASK_VIEW_MAX, TaskBranchCache, botTaskView, botTaskViews, indexPrFacts, prOfBranch, type BotTaskSources } from '../botTasks';
import { mergedMark } from '../taskGate';
import { factoryBotRowsWithTasks, type FactoryBotRow } from '../../ipc/handlers/factory.handler';

const BOT = 'bot-0000000a';
const REPO = 'github.com/acme/app';
const PASS: LedgerGateResult = { exitCode: 0, tail: '', at: 1, command: 'npm test', recordedBy: 'system', headSha: 'a'.repeat(40) };

function row(id: string, status: LedgerEntry['status'], over: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    schemaVersion: 1, id, taskWorkspaceId: `${id}-ws`, ownerWorkspaceId: 'ws-1', title: id, status, rev: 1, updatedAt: 10,
    updatedBy: { kind: 'worker', workspaceId: `${id}-ws` },
    dispatch: { origin: { kind: 'bot', botId: BOT }, preset: 'default' },
    ...over,
  };
}

let seq = 0;
function prFact(kind: 'pr.opened' | 'pr.merged' | 'pr.closed', n: number, branch?: string, repoKey = REPO, isCrossRepository = false): Fact {
  seq++;
  return { id: `f${seq}`, seq, kind, at: seq, dedupeKey: `${kind}:${n}:${seq}`, repoKey, ref: { pr: n }, payload: branch ? { headRefName: branch, isCrossRepository } : {} };
}

describe('botTaskStage', () => {
  it('coded → checked → waiting to merge → merged; a completion without a passing system gate is closed', () => {
    expect(botTaskStage(row('t', 'working'), null)).toBe('working');
    expect(botTaskStage(row('t', 'input_required'), null)).toBe('needs_input');
    expect(botTaskStage(row('t', 'review_requested', { gate: { ...PASS, exitCode: 1 } }), { number: 3, state: 'open' })).toBe('coded');
    expect(botTaskStage(row('t', 'completed', { gate: PASS }), null)).toBe('checked');
    expect(botTaskStage(row('t', 'completed', { gate: PASS }), { number: 3, state: 'open' })).toBe('waiting_to_merge');
    expect(botTaskStage(row('t', 'completed', { gate: PASS }), { number: 3, state: 'merged' })).toBe('merged');
    expect(botTaskStage(row('t', 'completed', { gate: PASS }), { number: 3, state: 'closed' })).toBe('checked');
    expect(botTaskStage(row('t', 'completed', { gate: { ...PASS, skipped: 'no_gate_command' } }), null)).toBe('closed');
    expect(botTaskStage(row('t', 'completed', { gate: { ...PASS, recordedBy: 'brain' } }), null)).toBe('closed');
    expect(botTaskStage(row('t', 'completed'), null)).toBe('closed');
    expect(botTaskStage(row('t', 'failed'), null)).toBe('failed');
    expect(botTaskStage(row('t', 'cancelled'), null)).toBe('cancelled');
    expect(isSystemGatePass(undefined)).toBe(false);
  });
});

describe('PR facts', () => {
  it('a branch\'s newest PR on the bot\'s repo, and how it ended', () => {
    const index = indexPrFacts([
      prFact('pr.opened', 1, 'wtask/a-1'),
      prFact('pr.closed', 1),
      prFact('pr.opened', 2, 'wtask/a-1'),
      prFact('pr.opened', 3, 'wtask/b-2'),
      prFact('pr.merged', 3),
      prFact('pr.opened', 4, 'wtask/c-3', 'github.com/other/repo'),
      // A fork's PR with the task's branch name is not the task's.
      prFact('pr.opened', 5, 'wtask/a-1', REPO, true),
      prFact('pr.merged', 5),
    ]);
    expect(prOfBranch(index, REPO, 'wtask/a-1')).toEqual({ number: 2, state: 'open' });
    expect(prOfBranch(index, 'GitHub.com/Acme/App', 'wtask/b-2')).toEqual({ number: 3, state: 'merged' });
    expect(prOfBranch(index, REPO, 'wtask/c-3')).toBeNull();
    expect(prOfBranch(index, REPO, null)).toBeNull();
    expect(prOfBranch(index, null, 'wtask/a-1')).toBeNull();
  });
});

describe('TaskBranchCache', () => {
  it('reads each owner\'s mission list for tasks whose branch is not known; keeps only found branches; a detached checkout has none', async () => {
    let fail = true;
    const list = vi.fn(async (owner: string) => {
      if (fail) throw new Error('daemon down');
      return { ok: true, tasks: [{ id: 'a', branch: 'wtask/a-1', owner }, { id: 'b' }, { id: 'other', branch: 'x' }] };
    });
    const cache = new TaskBranchCache(list);
    const detached = row('v', 'working', { dispatch: { origin: { kind: 'bot', botId: BOT }, preset: 'verify', checkout: { sha: 'a'.repeat(40), detached: true } } });
    const rows = [row('a', 'working'), row('b', 'working'), detached];
    expect([...(await cache.branches(rows))]).toEqual([['v', null]]);
    fail = false;
    expect([...(await cache.branches(rows))]).toEqual([['a', 'wtask/a-1'], ['v', null]]);
    expect(list).toHaveBeenCalledTimes(2);
    // 'b' has no branch yet: asked again; 'a' is not.
    await cache.branches([row('a', 'working')]);
    expect(list).toHaveBeenCalledTimes(2);
    await cache.branches([row('b', 'working')]);
    expect(list).toHaveBeenCalledTimes(3);
  });
});

describe('botTaskViews / FactoryBotRow.tasks', () => {
  const sources = (rows: LedgerEntry[], facts: Fact[] = []): BotTaskSources => ({
    rows: () => rows,
    branches: async (shown) => new Map(shown.map((r) => [r.id, `wtask/${r.id}`])),
    prFacts: () => facts,
  });

  it('each bot\'s tasks newest first with their stage and PR; other bots\' and pane tasks are not shown', async () => {
    const rows = [
      row('old', 'completed', { gate: PASS, updatedAt: 1, updatedBy: { kind: 'brain', workspaceId: 'ws-1' } }),
      row('new', 'review_requested', { updatedAt: 9 }),
      row('theirs', 'working', { dispatch: { origin: { kind: 'bot', botId: 'bot-0000000b' } } }),
      row('pane', 'working', { dispatch: { origin: { kind: 'pane' } } }),
    ];
    const views = await botTaskViews([{ id: BOT, repo: { repoKey: REPO } }], sources(rows, [prFact('pr.opened', 7, 'wtask/old')]));
    expect(views.get(BOT)).toEqual([
      { taskId: 'new', taskWorkspaceId: 'new-ws', ownerWorkspaceId: 'ws-1', botId: BOT, title: 'new', status: 'review_requested', stage: 'coded', preset: 'default', updatedAt: 9 },
      {
        taskId: 'old', taskWorkspaceId: 'old-ws', ownerWorkspaceId: 'ws-1', botId: BOT, title: 'old', status: 'completed', stage: 'waiting_to_merge', preset: 'default',
        gate: { exitCode: 0, at: 1, command: 'npm test', headSha: 'a'.repeat(40) }, pr: { number: 7, state: 'open' }, updatedAt: 1,
      },
    ]);
    expect(views.has('bot-0000000b')).toBe(false);
  });

  it('an ended task whose folder was kept for uncommitted changes says so', async () => {
    const rows = [row('kept', 'cancelled', { updatedAt: 2 }), row('gone', 'completed', { updatedAt: 1 })];
    const views = await botTaskViews([{ id: BOT }], { ...sources(rows), folderKept: (id) => id === 'kept' });
    expect(views.get(BOT)?.map((v) => [v.taskId, v.folder])).toEqual([['kept', 'kept_dirty'], ['gone', undefined]]);
  });

  it('caps a bot\'s list', async () => {
    const rows = Array.from({ length: BOT_TASK_VIEW_MAX + 5 }, (_, i) => row(`t${i}`, 'working', { updatedAt: i }));
    const views = await botTaskViews([{ id: BOT }], sources(rows));
    expect(views.get(BOT)).toHaveLength(BOT_TASK_VIEW_MAX);
    expect(views.get(BOT)?.[0].taskId).toBe(`t${BOT_TASK_VIEW_MAX + 4}`);
  });

  it('rows keep their shape; tasks are added only when there are some, and a failing source leaves the rows as they were', async () => {
    const bot = { id: BOT, workspaceId: 'ws-1' } as FactoryBotRow['bot'];
    const base: FactoryBotRow[] = [{ bot, status: null }];
    expect(await factoryBotRowsWithTasks(undefined, () => base, () => null)).toBe(base);
    const withTasks = await factoryBotRowsWithTasks(undefined, () => base, () => sources([row('t', 'working')]));
    expect(withTasks[0]).toMatchObject({ bot, status: null, tasks: [{ taskId: 't', stage: 'working' }] });
    const none = await factoryBotRowsWithTasks(undefined, () => base, () => sources([]));
    expect(none[0]).toEqual({ bot, status: null });
    const broken = await factoryBotRowsWithTasks(undefined, () => base, () => ({ ...sources([row('t', 'working')]), branches: async () => { throw new Error('x'); }, prFacts: () => { throw new Error('y'); } }));
    expect(broken[0].tasks?.[0]).toMatchObject({ taskId: 't', stage: 'working' });
  });
});

describe('the task\'s summary on the Bots page (B2 contract)', () => {
  it('carries the row\'s latest summary on one line, capped', async () => {
    const waiting = row('wtask-s1', 'input_required', { summary: 'push to origin HEAD was refused:\n which branch should I push?' });
    const long = row('wtask-s2', 'working', { summary: 'x'.repeat(BOT_TASK_SUMMARY_MAX + 50) });
    const views = await botTaskViews([{ id: 'bot-0000000a' }], { rows: () => [waiting, long, row('wtask-s3', 'working')], branches: async () => new Map(), prFacts: () => [] });
    const byId = new Map((views.get('bot-0000000a') ?? []).map((v) => [v.taskId, v]));
    expect(byId.get('wtask-s1')).toMatchObject({ stage: 'needs_input', summary: 'push to origin HEAD was refused: which branch should I push?' });
    expect(byId.get('wtask-s2')?.summary).toHaveLength(BOT_TASK_SUMMARY_MAX);
    expect(byId.get('wtask-s3')).not.toHaveProperty('summary');
  });
});

describe('botTaskView verification', () => {
  const research = { origin: { kind: 'bot' as const, botId: BOT }, preset: 'research' };
  it('a research task is graded only once it reported: before that, no evidence is pending, not Not verified', () => {
    // Working, never reported: nothing to grade yet.
    expect(botTaskView(row('r', 'working', { dispatch: research }), null)).not.toHaveProperty('verification');
    // Reported with no evidence, then completed by the settle: Not verified.
    expect(botTaskView(row('r', 'review_requested', { dispatch: research, reportedAtRev: 2 }), null)?.verification).toEqual({ state: 'missing', verified: 0, total: 0 });
    expect(botTaskView(row('r', 'completed', { dispatch: research, reportedAtRev: 2, verifiedItemCount: 0 }), null)?.verification?.state).toBe('missing');
    // Sent back to work after a report: pending again.
    expect(botTaskView(row('r', 'working', { dispatch: research, reportedAtRev: 2 }), null)).not.toHaveProperty('verification');
    // A code task is the gate's.
    expect(botTaskView(row('c', 'completed', { reportedAtRev: 2, gate: PASS }), null)).not.toHaveProperty('verification');
  });
});

describe('botTaskView connector calls', () => {
  it('carries each capped connection\'s count and its limit reached from the ledger row', () => {
    const dispatch = { origin: { kind: 'bot' as const, botId: BOT } };
    expect(botTaskView(row('a', 'working', { dispatch }), null)).not.toHaveProperty('connectorCalls');
    const view = botTaskView(row('a', 'working', { dispatch, connectorCalls: { 'con-0000000a': { name: 'image-gen', calls: 12, limit: 20 }, 'con-0000000b': { name: 'notion', calls: 5, limit: 5, reached: true } } }), null);
    expect(view?.connectorCalls).toEqual([{ name: 'image-gen', calls: 12, limit: 20 }, { name: 'notion', calls: 5, limit: 5, reached: true }]);
  });
});

describe('tasks with no ledger row yet', () => {
  const pending = (taskId: string, botId = BOT) => ({ taskId, title: taskId, botId, ownerWorkspaceId: 'ws-1', since: 4 });
  const sources = (over: Partial<BotTaskSources>): BotTaskSources => ({ rows: () => [], branches: async () => new Map(), prFacts: () => [], ...over });

  it('waits or starts; one whose row is there is that row, and another bot\'s is not listed', async () => {
    const views = await botTaskViews([{ id: BOT }], sources({
      rows: () => [row('c', 'working')], waiting: () => [pending('a')], starting: () => [pending('b'), pending('c'), pending('d', 'bot-0000000b')],
    }));
    expect(views.get(BOT)?.map((v) => [v.taskId, v.stage, v.status])).toEqual([['a', 'waiting_slot', 'working'], ['b', 'starting', 'working'], ['c', 'working', 'working']]);
  });

  it('is read in the instant the rows are: one registered while the branches are read is not lost', async () => {
    let starting = [pending('b')];
    const views = await botTaskViews([{ id: BOT }], sources({ rows: () => [row('c', 'working')], starting: () => starting, branches: async () => { starting = []; return new Map(); } }));
    expect(views.get(BOT)?.map((v) => v.taskId)).toEqual(['b', 'c']);
  });
});

describe('what a task\'s report shows', () => {
  const report = { reportedAtRev: 4, rev: 5 };

  it('says whose words the summary is, whole', () => {
    const view = (status: LedgerEntry['status'], over: Partial<LedgerEntry>) => botTaskView(row('t', status, over), null)?.says;
    expect(view('review_requested', { summary: 'line one\nline two', summaryBy: 'worker' })).toEqual({ text: 'line one\nline two', by: 'worker' });
    expect(view('input_required', { summary: 'stuck at the start', summaryBy: 'system' })).toMatchObject({ by: 'wmux' });
    // Nothing recorded (an older row), or something else: nobody, whoever wrote the row last.
    expect(view('cancelled', { summary: 'x', updatedBy: { kind: 'worker', workspaceId: 'ws-1' } })).toEqual({ text: 'x' });
    expect(view('completed', { summary: 'x', summaryBy: 'owner' as never })).toEqual({ text: 'x' });
    expect(view('cancelled', { summary: 'not needed', summaryBy: 'brain' })).toMatchObject({ by: 'bot' });
    // A status change without a summary keeps the words, and whose they are.
    expect(view('cancelled', { summary: 'half done', summaryBy: 'worker', updatedBy: { kind: 'brain', workspaceId: 'ws-1' } })).toMatchObject({ by: 'worker' });
    expect(view('completed', { summary: 'settled it', summaryBy: 'brain' })).toMatchObject({ by: 'bot' });
    // Main's mark before a merged task's summary is not the worker's.
    expect(view('completed', { summary: `${mergedMark(7)} moved the button`, summaryBy: 'worker', completion: { source: 'merge', pr: 7 } })).toEqual({ text: 'moved the button', by: 'worker' });
  });

  it('marks a gate of an earlier report, and carries a failed one\'s end', () => {
    const gate = (status: LedgerEntry['status'], g: Partial<LedgerGateResult>) => botTaskView(row('t', status, { ...report, gate: { ...PASS, reportRev: 4, ...g } }), null)?.gate;
    expect(gate('completed', {})).toEqual({ exitCode: 0, at: 1, command: 'npm test', headSha: 'a'.repeat(40) });
    expect(gate('review_requested', { exitCode: 1, tail: 'boom' })).toMatchObject({ exitCode: 1, tail: 'boom' });
    expect(gate('review_requested', { reportRev: 2 })).toMatchObject({ earlier: true });
    expect(gate('working', {})).toMatchObject({ earlier: true });
    expect(gate('review_requested', { skipped: 'no_gate_command', command: 'none' })).not.toHaveProperty('command');
  });

  it('the files its branch changed: of the commit it stands on, or not compared', () => {
    const [A, B] = ['a'.repeat(40), 'b'.repeat(40)];
    const changed = { headSha: A, count: 2, paths: ['src/a', 'x'], outsideCount: 1, outside: ['x'] };
    const shown = (status: LedgerEntry['status'], over: Partial<LedgerEntry>) => botTaskView(row('t', status, { ...report, changed, ...over }), null)?.changed;
    const graded = (headSha: string, reportRev = 4) => ({ gate: { ...PASS, headSha, reportRev } });
    expect(shown('completed', graded(A))).toEqual({ count: 2, paths: ['src/a', 'x'], outsideCount: 1, outside: ['x'] });
    expect(shown('completed', graded(B))).toBeUndefined();
    // Graded, but on no commit wmux could name.
    expect(shown('completed', { gate: { ...PASS, headSha: undefined, reportRev: 4 } })).toBeUndefined();
    // Not graded yet: the last push, unless an earlier report was graded on it.
    expect(shown('review_requested', {})).toMatchObject({ count: 2 });
    expect(shown('input_required', graded(B, 2))).toMatchObject({ outsideCount: 1 });
    expect(shown('review_requested', graded(A, 2))).toBeUndefined();
    expect(shown('completed', { ...graded(A), changed: undefined })).toBeUndefined();
  });

  it('files its bot added, and a stop after the same failure with its question', () => {
    const dispatch = { origin: { kind: 'bot' as const, botId: BOT }, files: ['src'], filesAdded: [{ files: ['docs'], at: 7 }] };
    const sameFailure = { key: 'c'.repeat(32), headSha: 'a'.repeat(40), times: 2, at: 1 };
    const v = botTaskView(row('t', 'review_requested', { ...report, dispatch, sameFailure: { ...sameFailure, stopped: true, askId: 'hnd-1' } }), null);
    expect(v).toMatchObject({ files: ['src'], filesAdded: [{ files: ['docs'], at: 7 }], sameFailure: { askId: 'hnd-1' } });
    expect(JSON.stringify(v)).not.toContain(sameFailure.key);
    // Once is no stop.
    expect(botTaskView(row('t', 'review_requested', { ...report, dispatch, sameFailure: { ...sameFailure, times: 1 } }), null)).not.toHaveProperty('sameFailure');
  });

  it('a signed-in task\'s changed files are counts', () => {
    const v = botTaskView(row('t', 'input_required', {
      ...report, changed: { headSha: 'a'.repeat(40), count: 2, paths: ['src/a', 'x'], outsideCount: 1, outside: ['x'] },
      dispatch: { origin: { kind: 'bot', botId: BOT }, gatewayConnectors: ['Mail'], files: ['src'], filesAdded: [{ files: ['docs'], at: 7 }] },
    }), null);
    expect(v?.changed).toEqual({ count: 2, paths: [], outsideCount: 1, outside: [] });
    expect(v).not.toHaveProperty('filesAdded');
  });

  it('a signed-in task\'s view carries counts and status', () => {
    const v = botTaskView(row('t', 'input_required', {
      ...report, summary: 'Which invoice?', gate: { ...PASS, exitCode: 1, tail: 'boom', reportRev: 4 },
      dispatch: { origin: { kind: 'bot', botId: BOT }, preset: 'research', gatewayConnectors: ['Mail'], criteria: ['cites a source'] },
      connectorCalls: { c1: { name: 'Mail', calls: 2, limit: 20 } },
    }), null);
    expect(v).toMatchObject({ signedIn: true, stage: 'needs_input', connectorCalls: [{ name: 'Mail', calls: 2, limit: 20 }] });
    for (const key of ['summary', 'says', 'criteria']) expect(v).not.toHaveProperty(key);
    expect(v?.gate).not.toHaveProperty('tail');
  });
});
