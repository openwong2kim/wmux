// @vitest-environment jsdom
//
// #3275: a chat-v2 chat's state reaches the sidebar roster, Fleet, fleet.triage
// and its tab through METADATA_UPDATE, as a terminal agent's does: the daemon's
// chat host publishes it and main relays it (DaemonNotificationRouter
// applyChatPaneState). Driven through the REAL listener and the REAL store with
// the payloads main sends; no view is mounted and nothing polls.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useNotificationListener } from '../../../hooks/useNotificationListener';
import { useStore } from '../../../stores';
import { selectFleetPanes, surfaceAttentionStatus } from '../../../stores/selectors/fleet';
import { selectWorkspaceAgentRoster } from '../../../stores/selectors/workspaceAgentRoster';
import { buildFleetTriage } from '../../../utils/fleetTriage';
import { clearSurfaceAgentsKnownGone } from '../../../utils/agentRowLiveness';
import { agentRow } from '../../../../shared/agentIdentity';
import type { ChatV2Agent } from '../../../../shared/chatv2/ipc';
import type { AgentStatus, MetadataUpdatePayload, Pane, Surface, Workspace } from '../../../../shared/types';
import { chatHoldsPane, chatTabLabel } from '../status';
import { useShowsChatV2 } from '../ChatSurface';
import { forgetKnownBinding, setKnownBinding } from '../controller';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PTY = 'daemon-chat';
const CLAUDE = agentRow('claude')!.display;
const CODEX = agentRow('codex')!.display;

let container: HTMLDivElement;
let root: Root;
let metaCb: ((payload: MetadataUpdatePayload) => void) | undefined;
const sub = () => vi.fn(() => vi.fn());

const surface = (patch: Partial<Surface> = {}): Surface => ({
  id: 'surf', ptyId: PTY, title: 'Zsh', shell: 'zsh', cwd: '/repo', surfaceType: 'terminal', viewMode: 'chat', ...patch,
});
const workspace = (): Workspace => ({
  id: 'ws', name: 'ws',
  rootPane: { id: 'pane', type: 'leaf', surfaces: [surface()], activeSurfaceId: 'surf' } as Pane,
  activePaneId: 'pane',
});

/** What main broadcasts for a chat pane's state (applyChatPaneState). */
function held(status: AgentStatus, agent: ChatV2Agent = 'claude'): MetadataUpdatePayload {
  return { ptyId: PTY, agentStatus: status, agentName: agentRow(agent)!.display, agentSlug: agent, chatHolds: agent, daemonTurnOpen: status === 'running' };
}
const released = (): MetadataUpdatePayload => ({ ptyId: PTY, agentStatus: 'idle', chatHolds: '', daemonTurnOpen: false });
const push = (payload: MetadataUpdatePayload) => act(() => { metaCb!(payload); });

const state = () => useStore.getState();
const rosterRow = () => selectWorkspaceAgentRoster(state(), 'ws').rows.find((r) => r.ptyId === PTY);
const fleetPane = () => selectFleetPanes(state()).find((p) => p.ptyId === PTY);
const triage = () => buildFleetTriage(state(), {}, Date.now());

beforeEach(() => {
  metaCb = undefined;
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: 'darwin',
    window: { flashFrame: vi.fn() },
    notification: {
      onNew: sub(), onFocusRequest: sub(), onCwdChanged: sub(), onTitleChanged: sub(), onGitBranchChanged: sub(),
      onInitialCmdExhausted: sub(), listenerReady: vi.fn(), showOsToast: vi.fn(),
    },
    metadata: {
      onUpdate: vi.fn((cb: (payload: MetadataUpdatePayload) => void) => { metaCb = cb; return vi.fn(); }),
      resolveAgent: vi.fn(() => Promise.resolve(null)),
    },
    signalHealth: { onUpdate: sub() },
    usage: { onUpdate: sub(), setEnabled: vi.fn() },
  };
  useStore.setState({
    workspaces: [workspace()],
    activeWorkspaceId: 'ws',
    surfaceAgentStatus: {},
    surfaceAgent: {},
    surfaceActivityAt: {},
    surfaceTurnOpenAt: {},
    surfaceTurnEndAt: {},
    surfacePendingQuestion: {},
    surfaceChatHolds: {},
    // The anchor shell idles at its prompt under a chat: OSC 133 says so.
    commandRunningByPtyId: { [PTY]: false },
    agentAliveByPtyId: {},
    agentClockMs: Date.now(),
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  function Harness(): null {
    useNotificationListener();
    return null;
  }
  act(() => { root.render(React.createElement(Harness)); });
});
afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
  vi.useRealTimers();
});

describe('a chat pane\'s state from the daemon', () => {
  it('needs-you everywhere, then running once answered, then finished', () => {
    push(held('awaiting_input'));
    expect(surfaceAttentionStatus(state(), PTY)).toBe('awaiting_input');
    expect(rosterRow()).toMatchObject({ agentName: CLAUDE, status: 'awaiting_input', needsAttention: true });
    expect(fleetPane()?.agentStatus).toBe('awaiting_input');
    expect(triage().needsYou).toEqual([expect.objectContaining({ ptyId: PTY, reason: 'input', agentName: CLAUDE })]);

    push(held('running'));
    expect(surfaceAttentionStatus(state(), PTY)).toBeUndefined();
    expect(rosterRow()).toMatchObject({ status: 'running', needsAttention: false });
    expect(triage().running).toEqual([expect.objectContaining({ ptyId: PTY, reason: 'running' })]);

    push(held('complete'));
    expect(fleetPane()?.agentStatus).toBe('complete');
    expect(triage().finished).toEqual([expect.objectContaining({ ptyId: PTY, reason: 'complete' })]);
    expect(state().surfaceTurnOpenAt[PTY]).toBeUndefined();
  });

  it('survives the liveness poll that drops agents from a pane whose shell is at its prompt', () => {
    push(held('awaiting_input'));
    expect(chatHoldsPane(PTY)).toBe(true);
    clearSurfaceAgentsKnownGone({ [PTY]: false }, { [PTY]: false }, Date.now());
    expect(surfaceAttentionStatus(state(), PTY)).toBe('awaiting_input');
    expect(rosterRow()?.agentName).toBe(CLAUDE);
  });

  it('a long turn the daemon keeps publishing stays verifiable in Fleet', () => {
    vi.useFakeTimers();
    useStore.setState({ commandRunningByPtyId: {} });
    push(held('running'));
    for (let minute = 0; minute < 40; minute++) {
      vi.advanceTimersByTime(60_000);
      // The daemon's running refresh (CHATV2_RUNNING_REFRESH_MS).
      push(held('running'));
      state().bumpAgentClock();
    }
    expect(fleetPane()).toMatchObject({ agentStatus: 'running', unverifiable: false });
  });

  it('names a Codex chat from its registry row, and leaves the pane when the chat lets go of it', () => {
    push(held('running', 'codex'));
    expect(rosterRow()).toMatchObject({ agentName: CODEX, status: 'running' });
    push(released());
    expect(chatHoldsPane(PTY)).toBe(false);
    expect(state().surfaceAgent[PTY]).toBeUndefined();
    expect(state().surfaceTurnOpenAt[PTY]).toBeUndefined();
    expect(rosterRow()).toBeUndefined();
  });

  it('a release for a pane no chat held leaves its terminal agent alone', () => {
    state().setSurfaceAgent(PTY, CLAUDE, 'running');
    push({ ptyId: PTY, chatHolds: '' });
    expect(state().surfaceAgent[PTY]?.name).toBe(CLAUDE);
  });

  it('names a chat view tab after its agent, only while the chat holds the pane in chat view', () => {
    expect(chatTabLabel(surface(), true)).toBeUndefined();
    push(held('idle'));
    expect(chatTabLabel(surface(), true)).toBe(CLAUDE);
    push(held('idle', 'codex'));
    expect(chatTabLabel(surface(), true)).toBe(CODEX);
    expect(chatTabLabel(surface({ viewMode: 'terminal' }), true)).toBeUndefined();
    expect(chatTabLabel(surface(), false)).toBeUndefined();
    expect(chatTabLabel(surface({ userName: 'mine' }), true)).toBeUndefined();
    push(released());
    expect(chatTabLabel(surface(), true)).toBeUndefined();
    expect(state().workspaces[0].rootPane).toMatchObject({ surfaces: [{ title: 'Zsh' }] });
  });

  it('a new chat\'s state landing before its binding keeps the chat view (the first message is not dropped)', () => {
    let shows: boolean | undefined;
    const viewRoot = createRoot(document.createElement('div'));
    function View(): null {
      shows = useShowsChatV2(PTY, true, 'chat');
      return null;
    }
    // No OSC 133 from the anchor shell (no shell integration): nothing says its prompt is idle.
    useStore.setState({ commandRunningByPtyId: {} });
    // The pane's host said "no record": the empty chat composer, which creates the chat on send.
    act(() => setKnownBinding(PTY, null));
    act(() => { viewRoot.render(React.createElement(View)); });
    expect(shows).toBe(true);
    // The daemon publishes the new chat before the composer's controller hears of its binding.
    push(held('running'));
    expect(shows).toBe(true);
    // A TUI agent someone started in the pane (no chat holds it) still takes the view.
    push(released());
    act(() => {
      state().setSurfaceAgent(PTY, CLAUDE, 'running');
      useStore.setState({ commandRunningByPtyId: { [PTY]: true }, agentAliveByPtyId: { [PTY]: true } });
    });
    expect(shows).toBe(false);
    act(() => { viewRoot.unmount(); });
    forgetKnownBinding(PTY);
  });
});
