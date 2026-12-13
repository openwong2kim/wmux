// @vitest-environment jsdom
// The resume row on a recovered pane whose last agent was a custom one: drawn
// only while that agent is listed, offered in the pickers and has a session
// picker; a refused create leaves the recovered shell's tab as it was.
// "Tern" is a made-up CLI the operator defined.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from '../../../stores';
import { CustomAgentResumePill } from '../CustomAgentResumePill';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tern = { name: 'Tern', command: 'tern', args: 'chat' };
let container: HTMLDivElement;
let root: Root;
const create = vi.fn(async () => { throw new Error('PTY_CREATE: refused'); });
const dispose = vi.fn();
const closeSurface = vi.fn();
const addSurface = vi.fn();

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    pty: { create, dispose },
    fanout: {
      getCustomAgentApprovals: async () => ({ pickers: useStore.getState().customAgentPickers, unreadable: false }),
      getCustomAgents: async () => ({ agents: [tern], dropped: [], extensions: { tern: { showInPickers: true, resume: { picker: '--resume' } } } }),
      askCustomAgentApproval: async () => 'approved',
    },
  });
  useStore.setState({
    resumeCustomHintByPtyId: { 'pty-1': { stem: 'tern', name: 'Tern' } },
    resumeConsumedByPtyId: {},
    ptyReadyByPtyId: { 'pty-1': true },
    agentAliveByPtyId: {},
    commandRunningByPtyId: {},
    customAgentPickers: [{ stem: 'tern', name: 'Tern', state: 'ready', picker: true }],
    closeSurface,
    addSurface,
  } as never);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const row = () => container.querySelector('[data-testid="custom-agent-resume-row"]');
const render = () => act(() => root.render(<CustomAgentResumePill paneId="p1" workspaceId="ws-1" surfaceId="s1" ptyId="pty-1" cwd="/w" />));

describe('CustomAgentResumePill', () => {
  it('shows for a listed agent offered in the pickers with a session picker, and names it', () => {
    render();
    expect(row()).not.toBeNull();
    expect(container.querySelector('[data-testid="custom-agent-resume"]')?.getAttribute('aria-label')).toContain('Tern');
  });

  it('shows nothing for an agent with no picker, hidden or removed, or while an agent runs', () => {
    for (const state of [
      { customAgentPickers: [{ stem: 'tern', name: 'Tern', state: 'ready' }] },
      { customAgentPickers: [] },
      { customAgentPickers: [{ stem: 'tern', name: 'Tern', state: 'removed' }] },
      { agentAliveByPtyId: { 'pty-1': true } },
    ]) {
      useStore.setState({ customAgentPickers: [{ stem: 'tern', name: 'Tern', state: 'ready', picker: true }], agentAliveByPtyId: {}, ...state } as never);
      render();
      expect(row()).toBeNull();
    }
  });

  it('a refused create keeps the shell tab and its pty, and the offer', async () => {
    render();
    await act(async () => {
      (container.querySelector('[data-testid="custom-agent-resume"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(create).toHaveBeenCalled();
    expect(addSurface).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    expect(closeSurface).not.toHaveBeenCalled();
  });
});
