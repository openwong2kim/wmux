// The OSC 8 link warning has one switch for local terminals and one for
// remote ones. Both default to on and only an explicit saved false opts out.
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { createWorkspaceSlice, type WorkspaceSlice } from '../workspaceSlice';
import { createUISlice, type UISlice } from '../uiSlice';
import { createWorkspace, type SessionData } from '../../../../shared/types';
import { readSourceText } from '../../../../test-utils/sourceText';

type TestState = WorkspaceSlice & UISlice & { multiviewIds: string[] };

function createTestStore() {
  return create<TestState>()(
    immer((...args) => ({
      // @ts-expect-error — minimal test store doesn't match full StoreState
      ...createWorkspaceSlice(...args),
      // @ts-expect-error — same
      ...createUISlice(...args),
      multiviewIds: [],
    })),
  );
}

function session(extra: Partial<SessionData>): SessionData {
  const ws = createWorkspace('A', 1);
  return { workspaces: [ws], activeWorkspaceId: ws.id, sidebarVisible: true, ...extra };
}

describe('link warning settings', () => {
  it('both warnings default to on', () => {
    const store = createTestStore();
    expect(store.getState().linkWarningEnabled).toBe(true);
    expect(store.getState().remoteLinkWarningEnabled).toBe(true);
  });

  it('each setter changes only its own warning', () => {
    const store = createTestStore();
    store.getState().setLinkWarningEnabled(false);
    expect(store.getState().linkWarningEnabled).toBe(false);
    expect(store.getState().remoteLinkWarningEnabled).toBe(true);
    store.getState().setLinkWarningEnabled(true);
    store.getState().setRemoteLinkWarningEnabled(false);
    expect(store.getState().linkWarningEnabled).toBe(true);
    expect(store.getState().remoteLinkWarningEnabled).toBe(false);
  });

  it('a session without the keys keeps both warnings on', () => {
    const store = createTestStore();
    store.getState().loadSession(session({}));
    expect(store.getState().linkWarningEnabled).toBe(true);
    expect(store.getState().remoteLinkWarningEnabled).toBe(true);
  });

  it('a saved opt-out is restored', () => {
    const store = createTestStore();
    store.getState().loadSession(session({ linkWarningEnabled: false, remoteLinkWarningEnabled: false }));
    expect(store.getState().linkWarningEnabled).toBe(false);
    expect(store.getState().remoteLinkWarningEnabled).toBe(false);
  });

  // The save that follows would write the defaults over a skipped restore.
  it('a saved opt-out is restored from a session with no workspaces', () => {
    const store = createTestStore();
    store.getState().loadSession(session({ workspaces: [], linkWarningEnabled: false, remoteLinkWarningEnabled: false }));
    expect(store.getState().linkWarningEnabled).toBe(false);
    expect(store.getState().remoteLinkWarningEnabled).toBe(false);
  });

  it('ignores a saved value that is not a boolean', () => {
    const store = createTestStore();
    const bad = { linkWarningEnabled: 'false', remoteLinkWarningEnabled: 0 } as unknown as Partial<SessionData>;
    store.getState().loadSession(session({ workspaces: [], ...bad }));
    expect(store.getState().linkWarningEnabled).toBe(true);
    expect(store.getState().remoteLinkWarningEnabled).toBe(true);
  });

  it('is written by the session save', () => {
    const source = readSourceText(path.resolve(__dirname, '../../../components/Layout/AppLayout.tsx'));
    expect(source).toContain('linkWarningEnabled: state.linkWarningEnabled');
    expect(source).toContain('remoteLinkWarningEnabled: state.remoteLinkWarningEnabled');
  });
});
