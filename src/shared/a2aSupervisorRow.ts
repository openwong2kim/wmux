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

/** A row as the daemon sends it: ids only, no names. */
export interface A2aSupervisorWireRow {
  id: string;
  state: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  from: { workspaceId: string; paneId?: string };
  to: { workspaceId: string; paneId?: string };
  flags: A2aSupervisorRow['flags'];
  actedBy?: { workspaceId: string; reason: string };
}

const side = (s: { workspaceId: string; paneId?: string }): { workspaceId: string; paneId?: string } => ({
  workspaceId: s.workspaceId,
  ...(s.paneId ? { paneId: s.paneId } : {}),
});

/** The daemon's row for `task`. `flags` come from the daemon, which knows them. */
export function supervisorWireRow(task: Task, flags: A2aSupervisorRow['flags']): A2aSupervisorWireRow {
  const actedBy = task.status.actedBy;
  return {
    id: task.id,
    state: task.status.state,
    // A title taken from the message is message text: left out.
    title: task.metadata.titleExplicit === true ? (task.metadata.title ?? '').slice(0, TITLE_MAX_CHARS) : '',
    createdAt: task.metadata.createdAt,
    updatedAt: task.metadata.updatedAt,
    from: side(task.metadata.from),
    to: side(task.metadata.to),
    flags: {
      ...(flags.remote ? { remote: true as const } : {}),
      ...(flags.company ? { company: true as const } : {}),
      ...(flags.held ? { held: true as const } : {}),
    },
    ...(actedBy ? { actedBy: { workspaceId: actedBy.workspaceId, reason: actedBy.reason } } : {}),
  };
}

function party(s: { workspaceId: string; paneId?: string }, names: A2aSupervisorRowNames): A2aSupervisorRowParty {
  const paneName = s.paneId ? names.paneName?.(s.workspaceId, s.paneId) : undefined;
  return {
    workspaceId: s.workspaceId,
    workspaceName: names.workspaceName(s.workspaceId),
    ...(paneName ? { paneName } : {}),
  };
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const wireSide = (v: unknown): { workspaceId: string; paneId?: string } => {
  const r = rec(v);
  return { workspaceId: str(r.workspaceId), ...(str(r.paneId) ? { paneId: str(r.paneId) } : {}) };
};

/**
 * The named row for one row of the daemon's reply, built field by field so
 * nothing else the reply carries passes; null when it is not a row.
 */
export function nameSupervisorRow(raw: unknown, names: A2aSupervisorRowNames): A2aSupervisorRow | null {
  const r = rec(raw);
  if (!str(r.id) || !str(r.state)) return null;
  const flags = rec(r.flags);
  const actedBy = rec(r.actedBy);
  return {
    id: str(r.id),
    state: str(r.state),
    title: str(r.title).slice(0, TITLE_MAX_CHARS),
    createdAt: str(r.createdAt),
    updatedAt: str(r.updatedAt),
    from: party(wireSide(r.from), names),
    to: party(wireSide(r.to), names),
    flags: {
      ...(flags.remote === true ? { remote: true as const } : {}),
      ...(flags.company === true ? { company: true as const } : {}),
      ...(flags.held === true ? { held: true as const } : {}),
    },
    ...(str(actedBy.workspaceId) ? {
      actedBy: { workspaceId: str(actedBy.workspaceId), workspaceName: names.workspaceName(str(actedBy.workspaceId)), reason: str(actedBy.reason) },
    } : {}),
  };
}

/** The supervisor row for `task`. `flags` come from the daemon, which knows them. */
export function buildSupervisorRow(
  task: Task,
  flags: A2aSupervisorRow['flags'],
  names: A2aSupervisorRowNames,
): A2aSupervisorRow {
  return nameSupervisorRow(supervisorWireRow(task, flags), names) as A2aSupervisorRow;
}
