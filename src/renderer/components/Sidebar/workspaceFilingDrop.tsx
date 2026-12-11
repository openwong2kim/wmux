// Drag-and-drop filing of workspaces into sidebar groups (#3273): a row
// dragged onto a group's header (or its rows' gaps) is filed there, and a
// grouped row dragged onto the ungrouped area leaves its group. Only the
// list's own reorder drag counts (its source is in the store, never read back
// from dataTransfer), and moveWorkspaceToGroup is the only write. Nothing is
// written before the drop, so a cancelled drag (Escape) changes nothing.
import { useEffect, useState } from 'react';
import { useStore } from '../../stores';
import { fileable } from '../../stores/slices/workspaceGroupSlice';
import { rowClaimedDrop, workspaceFilingDrop, workspaceListPart } from './workspaceGroupRows';
import { workspaceSettleGroupOf } from './workspaceSettleGroups';
import type { StoreState } from '../../stores';

/**
 * End the list's drag after a drop that files the row. Filing moves the row
 * to another part of the list, so React remounts it and the dragend its old
 * node gets never reaches the app: clear the drag here instead.
 */
export function endWorkspaceDrag(): void {
  const st = useStore.getState();
  st.setDraggedWorkspaceIndex(null);
  st.setTerminalTextDropDragActive(false);
}

/**
 * A snoozed or settled row is drawn in its Snoozed / Settled group, away from
 * any group it is filed in: filing it, or beside it, would show no move.
 */
export function drawnInSettleGroup(st: StoreState, id: string): boolean {
  return workspaceSettleGroupOf(st.workspaceSettle.states[id], Date.now()) !== null;
}

/** Drop handlers filing the dragged row into `groupId`, or out of any group (undefined). */
export function useWorkspaceFilingDrop(groupId: string | undefined) {
  const [over, setOver] = useState(false);
  // dragend fires on the source row, which may sit in another part of the
  // list: a drag cancelled or dropped elsewhere clears the mark from here.
  useEffect(() => {
    if (!over) return;
    const clear = () => setOver(false);
    window.addEventListener('dragend', clear, true);
    window.addEventListener('drop', clear, true);
    return () => {
      window.removeEventListener('dragend', clear, true);
      window.removeEventListener('drop', clear, true);
    };
  }, [over]);
  // The dragged workspace when this drop would file it somewhere new, else null.
  const source = (): string | null => {
    const st = useStore.getState();
    const id = st.draggedWorkspaceId;
    if (id === null || !fileable(st, id) || drawnInSettleGroup(st, id)) return null;
    const part = workspaceListPart(id, {
      pinned: st.sidebarPinnedIds,
      groupOf: (wid) => st.workspaces.find((w) => w.id === wid)?.groupId,
      groups: st.workspaceGroups,
    });
    return workspaceFilingDrop(part, groupId) ? id : null;
  };
  const handlers = {
    onDragOver: (e: React.DragEvent<HTMLElement>) => {
      // A row under the pointer showing its own above / below line has it.
      if (rowClaimedDrop(e.nativeEvent) || source() === null) {
        if (over) setOver(false);
        return;
      }
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (!over) setOver(true);
    },
    onDragLeave: (e: React.DragEvent<HTMLElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
    },
    onDrop: (e: React.DragEvent<HTMLElement>) => {
      setOver(false);
      if (rowClaimedDrop(e.nativeEvent)) return;
      const id = source();
      if (id === null) return;
      e.preventDefault();
      e.stopPropagation();
      endWorkspaceDrag();
      useStore.getState().moveWorkspaceToGroup(id, groupId);
    },
  };
  return { over, handlers };
}

/**
 * The rows in no group, below the groups. While a row is dragged and there are
 * groups, it keeps a row's height when empty, so a grouped row always has
 * somewhere to go; at rest it takes no room of its own.
 */
export function WorkspaceUngroupedArea({ hasGroups, children }: { hasGroups: boolean; children: React.ReactNode }) {
  const { over, handlers } = useWorkspaceFilingDrop(undefined);
  const dragging = useStore((s) => s.draggedWorkspaceId !== null);
  return (
    <div
      data-workspace-ungrouped
      className={`wmux-ws-ungrouped space-y-0.5 ${hasGroups && dragging ? 'min-h-[24px]' : ''} ${over ? 'is-drop' : ''}`}
      {...(hasGroups ? handlers : {})}
    >
      {children}
    </div>
  );
}
