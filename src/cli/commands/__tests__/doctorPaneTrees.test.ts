import { describe, expect, it } from 'vitest';
import { NORMAL_MACHINE_HEALTH } from '../../../shared/machineHealth';
import { buildMachineHealthSection, paneTreeText } from '../doctor';

describe('doctor pane trees', () => {
  it('names a tree with its size, processes and detached ones', () => {
    expect(paneTreeText({ sessionId: 'pane-3', bytes: 1.5 * 1024 ** 3, count: 14, detached: 2, unread: 0 }, 'footprint'))
      .toBe('pane-3 1.5 GB footprint · 14 processes (2 detached)');
    expect(paneTreeText({ sessionId: 'p', bytes: 5 * 1024 ** 2, count: 1, detached: 0, unread: 0, unverifiedRoot: 'unstamped' }, 'rss'))
      .toBe('p 5 MB rss · 1 process · shell identity not stamped');
    expect(paneTreeText({ sessionId: 'p', bytes: 0, count: 2, detached: 0, unread: 2, unverifiedRoot: 'unreadable' }, 'rss'))
      .toBe('p 0 MB rss · 2 processes · memory of 2 unread · shell identity unreadable');
  });

  it('adds at most three pane tree lines, and none without a sample', () => {
    const panes = [1, 2, 3, 4].map((n) => ({ sessionId: `s${n}`, bytes: n * 1024 ** 2, count: n, detached: 0, unread: 0 }));
    const section = buildMachineHealthSection({
      snapshot: NORMAL_MACHINE_HEALTH, policy: 'warn',
      paneTrees: { pressure: 'normal', metric: 'rss', panes, sampledAt: 1 },
    });
    expect(section.lines.filter((l) => l.label.startsWith('pane tree')).map((l) => l.label))
      .toEqual(['pane tree #1', 'pane tree #2', 'pane tree #3']);
    expect(section.verdict).toBe('OK');
    expect(buildMachineHealthSection({ snapshot: NORMAL_MACHINE_HEALTH, policy: 'warn', paneTrees: null }).lines)
      .toHaveLength(1);
  });
});
