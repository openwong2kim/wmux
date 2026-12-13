import { describe, expect, it, vi } from 'vitest';
import { PR_CI_LOOKUP_RETRY_MS, PR_CI_RECHECK_MS, PrCiTodos, type RequiredFailingLookup } from '../PrCiTodos';
import type { PrStatus } from '../../../shared/types';
import { PrFixCycles } from '../PrFixCycles';

const URL_A = 'https://github.com/o/r/pull/7';
const pr = (over: Partial<PrStatus> = {}): PrStatus => ({
  number: 7, state: 'open', checks: 'failing', url: URL_A, headSha: 'aaaaaaa', ...over,
});
const flush = () => new Promise((r) => setTimeout(r, 0));

function make(lookup: RequiredFailingLookup, opts: { enabled?: () => boolean; now?: () => number } = {}) {
  const changed = vi.fn();
  const todos = new PrCiTodos(lookup, changed, opts.enabled ?? (() => true), opts.now ?? (() => 1000));
  return { todos, changed };
}

describe('PrCiTodos', () => {
  it('adds a to-do with the failing required checks of a red head', async () => {
    const lookup = vi.fn(async () => ['test (macos)', 'lint']);
    const { todos, changed } = make(lookup);
    todos.note('p1', pr());
    expect(todos.list()).toEqual([]);
    await flush();
    expect(lookup).toHaveBeenCalledWith({ ptyId: 'p1', url: URL_A, number: 7, headSha: 'aaaaaaa' });
    expect(todos.list()).toEqual([{
      key: `${URL_A}@aaaaaaa`, prNumber: 7, url: URL_A, headSha: 'aaaaaaa',
      failing: ['test (macos)', 'lint'], ptyId: 'p1', at: 1000,
    }]);
    expect(changed).toHaveBeenCalled();
  });

  it('adds nothing when no required check fails', async () => {
    const { todos } = make(async () => []);
    todos.note('p1', pr());
    await flush();
    expect(todos.list()).toEqual([]);
  });

  it('keeps one to-do per PR head, read once, however many polls and panes show it', async () => {
    const lookup = vi.fn(async () => ['test']);
    const { todos } = make(lookup);
    todos.note('p1', pr());
    todos.note('p2', pr());
    await flush();
    todos.note('p1', pr());
    todos.note('p2', pr());
    await flush();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(todos.list()).toHaveLength(1);
    expect(todos.list()[0].ptyId).toBe('p1');
    // The first pane leaves: the to-do stays, on the other pane.
    todos.forget('p1');
    expect(todos.list()[0].ptyId).toBe('p2');
  });

  it('a new head is a new to-do, and the old head goes', async () => {
    const { todos } = make(async () => ['test']);
    todos.note('p1', pr());
    await flush();
    todos.note('p1', pr({ headSha: 'bbbbbbb' }));
    await flush();
    expect(todos.list().map((t) => t.headSha)).toEqual(['bbbbbbb']);
  });

  it('clears when the checks go green, the PR closes, the pane shows no PR or closes', async () => {
    for (const next of [pr({ checks: 'passing' }), pr({ checks: 'pending' }), pr({ state: 'merged' }), pr({ state: 'closed' }), null]) {
      const { todos, changed } = make(async () => ['test']);
      todos.note('p1', pr());
      await flush();
      changed.mockClear();
      todos.note('p1', next);
      expect(todos.list()).toEqual([]);
      expect(changed).toHaveBeenCalledTimes(1);
    }
    const { todos } = make(async () => ['test']);
    todos.note('p1', pr());
    await flush();
    todos.forget('p1');
    expect(todos.list()).toEqual([]);
  });

  it('lists nothing while "Show pull request status" is off', async () => {
    let on = true;
    const { todos } = make(async () => ['test'], { enabled: () => on });
    todos.note('p1', pr());
    await flush();
    on = false;
    expect(todos.list()).toEqual([]);
    on = true;
    expect(todos.list()).toHaveLength(1);
  });

  it('reads an unreadable head again only after a minute, and adds nothing meanwhile', async () => {
    let now = 1000;
    const lookup = vi.fn<RequiredFailingLookup>(async () => null);
    const { todos } = make(lookup, { now: () => now });
    todos.note('p1', pr());
    await flush();
    todos.note('p1', pr());
    await flush();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(todos.list()).toEqual([]);
    now += PR_CI_LOOKUP_RETRY_MS;
    lookup.mockResolvedValueOnce(['test']);
    todos.note('p1', pr());
    await flush();
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(todos.list()).toHaveLength(1);
  });

  it('a lookup that throws adds nothing and never reaches the poll', async () => {
    const { todos } = make(() => { throw new Error('gh'); });
    expect(() => todos.note('p1', pr())).not.toThrow();
    await flush();
    expect(todos.list()).toEqual([]);
  });

  it('reads a red head again while it stays red: a re-run that passes leaves, a new failure joins', async () => {
    let now = 1000;
    const lookup = vi.fn<RequiredFailingLookup>(async () => ['test']);
    const { todos, changed } = make(lookup, { now: () => now });
    todos.note('p1', pr());
    await flush();
    expect(todos.list()[0].failing).toEqual(['test']);
    // Within the interval: no new read.
    now += PR_CI_RECHECK_MS - 1;
    todos.note('p1', pr());
    await flush();
    expect(lookup).toHaveBeenCalledTimes(1);
    // A non-required check keeps the rollup red; a required one joins.
    now += 1;
    lookup.mockResolvedValueOnce(['test', 'build']);
    changed.mockClear();
    todos.note('p1', pr());
    await flush();
    expect(todos.list()[0].failing).toEqual(['test', 'build']);
    expect(changed).toHaveBeenCalledTimes(1);
    // The required ones are re-run and pass: the to-do leaves.
    now += PR_CI_RECHECK_MS;
    lookup.mockResolvedValueOnce([]);
    todos.note('p1', pr());
    await flush();
    expect(todos.list()).toEqual([]);
  });

  describe('with the fix-cycle count', () => {
    function withCycles(lookup: RequiredFailingLookup, cap = 1) {
      const changed = vi.fn();
      const cycles = new PrFixCycles({ file: null, cap: () => cap, enabled: () => true });
      const todos = new PrCiTodos(lookup, changed, () => true, () => 1000, cycles);
      return { todos, cycles };
    }

    it('shows the count and the pause on the head\'s to-do, and keeps the read failing checks for it', async () => {
      const { todos, cycles } = withCycles(async () => ['test']);
      cycles.decide(URL_A, 7, 'aaaaaaa');
      todos.note('p1', pr());
      await flush();
      expect(todos.list()).toEqual([expect.objectContaining({ failing: ['test'], ptyId: 'p1', cycles: 1, nudgesPaused: true })]);
      expect(cycles.paused()[0].failing).toEqual(['test']);
    });

    it('lists a paused PR even before its checks are read, and after no pane shows it', async () => {
      const { todos, cycles } = withCycles(async () => null);
      cycles.decide(URL_A, 7, 'aaaaaaa');
      todos.note('p1', pr());
      expect(todos.list()).toEqual([expect.objectContaining({ ptyId: 'p1', nudgesPaused: true, failing: [] })]);
      todos.forget('p1');
      expect(todos.list()).toEqual([expect.objectContaining({ key: `${URL_A}@aaaaaaa`, ptyId: '', nudgesPaused: true, cycles: 1 })]);
      cycles.dismiss(URL_A);
      expect(todos.list()).toEqual([]);
    });
  });
});

describe('PrCiTodos graded (a task report\'s PR graded red)', () => {
  const graded = { url: URL_A, prNumber: 7, headSha: 'aaaaaaa', failing: ['lint'], taskTitle: 'Fix login' };

  it('lists a pane-less row until Dismiss; a pane row of the PR stands for it', async () => {
    const { todos, changed } = make(async () => ['unit']);
    todos.noteGraded(graded);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(todos.list()).toEqual([{ key: `${URL_A}@aaaaaaa`, prNumber: 7, url: URL_A, headSha: 'aaaaaaa', failing: ['lint'], ptyId: '', at: 1000, reportedBy: 'Fix login' }]);
    // The same grade again changes nothing.
    todos.noteGraded(graded);
    expect(changed).toHaveBeenCalledTimes(1);
    todos.note('p1', pr());
    await flush();
    expect(todos.list()).toEqual([expect.objectContaining({ ptyId: 'p1', failing: ['unit'] })]);
    expect(todos.list()[0].reportedBy).toBeUndefined();
    expect(todos.dismissGraded(URL_A)).toBe(true);
    expect(todos.dismissGraded(URL_A)).toBe(false);
  });

  it('goes when a pane shows the PR green, on another head, or merged; nothing while switched off', () => {
    let on = true;
    const { todos } = make(async () => [], { enabled: () => on });
    for (const seen of [pr({ checks: 'passing' }), pr({ headSha: 'bbbbbbb' }), pr({ state: 'merged' })]) {
      todos.noteGraded(graded);
      todos.note('p1', seen);
      expect(todos.list().some((t) => t.reportedBy)).toBe(false);
      todos.forget('p1');
    }
    todos.noteGraded(graded);
    on = false;
    expect(todos.list()).toEqual([]);
  });
});
