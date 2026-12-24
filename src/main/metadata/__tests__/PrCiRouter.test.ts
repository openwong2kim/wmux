// Unit tests for the edge-triggered PR-CI feedback router. Fakes the workspace
// resolver + emit sink so the transition logic is exercised without Electron.

import { describe, it, expect, vi } from 'vitest';
import { PrCiRouter, type PrCiEmit } from '../PrCiRouter';
import type { PrStatus } from '../../../shared/types';

function pr(checks: PrStatus['checks'], over: Partial<PrStatus> = {}): PrStatus {
  return { number: 42, state: 'open', checks, url: 'https://github.com/o/r/pull/42', ...over };
}

function mk(resolve: (ptyId: string) => string | null = () => 'ws-1') {
  const emits: PrCiEmit[] = [];
  const router = new PrCiRouter(resolve, (e) => emits.push(e));
  return { router, emits };
}

describe('PrCiRouter — edge-triggered CI failure', () => {
  it('fires once on passing → failing', async () => {
    const { router, emits } = mk();
    await router.note('ptyA', pr('passing'));
    await router.note('ptyA', pr('failing'));
    expect(emits).toEqual([
      { workspaceId: 'ws-1', ptyId: 'ptyA', prNumber: 42, url: 'https://github.com/o/r/pull/42', episode: '1' },
    ]);
  });

  it('fires again on a new red head read red-to-red (the pending in between unpolled), not on the same head', async () => {
    const { router, emits } = mk();
    await router.note('p1', pr('failing', { headSha: 'aaaaaaa' }));
    await router.note('p1', pr('failing', { headSha: 'aaaaaaa' }));
    await router.note('p1', pr('failing', { headSha: 'bbbbbbb' }));
    expect(emits.map((e) => e.headSha)).toEqual(['aaaaaaa', 'bbbbbbb']);
  });

  it('does NOT re-fire while it stays red', async () => {
    const { router, emits } = mk();
    await router.note('ptyA', pr('failing'));
    await router.note('ptyA', pr('failing'));
    await router.note('ptyA', pr('failing'));
    expect(emits).toHaveLength(1);
  });

  it('re-arms after leaving failing, then fires again on regression', async () => {
    const { router, emits } = mk();
    await router.note('ptyA', pr('failing'));   // fire
    await router.note('ptyA', pr('pending'));   // re-arm
    await router.note('ptyA', pr('failing'));   // fire again
    expect(emits).toHaveLength(2);
  });

  it('first observation already red still fires (none → failing)', async () => {
    const { router, emits } = mk();
    await router.note('ptyA', pr('failing'));
    expect(emits).toHaveLength(1);
  });

  it('a null PR (no PR / gh absent) re-arms without firing', async () => {
    const { router, emits } = mk();
    await router.note('ptyA', pr('failing'));   // fire
    await router.note('ptyA', null);            // re-arm, no fire
    await router.note('ptyA', pr('failing'));   // fire again
    expect(emits).toHaveLength(2);
  });

  it('drops the event when the workspace cannot be resolved (isolation)', async () => {
    const { router, emits } = mk(() => null);
    await router.note('ptyA', pr('failing'));
    expect(emits).toHaveLength(0);
  });

  it('fires again when the pane jumps from failing PR A straight to failing PR B', async () => {
    const { router, emits } = mk();
    await router.note('ptyA', pr('failing', { number: 1 }));
    await router.note('ptyA', pr('failing', { number: 2 }));
    expect(emits.map((e) => e.prNumber)).toEqual([1, 2]);
  });

  it('a transient resolve failure retries on the next tick instead of eating the red', async () => {
    let fail = true;
    const emits: PrCiEmit[] = [];
    const router = new PrCiRouter(
      () => (fail ? null : 'ws-1'),
      (e) => emits.push(e),
    );
    await router.note('ptyA', pr('failing')); // resolver down — state restored
    expect(emits).toHaveLength(0);
    fail = false;
    await router.note('ptyA', pr('failing')); // same red, next tick — retried edge fires
    expect(emits).toHaveLength(1);
    await router.note('ptyA', pr('failing')); // still red — no re-fire after success
    expect(emits).toHaveLength(1);
  });

  it('tracks each pane independently', async () => {
    const { router, emits } = mk((ptyId) => (ptyId === 'ptyA' ? 'ws-A' : 'ws-B'));
    await router.note('ptyA', pr('failing', { number: 1 }));
    await router.note('ptyB', pr('failing', { number: 2 }));
    expect(emits.map((e) => e.workspaceId).sort()).toEqual(['ws-A', 'ws-B']);
  });

  it('forget() clears the memory so a later red re-fires', async () => {
    const { router, emits } = mk();
    await router.note('ptyA', pr('failing'));
    router.forget('ptyA');
    await router.note('ptyA', pr('failing'));
    expect(emits).toHaveLength(2);
  });

  it('never throws when the resolver rejects', async () => {
    const emits: PrCiEmit[] = [];
    const router = new PrCiRouter(
      () => Promise.reject(new Error('boom')),
      (e) => emits.push(e),
    );
    await expect(router.note('ptyA', pr('failing'))).resolves.toBeUndefined();
    expect(emits).toHaveLength(0);
  });
});

describe('PrCiRouter — checks passed (the PR owner nudge pointer)', () => {
  function mkPassed() {
    const failed: PrCiEmit[] = [];
    const passed: PrCiEmit[] = [];
    const router = new PrCiRouter(() => 'ws-1', (e) => failed.push(e), (e) => passed.push(e));
    return { router, failed, passed };
  }

  it('fires once when the same PR goes pending/failing → passing, with the head commit', async () => {
    const { router, failed, passed } = mkPassed();
    await router.note('ptyA', pr('failing', { headSha: 'aaa1111' }));
    await router.note('ptyA', pr('pending', { headSha: 'bbb2222' }));
    await router.note('ptyA', pr('passing', { headSha: 'bbb2222' }));
    await router.note('ptyA', pr('passing', { headSha: 'bbb2222' }));
    expect(failed.map((e) => e.headSha)).toEqual(['aaa1111']);
    expect(passed).toEqual([
      { workspaceId: 'ws-1', ptyId: 'ptyA', prNumber: 42, url: 'https://github.com/o/r/pull/42', headSha: 'bbb2222', episode: '2' },
    ]);
  });

  it('each transition is its own episode: fail, pass, fail on one head', async () => {
    const { router, failed, passed } = mkPassed();
    await router.note('ptyA', pr('failing', { headSha: 'aaa1111' }));
    await router.note('ptyA', pr('passing', { headSha: 'aaa1111' }));
    await router.note('ptyA', pr('failing', { headSha: 'aaa1111' }));
    expect([...failed, ...passed].map((e) => [e.headSha, e.episode]).sort()).toEqual([
      ['aaa1111', '1'], ['aaa1111', '2'], ['aaa1111', '3'],
    ]);
  });

  it('never fires on first sight, on a different PR, or for a merged PR', async () => {
    const { router, passed } = mkPassed();
    await router.note('ptyA', pr('passing'));
    await router.note('ptyB', pr('pending', { number: 1 }));
    await router.note('ptyB', pr('passing', { number: 2 }));
    await router.note('ptyC', pr('pending'));
    await router.note('ptyC', pr('passing', { state: 'merged' }));
    expect(passed).toHaveLength(0);
  });
});

describe('PrCiRouter — merged, closed and cancelled', () => {
  const HEAD = 'aaa1111';
  function rig(resolve: () => string | null | Promise<string> = () => 'ws-1') {
    const said: string[] = [];
    const paused = { on: false };
    const log = (what: string) => (e: PrCiEmit) => { said.push(`${what} ${e.headSha}`); };
    const router = new PrCiRouter(resolve, log('failed'), log('passed'), (e) => { if (!paused.on) log('cancelled')(e); return !paused.on; });
    const see = (checks: PrStatus['checks'], over: Partial<PrStatus> = {}) => router.note('ptyA', pr(checks, { headSha: HEAD, ...over }));
    return { router, said, see, paused };
  }
  const cancelled = (how: PrStatus['cancelled']) => ({ cancelled: how });

  it.each(['merged', 'closed'] as const)('a %s PR tells nobody anything, however its checks go', async (state) => {
    const { said, see } = rig();
    for (const checks of ['failing', 'pending', 'failing', 'passing'] as const) await see(checks, { state });
    await see('failing', { state, ...cancelled('settled') });
    expect(said).toEqual([]);
  });

  it('tells about a cancelled check once per head commit, however often it is started and cancelled again', async () => {
    const { router, said, see } = rig();
    for (let i = 0; i < 4; i++) {
      await see('pending');
      await see('failing', cancelled('running'));
      await see('failing', cancelled('settled'));
      await router.note('ptyA', null);
    }
    expect(said).toEqual([`cancelled ${HEAD}`]);
    await see('failing', { headSha: 'bbb2222', ...cancelled('settled') });
    expect(said).toEqual([`cancelled ${HEAD}`, 'cancelled bbb2222']);
  });

  it('says nothing about it while another check still runs', async () => {
    const { said, see } = rig();
    await see('failing', cancelled('running'));
    expect(said).toEqual([]);
  });

  it('a real failure after it is told, and fail, pass, fail on one commit is told twice', async () => {
    const { said, see } = rig();
    await see('failing', cancelled('settled'));
    await see('failing');
    await see('passing');
    await see('failing');
    expect(said).toEqual([`cancelled ${HEAD}`, `failed ${HEAD}`, `passed ${HEAD}`, `failed ${HEAD}`]);
  });

  it('tells it after a pause in which nobody was told', async () => {
    const { said, see, paused } = rig();
    paused.on = true;
    await see('failing', cancelled('settled'));
    paused.on = false;
    await see('failing', cancelled('settled'));
    await see('failing', cancelled('settled'));
    expect(said).toEqual([`cancelled ${HEAD}`]);
  });

  it('says nothing about it when a newer reading came in while the workspace was looked up', async () => {
    let answer: (ws: string) => void = () => undefined;
    const { said, see } = rig(() => new Promise<string>((r) => { answer = r; }));
    const first = see('failing', cancelled('settled'));
    await see('failing', { state: 'merged' });
    answer('ws-1');
    await first;
    expect(said).toEqual([]);
  });

  it('tries again when the workspace did not resolve', async () => {
    let ws: string | null = null;
    const { said, see } = rig(() => ws);
    await see('failing', cancelled('settled'));
    expect(said).toEqual([]);
    ws = 'ws-1';
    await see('failing', cancelled('settled'));
    expect(said).toEqual([`cancelled ${HEAD}`]);
  });
});
