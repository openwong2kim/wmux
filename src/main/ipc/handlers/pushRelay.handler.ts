import { ipcMain } from 'electron';
import { IPC } from '../../../shared/constants';
import { PUSH_RELAY_RPC } from '../../../shared/pushRelay';
import type { DaemonClient } from '../../DaemonClient';
import { wrapHandler } from '../wrapHandler';

/** One send may be ahead of the test, and each phone is waited for in turn (up to 12 seconds). */
const TEST_TIMEOUT_MS = 120_000;

/**
 * Settings › Remote & phone › Phone notifications: passes each call to the
 * daemon, which keeps the relay and its secret. Main keeps neither, and the
 * save's arguments are in no log (wrapHandler's NO_ARGS_SUMMARY_CHANNELS).
 */
export function registerPushRelayHandlers(getDaemonClient: () => DaemonClient | null): () => void {
  const forward = (channel: string, method: string, pick: (input: Record<string, unknown>) => Record<string, unknown> = () => ({}), timeoutMs?: number): string => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, wrapHandler(channel, async (_event, input: unknown) => {
      const client = getDaemonClient();
      if (!client?.isConnected) throw new Error('the background service is not connected');
      const args = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
      try {
        return await client.rpc(method, pick(args), timeoutMs === undefined ? {} : { timeoutMs });
      } catch (err) {
        // An older daemon, kept while panes run in it, does not know the calls.
        if (channel === IPC.PUSH_RELAY_STATUS && err instanceof Error && /Unknown method/.test(err.message)) return 'older-daemon';
        throw err;
      }
    }));
    return channel;
  };
  const channels = [
    forward(IPC.PUSH_RELAY_STATUS, PUSH_RELAY_RPC.status),
    forward(IPC.PUSH_RELAY_SAVE, PUSH_RELAY_RPC.save, ({ relayUrl, relaySecret }) => ({ relayUrl, ...(relaySecret === undefined ? {} : { relaySecret }) })),
    forward(IPC.PUSH_RELAY_SET_ON, PUSH_RELAY_RPC.setOn, ({ on }) => ({ on })),
    forward(IPC.PUSH_RELAY_REMOVE, PUSH_RELAY_RPC.remove),
    forward(IPC.PUSH_RELAY_TEST, PUSH_RELAY_RPC.test, undefined, TEST_TIMEOUT_MS),
  ];
  return () => { for (const channel of channels) ipcMain.removeHandler(channel); };
}
