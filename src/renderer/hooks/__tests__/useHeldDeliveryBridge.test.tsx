// @vitest-environment jsdom
// The held-delivery bridge: a list older than a push or a newer list never
// overwrites it, and nothing lands after unmount.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from '../../stores';
import { useHeldDeliveryBridge } from '../useHeldDeliveryBridge';
import type { HeldDeliveryCount } from '../../../shared/heldDelivery';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const lists: Array<(counts: HeldDeliveryCount[]) => void> = [];
let push: (counts: HeldDeliveryCount[]) => void = () => undefined;
let reconnect: () => void = () => undefined;

function Probe() {
  useHeldDeliveryBridge();
  return null;
}

beforeEach(() => {
  lists.length = 0;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  vi.stubGlobal('electronAPI', {
    heldDeliveries: {
      list: () => new Promise<HeldDeliveryCount[]>((resolve) => { lists.push(resolve); }),
      onChanged: (cb: (counts: HeldDeliveryCount[]) => void) => { push = cb; return () => undefined; },
    },
    daemon: { onConnected: (cb: () => void) => { reconnect = cb; return () => undefined; } },
  });
  useStore.setState({ heldDeliveries: [] } as never);
});
afterEach(() => {
  container.remove();
  vi.unstubAllGlobals();
});

const one = (count: number): HeldDeliveryCount[] => [{ ptyId: 'pty-1', taskId: 't1', count }];

describe('useHeldDeliveryBridge', () => {
  it('an older list never overwrites a push or a newer list, and none lands after unmount', async () => {
    act(() => root.render(<Probe />));
    act(() => push(one(2)));
    await act(async () => { lists[0](one(9)); });
    expect(useStore.getState().heldDeliveries).toEqual(one(2));
    act(() => reconnect());
    act(() => reconnect());
    await act(async () => { lists[2](one(3)); });
    await act(async () => { lists[1](one(7)); });
    expect(useStore.getState().heldDeliveries).toEqual(one(3));
    act(() => reconnect());
    act(() => root.unmount());
    await act(async () => { lists[3](one(5)); });
    expect(useStore.getState().heldDeliveries).toEqual(one(3));
  });
});
