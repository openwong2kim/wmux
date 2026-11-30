import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import type { PaneBranch, PaneLeaf, Surface, Workspace } from '../../../shared/types';
import { findPane } from '../../../shared/paneUtils';

// Issue #3547 — requestMoveSurface end to end: the policy read, then the real
// paneSlice.moveSurface over a real store. Pins down that a policy answer the
// renderer cannot trust ends in a refusal, and that a layout change between the
// policy fetch and the move is refused rather than moved without the policy.

const saveSessionNow = vi.hoisted(() => vi.fn());
vi.mock('../sessionSaveBridge', () => ({ saveSessionNow }));
vi.mock('../../events/publisher', () => ({
  publishPaneCreated: vi.fn(),
  publishPaneClosed: vi.fn(),
  publishPaneFocused: vi.fn(),
  publishPaneStashed: vi.fn(),
  publishPaneUnstashed: vi.fn(),
  publishSurfaceMoved: vi.fn(),
}));

const holder = vi.hoisted(() => ({ store: null as null | { getState: () => unknown } }));
vi.mock('../../stores', () => ({
  useStore: { getState: () => holder.store!.getState() },
}));

import { createPaneSlice, type PaneSlice } from '../../stores/slices/paneSlice';
import { requestMoveSurface, moveRefusalMessage } from '../moveSurface';
import { t } from '../../i18n';

type TestState = PaneSlice & {
  workspaces: Workspace[];
  activeWorkspaceId: string;
  pushToast: ReturnType<typeof vi.fn>;
  zoomedPaneId: string | null;
  readOnly: boolean;
  paneGate: 'pending' | 'ready';
  a2aRemote: { links: unknown[]; offers: unknown[] };
  sidebarTaskGroupExpanded: Record<string, boolean>;
};

function sf(id: string): Surface {
  return { id, ptyId: `pty-${id}`, title: '', shell: '', cwd: '' };
}

function leaf(id: string, ordinal: number, surfaces: Surface[]): PaneLeaf {
  return { id, type: 'leaf', ordinal, surfaces, activeSurfaceId: surfaces[0]?.id ?? '' };
}

/** ws1: A [t1, t2] | B [t3]. */
function makeWorkspaces(): Workspace[] {
  const root: PaneBranch = {
    id: 'root', type: 'branch', direction: 'horizontal', sizes: [50, 50],
    children: [leaf('A', 1, [sf('t1'), sf('t2')]), leaf('B', 2, [sf('t3')])],
  };
  return [{ id: 'ws1', name: 'one', rootPane: root, activePaneId: 'A', nextPaneOrdinal: 3 }];
}

function createTestStore() {
  return create<TestState>()(
    immer((...args) => ({
      workspaces: makeWorkspaces(),
      activeWorkspaceId: 'ws1',
      pushToast: vi.fn(),
      zoomedPaneId: null,
      readOnly: false,
      paneGate: 'ready' as const,
      a2aRemote: { links: [], offers: [] },
      sidebarTaskGroupExpanded: {},
      // @ts-expect-error — minimal test store doesn't match full StoreState
      ...createPaneSlice(...args),
    })),
  );
}

type Store = ReturnType<typeof createTestStore>;

function surfaceIds(store: Store, paneId: string): string[] {
  const p = findPane(store.getState().workspaces[0].rootPane, paneId) as PaneLeaf;
  return p.surfaces.map((s) => s.id);
}

let store: Store;
let policyGet: ReturnType<typeof vi.fn>;
const g = globalThis as unknown as { window?: unknown };
const hadWindow = 'window' in g;
const savedWindow = g.window;

beforeEach(() => {
  store = createTestStore();
  holder.store = store;
  saveSessionNow.mockClear();
  policyGet = vi.fn(async () => ({ ok: true, decision: 'legacy', policy: null }));
  g.window = { electronAPI: { browser: { policy: { get: policyGet } } } };
});

afterEach(() => {
  if (hadWindow) g.window = savedWindow;
  else delete g.window;
});

const split = { kind: 'split', paneId: 'A', edge: 'right' } as const;

describe('requestMoveSurface through the real store', () => {
  it('moves the tab when main reports the pane unprotected', async () => {
    expect(await requestMoveSurface('ws1', 't1', split)).toEqual({ ok: true });
    expect(surfaceIds(store, 'A')).toEqual(['t2']);
  });

  it.each([
    ['a denied decision with no policy (corrupt policy file)', { ok: true, decision: 'denied', policy: null }],
    ['a protected decision without a protected policy', { ok: true, decision: 'protected', policy: null }],
    ['an error answer', { ok: false, error: 'untrusted sender' }],
  ])('refuses as policy-locked on %s', async (_label, answer) => {
    policyGet.mockResolvedValue(answer);
    const before = store.getState().workspaces;
    expect(await requestMoveSurface('ws1', 't1', split)).toEqual({ ok: false, reason: 'policy-locked' });
    expect(store.getState().workspaces).toBe(before);
    // Protection was not confirmed, so the toast does not claim it is on.
    expect(store.getState().pushToast).toHaveBeenCalledWith({ level: 'warn', message: t('pane.moveRefused.policyUnknown') });
    expect(store.getState().pushToast).not.toHaveBeenCalledWith({ level: 'warn', message: moveRefusalMessage('policy-locked') });
  });

  it('refuses as policy-locked when the policy read throws', async () => {
    policyGet.mockRejectedValue(new Error('ipc down'));
    expect(await requestMoveSurface('ws1', 't1', split)).toEqual({ ok: false, reason: 'policy-locked' });
    expect(surfaceIds(store, 'A')).toEqual(['t1', 't2']);
  });

  it('refuses as not-ready when the tab changes pane between the policy fetch and the move', async () => {
    policyGet.mockImplementation(async () => {
      // While the policy of A is being read, the tab moves to B.
      store.getState().moveSurface('ws1', 't1', { kind: 'pane', paneId: 'B', strip: 'terminal' });
      return { ok: true, decision: 'legacy', policy: null };
    });
    expect(await requestMoveSurface('ws1', 't1', split)).toEqual({ ok: false, reason: 'not-ready' });
    expect(surfaceIds(store, 'B')).toEqual(['t3', 't1']);
    expect(surfaceIds(store, 'A')).toEqual(['t2']);
  });
});
