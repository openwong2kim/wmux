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


beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  // After an app restart the renderer has no task rows: the chip reads main's held list alone.
  useStore.setState({ heldDeliveries: [], workspaces: [workspace], a2aTasks: {} } as never);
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

  it('shows on the pane that sent the task whom it waits for from main\'s held list alone, with no task rows; no sender pane shows nothing', () => {
    act(() => root.render(<HeldDeliveryChip ptyId="pty-sender" paneId="pane-sender" />));
    act(() => useStore.getState().setHeldDeliveries([{ ptyId: 'pty-target', taskId: 't1', count: 1, fromPaneId: 'pane-sender', toName: 'B.worker' }, { ptyId: 'pty-target', taskId: 't2', count: 4 }]));
    expect(chip()?.textContent).toBe('1 held');
    expect(chip()?.dataset.heldSide).toBe('sender');
    expect(chip()?.title).toBe('Waiting for B.worker');
    act(() => useStore.getState().setHeldDeliveries([{ ptyId: 'pty-target', taskId: 't2', count: 4 }]));
    expect(chip()).toBeNull();
  });

  it('counts as sent only what waits for the other side, never a held entry on the sender pane itself, and names no one it does not know', () => {
    act(() => root.render(<HeldDeliveryChip ptyId="pty-other" paneId="pane-sender" />));
    // Held on the sender's own pane: that is not the task's other side.
    act(() => useStore.getState().setHeldDeliveries([{ ptyId: 'pty-sender', taskId: 't1', count: 2, fromPaneId: 'pane-sender', toName: 'B.worker' }]));
    expect(chip()).toBeNull();
    act(() => useStore.getState().setHeldDeliveries([{ ptyId: 'pty-target', taskId: 't3', count: 1, fromPaneId: 'pane-sender' }]));
    expect(chip()?.title).toBe('Waiting for the other pane');
  });

  it('shows the sender side only on the tab that sent the task', () => {
    act(() => root.render(<HeldDeliveryChip ptyId="pty-sender" paneId="pane-sender" surfaceId="s-other" />));
    act(() => useStore.getState().setHeldDeliveries([{ ptyId: 'pty-target', taskId: 't1', count: 1, fromPaneId: 'pane-sender', fromSurfaceId: 's-pty-sender', toName: 'B.worker' }]));
    expect(chip()).toBeNull();
    act(() => root.render(<HeldDeliveryChip ptyId="pty-sender" paneId="pane-sender" surfaceId="s-pty-sender" />));
    expect(chip()?.title).toBe('Waiting for B.worker');
  });

  it('a tab with messages held for it and messages it sent shows both waits', () => {
    act(() => root.render(<HeldDeliveryChip ptyId="pty-sender" paneId="pane-sender" surfaceId="s-pty-sender" />));
    act(() => useStore.getState().setHeldDeliveries([
      { ptyId: 'pty-sender', taskId: 't9', count: 2 },
      { ptyId: 'pty-target', taskId: 't1', count: 1, fromPaneId: 'pane-sender', toName: 'B.worker' },
    ]));
    expect(chip()?.textContent).toBe('2 held · 1 sent');
    expect(chip()?.dataset.heldSide).toBe('both');
    expect(chip()?.title).toBe('2 messages wait to be typed here; wmux types them when the agent can take them. Waiting for B.worker');
  });

  it('text of wmux in the input box: the chip says one Enter sends it, for a notice, a stored message, and with others behind it', () => {
    act(() => root.render(<HeldDeliveryChip ptyId="pty-target" paneId="pane-target" />));
    const words = 'A message from wmux is in the input box. Press Enter to send it.';
    for (const held of [
      [{ ptyId: 'pty-target', taskId: '', count: 1, inBox: true as const }],
      [{ ptyId: 'pty-target', taskId: 't1', count: 1, inBox: true as const }, { ptyId: 'pty-target', taskId: 't2', count: 2 }],
    ]) {
      act(() => useStore.getState().setHeldDeliveries(held));
      expect(chip()?.textContent).toBe('Press Enter to send');
      expect(chip()?.title).toBe(words);
    }
    // Out of the box: the ones behind it wait as before.
    act(() => useStore.getState().setHeldDeliveries([{ ptyId: 'pty-target', taskId: 't2', count: 2 }]));
    expect(chip()?.textContent).toBe('2 held');
    // Another pane's box is not this pane's.
    act(() => useStore.getState().setHeldDeliveries([{ ptyId: 'pty-other', taskId: '', count: 1, inBox: true }]));
    expect(chip()).toBeNull();
  });
});
