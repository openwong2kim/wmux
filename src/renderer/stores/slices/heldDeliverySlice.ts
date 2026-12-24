// Deliveries main holds for a busy pane (shared/heldDelivery), as counts per
// target pane and task. The target pane, and the pane that sent the task,
// show the "N held" chip in their tab strip (HeldDeliveryChip).
//
// TRANSIENT: never enters buildSessionData. Hydrated from
// `heldDeliveries.list()` on mount + every `daemon:connected`, then replaced
// whole by `heldDeliveries.onChanged` (useHeldDeliveryBridge).

import type { StateCreator } from 'zustand';
import type { StoreState } from '../index';
import type { HeldDeliveryCount } from '../../../shared/heldDelivery';

export interface HeldDeliverySlice {
  heldDeliveries: HeldDeliveryCount[];
  setHeldDeliveries: (counts: readonly HeldDeliveryCount[]) => void;
}

export const createHeldDeliverySlice: StateCreator<
  StoreState,
  [['zustand/immer', never]],
  [],
  HeldDeliverySlice
> = (set) => ({
  heldDeliveries: [],

  setHeldDeliveries: (counts) => set((draft: StoreState) => {
    draft.heldDeliveries = counts.filter((c) =>
      c && typeof c.ptyId === 'string' && typeof c.taskId === 'string' && typeof c.count === 'number' && c.count > 0,
    ).map((c) => ({
      ptyId: c.ptyId,
      taskId: c.taskId,
      count: c.count,
      ...(c.inBox === true ? { inBox: true as const } : {}),
      ...(typeof c.fromPaneId === 'string' && c.fromPaneId ? { fromPaneId: c.fromPaneId } : {}),
      ...(typeof c.fromSurfaceId === 'string' && c.fromSurfaceId ? { fromSurfaceId: c.fromSurfaceId } : {}),
      ...(typeof c.toName === 'string' && c.toName ? { toName: c.toName } : {}),
    }));
  }),
});
