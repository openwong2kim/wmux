import { describe, it, expect } from 'vitest';
import { DETECT_EXPLAIN_CAPACITY, EvidenceRing, type EvidenceInput } from '../detectExplain';

const hook = (t: number, over: Partial<EvidenceInput> = {}): EvidenceInput => ({
  t, source: 'hook', status: 'running', kind: 'agent.activity', outcome: 'applied', ...over,
});

describe('EvidenceRing', () => {
  it('coalesces a report that repeats the newest entry', () => {
    const ring = new EvidenceRing();
    ring.push(hook(1));
    ring.push(hook(2));
    ring.push(hook(5));
    expect(ring.snapshot()).toEqual([
      { t: 1, lastT: 5, count: 3, source: 'hook', status: 'running', kind: 'agent.activity', outcome: 'applied' },
    ]);
  });

  it('keeps a report apart when any field differs, the hook kind included', () => {
    const ring = new EvidenceRing();
    ring.push(hook(1));
    ring.push(hook(2, { kind: 'agent.tool_started' }));
    ring.push(hook(3, { kind: 'agent.tool_started', outcome: 'veto' }));
    ring.push(hook(4));
    expect(ring.snapshot().map((e) => [e.t, e.kind, e.outcome, e.count])).toEqual([
      [4, 'agent.activity', 'applied', 1],
      [3, 'agent.tool_started', 'veto', 1],
      [2, 'agent.tool_started', 'applied', 1],
      [1, 'agent.activity', 'applied', 1],
    ]);
  });

  it('drops the oldest past its capacity and lists newest first', () => {
    const ring = new EvidenceRing(3);
    for (let t = 1; t <= 5; t++) ring.push(hook(t, { status: t % 2 ? 'running' : 'waiting' }));
    expect(ring.snapshot().map((e) => e.t)).toEqual([5, 4, 3]);
  });

  it('hands out copies and starts over after clear', () => {
    const ring = new EvidenceRing();
    ring.push(hook(1));
    ring.snapshot()[0].count = 99;
    expect(ring.snapshot()[0].count).toBe(1);
    ring.clear();
    expect(ring.snapshot()).toEqual([]);
    expect(new EvidenceRing().capacity).toBe(DETECT_EXPLAIN_CAPACITY);
  });
});
