/**
 * Whether an app may stay attached to a daemon that an older version of wmux
 * started, instead of ending it and its panes to start its own.
 *
 * The daemon reports `daemonProtocol` in daemon.ping. It is a number of its
 * own, not the app version: most releases change nothing an app needs from its
 * daemon.
 *
 * When to change the two numbers:
 *  - Raise DAEMON_PROTOCOL when the daemon gains something the app cannot do
 *    without, or changes what an existing call or event means.
 *  - Raise MIN_DAEMON_PROTOCOL to the same number when the app does not also
 *    handle the daemon that lacks it. Every pane then closes on that update,
 *    so handle the older daemon where that is reasonable: a new method answers
 *    `Unknown method`, a new field is absent.
 *  - A new method or field the app can do without changes neither.
 * CHANNELS_EPOCH stays the channels schema's own signal: a daemon with an
 * older epoch is replaced whatever this says.
 */
export const DAEMON_PROTOCOL = 1;

/** The oldest daemon this app works with. Never above DAEMON_PROTOCOL. */
export const MIN_DAEMON_PROTOCOL = 1;

/**
 * Set to '1' by the launcher when the daemon runs from its own copy of the app
 * (daemonRuntimeStage.ts), removed otherwise. Only such a daemon still has all
 * its files once the update has replaced the installed ones.
 */
export const DAEMON_OWN_RUNTIME_ENV = 'WMUX_DAEMON_OWN_RUNTIME';

/** The spawn env with the flag set or, for a daemon run from the install, taken out. */
export function withOwnRuntimeFlag(env: Record<string, string | undefined>, ownRuntime: boolean): Record<string, string | undefined> {
  const next = { ...env };
  if (ownRuntime) next[DAEMON_OWN_RUNTIME_ENV] = '1';
  else delete next[DAEMON_OWN_RUNTIME_ENV];
  return next;
}

/** Reads the flag once and takes it out, so nothing the daemon starts carries it on. */
export function takeOwnRuntimeFlag(env: Record<string, string | undefined>): boolean {
  const own = env[DAEMON_OWN_RUNTIME_ENV] === '1';
  delete env[DAEMON_OWN_RUNTIME_ENV];
  return own;
}

/** The daemon.ping fields the decision reads. Each is absent from a daemon that predates it. */
export interface DaemonCompatPong {
  daemonProtocol?: unknown;
  ownRuntime?: unknown;
  liveSessions?: unknown;
}

export interface KeepVerdict {
  keep: boolean;
  /** For the log, either way. */
  reason: string;
}

/**
 * An older daemon is kept only when all three are certain: this app works with
 * it, its files outlive the update, and a pane is running in it. With no
 * running pane there is nothing to lose, so the app starts its own daemon.
 */
export function keepOlderDaemon(pong: DaemonCompatPong | null | undefined, minProtocol: number = MIN_DAEMON_PROTOCOL): KeepVerdict {
  const protocol = pong?.daemonProtocol;
  if (typeof protocol !== 'number' || !Number.isInteger(protocol)) {
    return { keep: false, reason: 'it reports no protocol' };
  }
  if (protocol < minProtocol) {
    return { keep: false, reason: `protocol ${protocol} is below ${minProtocol}` };
  }
  if (pong?.ownRuntime !== true) {
    return { keep: false, reason: 'it runs from the installed files, which the update replaced' };
  }
  const live = pong.liveSessions;
  if (typeof live !== 'number' || !(live > 0)) {
    return { keep: false, reason: 'no pane is running in it' };
  }
  return { keep: true, reason: `protocol ${protocol} works with this app and ${live} pane(s) are running in it` };
}
