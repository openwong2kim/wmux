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
let throwing = '';
vi.mock('../../Terminal/Terminal', async () => {
  const { useEffect } = await import('react');
  return {
    default: function TerminalMock({ ptyId, surfaceId, onPtyCreated }: { ptyId?: string; surfaceId: string; onPtyCreated: (id: string) => void }) {
      if (surfaceId === throwing) throw new Error('no renderer');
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

import { UNSEEN_RESUME_LIMIT, UNSEEN_RESUME_SETTLE_MS, UNSEEN_RESUME_TIMEOUT_MS, UnseenResumeHost } from '../UnseenResumeHost';
import { forgetAutoResumeClaims, useAutoResume } from '../../Pane/Pane';
import { splitShownTerminal } from '../../Pane/surfaceKinds';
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
let daemonUp: boolean;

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
  throwing = '';
  daemonUp = true;
  connected = undefined;
  writeLaunch = vi.fn().mockResolvedValue(undefined);
  list = vi.fn(async () => sessions);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    pty: { list, writeLaunch },
    daemon: { whenReady: async () => ({ connected: daemonUp }), onDisconnected: () => () => undefined, onConnected: (cb: typeof connected) => { connected = cb; return () => undefined; } },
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
    // The terminal answers the queries the agent starts with, so it stays a while.
    expect(mounted).toEqual(['s1']);
    await pass(UNSEEN_RESUME_SETTLE_MS);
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

  it('a typed line gives the place on while its terminal stays', async () => {
    const count = UNSEEN_RESUME_LIMIT + 1;
    const all = Array.from({ length: count }, (_, i) => workspace(`w${i + 1}`, leaf(i + 1), true));
    seed(all, all.map((_, i) => i + 1));
    await mount();
    await pass(500);
    expect(mounted).toHaveLength(count);
    await pass(500);
    expect(lines()).toHaveLength(count);
  });

  it('a terminal that throws gives its place up too', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const all = Array.from({ length: UNSEEN_RESUME_LIMIT + 1 }, (_, i) => workspace(`w${i + 1}`, leaf(i + 1), true));
    seed(all, all.map((_, i) => i + 1));
    writeLaunch.mockImplementation(() => new Promise(() => undefined));
    throwing = 's1';
    await mount();
    expect(mounted).not.toContain(`s${UNSEEN_RESUME_LIMIT + 1}`);
    await pass(UNSEEN_RESUME_TIMEOUT_MS + 10);
    expect(mounted).toContain(`s${UNSEEN_RESUME_LIMIT + 1}`);
    log.mockRestore();
  });

  it('mounts each pane once when another daemon connects while some still wait', async () => {
    const all = Array.from({ length: UNSEEN_RESUME_LIMIT + 1 }, (_, i) => workspace(`w${i + 1}`, leaf(i + 1), true));
    seed(all, all.map((_, i) => i + 1));
    writeLaunch.mockImplementation(() => new Promise(() => undefined));
    await mount();
    forgetAutoResumeClaims();
    await act(async () => { connected?.({ replaced: true }); });
    await pass(UNSEEN_RESUME_TIMEOUT_MS + 10);
    expect(new Set(mounted).size).toBe(mounted.length);
  });

  it('a waiting pane the person opens is left to itself for good', async () => {
    const marked = workspace('marked', leaf(1), true);
    seed([marked], [1]);
    writeLaunch.mockImplementation(() => new Promise(() => undefined));
    await mount();
    const grid = useStore.getState().multiviewIds;
    act(() => useStore.setState({ multiviewIds: [...grid, marked.id] }));
    expect(mounted).toEqual([]);
    act(() => useStore.setState({ multiviewIds: grid }));
    await pass(500);
    expect(mounted).toEqual([]);
  });

  it('types the line once for a parked workspace whose browser keeps its panes mounted', async () => {
    // Cold-park leaves such a pane tree mounted and only takes its terminals
    // away, so the pane's own resume and the host's both run for the pty.
    const pane = leaf(1);
    pane.surfaces.push({ id: 'web', ptyId: '', title: '', shell: '', cwd: '', surfaceType: 'browser' });
    const mixed = workspace('mixed', pane, true);
    seed([mixed], [1], { multiviewIds: [], parkedWorkspaceIds: { [mixed.id]: true } });
    function OwnPane() {
      const ws = useStore((s) => s.workspaces.find((w) => w.id === mixed.id))!;
      const own = ws.rootPane as PaneLeaf;
      useAutoResume(own, ws, splitShownTerminal(own));
      return null;
    }
    // Main reads the screen before it types, so the offer still stands when
    // the second one gets there: only the claim keeps it from typing.
    writeLaunch.mockImplementation(() => new Promise<void>((done) => { setTimeout(done, 1_000); }));
    await act(async () => { root.render(<><OwnPane /><UnseenResumeHost /></>); });
    expect(mounted).toEqual(['s1']);
    await pass(5_000);
    expect(lines()).toEqual([ownLine(1)]);
  });

  it('a pane on offer before its shell is ready keeps the choice of that moment', async () => {
    const shown = workspace('shown', leaf(1));
    seed([shown], [1]);
    function OwnPane() {
      const ws = useStore((s) => s.workspaces.find((w) => w.id === shown.id))!;
      const own = ws.rootPane as PaneLeaf;
      useAutoResume(own, ws, splitShownTerminal(own));
      return null;
    }
    await act(async () => { root.render(<OwnPane />); });
    act(() => useStore.getState().setWorkspaceResumeAgents(shown.id, true));
    act(() => useStore.setState((s) => { s.ptyReadyByPtyId.p1 = true as never; }));
    await pass(5_000);
    expect(lines()).toEqual([]);
  });

  it('gives no place to a conversation whose folder is gone, or to a supervised pane', async () => {
    seed([workspace('gone', leaf(1), true), workspace('supervised', leaf(2), true)], [1, 2], {
      supervisionByPtyId: { p2: { status: 'armed', restartCount: 0 } },
    });
    act(() => useStore.setState((s) => { s.resumeBindingByPtyId.p1 = { ...binding(1), cwdMissing: true } as never; }));
    await mount();
    expect(mounted).toEqual([]);
  });

  it('mounts nothing without a daemon: a local session would lose its output', async () => {
    daemonUp = false;
    seed([workspace('marked', leaf(1), true)], [1]);
    await mount();
    await pass(500);
    expect(mounted).toEqual([]);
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
  });

  it('stays with a pane whose session dies while it is mounted, and resumes in the new shell', async () => {
    const marked = workspace('marked', leaf(1), true);
    seed([marked], [1]);
    created = 'p1b';
    await mount();
    expect(mounted).toEqual(['s1']);
    sessions = [{ id: 'p1b', state: 'attached' }];
    act(() => {
      useStore.getState().stageDeadPaneRecovery('s1', { sourceSessionId: 'p1', cwd: '/repo', resumeAgent: 'claude', resumeBinding: binding(1) } as never, 'p1');
      useStore.getState().updateSurfacePtyId((marked.rootPane as PaneLeaf).id, 's1', '');
    });
    await pass(500);
    expect(lines()).toEqual([`p1b: claude --resume ${sid(1)}`]);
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

  it('asks again when the list of stored sessions fails', async () => {
    seed([workspace('a', leaf(1), true)], []);
    sessions = [{ id: 'p1', state: 'suspended', resumeBinding: binding(1) }];
    list.mockRejectedValueOnce(new Error('timeout'));
    await mount();
    expect(mounted).toEqual([]);
    await pass(1_100);
    expect(mounted).toEqual(['s1']);
  });

  it('does not ask for stored sessions while no unseen workspace is opted in', async () => {
    seed([workspace('a', leaf(1))], []);
    await mount();
    expect(list).not.toHaveBeenCalled();
  });
});
