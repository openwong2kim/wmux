import { describe, expect, it, vi } from 'vitest';
import { closePaneWithStop, createDestroyGate, createPaneCloseStopper, paneCloseParams, type PaneCloseMeta } from '../paneCloseStop';
import type { CapturedTree, VerifiedTreeKillResult } from '../automation/verifiedTreeKill';

// Recorded both ways, so the shell counts as identified on every platform.
const meta: PaneCloseMeta = { pid: 4242, state: 'attached', pidStartTime: 'Fri Dec 12 10:00:00 2026', pidCreatedAtFt: '134100000000000000' };

function fakeTree(result: VerifiedTreeKillResult = { ok: true, killed: [4242, 4243, 4244] }) {
  const calls: string[] = [];
  const tree: CapturedTree = {
    rootPid: 4242,
    pids: () => [4242, 4243, 4244],
    kill: async () => { calls.push('kill'); return result; },
    release: () => { calls.push('release'); },
    terminate: async () => {
      calls.push('terminate');
      return { signalled: [4242, 4243, 4244], spared: [], finish: async () => { calls.push('finish'); return result; } };
    },
  };
  return { tree, calls };
}

function stopper(keep: boolean, tree: CapturedTree | null) {
  const capture = vi.fn(async () => tree);
  const logs: string[] = [];
  const s = createPaneCloseStopper({ log: (_l, m) => logs.push(m), capture, initial: { keepBackgroundProcesses: keep }, platform: 'darwin' });
  return { s, capture, logs };
}

describe('pane close stop', () => {
  it('a phone DELETE with keep on closes the pane and takes no tree', async () => {
    const { tree, calls } = fakeTree();
    const { s, capture } = stopper(true, tree);
    // What the web lifecycle sends for DELETE /api/sessions/:id.
    const params = paneCloseParams('pane-1');
    expect(params).toEqual({ id: 'pane-1', stopTree: true });
    const destroy = vi.fn();
    const { stopping } = await closePaneWithStop(s, params.id, meta, destroy);
    expect(destroy).toHaveBeenCalledOnce();
    expect(capture).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    // A killTree destroy waiting on this close is told the processes may still run.
    expect(await stopping).toMatchObject({ ok: false, killed: [], survivors: [{ pid: 4242, unverified: true }] });
  });

  it('follows the app push: keep turned on after start stops nothing, turned off again stops', async () => {
    const { tree } = fakeTree();
    const { s, capture } = stopper(false, tree);
    s.set({ keepBackgroundProcesses: true });
    await closePaneWithStop(s, 'pane-1', meta, () => undefined);
    expect(capture).not.toHaveBeenCalled();
    s.set({ keepBackgroundProcesses: false });
    await closePaneWithStop(s, 'pane-2', meta, () => undefined);
    expect(capture).toHaveBeenCalledOnce();
  });

  it('takes the tree before the destroy, signals after it, and logs what it stopped', async () => {
    const { tree, calls } = fakeTree();
    const { s, capture, logs } = stopper(false, tree);
    const destroy = vi.fn(() => { calls.push('destroy'); });
    const { stopping } = await closePaneWithStop(s, 'pane-1', meta, destroy);
    expect(capture.mock.invocationCallOrder[0]).toBeLessThan(destroy.mock.invocationCallOrder[0]);
    expect(calls.slice(0, 2)).toEqual(['destroy', 'terminate']);
    const result = await stopping;
    expect(result).toEqual({ ok: true, killed: [4242, 4243, 4244] });
    expect(logs).toContain('[lifecycle] closed pane pane-1: 2 processes stopped');
  });

  it('a destroy that throws stops nothing and resumes the tree', async () => {
    const { tree, calls } = fakeTree();
    const { s } = stopper(false, tree);
    await expect(closePaneWithStop(s, 'pane-1', meta, () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(calls).toEqual(['release']);
  });

  it('a shell with no recorded start time: the pane closes, nothing else is touched, and it is said why', async () => {
    const { tree } = fakeTree();
    const { s, capture, logs } = stopper(false, tree);
    const destroy = vi.fn();
    await closePaneWithStop(s, 'pane-1', { pid: 4242, state: 'attached' }, destroy);
    expect(destroy).toHaveBeenCalledOnce();
    expect(capture).not.toHaveBeenCalled();
    expect(logs.join('\n')).toMatch(/not stopped/);
  });

  it('on Windows a close leaves the processes running (GUI programs are in the tree too), and says so to a waiter', async () => {
    const { tree } = fakeTree();
    const capture = vi.fn(async () => tree);
    const s = createPaneCloseStopper({ log: () => undefined, capture, initial: { keepBackgroundProcesses: false }, platform: 'win32' });
    const destroy = vi.fn();
    const { stopping } = await closePaneWithStop(s, 'pane-1', meta, destroy);
    expect(destroy).toHaveBeenCalledOnce();
    expect(capture).not.toHaveBeenCalled();
    expect((await stopping)?.ok).toBe(false);
  });

  it('a capture that could not see the tree is stopped through terminate, so its error reaches the result', async () => {
    const unverified: VerifiedTreeKillResult = { ok: false, killed: [], survivors: [{ pid: 4242, reason: 'the process table could not be read', unverified: true }] };
    const { tree, calls } = fakeTree(unverified);
    tree.pids = () => [4242];
    const { s } = stopper(false, tree);
    const { stopping } = await closePaneWithStop(s, 'pane-1', meta, () => undefined);
    expect(await stopping).toEqual(unverified);
    expect(calls).toContain('terminate');
  });

  it('a pane that is not running (its shell already exited) takes no tree', async () => {
    const { s, capture } = stopper(false, null);
    await closePaneWithStop(s, 'pane-1', { ...meta, state: 'dead' }, () => undefined);
    expect(capture).not.toHaveBeenCalled();
  });

  it('reports survivors in the log line', async () => {
    const { tree } = fakeTree({ ok: false, killed: [4242], survivors: [{ pid: 4243, reason: 'still running' }] });
    const { s, logs } = stopper(false, tree);
    const { stopping } = await closePaneWithStop(s, 'pane-1', meta, () => undefined);
    await stopping;
    expect(logs).toContain('[lifecycle] closed pane pane-1: 0 processes stopped; did not exit: 4243 (still running)');
  });
});

describe('destroy gate (one tree operation per pane)', () => {
  it('a killTree destroy during a close stop waits and returns the stop\'s real tree', async () => {
    let live = true;
    let endStop!: (tree: { ok: false; killed: number[]; survivors: Array<{ pid: number; reason: string }> }) => void;
    const destroyNow = vi.fn(async (p: { id: string; killTree?: boolean; stopTree?: boolean }, onStopping?: (s: Promise<never>) => void) => {
      if (p.stopTree) {
        live = false;
        onStopping?.(new Promise((resolve) => { endStop = resolve as never; }) as Promise<never>);
      }
      return { ok: true };
    });
    const gate = createDestroyGate({ exists: () => live, destroyNow: destroyNow as never });
    expect(await gate({ id: 'p', stopTree: true })).toEqual({ ok: true });
    const kill = gate({ id: 'p', killTree: true });
    let answered = false;
    void kill.then(() => { answered = true; });
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    expect(answered).toBe(false);
    endStop({ ok: false, killed: [11], survivors: [{ pid: 12, reason: 'still running' }] });
    expect(await kill).toEqual({ ok: true, tree: { ok: false, killed: [11], survivors: [{ pid: 12, reason: 'still running' }] } });
    // The session was gone: the killTree destroy did not run a second destroy.
    expect(destroyNow).toHaveBeenCalledOnce();
  });

  it('a close with keep on (no stop started) holds nothing: the next destroy runs at once', async () => {
    const destroyNow = vi.fn(async () => ({ ok: true }));
    const gate = createDestroyGate({ exists: () => true, destroyNow });
    await gate({ id: 'p', stopTree: true });
    await gate({ id: 'p' });
    expect(destroyNow).toHaveBeenCalledTimes(2);
  });

  it('a close during a killTree waits for it', async () => {
    let endKill!: (v: unknown) => void;
    let live = true;
    const destroyNow = vi.fn((p: { killTree?: boolean }) => p.killTree
      ? new Promise((resolve) => { endKill = (v) => { live = false; resolve(v); }; })
      : Promise.resolve({ ok: true }));
    const gate = createDestroyGate({ exists: () => live, destroyNow: destroyNow as never });
    const kill = gate({ id: 'p', killTree: true });
    const close = gate({ id: 'p', stopTree: true });
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    expect(destroyNow).toHaveBeenCalledOnce();
    endKill({ ok: true, tree: { ok: true, killed: [5] } });
    await kill;
    expect(await close).toEqual({ ok: true });
    expect(destroyNow).toHaveBeenCalledOnce();
  });
});
