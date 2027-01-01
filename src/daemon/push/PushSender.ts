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
  PUSH_MAX_AGE_MS,
  PushEnvelopeError,
  encodePushEnvelopeForRelay,
  sealPushEnvelope,
  type PushPayload,
} from '../../shared/push/pushEnvelope';
import type { PushRelayState, RelayTokenId } from './PushRelayState';
import type { RelayAddress } from './RelaySettings';
import {
  RELAY_QUEUE_CAP,
  RELAY_RETRY_BASE_MS,
  RELAY_RETRY_JITTER_MS,
  RELAY_TIMEOUT_MS,
  RelayTransport,
  saysServiceEnded,
} from './RelayTransport';

/** One device that has told us where to reach it. */
export interface PushTarget {
  deviceId: string;
  name: string;
  push: {
    apnsToken: string;
    publicKey: string;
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
  /** The relay to send through now, asked for each send. Null = push is off. */
  relay: () => RelayAddress | null;
  /** Devices that can be pushed to right now. Re-read per send — the roster moves. */
  targets: () => PushTarget[];
  /** Called when Apple says a token is dead (410), so we stop sending to it. */
  forgetPush: (deviceId: string) => void;
  /** What is kept about the relay across restarts. Absent = in memory only. */
  state?: PushRelayState;
  /** Is this notification still worth a second try? Absent = it is. */
  stillWanted?: (payload: PushPayload) => boolean;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** Injected for tests. */
  now?: () => number;
  /** Injected for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Injected for tests so a retry does not really sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** Injected for tests: run `fn` after `ms`, without keeping the daemon alive. */
  schedule?: (fn: () => void, ms: number) => void;
}

/** Re-exported under their original names: these are this module's contract. */
export const PUSH_QUEUE_CAP = RELAY_QUEUE_CAP;
export const PUSH_TIMEOUT_MS = RELAY_TIMEOUT_MS;
export const PUSH_RETRY_BASE_MS = RELAY_RETRY_BASE_MS;
export const PUSH_RETRY_JITTER_MS = RELAY_RETRY_JITTER_MS;

/** APNs priorities the relay accepts. 10 = deliver now. */
const PRIORITY_IMMEDIATE = 10;

/** How long to wait after a 429 whose relay names no time. */
const RATE_LIMIT_WAIT_MS = 60_000;

/** Apple's reasons for a 400 that are about the token, not the request. */
const REFUSED_TOKEN_REASONS: ReadonlySet<string> = new Set(['BadDeviceToken', 'DeviceTokenNotForTopic']);

export interface PushSendOptions {
  collapseId?: string;
  requires?: string;
  deviceIds?: readonly string[];
  yields?: boolean;
  /** No second try when the relay is busy: the caller sends it again itself. */
  once?: boolean;
  /**
   * The person's own test. It is tried even where a send would wait: for a
   * token Apple refused today, or a relay that said its service has ended. And
   * only now: a busy relay's second try would come after the answer was read.
   */
  test?: boolean;
}

/**
 * What became of one notification for one device:
 *   - delivered   Apple accepted it (not that the phone showed it)
 *   - forgotten   Apple says the token is gone; the registration was dropped
 *   - refused     Apple refused the token; it is not used again for a day
 *   - waiting     not sent: Apple refused this token less than a day ago
 *   - ended       the relay's service has ended; it is asked again once a day
 *   - unsealable  not sent: the registered key cannot be sealed to
 *   - failed      the relay, Apple or the network failed it for another reason
 */
export interface PushDeviceResult {
  deviceId: string;
  result: 'delivered' | 'forgotten' | 'refused' | 'waiting' | 'ended' | 'unsealable' | 'failed';
  /** When it was sent and not delivered: null when nothing answered. */
  status?: number | null;
  /** Who refused, and the reason they gave, when the answer said. */
  stage?: 'relay' | 'apns';
  reason?: string;
  /** With `failed`: the relay was busy, and it is sent once more shortly. */
  retrying?: true;
}

/** A notification a busy relay turned away, waiting for its second try. */
interface SecondTry {
  payload: PushPayload;
  opts: PushSendOptions;
  /** The `deliver` call it belongs to; a higher one is newer. */
  call: number;
  /** The phones still to reach with it. */
  deviceIds: Set<string>;
  /** Past this, an envelope of the first try would be too old to open. */
  until: number;
}

export class PushSender {
  private readonly deps: PushSenderDeps;
  private readonly now: () => number;
  private readonly transport: RelayTransport;
  private readonly schedule: (fn: () => void, ms: number) => void;
  private serial = 0;
  private readonly secondTries = new Set<SecondTry>();

  constructor(deps: PushSenderDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.schedule = deps.schedule ?? ((fn, ms) => { setTimeout(fn, ms).unref(); });
    this.transport = new RelayTransport({
      relay: deps.relay,
      ...(deps.state ? { state: deps.state } : {}),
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
   *
   * Returns false when push is off, so nothing goes out.
   */
  notify(payload: PushPayload, opts: PushSendOptions = {}): boolean {
    void this.deliver(payload, opts);
    return this.enabled;
  }

  /**
   * `notify`, for a caller that wants to know what became of it: one result per
   * device it was for, once the queue got to it. Null when nothing was tried:
   * push is off, a full queue dropped it, or the send itself failed (logged).
   * Never rejects.
   */
  deliver(payload: PushPayload, opts: PushSendOptions = {}): Promise<PushDeviceResult[] | null> {
    if (!this.enabled) return Promise.resolve(null);
    const call = ++this.serial;
    return new Promise((resolve) => {
      this.transport.enqueue(
        async () => {
          try {
            resolve(await this.send(payload, opts, call));
          } catch (err) {
            resolve(null);
            throw err; // The queue logs it and goes on.
          }
        },
        { yields: opts.yields === true, first: opts.test === true, onDropped: () => resolve(null) },
      );
    });
  }

  /** Since when the relay says its service has ended, or null. */
  get serviceEndedSince(): number | null {
    return this.transport.serviceEndedSince;
  }

  private tryAgainLater(again: SecondTry, wait: number): void {
    if (this.secondTries.size >= PUSH_QUEUE_CAP) return;
    this.secondTries.add(again);
    const drop = (): void => { this.secondTries.delete(again); };
    // The timer can be hours late (the computer slept), and the queue slow.
    const due = (): boolean => again.deviceIds.size > 0 && this.now() < again.until
      && (this.deps.stillWanted?.(again.payload) ?? true);
    this.schedule(() => {
      if (!due()) return drop();
      this.transport.enqueue(
        async () => {
          drop();
          if (due()) await this.send(again.payload, { ...again.opts, deviceIds: [...again.deviceIds] }, again.call, true);
        },
        { yields: again.opts.yields === true, spare: true, onDropped: drop },
      );
    }, wait);
  }

  /**
   * A push of `call` is on that phone, or waits for its own second try: an
   * older one with the same collapse id must not come after it. It would bring
   * back what this one replaced or retracted.
   */
  private supersede(collapseId: string | undefined, deviceId: string, call: number): void {
    if (!collapseId) return;
    for (const again of this.secondTries) {
      if (again.call < call && again.opts.collapseId === collapseId) again.deviceIds.delete(deviceId);
    }
  }

  /** Test seam: wait for the queue to empty. */
  async flush(): Promise<void> {
    await this.transport.flush();
  }

  private async send(payload: PushPayload, opts: PushSendOptions, call: number, isSecondTry = false): Promise<PushDeviceResult[]> {
    const { state } = this.transport;
    const results: PushDeviceResult[] = [];
    let attempted = 0;
    let failed = 0;
    let lastStatus: number | null = null;
    const busy = new Set<string>();
    let busyFor = 0;
    const requires = opts.requires;
    const only = opts.deviceIds ? new Set(opts.deviceIds) : null;
    const targets = this.deps
      .targets()
      .filter((t) => requires === undefined || (t.push.capabilities?.includes(requires) ?? false))
      .filter((t) => only === null || only.has(t.deviceId));
    const ts = this.now();

    for (const target of targets) {
      const { deviceId } = target;
      if (!this.transport.enabled) break; // Switched off, or the relay removed, meanwhile.
      const id: RelayTokenId = {
        relayUrl: this.transport.relayUrl,
        apnsToken: target.push.apnsToken,
        ...(target.push.apnsEnvironment ? { apnsEnvironment: target.push.apnsEnvironment } : {}),
      };
      if (!opts.test && !this.transport.mayAsk) {
        results.push({ deviceId, result: 'ended' });
        continue;
      }
      if (!opts.test && state.isRefused(id)) {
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

      const receipt = state.receipt(id);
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
        ...(receipt !== undefined ? { receipt } : {}),
      }, { test: opts.test === true });

      const answer = this.transport.answerFor(status);
      // Only Apple's own answer says anything about the token or the push. One
      // from the relay, or from something in front of it, does not.
      const fromApple = answer?.stage === 'apns';
      if (status === 200 && fromApple) {
        state.noteAccepted(id, answer.receipt);
        this.supersede(opts.collapseId, deviceId, call);
        results.push({ deviceId, result: 'delivered' });
        this.transport.noteDelivered();
        continue;
      }
      const detail = {
        status,
        ...(answer?.stage ? { stage: answer.stage } : {}),
        ...(answer?.reason ? { reason: answer.reason } : {}),
      };
      if (saysServiceEnded(answer)) {
        results.push({ deviceId, result: 'ended', ...detail });
        continue;
      }
      if (status === 410 && fromApple) state.forget(id);
      // Read again: the phone may have registered a new token while this one
      // was on its way, and the answer is not about that one.
      if (status === 410 && fromApple && this.stillRegistered(target)) {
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
          // Not forgotten: the token may be fine and the relay on the wrong
          // Apple host, so it gets one more try a day. Registering it again
          // proves nothing, the app does that each time it is opened.
          state.noteRefused(id);
          this.deps.log?.('warn', `[push] Apple refused the token of ${deviceId}; it is not used again for a day`);
        }
        // The relay is busy, not broken: once more, while the notification is
        // still worth reading.
        const wait = answer?.retryAfterMs ?? RATE_LIMIT_WAIT_MS;
        const retrying = !isSecondTry && !opts.test && !opts.once && status === 429 && answer?.stage === 'relay' && this.now() - ts + wait < PUSH_MAX_AGE_MS;
        if (retrying) {
          busy.add(deviceId);
          busyFor = Math.max(busyFor, wait);
          this.supersede(opts.collapseId, deviceId, call);
        }
        results.push({ deviceId, result: refused ? 'refused' : 'failed', ...detail, ...(retrying ? { retrying } : {}) });
      }
    }
    if (busy.size > 0) this.tryAgainLater({ payload, opts, call, deviceIds: busy, until: ts + PUSH_MAX_AGE_MS }, busyFor);
    if (failed > 0) {
      this.deps.log?.(
        'warn',
        `[push] ${failed}/${attempted} notification(s) were not delivered` +
          `${lastStatus === null ? ' (no response)' : ` (last status ${lastStatus})`}`,
      );
    }
    return results;
  }

  private stillRegistered(target: PushTarget): boolean {
    return this.deps.targets().some((t) => t.deviceId === target.deviceId && t.push.apnsToken === target.push.apnsToken);
  }
}
