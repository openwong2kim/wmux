import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { PaneLeaf, Surface, Workspace } from '../../../shared/types';
import type { PanePolicy } from '../../../shared/browserPolicy';

// Issue #3547 — requestMoveSurface: read the browser policies the move rules
// need (async IPC), run the synchronous store move with them, and explain a
// refusal in a toast.

const store = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
}));
vi.mock('../../stores', () => ({
  useStore: { getState: () => store.state },
}));

import { moveActiveSurfaceToNewPane, moveRefusalMessage, requestMoveSurface } from '../moveSurface';

function sf(id: string): Surface {
  return { id, ptyId: `pty-${id}`, title: '', shell: '', cwd: '' };
}

function leaf(id: string, surfaces: Surface[]): PaneLeaf {
  return { id, type: 'leaf', surfaces, activeSurfaceId: surfaces[0]?.id ?? '' };
}

function workspaces(): Workspace[] {
  return [{
    id: 'ws1',
    name: 'one',
    rootPane: {
      id: 'root', type: 'branch', direction: 'horizontal', sizes: [50, 50],
      children: [leaf('A', [sf('t1'), sf('t2')]), leaf('B', [sf('t3')])],
    },
    activePaneId: 'A',
  }];
}

function policy(paneId: string): PanePolicy {
  return { workspaceId: 'ws1', paneId, profileId: 'p1', protected: true, hosts: { mode: 'allowlist', allow: ['a.com'], block: [] } };
}

let moveSurface: ReturnType<typeof vi.fn>;
let pushToast: ReturnType<typeof vi.fn>;
let policyGet: ReturnType<typeof vi.fn>;
const g = globalThis as unknown as { window?: unknown };
const hadWindow = 'window' in g;
const savedWindow = g.window;

beforeEach(() => {
  moveSurface = vi.fn(() => ({ ok: true }));
  pushToast = vi.fn();
  policyGet = vi.fn(async () => ({ ok: true, policy: null }));
  store.state = { workspaces: workspaces(), activeWorkspaceId: 'ws1', moveSurface, pushToast };
  g.window = { electronAPI: { browser: { policy: { get: policyGet } } } };
});

afterEach(() => {
  if (hadWindow) g.window = savedWindow;
  else delete g.window;
});

describe('requestMoveSurface', () => {
  it('reads the source and target pane policies and passes them to the store', async () => {
    policyGet.mockImplementation(async (_ws: string, paneId: string) => ({ ok: true, policy: paneId === 'A' ? policy('A') : null }));
    const target = { kind: 'pane', paneId: 'B', strip: 'terminal' } as const;
    const res = await requestMoveSurface('ws1', 't1', target);

    expect(res).toEqual({ ok: true });
    expect(policyGet).toHaveBeenCalledWith('ws1', 'A');
    expect(policyGet).toHaveBeenCalledWith('ws1', 'B');
    expect(moveSurface).toHaveBeenCalledWith('ws1', 't1', target, { policies: { A: policy('A'), B: null } });
    expect(pushToast).not.toHaveBeenCalled();
  });

  it('reads only the source policy for a split target (the new pane has none)', async () => {
    const target = { kind: 'split', paneId: 'A', edge: 'right' } as const;
    await requestMoveSurface('ws1', 't1', target);
    expect(policyGet).toHaveBeenCalledTimes(1);
    expect(policyGet).toHaveBeenCalledWith('ws1', 'A');
    expect(moveSurface).toHaveBeenCalledWith('ws1', 't1', target, { policies: { A: null } });
  });

  it('fails safe when the policy read throws: the pane counts as locked', async () => {
    policyGet.mockRejectedValue(new Error('ipc down'));
    await requestMoveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'bottom' });
    const ctx = moveSurface.mock.calls[0][3] as { policies: Record<string, PanePolicy> };
    // A protected policy that matches no other pane, so the rules refuse the
    // move as policy-locked instead of letting a possibly protected tab out.
    expect(ctx.policies.A.protected).toBe(true);
    expect(ctx.policies.A.profileId).not.toBe('p1');
  });

  it('fails safe on an error answer too', async () => {
    policyGet.mockResolvedValue({ ok: false, error: 'untrusted sender' });
    await requestMoveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'bottom' });
    const ctx = moveSurface.mock.calls[0][3] as { policies: Record<string, PanePolicy> };
    expect(ctx.policies.A.protected).toBe(true);
  });

  it('treats every pane as unprotected when there is no policy bridge', async () => {
    g.window = { electronAPI: {} };
    await requestMoveSurface('ws1', 't1', { kind: 'pane', paneId: 'B', strip: 'terminal' });
    expect(moveSurface.mock.calls[0][3]).toEqual({ policies: { A: null, B: null } });
  });

  it('toasts the localized reason when the store refuses', async () => {
    moveSurface.mockReturnValue({ ok: false, reason: 'agent' });
    const res = await requestMoveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' });
    expect(res).toEqual({ ok: false, reason: 'agent' });
    expect(pushToast).toHaveBeenCalledWith({ level: 'warn', message: moveRefusalMessage('agent') });
    expect(moveRefusalMessage('agent')).toBe('Move the pane instead, or stop the agent first');
  });

  it('stays silent on a no-op', async () => {
    moveSurface.mockReturnValue({ ok: false, reason: 'no-op' });
    await requestMoveSurface('ws1', 't3', { kind: 'split', paneId: 'B', edge: 'right' });
    expect(pushToast).not.toHaveBeenCalled();
  });
});

describe('moveActiveSurfaceToNewPane', () => {
  it('splits the active pane\'s active tab off on the given edge', async () => {
    moveActiveSurfaceToNewPane('bottom');
    await vi.waitFor(() => expect(moveSurface).toHaveBeenCalled());
    expect(moveSurface.mock.calls[0].slice(0, 3)).toEqual(['ws1', 't1', { kind: 'split', paneId: 'A', edge: 'bottom' }]);
  });
});
