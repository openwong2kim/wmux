// Closing a workspace tells main, so a task supervisor grant naming it ends
// (main then tells the daemon, and Settings shows None). This does not ride
// the channel purge, which needs a daemon bridge and a workspace to act as.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { createPaneSlice, type PaneSlice } from '../paneSlice';
import { createWorkspaceSlice, type WorkspaceSlice } from '../workspaceSlice';

vi.mock('../../../events/publisher', () => ({
  publishPaneCreated: () => undefined,
  publishPaneClosed: () => undefined,
  publishPaneFocused: () => undefined,
  publishWorkspaceMetadataChanged: () => undefined,
  publishA2aTask: () => undefined,
}));

type TestState = PaneSlice & WorkspaceSlice;

// No channels slice: purgeMembershipDaemon is absent, as when it cannot run.
function createTestStore() {
  return create<TestState>()(
    immer((...args) => ({
      // @ts-expect-error — minimal test store doesn't match full StoreState
      ...createWorkspaceSlice(...args),
      // @ts-expect-error — minimal test store doesn't match full StoreState
      ...createPaneSlice(...args),
    })),
  );
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('closing a workspace and the task supervisor', () => {
  it('tells main, down to the last workspace left, with no channel purge to lean on', () => {
    const closed = vi.fn(async () => true);
    vi.stubGlobal('window', { electronAPI: { fanout: { taskSupervisorWorkspaceClosed: closed } } });
    const store = createTestStore();
    const first = store.getState().workspaces[0].id;
    store.getState().addWorkspace('Second');
    const second = store.getState().workspaces.find((w) => w.id !== first)?.id ?? '';
    store.getState().removeWorkspace(second);
    expect(closed).toHaveBeenCalledWith(second);
    expect(store.getState().workspaces.map((w) => w.id)).toEqual([first]);
    // The last workspace is never closed, so there is nothing to end.
    store.getState().removeWorkspace(first);
    expect(closed).toHaveBeenCalledTimes(1);
  });
});
