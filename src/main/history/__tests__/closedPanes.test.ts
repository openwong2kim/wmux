import { describe, it, expect } from 'vitest';
import { CLOSED_PANES_CAP, CLOSED_PANES_TTL_MS, ClosedPanes } from '../closedPanes';
import type { WorkspaceListEntry } from '../../../shared/workspaceMirror';

const ws = (id: string, ptyIds?: string[]) => ({ id, name: id, ...(ptyIds ? { ptyIds } : {}) }) as WorkspaceListEntry;

describe('ClosedPanes', () => {
  it('remembers the workspace a pane was last in; a pane that comes back is forgotten', () => {
    const panes = new ClosedPanes(() => 0);
    panes.observe([ws('a', ['p1', 'p2'])], true);
    panes.observe([ws('a', ['p1'])], true);
    expect(panes.closedIn('a')).toEqual(['p2']);
    panes.observe([ws('b', ['p1', 'p2'])], true);
    expect(panes.closedIn('a')).toEqual([]);
  });

  it('compares nothing before the session load settles or when a workspace lacks ptyIds', () => {
    const panes = new ClosedPanes(() => 0);
    panes.observe([ws('a', ['p1'])], false);
    panes.observe([ws('a', [])], true);
    expect(panes.closedIn('a')).toEqual([]);
    panes.observe([ws('a', ['p1'])], true);
    panes.observe([ws('a'), ws('b', [])], true);
    expect(panes.closedIn('a')).toEqual([]);
    panes.observe(null, true);
    expect(panes.closedIn('a')).toEqual([]);
  });

  it('keeps the newest entries within the cap and drops them after the TTL', () => {
    let now = 0;
    const panes = new ClosedPanes(() => now);
    const ids = Array.from({ length: CLOSED_PANES_CAP + 5 }, (_, i) => `p${i}`);
    panes.observe([ws('a', ids)], true);
    panes.observe([ws('a', [])], true);
    const closed = panes.closedIn('a');
    expect(closed).toHaveLength(CLOSED_PANES_CAP);
    expect(closed).not.toContain('p0');
    now = CLOSED_PANES_TTL_MS + 1;
    expect(panes.closedIn('a')).toEqual([]);
  });
});
