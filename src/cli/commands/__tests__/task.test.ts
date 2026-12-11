// #3068: `wmux task cancel` builds the same a2a.task.cancel call as the tool.
import { describe, expect, it } from 'vitest';
import { buildTaskCancelParams, formatBulkResult } from '../task';

describe('buildTaskCancelParams', () => {
  it('ids, or a state with an age, with --dry-run and --reason', () => {
    expect(buildTaskCancelParams(['t1', 't2', '--dry-run'])).toEqual({ taskIds: ['t1', 't2'], dryRun: true });
    expect(buildTaskCancelParams(['--state', 'submitted', '--older-than-days', '3', '--reason', 'stale'])).toEqual({
      state: 'submitted',
      olderThanDays: 3,
      reason: 'stale',
    });
  });

  it('refuses a mixed, incomplete or empty selection', () => {
    expect(buildTaskCancelParams(['t1', '--state', 'submitted', '--older-than-days', '1'])).toHaveProperty('error');
    expect(buildTaskCancelParams(['--state', 'submitted'])).toHaveProperty('error');
    expect(buildTaskCancelParams(['--older-than-days', 'x', '--state', 'submitted'])).toHaveProperty('error');
    expect(buildTaskCancelParams([])).toHaveProperty('error');
    expect(buildTaskCancelParams(['--workspace', 'ws-b', 't1'])).toHaveProperty('error');
  });
});

describe('buildTaskCancelParams as the task supervisor', () => {
  it('passes --as-supervisor with the named workspaces; one task alone is a single cancel', () => {
    expect(buildTaskCancelParams(['--as-supervisor', '--reason', 'r', '--workspace', 'ws-a', '--workspace', 'ws-b', '--state', 'submitted', '--older-than-days', '0'])).toEqual({
      asSupervisor: true, reason: 'r', workspaceIds: ['ws-a', 'ws-b'], state: 'submitted', olderThanDays: 0,
    });
    expect(buildTaskCancelParams(['t1', '--as-supervisor', '--reason', 'r'])).toEqual({ asSupervisor: true, reason: 'r', taskId: 't1' });
    expect(buildTaskCancelParams(['t1', 't2', '--as-supervisor', '--all-workspaces', '--reason', 'r'])).toEqual({ asSupervisor: true, allWorkspaces: true, reason: 'r', taskIds: ['t1', 't2'] });
    expect(buildTaskCancelParams(['t1', '--all-workspaces'])).toHaveProperty('error');
  });
});

describe('formatBulkResult', () => {
  it('one line per task and a count', () => {
    const out = formatBulkResult({ ok: true, dryRun: true, wouldCancel: ['t1'], refused: [{ taskId: 't2', error: 'no' }], unchanged: [] });
    expect(out.split('\n')).toEqual([
      'would cancel  t1',
      'refused       t2: no',
      '1 would be canceled (dry run, nothing changed), 1 refused, 0 unchanged',
    ]);
  });
});
