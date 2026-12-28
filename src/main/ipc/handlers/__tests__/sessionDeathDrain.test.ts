// An ended session's exit line waits for the output still in its pipe, and
// never runs against what replaced the session.

import { describe, expect, it } from 'vitest';
import { SessionDeathDrain } from '../sessionDeathDrain';

function setup() {
  const finished: Array<{ sessionId: string; exitCode: number }> = [];
  const drains: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  const deaths = new SessionDeathDrain<{ sessionId: string; exitCode: number }>(
    () => new Promise<void>((resolve, reject) => { drains.push({ resolve, reject }); }),
    (death) => { finished.push(death); },
  );
  return { deaths, drains, finished };
}
const settled = async (): Promise<void> => { await Promise.resolve(); await Promise.resolve(); };

describe('SessionDeathDrain', () => {
  it('finishes a death once its output is read, also when reading fails', async () => {
    const { deaths, drains, finished } = setup();
    const a = { sessionId: 'a', exitCode: 0 };
    const b = { sessionId: 'b', exitCode: 1 };
    deaths.died(a);
    deaths.died(b);
    expect(finished).toEqual([]);
    drains[0].resolve();
    await settled();
    expect(finished).toEqual([a]);
    drains[1].reject(new Error('gone'));
    await settled();
    expect(finished).toEqual([a, b]);
  });

  it('a restart finishes the death at once, and the late drain does nothing', async () => {
    const { deaths, drains, finished } = setup();
    const first = { sessionId: 'a', exitCode: 1 };
    deaths.died(first);
    deaths.settle('a');
    expect(finished).toEqual([first]);
    drains[0].resolve();
    await settled();
    expect(finished).toEqual([first]);
    // The restarted session's own death is a new one.
    const second = { sessionId: 'a', exitCode: 2 };
    deaths.died(second);
    drains[1].resolve();
    await settled();
    expect(finished).toEqual([first, second]);
  });

  it('settleAll finishes every waiting death', async () => {
    const { deaths, drains, finished } = setup();
    deaths.died({ sessionId: 'a', exitCode: 0 });
    deaths.died({ sessionId: 'b', exitCode: 0 });
    deaths.settleAll();
    expect(finished.map((d) => d.sessionId)).toEqual(['a', 'b']);
    for (const d of drains) d.resolve();
    await settled();
    expect(finished).toHaveLength(2);
  });
});
