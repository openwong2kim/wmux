// ─── Sidebar workspace groups (#3069) ────────────────────────────────────────
//
// Pure: splits the main list's rows (already ordered, settled / snoozed rows
// already taken out) into the user's groups and the rows outside any group.
// Only places rows; the order inside each part is the input order, so the
// list's sort applies inside a group too.
//
//   - A row goes under the group its workspace names, if that group exists.
//   - A fan-out task nested under its owner goes wherever its owner goes, so
//     a task never leaves its owner's task group.
//   - A pinned row is never grouped: pinned wins (it leads the list), the same
//     rule as the Snoozed / Settled groups.
//   - Every group is returned, in the groups' order, empty ones included; the
//     caller decides whether an empty group is drawn.

import type { WorkspaceGroup } from '../../../shared/workspaceGroups';

export interface WorkspaceGroupRows<T> {
  /** Pinned rows outside any group: they lead the list, above the groups. */
  pinned: T[];
  /** The groups, in their own order, each with its rows. */
  groups: { group: WorkspaceGroup; rows: T[] }[];
  /** The remaining rows outside any group, below the groups. */
  rest: T[];
}

export function partitionWorkspaceGroups<T extends { id: string }>(
  rows: readonly T[],
  opts: {
    groups: readonly WorkspaceGroup[];
    /** The group id a workspace names, else undefined. */
    groupOf: (id: string) => string | undefined;
    pinned: ReadonlySet<string>;
    /** The owner a nested fan-out task renders under, else undefined (see Sidebar). */
    nestedOwnerOf?: (id: string) => string | undefined;
  },
): WorkspaceGroupRows<T> {
  const byGroup = new Map<string, T[]>(opts.groups.map((g) => [g.id, []]));
  const out: WorkspaceGroupRows<T> = { pinned: [], groups: [], rest: [] };
  for (const row of rows) {
    const owner = opts.nestedOwnerOf?.(row.id) ?? row.id;
    const isPinned = opts.pinned.has(owner);
    const groupId = isPinned ? undefined : opts.groupOf(owner);
    const bucket = groupId !== undefined ? byGroup.get(groupId) : undefined;
    if (bucket) bucket.push(row);
    else if (isPinned) out.pinned.push(row);
    else out.rest.push(row);
  }
  out.groups = opts.groups.map((group) => ({ group, rows: byGroup.get(group.id) ?? [] }));
  return out;
}

/**
 * The part of the list a top-level row is drawn in: the pinned rows, one
 * group, or the rest (see workspaceDropMovesRow).
 */
export function workspaceListPart(
  id: string,
  opts: { pinned: readonly string[]; groupOf: (id: string) => string | undefined; groups: readonly WorkspaceGroup[] },
): string {
  if (opts.pinned.includes(id)) return 'pinned';
  const groupId = opts.groupOf(id);
  return groupId !== undefined && opts.groups.some((g) => g.id === groupId) ? `group:${groupId}` : 'rest';
}

/**
 * Whether a drag-reorder from one part of the list onto a row of another
 * shows the row moving. Inside one part it does. A drop on a pinned row pins
 * the dragged one, and a pinned row dropped among the rest is unpinned there:
 * both are the pin's own drag rules, kept. A row dropped among a group's rows
 * is filed into that group, and a grouped row dropped among the rest leaves
 * its group (#3273). A pinned row is never drawn in a group, so dropping it
 * among a group's rows is not offered: the menu does not file it either.
 */
export function workspaceDropMovesRow(fromPart: string, toPart: string): boolean {
  if (fromPart === toPart) return true;
  if (toPart === 'pinned') return true;
  return fromPart !== 'pinned' || toPart === 'rest';
}

/** The group a part of the list files into: its id, or undefined for the rest. */
export function workspacePartGroupId(part: string): string | undefined {
  return part.startsWith('group:') ? part.slice('group:'.length) : undefined;
}

/**
 * Whether dropping a row from `fromPart` on a group's header (`toGroupId`) or
 * on the ungrouped area (undefined) files it somewhere new (#3273). A pinned
 * row is never filed, and a drop onto the part the row is already in would
 * change nothing, so neither is offered.
 */
export function workspaceFilingDrop(fromPart: string, toGroupId: string | undefined): boolean {
  if (fromPart === 'pinned') return false;
  return fromPart !== (toGroupId === undefined ? 'rest' : `group:${toGroupId}`);
}

// A row that took a drag event for itself (its above / below line) marks the
// event, so the group header or ungrouped area it bubbles through steps aside.
const claimedByRow = new WeakSet<Event>();
export function claimRowDrop(e: Event): void {
  claimedByRow.add(e);
}
export function rowClaimedDrop(e: Event): boolean {
  return claimedByRow.has(e);
}
