// Fleet's "Answered" group (shared/answeredApproval.ts): the daemon's recently
// settled `terminal_prompt` records that someone answered, in the pane or from
// another device, with the option picked when the daemon recorded one. Only
// the main window's own top frame is served. Read-only.
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { IPC } from '../../../shared/constants';
import type { AnsweredApprovalView, AnsweredChoiceScope } from '../../../shared/answeredApproval';
import type { ApprovalRequest } from '../../../daemon/approvals/types';
import type { DaemonClient } from '../../DaemonClient';
import { isMainWindowSender } from '../mainWindowSender';
import { wrapHandler } from '../wrapHandler';

/** Most rows the group lists (the daemon's list is newest first). */
export const ANSWERED_APPROVALS_MAX = 20;

const SCOPES: ReadonlySet<string> = new Set<AnsweredChoiceScope>(['once', 'session', 'rule', 'mode', 'deny']);

/** A dialog someone answered: in the pane, or from another device (its one key was written). */
export function isAnsweredRecord(r: ApprovalRequest): boolean {
  return r.kind === 'terminal_prompt' && (r.state === 'expired' || r.state === 'resolved')
    && (r.settledBy === 'desk' || r.pressedAt !== undefined);
}

/** The group's view of one answered record. Fields the record lacks (an older record) stay absent. */
export function toAnsweredApprovalView(r: ApprovalRequest): AnsweredApprovalView {
  const scope = typeof r.choiceScope === 'string' && SCOPES.has(r.choiceScope) ? r.choiceScope : undefined;
  return {
    id: r.id,
    sessionId: r.sessionId,
    ...(r.workspaceId ? { workspaceId: r.workspaceId } : {}),
    agent: r.agent,
    ...(r.toolName ? { toolName: r.toolName } : {}),
    ...(r.summary ? { summary: r.summary } : {}),
    answeredAt: r.resolvedAt ?? r.createdAt,
    where: r.settledBy === 'desk' ? 'desk' : 'remote',
    ...(r.settledBy !== 'desk' && r.decision ? { decision: r.decision } : {}),
    ...(r.settledBy !== 'desk' && r.resolvedBy ? { resolvedBy: r.resolvedBy } : {}),
    ...(r.choiceLabel ? { choiceLabel: r.choiceLabel } : {}),
    ...(scope ? { choiceScope: scope } : {}),
    ...(scope === 'rule' && r.savedRule ? { savedRule: r.savedRule } : {}),
  };
}

export function registerAnsweredApprovalHandlers(
  getWindow: () => BrowserWindow | null,
  daemonClient: DaemonClient,
): () => void {
  ipcMain.removeHandler(IPC.ANSWERED_APPROVALS_LIST);
  ipcMain.handle(IPC.ANSWERED_APPROVALS_LIST, wrapHandler(IPC.ANSWERED_APPROVALS_LIST,
    async (e: IpcMainInvokeEvent): Promise<AnsweredApprovalView[]> => {
      if (!isMainWindowSender(e, getWindow()) || !daemonClient.isConnected) return [];
      const listed = (await daemonClient.rpc('daemon.approvals.list', {})) as { recentlyResolved?: ApprovalRequest[] } | undefined;
      return (listed?.recentlyResolved ?? []).filter(isAnsweredRecord).slice(0, ANSWERED_APPROVALS_MAX).map(toAnsweredApprovalView);
    }));

  // A re-list nudge only: the group reads the list again.
  const nudge = (): void => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.ANSWERED_APPROVALS_CHANGED);
  };
  daemonClient.on('approvals:changed', nudge);
  nudge();

  return () => {
    daemonClient.off('approvals:changed', nudge);
    ipcMain.removeHandler(IPC.ANSWERED_APPROVALS_LIST);
  };
}
