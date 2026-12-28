import type { SessionData } from '../../shared/types';
import { SessionManager } from './SessionManager';

/** An unchanged layout is reported again this often, so its panes' hold stays fresh while wmux is open. */
export const LAYOUT_HOLD_RENEW_MS = 60 * 60 * 1000;

interface HoldClient {
  isConnected: boolean;
  rpc(method: 'daemon.holdSession', params: Record<string, unknown>): Promise<unknown>;
}

/**
 * Tells the daemon which terminals the layout holds (shown, in a hidden
 * workspace, stashed, the floating pane), from each saved layout. The daemon keeps those longer
 * when nobody is connected to them (daemon/heldSessions.ts). Sent when the
 * list changed, to a new connection, and once an hour.
 */
export function createLayoutHoldReporter(
  getClient: () => HoldClient | null,
  now: () => number = Date.now,
  isLayoutUnknown: () => boolean = () => false,
): (data: SessionData) => void {
  let sent: { client: HoldClient; key: string; at: number } | null = null;
  return (data) => {
    const client = getClient();
    if (!client?.isConnected) return;
    const layout = [...new Set([...SessionManager.collectPtyIds(data), data.floatingPanePtyId])].filter((id): id is string => !!id).sort();
    const layoutUnknown = isLayoutUnknown();
    const key = `${layout.join('\n')}${layoutUnknown ? '\nlayout-unknown' : ''}`;
    if (sent?.client === client && sent.key === key && now() - sent.at < LAYOUT_HOLD_RENEW_MS) return;
    const report = { client, key, at: now() };
    sent = report;
    // `ids` stays empty: a daemon that does not know `layout` then does nothing.
    // `layoutUnknown` tells the daemon this layout is a recovered session and
    // cannot say which terminals the lost layout held.
    client.rpc('daemon.holdSession', {
      ids: [],
      layout,
      ...(layoutUnknown ? { layoutUnknown: true } : {}),
    }).catch((err: unknown) => {
      if (sent === report) sent = null; // the next save tries again
      console.warn(`[session] layout hold failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  };
}
