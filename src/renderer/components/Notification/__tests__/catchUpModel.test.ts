import { describe, it, expect } from 'vitest';
import { catchUpRows, catchUpTitle } from '../catchUpModel';
import type { CatchUpTurn } from '../../../../shared/inboxCatchUp';

const turn = (id: string, sessionId: string, outcome: CatchUpTurn['outcome']): CatchUpTurn => ({
  id, sessionId, workspace: 'Backend', agent: 'Claude Code', outcome, at: 1, text: null, earlier: 0,
});

describe('catchUpRows', () => {
  it('says Needs you only for an open pane that waits now; a closed pane is named by workspace and agent and never waits', () => {
    const open: Record<string, string> = { p1: 'Backend · #w1-1', p2: 'Backend · api' };
    const rows = catchUpRows(
      [turn('a', 'p1', 'completed'), turn('b', 'p2', 'failed'), turn('c', 'gone', 'completed'), turn('d', 'gone2', 'interrupted')],
      { locate: (pty) => open[pty] ?? null, waiting: (pty) => pty === 'p1' || pty === 'gone' },
    );
    expect(rows.map((r) => [r.state, r.closed])).toEqual([['needsYou', false], ['failed', false], ['done', true], ['ended', true]]);
    expect(catchUpTitle(rows[1])).toBe('Backend · api');
    expect(catchUpTitle(rows[2])).toBe('Backend · Claude Code');
  });
});
