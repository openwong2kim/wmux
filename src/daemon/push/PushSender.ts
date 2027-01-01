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
import { PushRelayState, type RelayTokenId } from './PushRelayState';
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
  /** The deployment-wide secret, for a relay that requires one. Absent = none is sent. */
  relaySecret?: string;
  /** Devices that can be pushed to right now. Re-read per send — the roster moves. */
  targets: () => PushTarget[];
  /** Called when Apple says a token is dead (410), so we stop sending to it. */
  forgetPush: (deviceId: string) => void;
  /** What is kept about the relay across restarts. Absent = in memory only. */
  state?: PushRelayState;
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

/** The relay's word that it no longer runs (with `stage: relay`). */
const SERVICE_ENDED_REASON = 'service-ended';

/** How long to wait after a 429 whose relay names no time. */
const RATE_LIMIT_WAIT_MS = 60_000;

/** Apple's reasons for a 400 that are about the token, not the request. */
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

export class PushSender {
  private readonly deps: PushSenderDeps;
  private readonly now: () => number;
  private readonly transport: RelayTransport;
  private readonly state: PushRelayState;
  private readonly schedule: (fn: () => void, ms: number) => void;
  /** Counts `deliver` calls, so a late second try can tell it is out of date. */
  private serial = 0;
  /** The newest call per collapse id, while one of that id is still under way. */
  private readonly newest = new Map<string, number>();

  constructor(deps: PushSenderDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.state = deps.state ?? new PushRelayState({ now: this.now });
    this.schedule = deps.schedule ?? ((fn, ms) => { setTimeout(fn, ms).unref(); });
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
    const call = ++this.serial;
    if (opts.collapseId) this.newest.set(opts.collapseId, call);
    return new Promise((resolve) => {
      this.transport.enqueue(
        async () => {
          try {
            const results = await this.send(payload, opts, call, true);
            if (!results.some((r) => r.retrying)) this.settle(opts, call);
            resolve(results);
          } catch (err) {
            this.settle(opts, call);
            resolve(null);
            throw err; // The queue logs it and goes on.
          }
        },
        {
          yields: opts.yields === true,
          onDropped: () => {
            this.settle(opts, call);
            resolve(null);
          },
        },
      );
    });
  }

  /** Since when the relay says its service has ended, or null. */
  get serviceEndedSince(): number | null {
    return this.deps.relayUrl ? this.state.serviceEndedSince(this.deps.relayUrl) : null;
  }

  /** Nothing of this call is still to be sent. */
  private settle(opts: PushSendOptions, call: number): void {
    if (opts.collapseId && this.newest.get(opts.collapseId) === call) this.newest.delete(opts.collapseId);
  }

  /**
   * Send to these devices once more in `wait` ms. Skipped when a later push has the
   * same collapse id: it replaces this one on the phone, and may be what
   * retracts it.
   */
  private retryLater(payload: PushPayload, opts: PushSendOptions, call: number, deviceIds: string[], wait: number): void {
    const again = { ...opts, deviceIds };
    this.schedule(() => {
      if (opts.collapseId && this.newest.get(opts.collapseId) !== call) return;
      this.transport.enqueue(
        async () => {
          try {
            if (!opts.collapseId || this.newest.get(opts.collapseId) === call) await this.send(payload, again, call, false);
          } finally {
            this.settle(opts, call);
          }
        },
        { yields: opts.yields === true, onDropped: () => this.settle(opts, call) },
      );
    }, wait);
  }

  /** Test seam: wait for the queue to empty. */
  async flush(): Promise<void> {
    await this.transport.flush();
  }

  private async send(payload: PushPayload, opts: PushSendOptions, call: number, mayRetry: boolean): Promise<PushDeviceResult[]> {
    const relayUrl = this.deps.relayUrl ?? '';
    const results: PushDeviceResult[] = [];
    let attempted = 0;
    let failed = 0;
    let lastStatus: number | null = null;
    const busy: string[] = [];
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
      const id: RelayTokenId = {
        relayUrl,
        apnsToken: target.push.apnsToken,
        ...(target.push.apnsEnvironment ? { apnsEnvironment: target.push.apnsEnvironment } : {}),
      };
      if (!this.state.mayAsk(relayUrl)) {
        results.push({ deviceId, result: 'ended' });
        continue;
      }
      if (this.state.isRefused(id)) {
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

      this.state.noteAsked(relayUrl);
      const receipt = this.state.receipt(id);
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
      });

      const answer = this.transport.answerFor(status);
      if (status === 200) {
        this.state.noteServiceAnswers(relayUrl);
        this.state.noteAccepted(id, answer?.receipt);
        results.push({ deviceId, result: 'delivered' });
        this.transport.noteDelivered();
        continue;
      }
      const detail = {
        status,
        ...(answer?.stage ? { stage: answer.stage } : {}),
        ...(answer?.reason ? { reason: answer.reason } : {}),
      };
      if (answer?.stage === 'relay' && answer.reason === SERVICE_ENDED_REASON) {
        if (this.state.serviceEndedSince(relayUrl) === null) {
          this.deps.log?.('warn', '[push] the relay says its service has ended; it is asked again once a day');
        }
        this.state.noteServiceEnded(relayUrl);
        results.push({ deviceId, result: 'ended', ...detail });
        continue;
      }
      // An answer without the relay's header may be anything in front of it.
      if (answer?.stage) this.state.noteServiceAnswers(relayUrl);
      // Only Apple's own answer says anything about the token. A 410 or a 400
      // from the relay, or from something in front of it, says nothing.
      const fromApple = answer?.stage === 'apns';
      if (status === 410 && fromApple) this.state.forget(id);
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
          this.state.noteRefused(id);
          this.deps.log?.('warn', `[push] Apple refused the token of ${deviceId}; it is not used again for a day`);
        }
        // The relay is busy, not broken: once more, while the notification is
        // still worth reading.
        const wait = answer?.retryAfterMs ?? RATE_LIMIT_WAIT_MS;
        const retrying = mayRetry && status === 429 && answer?.stage === 'relay' && this.now() - ts + wait < PUSH_MAX_AGE_MS;
        if (retrying) {
          busy.push(deviceId);
          busyFor = Math.max(busyFor, wait);
        }
        results.push({ deviceId, result: refused ? 'refused' : 'failed', ...detail, ...(retrying ? { retrying } : {}) });
      }
    }
    if (busy.length > 0) this.retryLater(payload, opts, call, busy, busyFor);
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
