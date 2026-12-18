// @vitest-environment jsdom
//
// usePlanApprovals(enabled): a disabled reader neither lists nor subscribes,
// and turning it off drops what it held.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import type { PlanApprovalView } from '../../../shared/planApproval';
import { usePlanApprovals, usePlanApprovalsRead, type PlanApprovalsRead } from '../usePlanApprovals';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const plan: PlanApprovalView = {
  id: 'plan-1', sessionId: 'pty-1', agent: 'Claude Code', actions: [], answered: false, stopped: false, createdAt: 1,
};

let root: Root | null = null;
let seen: PlanApprovalView[] = [];
let renders: PlanApprovalView[][] = [];
let list: ReturnType<typeof vi.fn>;
let off: ReturnType<typeof vi.fn>;
let onChanged: ReturnType<typeof vi.fn>;

function Probe({ enabled }: { enabled?: boolean }): null {
  seen = usePlanApprovals(enabled);
  renders.push(seen);
  return null;
}

async function render(enabled?: boolean): Promise<void> {
  await act(async () => { root!.render(createElement(Probe, { enabled })); });
}

beforeEach(() => {
  seen = [];
  renders = [];
  list = vi.fn(async () => [plan]);
  off = vi.fn();
  onChanged = vi.fn(() => off);
  (window as unknown as { electronAPI: unknown }).electronAPI = { planApprovals: { list, onChanged } };
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
});

describe('usePlanApprovals', () => {
  it('lists and subscribes by default', async () => {
    await render();
    expect(list).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([plan]);
  });

  it('disabled: no list, no subscription, no plans', async () => {
    await render(false);
    expect(list).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it('turning it off unsubscribes and drops the plans; turning it on reads again', async () => {
    await render(true);
    expect(seen).toEqual([plan]);
    renders = [];
    await render(false);
    // Already none on the first disabled render.
    expect(renders[0]).toEqual([]);
    expect(off).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([]);
    await render(true);
    expect(list).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([plan]);
  });
});

describe('usePlanApprovalsRead', () => {
  let read: PlanApprovalsRead | null = null;
  function ReadProbe({ enabled }: { enabled?: boolean }): null {
    read = usePlanApprovalsRead(enabled);
    return null;
  }
  const renderRead = async (enabled?: boolean): Promise<void> => {
    await act(async () => { root!.render(createElement(ReadProbe, { enabled })); });
  };
  // The read answers only when the test says so.
  const held = (): { resolve: (v: PlanApprovalView[]) => void; reject: (e: unknown) => void } => {
    const out: { resolve: (v: PlanApprovalView[]) => void; reject: (e: unknown) => void } = { resolve: () => undefined, reject: () => undefined };
    list.mockImplementation(() => new Promise<PlanApprovalView[]>((res, rej) => { out.resolve = res; out.reject = rej; }));
    return out;
  };

  it('is unsettled until the first read resolves', async () => {
    const pending = held();
    await renderRead(true);
    expect(read).toEqual({ plans: [], settled: false });
    await act(async () => { pending.resolve([plan]); });
    expect(read).toEqual({ plans: [plan], settled: true });
  });

  it('a failed first read settles with none', async () => {
    const pending = held();
    await renderRead(true);
    expect(read?.settled).toBe(false);
    await act(async () => { pending.reject(new Error('gone')); });
    expect(read).toEqual({ plans: [], settled: true });
  });

  it('turning it off unsettles it; a reopen is unsettled until its own read answers', async () => {
    await renderRead(true);
    expect(read?.settled).toBe(true);
    await renderRead(false);
    expect(read).toEqual({ plans: [], settled: false });
    const pending = held();
    await renderRead(true);
    expect(read?.settled).toBe(false);
    await act(async () => { pending.resolve([]); });
    expect(read).toEqual({ plans: [], settled: true });
  });
});
