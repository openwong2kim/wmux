// ─── closed panes → the workspace they were last in ────────────────────────
//
// wmux_search_history reaches the turns of closed panes, but only for the
// workspace a pane belonged to when it closed. The daemon's own record of a
// pane's workspace is the one it was spawned in, which a move does not
// change, so main keeps the answer itself: every workspace-mirror snapshot is
// compared with the previous one, and a pty that left every workspace is
// remembered with the workspace it was last in. A pty that shows up again is
// forgotten. A pane closed before this process started was never seen, so it
// is not reported.
//
// Bounded: the newest CLOSED_PANES_CAP entries, each for CLOSED_PANES_TTL_MS.
// Snapshots taken before the startup session load settled, and snapshots from a
// renderer that does not report every workspace's ptyIds, are not compared.

import type { WorkspaceListEntry } from '../../shared/workspaceMirror';
import { HISTORY_CLOSED_TTL_MS, HISTORY_MAX_CLOSED_PANES } from '../../shared/historySearch';

export const CLOSED_PANES_CAP = HISTORY_MAX_CLOSED_PANES;
export const CLOSED_PANES_TTL_MS = HISTORY_CLOSED_TTL_MS;

export class ClosedPanes {
  /** pty → its workspace in the last snapshot compared. */
  private current = new Map<string, string>();
  /** pty → the workspace it was last in, oldest first. */
  private readonly closed = new Map<string, { workspaceId: string; at: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  observe(entries: readonly WorkspaceListEntry[] | null, settled: boolean): void {
    if (!entries || !settled) return;
    const next = new Map<string, string>();
    for (const entry of entries) {
      if (!Array.isArray(entry.ptyIds)) return;
      for (const ptyId of entry.ptyIds) next.set(ptyId, entry.id);
    }
    const at = this.now();
    for (const [ptyId, workspaceId] of this.current) {
      if (next.has(ptyId)) continue;
      this.closed.delete(ptyId);
      this.closed.set(ptyId, { workspaceId, at });
    }
    for (const ptyId of next.keys()) this.closed.delete(ptyId);
    while (this.closed.size > CLOSED_PANES_CAP) {
      const oldest = this.closed.keys().next().value;
      if (oldest === undefined) break;
      this.closed.delete(oldest);
    }
    this.current = next;
  }

  /** The ptys that closed while in `workspaceId`, newest first. */
  closedIn(workspaceId: string): string[] {
    const cutoff = this.now() - CLOSED_PANES_TTL_MS;
    const out: string[] = [];
    for (const [ptyId, record] of this.closed) {
      if (record.at < cutoff) { this.closed.delete(ptyId); continue; }
      if (record.workspaceId === workspaceId) out.push(ptyId);
    }
    return out.reverse();
  }
}
