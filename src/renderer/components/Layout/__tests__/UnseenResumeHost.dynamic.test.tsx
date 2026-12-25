// @vitest-environment jsdom
//
// "After a restart" means every agent of an opted-in workspace, also one in a
// pane nothing mounts: a workspace outside the multiview grid on screen, or a
// stashed pane. Runs the real automatic resume (useAutoResume) over a stand-in
// for the terminal.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createLeafPane, createWorkspace, type PaneLeaf, type Workspace } from '../../../../shared/types';

const mounted: string[] = [];
let created = '';
vi.mock('../../Terminal/Terminal', async () => {
  const { useEffect } = await import('react');
  return {
    default: function TerminalMock({ ptyId, surfaceId, onPtyCreated }: { ptyId?: string; surfaceId: string; onPtyCreated: (id: string) => void }) {
      useEffect(() => {
        mounted.push(surfaceId);
        return () => { mounted.splice(mounted.indexOf(surfaceId), 1); };
      }, [surfaceId]);
      useEffect(() => {
        if (ptyId) useStore.getState().markPtyReady(ptyId);
        else if (created) onPtyCreated(created);
      }, [ptyId]);
      return null;
    },
  };
});

import { UNSEEN_RESUME_LIMIT, UNSEEN_RESUME_TIMEOUT_MS, UnseenResumeHost } from '../UnseenResumeHost';
import { forgetAutoResumeClaims } from '../../Pane/Pane';
import { useStore } from '../../../stores';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sid = (n: number) => `0c8f6a52-6c1b-4b6e-9a51-2f0d3c4b5a${String(n).padStart(2, '0')}`;
const binding = (n: number) => ({ agent: 'claude', sessionId: sid(n), cwd: '/repo', ts: 1 });
type Listed = { id: string; state?: string; resumeAgent?: string; resumeBinding?: unknown; holdReason?: string };

let root: Root;
let host: HTMLDivElement;
let list: ReturnType<typeof vi.fn>;
let writeLaunch: ReturnType<typeof vi.fn>;
let sessions: Listed[];
let connected: ((info?: { replaced?: boolean }) => void) | undefined;

function leaf(n: number, ptyId = `p${n}`): PaneLeaf {
  const pane = createLeafPane();
  pane.surfaces = [{ id: `s${n}`, ptyId, title: '', shell: 'zsh', cwd: '/repo' }];
  pane.activeSurfaceId = `s${n}`;
  return pane;
}
function workspace(name: string, pane: PaneLeaf, choice?: boolean): Workspace {
  const ws = createWorkspace(name);
  ws.rootPane = pane;
  ws.activePaneId = pane.id;
  if (choice !== undefined) ws.resumeAgentsOnStart = choice;
  return ws;
}
/** `front` and `beside` fill the grid; the others are outside it. */
function seed(others: Workspace[], offers: number[], extra: Record<string, unknown> = {}): Workspace {
  const front = workspace('front', leaf(90, ''));
  const beside = workspace('beside', leaf(91, ''));
  sessions = offers.map((n) => ({ id: `p${n}`, state: 'attached', resumeAgent: 'claude', resumeBinding: binding(n) }));
  act(() => useStore.setState({
    workspaces: [front, beside, ...others],
    activeWorkspaceId: front.id,
    multiviewIds: [front.id, beside.id],
    resumeHintByPtyId: Object.fromEntries(offers.map((n) => [`p${n}`, 'claude'])),
    resumeBindingByPtyId: Object.fromEntries(offers.map((n) => [`p${n}`, binding(n)])),
    ...extra,
  } as never));
  return front;
}
const mount = () => act(async () => { root.render(<UnseenResumeHost />); });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const lines = () => writeLaunch.mock.calls.map(([ptyId, line]) => `${ptyId}: ${line}`);
const ownLine = (n: number) => `p${n}: claude --resume ${sid(n)}`;

beforeEach(() => {
  vi.useFakeTimers();
  useStore.setState({ ...useStore.getInitialState(), paneGate: 'ready' } as never);
  forgetAutoResumeClaims();
  created = '';
  connected = undefined;
  writeLaunch = vi.fn().mockResolvedValue(undefined);
  list = vi.fn(async () => sessions);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    pty: { list, writeLaunch },
    daemon: { onConnected: (cb: typeof connected) => { connected = cb; return () => undefined; } },
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('UnseenResumeHost', () => {
  it('resumes a workspace outside the grid without showing it, and lets its terminal go', async () => {
    seed([workspace('marked', leaf(1), true), workspace('unmarked', leaf(2))], [1, 2]);
    await mount();
    expect(mounted).toEqual(['s1']);
    await pass(500);
    expect(lines()).toEqual([ownLine(1)]);
    expect(mounted).toEqual([]);
  });

  it('the app setting brings every unseen agent back, but not one in an excluded workspace', async () => {
    seed([workspace('a', leaf(1)), workspace('out', leaf(2), false)], [1, 2], { claudeResumeOnStart: true });
    await mount();
    await pass(500);
    expect(lines()).toEqual([ownLine(1)]);
  });

  it('resumes a stashed pane of the workspace on screen, also the terminal beside its focused browser', async () => {
    const stashed = leaf(1);
    stashed.surfaces.push({ id: 'web', ptyId: '', title: '', shell: '', cwd: '', surfaceType: 'browser' });
    stashed.activeSurfaceId = 'web';
    const front = seed([], [1]);
    act(() => useStore.setState((s) => {
      const ws = s.workspaces.find((w) => w.id === front.id)!;
      ws.resumeAgentsOnStart = true;
      ws.stashedPanes = [{ pane: stashed, stashedAt: 1 }] as never;
    }));
    await mount();
    await pass(500);
    expect(lines()).toEqual([ownLine(1)]);
  });

  it('mounts nothing for a plain shell, a conversation without an exact id, or an agent still running', async () => {
    const all = [1, 2, 3].map((n) => workspace(`w${n}`, leaf(n), true));
    seed(all, [2, 3], { agentAliveByPtyId: { p3: true } });
    act(() => useStore.setState((s) => { s.resumeBindingByPtyId.p2 = { ...binding(2), sessionId: 'latest' } as never; }));
    await mount();
    await pass(500);
    expect(mounted).toEqual([]);
    expect(writeLaunch).not.toHaveBeenCalled();
  });

  it('leaves mounted panes to themselves', async () => {
    seed([workspace('marked', leaf(1), true)], [1], { multiviewIds: [] });
    await mount();
    await pass(500);
    expect(mounted).toEqual([]);
  });

  it('a choice made after the start is for the next one, until another daemon recovers the panes', async () => {
    const marked = workspace('later', leaf(1));
    seed([marked], [1]);
    await mount();
    act(() => useStore.getState().setWorkspaceResumeAgents(marked.id, true));
    await pass(500);
    expect(mounted).toEqual([]);
    expect(writeLaunch).not.toHaveBeenCalled();

    // The next daemon: AppLayout voids the claims, the host its answers.
    forgetAutoResumeClaims();
    await act(async () => { connected?.({ replaced: true }); });
    await pass(500);
    expect(lines()).toEqual([ownLine(1)]);
  });

  it('starts a few at a time, and one that does not resume gives its place up', async () => {
    const count = UNSEEN_RESUME_LIMIT + 1;
    const all = Array.from({ length: count }, (_, i) => workspace(`w${i + 1}`, leaf(i + 1), true));
    seed(all, all.map((_, i) => i + 1));
    writeLaunch.mockImplementation(() => new Promise(() => undefined)); // the line never goes out
    await mount();
    expect(mounted).toHaveLength(UNSEEN_RESUME_LIMIT);
    await pass(UNSEEN_RESUME_TIMEOUT_MS + 10);
    expect(mounted).toEqual([`s${count}`]);
  });

  it('starts a replaced session of an unseen pane and resumes in the new shell', async () => {
    const pane = leaf(1, '');
    pane.surfaces[0].pendingRecovery = { sourceSessionId: 'dead', cwd: '/repo', resumeAgent: 'claude', resumeBinding: binding(1) } as never;
    seed([workspace('marked', pane, true)], []);
    created = 'p1';
    sessions = [{ id: 'p1', state: 'attached' }];
    await mount();
    await pass(500);
    expect(lines()).toEqual([ownLine(1)]);
    expect(mounted).toEqual([]);
  });

  it('starts a stored session only for an exact conversation, and asks for them only when it could matter', async () => {
    seed([workspace('a', leaf(1), true), workspace('b', leaf(2), true), workspace('c', leaf(3), true)], []);
    sessions = [
      { id: 'p1', state: 'suspended', resumeBinding: binding(1) },
      { id: 'p2', state: 'suspended' },
      { id: 'p3', state: 'suspended', resumeBinding: binding(3), holdReason: 'terminal-core-missing' },
    ];
    await mount();
    expect(list).toHaveBeenCalledWith({ includeSuspended: true });
    expect(mounted).toEqual(['s1']);
  });

  it('does not ask for stored sessions while no unseen workspace is opted in', async () => {
    seed([workspace('a', leaf(1))], []);
    await mount();
    expect(list).not.toHaveBeenCalled();
  });
});
