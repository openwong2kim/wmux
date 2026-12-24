// The panes whose input box shows a text wmux pasted and did not submit,
// stored message or notice, for the held chip. The daemon reads the boxes
// (daemon/unsentBoxWatch.ts) and says when one changes; an older daemon says
// nothing, and the set stays empty.
import type { EventEmitter } from 'node:events';
import type { HeldDeliveryCount } from '../../../shared/heldDelivery';

export interface UnsentBoxClient extends Pick<EventEmitter, 'on'> {
  isConnected: boolean;
  rpc(method: string, params: Record<string, unknown>): Promise<unknown>;
}

export class UnsentBoxes {
  private readonly panes = new Set<string>();
  /** Each pane's latest event: one newer than a list read's start is newer than that list. */
  private seq = 0;
  private readonly lastEvent = new Map<string, number>();

  /** The connection in use; a replaced one's late events are not about this set. */
  private client: UnsentBoxClient | null = null;

  /** `cleared`: a pane whose box no longer shows the text. */
  constructor(private readonly onChange: () => void, private readonly cleared: (ptyId: string) => void = () => undefined) {}

  attach(client: UnsentBoxClient): void {
    this.client = client;
    client.on('unsentPaste:changed', ({ sessionId, inBox }: { sessionId: string; inBox: boolean }) => {
      if (this.client !== client) return;
      this.lastEvent.set(sessionId, ++this.seq);
      if (!this.set(sessionId, inBox)) return;
      this.onChange();
      if (!inBox) this.cleared(sessionId);
    });
    // Nothing says what the boxes hold while the daemon is away.
    client.on('disconnected', () => {
      if (this.client !== client) return;
      this.seq++;
      this.lastEvent.clear();
      if (this.panes.size === 0) return;
      this.panes.clear();
      this.onChange();
    });
    client.on('events:resubscribed', () => { void this.refresh(client).then((changed) => { if (changed) this.onChange(); }); });
  }

  /** Reads the daemon's sessions again (a new connection, or events missed); true when the set changed. A failed read is tried again, then keeps it. */
  async refresh(client: UnsentBoxClient): Promise<boolean> {
    if (!client.isConnected) return false;
    const begin = this.seq;
    const read = () => client.rpc('daemon.listSessions', {}).catch(() => null);
    const rows = (await read()) ?? (await read());
    if (this.client !== client || !client.isConnected || !Array.isArray(rows)) return false;
    const held = new Set((rows as Array<{ id?: unknown; unsentInBox?: unknown }>).flatMap((r) => (r.unsentInBox === true && typeof r.id === 'string' ? [r.id] : [])));
    let changed = false;
    for (const id of new Set([...held, ...this.panes])) if ((this.lastEvent.get(id) ?? 0) <= begin) changed = this.set(id, held.has(id)) || changed;
    return changed;
  }

  /** The held list with the panes' boxes in it: a pane's stored message that sits there is marked; a notice is an entry of its own, with no task. */
  merge(counts: readonly HeldDeliveryCount[], storedInBox: (ptyId: string) => string | undefined): HeldDeliveryCount[] {
    const out = counts.map((c) => (this.panes.has(c.ptyId) && storedInBox(c.ptyId) === c.taskId ? { ...c, inBox: true as const } : c));
    for (const ptyId of this.panes) if (!out.some((c) => c.ptyId === ptyId && c.inBox)) out.push({ ptyId, taskId: '', count: 1, inBox: true });
    return out;
  }

  private set(ptyId: string, inBox: boolean): boolean {
    if (this.panes.has(ptyId) === inBox) return false;
    if (inBox) this.panes.add(ptyId);
    else this.panes.delete(ptyId);
    return true;
  }
}
