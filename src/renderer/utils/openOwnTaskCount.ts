// How many open workspaces a task's workspace started, at any depth (#3021):
// the line a close confirmation adds, since those tasks keep running with no
// task to land their work on. Read from the same links the sidebar nests by.

import { resolveTaskLink } from './fanoutProvenance';
import type { WorkTask } from '../../shared/workTask';

export interface OpenOwnTaskInputs {
  workspaceIds: readonly string[];
  missionByPaneGroup: Readonly<Record<string, WorkTask | undefined>>;
  fanoutLineage: Readonly<Record<string, string | undefined>>;
  fanoutSpawnOwner: Readonly<Record<string, string | undefined>>;
}

/** Open task workspaces below `ids` that are not themselves in `ids`. */
export function openOwnTaskCount(inputs: OpenOwnTaskInputs, ids: readonly string[]): number {
  const children = new Map<string, string[]>();
  for (const id of inputs.workspaceIds) {
    const link = resolveTaskLink(inputs.missionByPaneGroup[id], inputs.fanoutLineage[id], inputs.fanoutSpawnOwner[id]);
    if (!link || link.detached || !link.ownerId || link.ownerId === id) continue;
    const kids = children.get(link.ownerId) ?? [];
    kids.push(id);
    children.set(link.ownerId, kids);
  }
  const closing = new Set(ids);
  const seen = new Set(ids);
  const stack = [...ids];
  let count = 0;
  while (stack.length > 0) {
    for (const kid of children.get(stack.pop() as string) ?? []) {
      if (seen.has(kid)) continue;
      seen.add(kid);
      stack.push(kid);
      // A closed task is not counted; its open ones below still are.
      const mission = inputs.missionByPaneGroup[kid];
      if (!closing.has(kid) && (!mission || mission.status === 'open')) count += 1;
    }
  }
  return count;
}

/** The same count read from the store as it is now. */
export function openOwnTaskCountNow(state: {
  workspaces: readonly { id: string }[];
  missionByPaneGroup: OpenOwnTaskInputs['missionByPaneGroup'];
  fanoutLineage: OpenOwnTaskInputs['fanoutLineage'];
  fanoutSpawnOwner: OpenOwnTaskInputs['fanoutSpawnOwner'];
}, ids: readonly string[]): number {
  return openOwnTaskCount({
    workspaceIds: state.workspaces.map((w) => w.id),
    missionByPaneGroup: state.missionByPaneGroup,
    fanoutLineage: state.fanoutLineage,
    fanoutSpawnOwner: state.fanoutSpawnOwner,
  }, ids);
}
