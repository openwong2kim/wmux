import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { FleetPane } from '../fleet';
import { panesNeedingYou, pickNextNeedingYou, type NeedingYouEntry } from '../nextNeedingYou';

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
const ids = (entries: NeedingYouEntry[]) => entries.map((e) => e.pane.ptyId);
const entry = (ptyId: string, tier: number, stamp: number): NeedingYouEntry => ({ pane: pane(ptyId), tier, stamp });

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

  it('orders by when the pane stopped working, not by later terminal output', () => {
    const out = panesNeedingYou(
      [pane('a', { agentStatus: 'awaiting_input' }), pane('b', { agentStatus: 'awaiting_input' })],
      // a waited first; it printed after b started waiting.
      { surfaceActivityAt: { a: 100, b: 200 }, surfaceOutputAt: { a: 900 } } as Parameters<typeof panesNeedingYou>[1],
    );
    expect(ids(out)).toEqual(['a', 'b']);
  });

  it('leaves out running, idle and remote panes', () => {
    const out = ids(panesNeedingYou(panes, ctx));
    expect(out).not.toContain('busy');
    expect(out).not.toContain('idle');
    expect(out).not.toContain('remote-prompt');
  });
});

describe('pickNextNeedingYou', () => {
  const list = [entry('a', 0, 10), entry('b', 1, 20), entry('c', 2, 30)];
  const id = (e: NeedingYouEntry | null) => e?.pane.ptyId;

  it('starts at the first pane from a pane that is not waiting', () => {
    expect(id(pickNextNeedingYou(list, 'elsewhere'))).toBe('a');
    expect(id(pickNextNeedingYou(list, null))).toBe('a');
  });

  it('cycles: each press goes to the one after the focused pane, wrapping round', () => {
    expect(id(pickNextNeedingYou(list, 'a'))).toBe('b');
    expect(id(pickNextNeedingYou(list, 'b'))).toBe('c');
    expect(id(pickNextNeedingYou(list, 'c'))).toBe('a');
  });

  it('goes on past a finished turn that looking at it took off the list', () => {
    const before = [entry('p', 0, 10), entry('f1', 2, 20), entry('f2', 2, 30)];
    expect(id(pickNextNeedingYou(before, 'p'))).toBe('f1');
    // f1 was looked at: it left the list, and it is still the focused pane.
    const after = [entry('p', 0, 10), entry('f2', 2, 30)];
    expect(id(pickNextNeedingYou(after, 'f1', { tier: 2, stamp: 20, ptyId: 'f1' }))).toBe('f2');
    // Past the last one, round to the first.
    expect(id(pickNextNeedingYou([entry('p', 0, 10)], 'f2', { tier: 2, stamp: 30, ptyId: 'f2' }))).toBe('p');
  });

  it('goes on to a pane with the same wait, and between panes with no stamp', () => {
    const tied = panesNeedingYou(
      [pane('f2', { agentStatus: 'complete' }), pane('p', { agentStatus: 'awaiting_input' }), pane('f1', { agentStatus: 'complete' })],
      { surfaceActivityAt: { p: 10, f1: 20, f2: 20 } },
    );
    expect(ids(tied)).toEqual(['p', 'f1', 'f2']);
    const afterF1 = tied.filter((e) => e.pane.ptyId !== 'f1');
    expect(id(pickNextNeedingYou(afterF1, 'f1', { tier: 2, stamp: 20, ptyId: 'f1' }))).toBe('f2');
    const unstamped = panesNeedingYou(
      [pane('u2', { agentStatus: 'complete' }), pane('u1', { agentStatus: 'complete' })],
      {},
    );
    expect(ids(unstamped)).toEqual(['u1', 'u2']);
    expect(id(pickNextNeedingYou(unstamped.slice(1), 'u1', { tier: 2, stamp: 0, ptyId: 'u1' }))).toBe('u2');
  });

  it('ignores a stale cursor once the user has moved to another pane', () => {
    expect(id(pickNextNeedingYou(list, 'elsewhere', { tier: 1, stamp: 20, ptyId: 'gone' }))).toBe('a');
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
    vi.doMock('../../../hooks/useNotificationListener', () => ({ focusNotificationTarget: focus }));
    const { goToNextPaneNeedingYou } = await import('../../../utils/goToNextPaneNeedingYou');
    expect(goToNextPaneNeedingYou(0)).toBe(false);
    expect(pushToast).toHaveBeenCalledWith({ message: 'Nothing needs you right now', level: 'info' });
    expect(focus).not.toHaveBeenCalled();
  });

  it('focuses the waiting tab of the next pane, and closes Fleet', async () => {
    const focus = vi.fn(() => true);
    const setFleetViewVisible = vi.fn();
    vi.doMock('../../index', () => ({ useStore: { getState: () => ({ pushToast: vi.fn(), fleetViewVisible: true, setFleetViewVisible }) } }));
    vi.doMock('../nextNeedingYou', () => ({ selectNextPaneNeedingYou: () => ({ pane: pane('front', { attentionPtyId: 'back' }), tier: 0, stamp: 1 }) }));
    vi.doMock('../../../hooks/useNotificationListener', () => ({ focusNotificationTarget: focus }));
    const { goToNextPaneNeedingYou } = await import('../../../utils/goToNextPaneNeedingYou');
    expect(goToNextPaneNeedingYou(0)).toBe(true);
    // Onto Workspaces even from the Bots page, so the next press reads this pane.
    expect(focus).toHaveBeenCalledWith(expect.any(Function), { ptyId: 'back' }, { reveal: true });
    // Fleet closes, as its own row jump does.
    expect(setFleetViewVisible).toHaveBeenCalledWith(false);
  });
});
