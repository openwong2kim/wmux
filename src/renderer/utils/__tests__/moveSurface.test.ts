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

import { moveActiveSurfaceToNewPane, moveRefusalMessage, moveRefusalText, requestMoveSurface, resolveMoveContext } from '../moveSurface';
import { getMoveRefusal, type MoveContext, type MoveTarget } from '../../stores/slices/moveSurfaceRefusal';
import { t } from '../../i18n';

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

/** What the store's real rules make of the ctx a call passed (paneSlice.moveSurface runs these). */
function refusalFor(call: unknown[]): string | null {
  const [wsId, surfaceId, target, ctx] = call as [string, string, MoveTarget, MoveContext];
  return getMoveRefusal({ workspaces: workspaces(), paneGate: 'ready' }, wsId, surfaceId, target, ctx);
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
    expect(refusalFor(moveSurface.mock.calls[0])).toBe('policy-locked');
  });

  it('fails safe on an error answer too', async () => {
    policyGet.mockResolvedValue({ ok: false, error: 'untrusted sender' });
    await requestMoveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'bottom' });
    const ctx = moveSurface.mock.calls[0][3] as { policies: Record<string, PanePolicy> };
    expect(ctx.policies.A.protected).toBe(true);
    expect(refusalFor(moveSurface.mock.calls[0])).toBe('policy-locked');
  });

  it('fails safe on a denied decision with no policy (e.g. a corrupt policy file)', async () => {
    policyGet.mockResolvedValue({ ok: true, decision: 'denied', policy: null });
    await requestMoveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'bottom' });
    expect(refusalFor(moveSurface.mock.calls[0])).toBe('policy-locked');
  });

  it('fails safe on a protected decision whose policy is not protected', async () => {
    policyGet.mockResolvedValue({ ok: true, decision: 'protected', policy: null });
    await requestMoveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'bottom' });
    expect(refusalFor(moveSurface.mock.calls[0])).toBe('policy-locked');
  });

  it('a legacy decision with no policy leaves the pane unprotected', async () => {
    policyGet.mockResolvedValue({ ok: true, decision: 'legacy', policy: null });
    await requestMoveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'bottom' });
    expect(moveSurface.mock.calls[0][3]).toEqual({ policies: { A: null } });
    expect(refusalFor(moveSurface.mock.calls[0])).toBeNull();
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

  it('says protection could not be checked when a policy read failed', async () => {
    policyGet.mockRejectedValue(new Error('ipc down'));
    moveSurface.mockImplementation((...args: unknown[]) => {
      const reason = refusalFor(args);
      return reason ? { ok: false, reason } : { ok: true };
    });
    const res = await requestMoveSurface('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'bottom' });
    expect(res).toEqual({ ok: false, reason: 'policy-locked' });
    expect(pushToast).toHaveBeenCalledWith({ level: 'warn', message: t('pane.moveRefused.policyUnknown') });
    expect(t('pane.moveRefused.policyUnknown')).toBe("Couldn't check this pane's browser protection. Try again");
  });

  it('keeps the browser-protection message when protection is confirmed', async () => {
    policyGet.mockImplementation(async (_ws: string, paneId: string) => ({ ok: true, policy: paneId === 'A' ? policy('A') : null }));
    moveSurface.mockImplementation((...args: unknown[]) => {
      const reason = refusalFor(args);
      return reason ? { ok: false, reason } : { ok: true };
    });
    await requestMoveSurface('ws1', 't1', { kind: 'pane', paneId: 'B', strip: 'terminal' });
    expect(pushToast).toHaveBeenCalledWith({ level: 'warn', message: moveRefusalMessage('policy-locked') });
    expect(moveRefusalMessage('policy-locked')).toBe('Browser protection keeps this tab in its pane');
  });

  it('describes the chat refusal as pane-wide', () => {
    expect(moveRefusalMessage('chat')).toBe('A tab in this pane is in chat view. Move the pane instead');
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
    await vi.waitFor(() => expect(moveSurface).toHaveBeenCalled(), { timeout: 5_000 });
    expect(moveSurface.mock.calls[0].slice(0, 3)).toEqual(['ws1', 't1', { kind: 'split', paneId: 'A', edge: 'bottom' }]);
    expect(pushToast).not.toHaveBeenCalled();
  });

  it('explains a no-op on the only tab of the pane with a toast', async () => {
    moveSurface.mockReturnValue({ ok: false, reason: 'no-op' });
    store.state = { ...store.state, workspaces: workspaces().map((w) => ({ ...w, activePaneId: 'B' })) };
    moveActiveSurfaceToNewPane('right');
    await vi.waitFor(() => expect(pushToast).toHaveBeenCalled(), { timeout: 5_000 });
    expect(pushToast).toHaveBeenCalledWith({ level: 'info', message: t('pane.moveTabOnlyTab') });
    expect(pushToast).toHaveBeenCalledTimes(1);
  });
});

describe('resolveMoveContext (the toast-free policy read the RPC path uses)', () => {
  it('reads the source and target policies without moving or toasting', async () => {
    policyGet.mockImplementation(async (_ws: string, paneId: string) => ({ ok: true, policy: paneId === 'A' ? policy('A') : null }));
    const ctx = await resolveMoveContext('ws1', 't1', { kind: 'pane', paneId: 'B', strip: 'terminal' });
    expect(ctx).toEqual({ policies: { A: policy('A'), B: null } });
    expect(moveSurface).not.toHaveBeenCalled();
    expect(pushToast).not.toHaveBeenCalled();
  });

  it('stays fail-safe: a failed read locks the pane', async () => {
    policyGet.mockRejectedValue(new Error('ipc down'));
    const ctx = await resolveMoveContext('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' });
    expect(ctx.policies?.A?.protected).toBe(true);
    expect(refusalFor(['ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' }, ctx])).toBe('policy-locked');
  });
});

describe('moveRefusalText', () => {
  it('says protection could not be checked when the lock rests on a failed read', async () => {
    policyGet.mockRejectedValue(new Error('ipc down'));
    const ctx = await resolveMoveContext('ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' });
    expect(moveRefusalText('policy-locked', ctx)).toBe(t('pane.moveRefused.policyUnknown'));
  });

  it('uses the plain reason otherwise, in the translator it is given', () => {
    expect(moveRefusalText('pane-cap', { policies: {} }, (k) => `[${k}]`)).toBe('[pane.moveRefused.paneCap]');
  });
});
