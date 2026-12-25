import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ rows: [] as unknown[], routines: null as Map<string, { state: string }> | null }));
vi.mock('../../deck/taskLedgerHost', () => ({ getTaskLedger: () => ({ list: () => mocks.rows }) }));
vi.mock('../routines', () => ({ getRoutineStore: () => mocks.routines }));

import { RUN_TASKS_MAX, noteRoutineStopped, routineRunRefusal, routineStopped, tasksOfRun } from '../routineRuns';

const BOT = 'bot-1111aaaa';
const run = { routineId: 'rt-1', wakeId: 'w-1' };
const row = (id: string, dispatch: Record<string, unknown> = {}, botId = BOT, tainted = false) => ({ id, title: id, status: 'completed', summary: `${id} report`, dispatch: { origin: { kind: 'bot', botId, tainted }, routineRun: run, ...dispatch } });

beforeEach(() => {
  mocks.rows = [];
  mocks.routines = new Map([['rt-1', { state: 'active' }]]);
});

describe('tasksOfRun', () => {
  it('lists what the bot\'s run started: a signed-in task without its report, outside text marked', () => {
    mocks.rows = [
      row('plain', { readFolders: ['/docs'] }), row('mail', { gatewayConnectors: ['mail'] }, BOT, true), row('web', {}, BOT, true),
      row('yesterday', { routineRun: { ...run, wakeId: 'w-0' } }), row('none', { routineRun: undefined }), row('foreign', {}, 'bot-2222bbbb'),
    ];
    expect(tasksOfRun(BOT, run)).toEqual([
      { taskId: 'plain', title: 'plain', status: 'completed', summary: 'plain report', readFolders: ['/docs'] },
      { taskId: 'mail', title: 'mail', status: 'completed' },
      { taskId: 'web', title: 'web', status: 'completed', summary: 'web report', tainted: true },
    ]);
  });
});

describe('routineRunRefusal', () => {
  it('stops a run at its limit, workers being started now included', () => {
    mocks.rows = Array.from({ length: RUN_TASKS_MAX - 2 }, (_, i) => row(`t${i}`));
    expect(routineRunRefusal(BOT, run, 'w-2', 2, 0)).toBeNull();
    expect(routineRunRefusal(BOT, run, 'w-2', 2, 1)).toContain('at most 10 workers');
    expect(routineRunRefusal(BOT, run, 'w-2', 3, 0)).toContain('Tell the owner what is left');
    // Another run has its own.
    expect(routineRunRefusal(BOT, { ...run, wakeId: 'w-9' }, 'w-9', 3, 0)).toBeNull();
  });

  it('starts nothing more for a routine paused or gone, but lets the run itself finish', () => {
    mocks.routines?.set('rt-1', { state: 'paused' });
    expect(routineRunRefusal(BOT, run, 'w-2', 1, 0)).toContain('paused or removed');
    expect(routineRunRefusal(BOT, run, 'w-1', 1, 0)).toBeNull();
    mocks.routines = new Map();
    expect(routineStopped('rt-1')).toBe(true);
    // Not read yet: not known to be gone.
    mocks.routines = null;
    expect(routineStopped('rt-1')).toBe(false);
  });
});

it('tells the owner once per wake that waiting workers were not started', () => {
  const post = vi.fn();
  noteRoutineStopped({ post }, { id: BOT, name: 'Moa', workspaceId: 'ws' }, { id: 'w-5', threadId: 'general' });
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'general', notice: { code: 'routine.workersDropped', args: { bot: 'Moa' } }, clientPostId: 'routine-stopped:w-5' }));
});
