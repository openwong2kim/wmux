// @vitest-environment jsdom
// The held chip: the target pane says how many messages wait to be typed
// there, the pane that sent the task whom it waits for, and neither shows
// once nothing is held.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useStore } from '../../../stores';
import HeldDeliveryChip from '../HeldDeliveryChip';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const leaf = (id: string, ptyId: string) => ({ type: 'leaf', id, activeSurfaceId: `s-${ptyId}`, surfaces: [{ id: `s-${ptyId}`, ptyId, title: '', shell: '', cwd: '' }] });
const workspace = { id: 'ws-a', name: 'A', rootPane: { type: 'branch', id: 'root', direction: 'horizontal', sizes: [50, 50], children: [leaf('pane-sender', 'pty-sender'), leaf('pane-target', 'pty-target')] } };

const task = (id: string, fromPaneId?: string, displayName: string | undefined = 'B.worker') => ({
  id,
  status: { state: 'submitted' },
  history: [],
  metadata: {
    title: id,
    from: { workspaceId: 'ws-a', name: 'A', ...(fromPaneId ? { paneId: fromPaneId } : {}) },
    to: { workspaceId: 'ws-b', name: 'B', ...(displayName ? { displayName } : {}) },
    createdAt: '2026-12-11T00:00:00Z',
    updatedAt: '2026-12-11T00:00:00Z',
  },
});

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useStore.setState({ heldDeliveries: [], workspaces: [workspace], a2aTasks: { t1: task('t1', 'pane-sender'), t2: task('t2'), t3: task('t3', 'pane-sender', '') } } as never);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const chip = () => container.querySelector('[data-testid="held-deliveries-chip"]') as HTMLElement | null;

describe('HeldDeliveryChip', () => {
  it('shows on the target pane while messages wait there, and goes when none do', () => {
    act(() => root.render(<HeldDeliveryChip ptyId="pty-target" paneId="pane-target" />));
    expect(chip()).toBeNull();
    act(() => useStore.getState().setHeldDeliveries([{ ptyId: 'pty-target', taskId: 't1', count: 2 }, { ptyId: 'pty-target', taskId: 't2', count: 1 }]));
    expect(chip()?.textContent).toBe('3 held');
    expect(chip()?.dataset.heldSide).toBe('target');
    expect(chip()?.title).toBe('3 messages wait to be typed here; wmux types them when the agent can take them.');
    act(() => useStore.getState().setHeldDeliveries([{ ptyId: 'pty-target', taskId: 't1', count: 1 }]));
    expect(chip()?.title).toBe('1 message waits to be typed here; wmux types it when the agent can take it.');
    act(() => useStore.getState().setHeldDeliveries([]));
    expect(chip()).toBeNull();
  });

  it('shows on the pane that sent the task whom it waits for; a task with no sender pane shows nothing', () => {
    act(() => root.render(<HeldDeliveryChip ptyId="pty-sender" paneId="pane-sender" />));
    act(() => useStore.getState().setHeldDeliveries([{ ptyId: 'pty-target', taskId: 't1', count: 1 }, { ptyId: 'pty-target', taskId: 't2', count: 4 }]));
    expect(chip()?.textContent).toBe('1 held');
    expect(chip()?.dataset.heldSide).toBe('sender');
    expect(chip()?.title).toBe('Waiting for B.worker');
    act(() => useStore.getState().setHeldDeliveries([{ ptyId: 'pty-target', taskId: 't2', count: 4 }]));
    expect(chip()).toBeNull();
  });

  it('counts as sent only what waits for the other side, never a held entry on the sender pane itself, and names no one it does not know', () => {
    act(() => root.render(<HeldDeliveryChip ptyId="pty-other" paneId="pane-sender" />));
    // Held on the sender's own pane: that is not the task's other side.
    act(() => useStore.getState().setHeldDeliveries([{ ptyId: 'pty-sender', taskId: 't1', count: 2 }]));
    expect(chip()).toBeNull();
    act(() => useStore.getState().setHeldDeliveries([{ ptyId: 'pty-target', taskId: 't3', count: 1 }]));
    expect(chip()?.title).toBe('Waiting for the other pane');
  });
});
