// One task as the task supervisor's query lists it (#3068). Only these
// fields: never a message, a preview, a status message, the history,
// artifacts, or a reason the receiver wrote. The daemon sends ids; main
// names them from its own workspace mirror.

import type { Task } from './types';

export interface A2aSupervisorRowParty {
  workspaceId: string;
  workspaceName: string;
  paneName?: string;
}

export interface A2aSupervisorRow {
  id: string;
  state: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  from: A2aSupervisorRowParty;
  to: A2aSupervisorRowParty;
  flags: { remote?: true; company?: true; held?: true };
  actedBy?: { workspaceId: string; workspaceName: string; reason: string };
}

export interface A2aSupervisorRowNames {
  workspaceName(workspaceId: string): string;
  paneName?(workspaceId: string, paneId: string): string | undefined;
}

const TITLE_MAX_CHARS = 200;

function party(side: { workspaceId: string; paneId?: string }, names: A2aSupervisorRowNames): A2aSupervisorRowParty {
  const paneName = side.paneId ? names.paneName?.(side.workspaceId, side.paneId) : undefined;
  return {
    workspaceId: side.workspaceId,
    workspaceName: names.workspaceName(side.workspaceId),
    ...(paneName ? { paneName } : {}),
  };
}

/** The supervisor row for `task`. `flags` come from the daemon, which knows them. */
export function buildSupervisorRow(
  task: Task,
  flags: A2aSupervisorRow['flags'],
  names: A2aSupervisorRowNames,
): A2aSupervisorRow {
  const actedBy = task.status.actedBy;
  return {
    id: task.id,
    state: task.status.state,
    title: (task.metadata.title ?? '').slice(0, TITLE_MAX_CHARS),
    createdAt: task.metadata.createdAt,
    updatedAt: task.metadata.updatedAt,
    from: party(task.metadata.from, names),
    to: party(task.metadata.to, names),
    flags: {
      ...(flags.remote ? { remote: true as const } : {}),
      ...(flags.company ? { company: true as const } : {}),
      ...(flags.held ? { held: true as const } : {}),
    },
    ...(actedBy ? {
      actedBy: { workspaceId: actedBy.workspaceId, workspaceName: names.workspaceName(actedBy.workspaceId), reason: actedBy.reason },
    } : {}),
  };
}
