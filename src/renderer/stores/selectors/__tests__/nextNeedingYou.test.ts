import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { FleetPane } from '../fleet';
import { panesNeedingYou, pickNextNeedingYou } from '../nextNeedingYou';

function pane(ptyId: string, overrides: Partial<FleetPane> = {}): FleetPane {
  return {
    workspaceId: `ws-${ptyId}`,
    workspaceName: ptyId,
    paneId: `p-${ptyId}`,
    surfaceId: `s-${ptyId}`,
    ptyId,
    agentStatus: 'idle',
    title: ptyId,
    surfaceType: 'terminal',
    isActivePane: true,
    unverifiable: false,
    ...overrides,
  };
}
const ids = (panes: FleetPane[]) => panes.map((p) => p.ptyId);

describe('panesNeedingYou', () => {
  const panes = [
    pane('done-new', { agentStatus: 'complete' }),
    pane('question', { agentStatus: 'waiting' }),
    pane('prompt-new', { agentStatus: 'awaiting_input' }),
    pane('busy', { agentStatus: 'running' }),
    pane('idle', { agentStatus: 'waiting' }),
    pane('done-old', { agentStatus: 'complete' }),
    pane('failed', { agentStatus: 'error' }),
    pane('prompt-old', { agentStatus: 'awaiting_input' }),
    pane('remote-prompt', { agentStatus: 'awaiting_input', remote: { hostId: 'h', hostLabel: 'H' } }),
  ];
  const ctx = {
    surfacePendingQuestion: { question: 'Which branch?' },
    surfaceActivityAt: {
      'prompt-new': 500, 'prompt-old': 100, question: 300, failed: 200,
      'done-new': 900, 'done-old': 50,
    },
  };

  it('orders prompts, then blocked or waiting agents, then unread turn ends, oldest first', () => {
    expect(ids(panesNeedingYou(panes, ctx))).toEqual([
      'prompt-old', 'prompt-new', 'failed', 'question', 'done-old', 'done-new',
    ]);
  });

  it('leaves out running, idle and remote panes', () => {
    const out = ids(panesNeedingYou(panes, ctx));
    expect(out).not.toContain('busy');
    expect(out).not.toContain('idle');
    expect(out).not.toContain('remote-prompt');
  });
});

describe('pickNextNeedingYou', () => {
  const list = [pane('a'), pane('b'), pane('c')];

  it('starts at the first pane from a pane that is not waiting', () => {
    expect(pickNextNeedingYou(list, 'elsewhere')?.ptyId).toBe('a');
    expect(pickNextNeedingYou(list, null)?.ptyId).toBe('a');
  });

  it('cycles: each press goes to the one after the focused pane, wrapping round', () => {
    expect(pickNextNeedingYou(list, 'a')?.ptyId).toBe('b');
    expect(pickNextNeedingYou(list, 'b')?.ptyId).toBe('c');
    expect(pickNextNeedingYou(list, 'c')?.ptyId).toBe('a');
  });

  it('returns nothing when nothing is waiting', () => {
    expect(pickNextNeedingYou([], 'a')).toBeNull();
  });
});

describe('goToNextPaneNeedingYou', () => {
  beforeEach(() => { vi.resetModules(); });

  it('shows a short toast and focuses nothing when nothing needs you', async () => {
    const pushToast = vi.fn();
    const focus = vi.fn(() => true);
    vi.doMock('../../index', () => ({ useStore: { getState: () => ({ pushToast }) } }));
    vi.doMock('../nextNeedingYou', () => ({ selectNextPaneNeedingYou: () => null }));
    vi.doMock('../../../hooks/useNotificationListener', () => ({ focusPaneByPtyId: focus }));
    const { goToNextPaneNeedingYou } = await import('../../../utils/goToNextPaneNeedingYou');
    expect(goToNextPaneNeedingYou(0)).toBe(false);
    expect(pushToast).toHaveBeenCalledWith({ message: 'Nothing needs you right now', level: 'info' });
    expect(focus).not.toHaveBeenCalled();
  });

  it('focuses the waiting tab of the next pane', async () => {
    const focus = vi.fn(() => true);
    vi.doMock('../../index', () => ({ useStore: { getState: () => ({ pushToast: vi.fn() }) } }));
    vi.doMock('../nextNeedingYou', () => ({ selectNextPaneNeedingYou: () => pane('front', { attentionPtyId: 'back' }) }));
    vi.doMock('../../../hooks/useNotificationListener', () => ({ focusPaneByPtyId: focus }));
    const { goToNextPaneNeedingYou } = await import('../../../utils/goToNextPaneNeedingYou');
    expect(goToNextPaneNeedingYou(0)).toBe(true);
    expect(focus).toHaveBeenCalledWith(expect.any(Function), 'back');
  });
});
