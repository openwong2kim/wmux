/**
 * The person's own push relay (Settings › Remote & phone): what the app asks
 * the daemon about it. App only (shared/daemonFirstParty.ts). The secret goes
 * to the daemon in `save` and comes back in no answer.
 */
export const PUSH_RELAY_RPC = {
  status: 'daemon.push.relayStatus',
  save: 'daemon.push.relaySave',
  setOn: 'daemon.push.relaySetOn',
  remove: 'daemon.push.relayRemove',
  test: 'daemon.push.relayTest',
} as const;

/**
 * Why nothing is sent, first match first:
 *   - kill-switch   `WMUX_PUSH=0` in the daemon's environment
 *   - unreadable    the saved relay cannot be read
 *   - switched-off  the switch in Settings
 *   - no-relay      none in Settings and none in the environment
 */
export type PushRelayOff = 'kill-switch' | 'unreadable' | 'switched-off' | 'no-relay';

export interface PushRelayStatus {
  off: PushRelayOff | null;
  /** Where the relay comes from. One in Settings goes before the environment's. */
  source: 'settings' | 'environment' | null;
  relayUrl: string | null;
  /** The switch in Settings. */
  on: boolean;
  /** The iPhones that registered for notifications. */
  phones: Array<{ deviceId: string; name: string }>;
}

export type PushRelayChange =
  | { ok: true; status: PushRelayStatus }
  | {
      ok: false;
      /**
       *   - bad-address    not an HTTPS address (or HTTP on this computer)
       *   - bad-secret     empty, or not one line of printable ASCII
       *   - secret-needed  another address than the saved one, without its secret
       *   - unreadable     the saved relay cannot be read, so its switch cannot be kept
       *   - not-saved      the file could not be written
       */
      reason: 'bad-address' | 'bad-secret' | 'secret-needed' | 'unreadable' | 'not-saved';
    };

/** What became of a test on one phone. `PushDeviceResult` says what each means. */
export interface PushTestResult {
  deviceId: string;
  name: string;
  result: 'delivered' | 'forgotten' | 'refused' | 'waiting' | 'ended' | 'unsealable' | 'failed';
  status?: number | null;
  stage?: 'relay' | 'apns';
  reason?: string;
}

/** `results` is null when nothing was tried. */
export interface PushTestAnswer {
  at: number;
  results: PushTestResult[] | null;
}
