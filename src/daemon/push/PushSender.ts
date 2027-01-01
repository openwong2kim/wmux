// The daemon's outbound half of push: seal a notification per registered
// device and hand it to the relay.
//
// Everything sensitive happened before this file runs. The payload is sealed by
// `pushEnvelope` to a key only the phone holds, so what leaves here is an opaque
// blob plus an APNs routing token — the relay is designed around not being able
// to read it, and this module must not quietly widen that.
//
// The shape of the work is "fire and forget, but honestly": a notification is
// worth a best effort and never worth blocking the daemon, so sends are queued,
// bounded, and dropped oldest-first under pressure rather than allowed to grow.
// An approval prompt that arrives late is useless anyway — the whole point is a
// human answering something that is currently blocking an agent.
//
// The queue, the one retry, the timeout and the log-on-change rule all live in
// `RelayTransport`, which a second sender (LiveActivityPusher) shares. What is
// left here is the part that is about NOTIFICATIONS: sealing per device, and
// what Apple's word on a device token means for a push registration.

import {
  PushEnvelopeError,
  encodePushEnvelopeForRelay,
  sealPushEnvelope,
  type PushPayload,
} from '../../shared/push/pushEnvelope';
import {
  RELAY_QUEUE_CAP,
  RELAY_RETRY_BASE_MS,
  RELAY_RETRY_JITTER_MS,
  RELAY_TIMEOUT_MS,
  RelayTransport,
} from './RelayTransport';

/** One device that has told us where to reach it. */
export interface PushTarget {
  deviceId: string;
  name: string;
  push: {
    apnsToken: string;
    publicKey: string;
    /** When the device registered this. A newer one is a new registration. */
    registeredAt?: number;
    /**
     * Which Apple host this token belongs to, as the device reported at
     * registration. Forwarded verbatim; absent stays absent, and the relay then
     * uses whatever it was configured with. See `DevicePushRegistration`.
     */
    apnsEnvironment?: 'development' | 'production';
    /** What the app said it can handle (`POST /api/push-registration`). */
    capabilities?: string[];
  };
}

export interface PushSenderDeps {
  /** Relay base URL, e.g. `https://push.wmux.example`. Absent = push is off. */
  relayUrl?: string;
  /** The deployment-wide secret the relay requires. Absent = push is off. */
  relaySecret?: string;
  /** Devices that can be pushed to right now. Re-read per send — the roster moves. */
  targets: () => PushTarget[];
  /** Called when Apple says a token is dead (410), so we stop sending to it. */
  forgetPush: (deviceId: string) => void;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** Injected for tests. */
  now?: () => number;
  /** Injected for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Injected for tests so a retry does not really sleep. */
  sleep?: (ms: number) => Promise<void>;
}

/** Re-exported under their original names: these are this module's contract. */
export const PUSH_QUEUE_CAP = RELAY_QUEUE_CAP;
export const PUSH_TIMEOUT_MS = RELAY_TIMEOUT_MS;
export const PUSH_RETRY_BASE_MS = RELAY_RETRY_BASE_MS;
export const PUSH_RETRY_JITTER_MS = RELAY_RETRY_JITTER_MS;

/** APNs priorities the relay accepts. 10 = deliver now. */
const PRIORITY_IMMEDIATE = 10;

/**
 * Apple's reasons for a 400 that mean "this token will never work", as opposed
 * to a fault in the request. Sending to it again cannot succeed; only the phone
 * can fix it, by registering.
 */
const REFUSED_TOKEN_REASONS: ReadonlySet<string> = new Set(['BadDeviceToken', 'DeviceTokenNotForTopic']);

export interface PushSendOptions {
  collapseId?: string;
  requires?: string;
  deviceIds?: readonly string[];
  yields?: boolean;
}

/**
 * What became of one notification for one device:
 *   - delivered   Apple accepted it (not that the phone showed it)
 *   - forgotten   Apple says the token is gone; the registration was dropped
 *   - refused     Apple refused the token; nothing more is sent to this
 *                 registration
 *   - waiting     not sent: the token was refused before, and the phone has not
 *                 registered since
 *   - unsealable  not sent: the registered key cannot be sealed to
 *   - failed      the relay, Apple or the network failed it for another reason
 */
export interface PushDeviceResult {
  deviceId: string;
  result: 'delivered' | 'forgotten' | 'refused' | 'waiting' | 'unsealable' | 'failed';
  /** With `forgotten`, `refused` and `failed`: null when nothing answered. */
  status?: number | null;
  /** Who refused, and the reason they gave, when the answer said. */
  stage?: 'relay' | 'apns';
  reason?: string;
}

export class PushSender {
  private readonly deps: PushSenderDeps;
  private readonly now: () => number;
  private readonly transport: RelayTransport;
  /**
   * The registration, per device, whose token Apple refused. In memory only: a
   * restart costs one more refused send.
   */
  private readonly refused = new Map<string, { apnsToken: string; registeredAt: number | undefined }>();

  constructor(deps: PushSenderDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.transport = new RelayTransport({
      ...(deps.relayUrl !== undefined ? { relayUrl: deps.relayUrl } : {}),
      ...(deps.relaySecret !== undefined ? { relaySecret: deps.relaySecret } : {}),
      ...(deps.log ? { log: deps.log } : {}),
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      tag: '[push]',
      noun: 'notification',
    });
  }

  /**
   * Whether a send would do anything.
   *
   * `WMUX_PUSH=0` is the kill switch, and an unconfigured relay is inert rather
   * than an error — the relay is a release-track component that may simply not
   * be deployed for a given install, and a daemon must not log a failure per
   * notification because of it.
   */
  get enabled(): boolean {
    return this.transport.enabled;
  }

  /**
   * Queue one notification for every registered device. Returns immediately —
   * no caller of this is allowed to wait on a network round trip, least of all
   * the hook path.
   *
   * `requires` limits it to devices that registered that capability: a payload
   * an older app cannot act on never reaches it.
   *
   * `deviceIds` limits it further to those devices (an empty list reaches
   * nobody): a push only some devices may act on, and its retraction to the
   * devices that got it.
   *
   * `yields` marks a push that must never cost another one its place in the
   * queue (RELAY_YIELDING_CAP).
   */
  notify(payload: PushPayload, opts: PushSendOptions = {}): void {
    void this.deliver(payload, opts);
  }

  /**
   * `notify`, for a caller that wants to know what became of it: one result per
   * device it was for, once the queue got to it. Null when nothing was tried:
   * push is off, a full queue dropped it, or the send itself failed (logged).
   * Never rejects.
   */
  deliver(payload: PushPayload, opts: PushSendOptions = {}): Promise<PushDeviceResult[] | null> {
    if (!this.enabled) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.transport.enqueue(
        async () => {
          try {
            resolve(await this.send(payload, opts));
          } catch (err) {
            resolve(null);
            throw err; // The queue logs it and goes on.
          }
        },
        { yields: opts.yields === true, onDropped: () => resolve(null) },
      );
    });
  }

  /** Test seam: wait for the queue to empty. */
  async flush(): Promise<void> {
    await this.transport.flush();
  }

  /** Did Apple refuse the token of this very registration? */
  private isRefused(target: PushTarget): boolean {
    const held = this.refused.get(target.deviceId);
    if (!held) return false;
    if (held.apnsToken === target.push.apnsToken && held.registeredAt === target.push.registeredAt) return true;
    this.refused.delete(target.deviceId);
    return false;
  }

  private async send(payload: PushPayload, opts: PushSendOptions): Promise<PushDeviceResult[]> {
    const results: PushDeviceResult[] = [];
    let attempted = 0;
    let failed = 0;
    let lastStatus: number | null = null;
    const requires = opts.requires;
    const only = opts.deviceIds ? new Set(opts.deviceIds) : null;
    const targets = this.deps
      .targets()
      .filter((t) => requires === undefined || (t.push.capabilities?.includes(requires) ?? false))
      .filter((t) => only === null || only.has(t.deviceId));
    const ts = this.now();

    for (const target of targets) {
      const { deviceId } = target;
      if (this.isRefused(target)) {
        results.push({ deviceId, result: 'waiting' });
        continue;
      }
      attempted += 1;
      let blob: string;
      try {
        blob = encodePushEnvelopeForRelay(
          sealPushEnvelope({
            devicePublicKey: Buffer.from(target.push.publicKey, 'base64'),
            deviceId: target.deviceId,
            payload,
            ts,
          }),
        );
      } catch (err) {
        // A key we cannot seal to is a registration problem, not a transport
        // one. Say which device, never what we were trying to send.
        const code = err instanceof PushEnvelopeError ? err.code : 'unknown';
        this.deps.log?.('warn', `[push] could not seal for ${target.deviceId} (${code})`);
        results.push({ deviceId, result: 'unsealable' });
        continue;
      }

      const status = await this.transport.post('/push', {
        apnsDeviceToken: target.push.apnsToken,
        ciphertext: blob,
        priority: PRIORITY_IMMEDIATE,
        ...(opts.collapseId ? { collapseId: opts.collapseId } : {}),
        // Per device, so two builds of this app on one tailnet stop routing
        // each other's tokens to the wrong Apple host. Omitted when the device
        // could not name its own stage — the relay must not have one guessed
        // for it here either.
        ...(target.push.apnsEnvironment
          ? { apnsEnvironment: target.push.apnsEnvironment }
          : {}),
      });

      if (status === 200) {
        results.push({ deviceId, result: 'delivered' });
        this.transport.noteDelivered();
        continue;
      }
      const answer = this.transport.answerFor(status);
      const detail = {
        status,
        ...(answer?.stage ? { stage: answer.stage } : {}),
        ...(answer?.reason ? { reason: answer.reason } : {}),
      };
      // Only Apple's own answer says anything about the token. A 410 or a 400
      // from the relay, or from something in front of it, says nothing.
      const fromApple = answer?.stage === 'apns';
      if (status === 410 && fromApple) {
        // Apple's word that this token is gone. Continuing to send to it is
        // exactly the traffic that gets a provider throttled.
        this.deps.forgetPush(deviceId);
        results.push({ deviceId, result: 'forgotten', ...detail });
      } else {
        // EVERY other terminal outcome is reported. Handling only 200 and 410
        // left a misconfigured relay secret, a persistent 5xx, or a network
        // failure that survived the retry completely silent — the only symptom
        // would be a user noticing notifications that never arrive, which is
        // the least debuggable signal there is. The status is a number from the
        // relay; the payload is never mentioned.
        failed += 1;
        lastStatus = status;
        this.transport.noteFailure(deviceId, status);
        const refused = status === 400 && fromApple && REFUSED_TOKEN_REASONS.has(answer?.reason ?? '');
        if (refused) {
          // Kept, not forgotten: the registration may be fine and the relay on
          // the wrong Apple host. The phone registers each time it is opened.
          this.refused.set(deviceId, { apnsToken: target.push.apnsToken, registeredAt: target.push.registeredAt });
          this.deps.log?.('warn', `[push] nothing more is sent until ${deviceId} registers again`);
        }
        results.push({ deviceId, result: refused ? 'refused' : 'failed', ...detail });
      }
    }
    if (failed > 0) {
      this.deps.log?.(
        'warn',
        `[push] ${failed}/${attempted} notification(s) were not delivered` +
          `${lastStatus === null ? ' (no response)' : ` (last status ${lastStatus})`}`,
      );
    }
    return results;
  }
}
