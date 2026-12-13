// @wmux-lane unit
import { describe, expect, it } from 'vitest';
import { describeOwnTasks, openOwnTasks, type OwnTasksPorts } from '../openOwnTasks';

// A started B and E; B started C (made-up titles).
const rows: Record<string, { taskWorkspaceId: string; remote?: unknown }> = {
  a: { taskWorkspaceId: 'ws-a' },
  b: { taskWorkspaceId: 'ws-b' },
  c: { taskWorkspaceId: 'ws-c' },
  e: { taskWorkspaceId: 'remote:pc-2', remote: { pc: 'pc-2' } },
};
const task = (id: string, status: 'open' | 'closed' = 'open') => ({ id, title: `lane ${id}`, status });
const lists: Record<string, ReturnType<typeof task>[]> = { 'ws-a': [task('b'), task('e'), task('x', 'closed')], 'ws-b': [task('c')] };
const ports = (over: Partial<OwnTasksPorts> = {}): OwnTasksPorts => ({
  enabled: () => true,
  rowOf: (id) => rows[id] ?? null,
  listTasks: async (owner) => ({ tasks: lists[owner] ?? [] }),
  ...over,
});

describe('openOwnTasks', () => {
  it('lists the open tasks below a task, deepest first, and never walks into another PC\'s', async () => {
    const res = await openOwnTasks(ports(), 'a');
    expect('tasks' in res && res.tasks.map((t) => [t.task.id, t.level, t.ownerWorkspaceId, t.remote])).toEqual([
      ['c', 2, 'ws-b', false],
      ['b', 1, 'ws-a', false],
      ['e', 1, 'ws-a', true],
    ]);
  });

  it('reads nothing while tasks may not nest, or for a task with no row here', async () => {
    const read = () => { throw new Error('read'); };
    expect(await openOwnTasks(ports({ enabled: () => false, rowOf: read, listTasks: read }), 'a')).toEqual({ tasks: [] });
    expect(await openOwnTasks(ports(), 'unknown')).toEqual({ tasks: [] });
  });

  it('a read that fails, or a tree that loops, is an answer of its own, never an empty list', async () => {
    expect(await openOwnTasks(ports({ listTasks: async () => ({ code: 'UNAVAILABLE', message: 'gone' }) }), 'a')).toEqual({ code: 'UNAVAILABLE', message: 'gone' });
    const loop = ports({ listTasks: async (owner) => ({ tasks: owner === 'ws-a' ? [task('b')] : [task('a')] }) });
    expect(await openOwnTasks(loop, 'a')).toMatchObject({ code: 'FAILED_PRECONDITION' });
  });

  it('names a few in a refusal', () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ task: task(`t${i}`), ownerWorkspaceId: 'ws-a', level: 1, remote: i === 0 }));
    expect(describeOwnTasks(many)).toBe('"lane t0" (t0, on another PC), "lane t1" (t1), "lane t2" (t2), "lane t3" (t3), "lane t4" (t4) and 2 more');
  });

  it('walks through a closed task to the open ones it started', async () => {
    const closedB: Record<string, ReturnType<typeof task>[]> = { ...lists, 'ws-a': [task('b', 'closed')] };
    const res = await openOwnTasks(ports({ listTasks: async (owner) => ({ tasks: closedB[owner] ?? [] }) }), 'a');
    expect('tasks' in res && res.tasks.map((t) => t.task.id)).toEqual(['c']);
  });

  it('does not walk into a detached task: it left this tree with its tasks', async () => {
    const detachedB: Record<string, Array<ReturnType<typeof task> & { detachedAt?: number }>> = { ...lists, 'ws-a': [{ ...task('b', 'closed'), detachedAt: 1 }] };
    expect(await openOwnTasks(ports({ listTasks: async (owner) => ({ tasks: detachedB[owner] ?? [] }) }), 'a')).toEqual({ tasks: [] });
  });
});

