// The panes whose input box holds text wmux pasted and did not submit, stored
// message or notice, for the held chip. The daemon keeps that fact for every
// writer (daemon/unsentPasteHold.ts) and says when it changes; an older daemon
// says nothing, and the set stays empty.
import type { HeldDeliveryCount } from '../../../shared/heldDelivery';

export interface UnsentBoxClient {
  isConnected: boolean;
  rpc(method: string, params: Record<string, unknown>): Promise<unknown>;
  on(event: string, listener: (payload: never) => void): unknown;
}

export class UnsentBoxes {
  private readonly panes = new Set<string>();
  /** Panes with an event since the running list read began: the event is newer than the list. */
  private touched: Set<string> | null = null;

  constructor(private readonly onChange: () => void) {}

  attach(client: UnsentBoxClient): void {
    client.on('unsentPaste:changed', ({ sessionId, held }: { sessionId: string; held: boolean }) => {
      this.touched?.add(sessionId);
      if (this.set(sessionId, held)) this.onChange();
    });
    client.on('events:resubscribed', () => { void this.refresh(client).then((changed) => { if (changed) this.onChange(); }); });
  }

  /** Reads the daemon's sessions again (a new connection, or events missed); true when the set changed. A failed read keeps it. */
  async refresh(client: UnsentBoxClient): Promise<boolean> {
    if (!client.isConnected) return false;
    const touched = new Set<string>();
    this.touched = touched;
    const rows = await client.rpc('daemon.listSessions', {}).catch(() => null);
    if (this.touched === touched) this.touched = null;
    if (!Array.isArray(rows)) return false;
    const held = new Set((rows as Array<{ id?: unknown; unsentPasteHeld?: unknown }>).flatMap((r) => (r.unsentPasteHeld === true && typeof r.id === 'string' ? [r.id] : [])));
    let changed = false;
    for (const id of new Set([...held, ...this.panes])) if (!touched.has(id)) changed = this.set(id, held.has(id)) || changed;
    return changed;
  }

  /** The held list with the panes' boxes in it: a pane's stored message that sits there is marked; a notice is an entry of its own, with no task. */
  merge(counts: readonly HeldDeliveryCount[], storedInBox: (ptyId: string) => string | undefined): HeldDeliveryCount[] {
    const out = counts.map((c) => (this.panes.has(c.ptyId) && storedInBox(c.ptyId) === c.taskId ? { ...c, inBox: true as const } : c));
    for (const ptyId of this.panes) if (!out.some((c) => c.ptyId === ptyId && c.inBox)) out.push({ ptyId, taskId: '', count: 1, inBox: true });
    return out;
  }

  private set(ptyId: string, held: boolean): boolean {
    if (this.panes.has(ptyId) === held) return false;
    if (held) this.panes.add(ptyId);
    else this.panes.delete(ptyId);
    return true;
  }
}
