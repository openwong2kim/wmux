import { PANE_TREE_RPC } from './paneTreeUsage';
import { PUSH_RELAY_RPC } from './pushRelay';

/**
 * The refusal the daemon gives an app-only call (see `isAppOnlyDaemonMethod`)
 * from a connection that has not identified as the app
 * (DaemonPipeServer.dispatch). DaemonClient identifies again and retries once
 * when a call fails with it.
 */
export const NOT_FIRST_PARTY = 'not_first_party';

/**
 * The pane delivery lock's RPCs (daemon/paneDeliveryLock.ts): only main's
 * gated delivery holds a pane's lock and writes under it.
 */
export const PANE_DELIVERY_LOCK_METHODS: ReadonlySet<string> = new Set([
  'daemon.session.deliveryLockV1',
  'daemon.session.deliveryUnlockV1',
  'daemon.session.writeHeldV1',
  // #3393 — main reports a paste it left unsubmitted, while it holds the pane's lock.
  'daemon.session.unsentPasteV1',
  // It takes such a paste back out of the box, under the same lock.
  'daemon.session.takeBackPasteV1',
]);

/**
 * Changing a paired device's grant (`wmux web`'s roster): only the app's
 * Remote page and Paired devices dialog do it, through main.
 */
export const DEVICE_GRANT_METHODS: ReadonlySet<string> = new Set([
  'daemon.web.deviceSetInput',
]);

/**
 * wmux_search_history's daemon half: it searches the panes of whichever
 * workspace main names, so only main may call it.
 */
export const HISTORY_SEARCH_METHODS: ReadonlySet<string> = new Set([
  'daemon.history.search',
]);

/**
 * Pause, resume and stop of a pane's process tree (shared/paneTreeUsage
 * PANE_TREE_RPC): the owner's act in the app, never an agent's, the phone's
 * or a remote PC's.
 */
export const PANE_TREE_ACTION_METHODS: ReadonlySet<string> = new Set(Object.values(PANE_TREE_RPC));

/** An account's sign-in, as the app's own status check saw it (it releases what waits for that sign-in),
 *  whether the panes it stopped are continued then, and which accounts are signed out in which panes. */
export const AGENT_AUTH_METHODS: ReadonlySet<string> = new Set(['daemon.agentAuth.signedIn', 'daemon.agentAuth.setContinue', 'daemon.agentAuth.list']);

/**
 * The person's own push relay. `save` carries its secret, and whoever sets the
 * address decides where notifications go.
 */
export const PUSH_RELAY_METHODS: ReadonlySet<string> = new Set(Object.values(PUSH_RELAY_RPC));

/**
 * Daemon methods the daemon answers only on the app's own connection: A2A
 * tasks, channels, principals and remote links, fan-out task missions and the
 * pane delivery lock, which act for whichever workspace or pane the call
 * names, a device's grant, the history search, pausing or stopping a pane's tree, an account's sign-in, and the push relay. The exceptions are listed in DaemonPipeServer:
 * the channel calls a pane's own tools make, and the pairing calls of
 * `wmux remote` on a host the app does not use.
 */
export function isAppOnlyDaemonMethod(method: string): boolean {
  return (
    method.startsWith('a2a.') ||
    method.startsWith('task.mission.') ||
    PANE_DELIVERY_LOCK_METHODS.has(method) ||
    DEVICE_GRANT_METHODS.has(method) ||
    HISTORY_SEARCH_METHODS.has(method) ||
    PANE_TREE_ACTION_METHODS.has(method) ||
    AGENT_AUTH_METHODS.has(method) ||
    PUSH_RELAY_METHODS.has(method)
  );
}

