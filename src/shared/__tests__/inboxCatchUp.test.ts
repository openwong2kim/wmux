import { describe, it, expect } from 'vitest';
import { CATCH_UP_LIMITS, catchUpText, selectCatchUp, type CatchUpSourceEntry } from '../inboxCatchUp';

const DAY = 24 * 60 * 60 * 1000;
const entry = (id: string, sessionId: string, at: number, over: Partial<CatchUpSourceEntry> = {}): CatchUpSourceEntry => ({
  id, sessionId, workspace: 'Backend', agent: 'Claude Code', outcome: 'completed', at, summary: `said ${id}`, ...over,
});

describe('selectCatchUp', () => {
  it('lists what follows the seen id in store order, one row per pane, and falls back to time once the id rotated out', () => {
    // e3 was delivered late and stamped earlier than e2: store order still wins.
    const entries = [entry('e1', 'p1', 10), entry('e2', 'p1', 30), entry('e3', 'p2', 20), entry('e4', 'p1', 40)];
    const found = selectCatchUp(entries, { id: 'e1', at: 10 }, 50, 600);
    expect(found.turns.map((t) => [t.id, t.earlier])).toEqual([['e4', 1], ['e3', 0]]);
    expect(found.newest).toEqual({ id: 'e4', at: 40 });

    const rotated = selectCatchUp(entries, { id: 'gone', at: 25 }, 50, 600);
    expect(rotated.turns.map((t) => t.id)).toEqual(['e4']);
    expect(rotated.turns[0].earlier).toBe(1);

    expect(selectCatchUp(entries, { id: 'e4', at: 40 }, 50, 600).turns).toEqual([]);

    // An older backup (no e4, nothing newer than the marker) keeps the marker where it was.
    const older = selectCatchUp(entries.slice(0, 2), { id: 'e4', at: 40 }, 50, 600);
    expect(older.turns).toEqual([]);
    expect(older.newest).toEqual({ id: 'e4', at: 40 });
  });

  it('looks back one day on the first open and cuts at the row cap', () => {
    const now = 10 * DAY;
    const old = entry('old', 'p0', now - DAY - 1);
    const many = Array.from({ length: CATCH_UP_LIMITS.ROWS + 3 }, (_, i) => entry(`n${i}`, `p${i + 1}`, now - 1000 + i));
    const r = selectCatchUp([old, ...many], null, now, 600);
    expect(r.turns).toHaveLength(CATCH_UP_LIMITS.ROWS);
    expect(r.more).toBe(3);
    expect(r.turns.some((t) => t.id === 'old')).toBe(false);
    expect(r.turns[0].id).toBe(`n${CATCH_UP_LIMITS.ROWS + 2}`);
  });
});

describe('catchUpText', () => {
  it('quotes only a completed turn\'s own words, never a fixed line, and marks a summary cut at the cap', () => {
    expect(catchUpText({ outcome: 'completed', summary: 'Shipped the fix.' }, 600)).toBe('Shipped the fix.');
    expect(catchUpText({ outcome: 'completed', summary: 'Task finished' }, 600)).toBeNull();
    expect(catchUpText({ outcome: 'failed', summary: 'Turn failed (API error)' }, 600)).toBeNull();
    expect(catchUpText({ outcome: 'interrupted', summary: 'anything' }, 600)).toBeNull();
    expect(catchUpText({ outcome: 'completed', summary: 'x'.repeat(600) }, 600)).toBe(`${'x'.repeat(600)}…`);
  });
});
