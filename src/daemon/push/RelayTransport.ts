// The part of "talk to the relay" that has nothing to do with what is being
// sent: a bounded queue, one retry, a timeout, and failure logging that says
// something once instead of once per attempt.
//
// Extracted from PushSender because a second sender arrived (LiveActivityPusher)
// and the alternative was a second copy of the queue discipline. That discipline
// is not incidental — the drop-oldest cap and the log-on-change rule are what
// keep a relay outage from becoming a daemon problem, and two copies of it would
// drift on the first fix.
//
// This module knows URLs, statuses and a bearer secret. It never knows what a
// body means.

import { PushRelayState, isRelayReceipt } from './PushRelayState';

/** Give up on the relay rather than hold a slot indefinitely. */
export const RELAY_TIMEOUT_MS = 5_000;

/** One retry, jittered, for a transport blip or a 5xx. Never more. */
export const RELAY_RETRY_BASE_MS = 400;
export const RELAY_RETRY_JITTER_MS = 400;

/**
 * How many sends wait when the relay is slow or down.
 *
 * Small on purpose. These are "someone is blocked on you right now" events; a
 * backlog of them is not a backlog worth delivering, it is a sign the phone
 * already missed the moment. Drop-oldest keeps the newest, which is the one
 * still worth answering.
 */
export const RELAY_QUEUE_CAP = 32;
/**
 * Entries queued with `yields` (a browser help push) held at most. They never
 * push another entry out: when the queue is full one of their own goes, or
 * the new one is refused.
 */
export const RELAY_YIELDING_CAP = 8;

export interface RelayTransportDeps {
  /** Relay base URL, e.g. `https://push.wmux.example`. Absent = push is off. */
  relayUrl?: string;
  /** The deployment-wide secret, for a relay that requires one. Absent = none is sent. */
  relaySecret?: string;
  /** What is kept about the relay, shared by every sender. Absent = in memory only. */
  state?: PushRelayState;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** Injected for tests. */
  now?: () => number;
  /** Injected for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Injected for tests so a retry does not really sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** Log prefix, so two senders sharing this file stay tellable apart. */
  tag?: string;
  /** What one queued item is called in a log line. */
  noun?: string;
}

/**
 * The relay the environment names. The two variables are one bundle: with only
 * one of them set, push is off.
 */
export function relayFromEnv(env: NodeJS.ProcessEnv): { relayUrl?: string; relaySecret?: string } {
  const relayUrl = env.WMUX_PUSH_RELAY_URL;
  const relaySecret = env.WMUX_PUSH_RELAY_SECRET;
  return relayUrl && relaySecret ? { relayUrl, relaySecret } : {};
}

/** The relay's word that it no longer runs (with `stage: relay`). */
const SERVICE_ENDED_REASON = 'service-ended';

/** Plain HTTP is only permitted for local relay development. */
function isSafeRelayUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || (url.protocol === 'http:'
      && (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'));
  } catch {
    return false;
  }
}

export class RelayTransport {
  private readonly deps: RelayTransportDeps;
  readonly state: PushRelayState;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly tag: string;
  private readonly noun: string;
  private readonly queue: Array<{ run: () => Promise<void>; yields: boolean; onDropped?: () => void }> = [];
  /**
   * The in-flight drain, or null. A boolean flag was not enough: `flush()`
   * would see "already draining" and return immediately, so it awaited nothing
   * and every test that inspected the result raced the sends it was checking.
   */
  private drainPromise: Promise<void> | null = null;
  private dropped = 0;
  /** Last terminal failure status, so a steady outage logs once, not per send. */
  private lastFailureStatus: number | null | undefined = undefined;
  /** Reason that accompanied it, so a 403 whose reason changes logs again. */
  private lastFailureReason: string | undefined = undefined;
  /**
   * What the relay said alongside the status `post` last returned. A side
   * channel rather than a wider return type, so callers keep comparing a plain
   * status. The queue is serial, so `post` and the `noteFailure` that follows
   * it never interleave with another send; `answerFor` still checks the
   * status matches before trusting it.
   */
  private lastAnswer: RelayAnswer | null = null;

  constructor(deps: RelayTransportDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.state = deps.state ?? new PushRelayState({ now: this.now });
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.tag = deps.tag ?? '[push]';
    this.noun = deps.noun ?? 'notification';
    if (deps.relayUrl && !isSafeRelayUrl(deps.relayUrl)) {
      deps.log?.('warn', `${this.tag} relay disabled: URL must use HTTPS or HTTP loopback`);
    }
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
    if (process.env.WMUX_PUSH === '0') return false;
    return isSafeRelayUrl(this.deps.relayUrl);
  }

  /**
   * Queue one unit of work and return immediately — no caller of this is
   * allowed to wait on a network round trip, least of all the hook path.
   *
   * `onDropped` is called instead of `run` when a full queue gives this entry
   * up, so a caller that reports a result always has one. `spare` marks an
   * entry older than it looks (a second try): it never costs another its place.
   */
  enqueue(run: () => Promise<void>, opts: { yields?: boolean; spare?: boolean; onDropped?: () => void } = {}): void {
    const yields = opts.yields === true;
    const yielding = this.queue.filter((item) => item.yields).length;
    if (opts.spare && (this.queue.length >= RELAY_QUEUE_CAP || (yields && yielding >= RELAY_YIELDING_CAP))) {
      opts.onDropped?.();
      return;
    }
    if ((yields && yielding >= RELAY_YIELDING_CAP) || this.queue.length >= RELAY_QUEUE_CAP) {
      // A yielding entry goes first; a yielding newcomer never pushes out
      // anything else.
      const victim = this.queue.findIndex((item) => item.yields);
      const evicted = victim >= 0 ? this.queue.splice(victim, 1)[0] : yields ? undefined : this.queue.shift();
      evicted?.onDropped?.();
      this.dropped += 1;
      // One line per burst, not per drop: a relay outage would otherwise write
      // the log it is preventing us from delivering.
      if (this.dropped === 1 || this.dropped % 25 === 0) {
        this.deps.log?.('warn', `${this.tag} queue full, dropped ${this.dropped} ${this.noun}(s)`);
      }
      if (victim < 0 && yields) {
        opts.onDropped?.();
        return;
      }
    }
    this.queue.push({ run, yields, ...(opts.onDropped ? { onDropped: opts.onDropped } : {}) });
    void this.drain();
  }

  /** Test seam: wait for the queue to empty. */
  async flush(): Promise<void> {
    do {
      await this.drain();
    } while (this.drainPromise || this.queue.length > 0);
  }

  /** Join the in-flight drain, or start one. Never runs two at once. */
  private drain(): Promise<void> {
    if (!this.drainPromise) {
      this.drainPromise = this.runDrain().finally(() => {
        this.drainPromise = null;
        // Queued after the last look at the queue, before this ran: that
        // `enqueue` joined a drain that was already over.
        if (this.queue.length > 0) void this.drain();
      });
    }
    return this.drainPromise;
  }

  private async runDrain(): Promise<void> {
    while (this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next) break;
      try {
        await next.run();
      } catch (err) {
        // A send that throws must not wedge the queue — the next item is a
        // fresh attempt against a possibly-recovered relay.
        this.deps.log?.('warn', `${this.tag} send failed: ${errMsg(err)}`);
      }
    }
  }

  /**
   * A delivery landed. Says so only when it follows a failure, so a healthy
   * relay is silent and a recovery is one line.
   */
  noteDelivered(): void {
    if (this.lastFailureStatus === undefined) return;
    this.deps.log?.('info', `${this.tag} relay is answering again`);
    this.lastFailureStatus = undefined;
    this.lastFailureReason = undefined;
  }

  /**
   * What came with the status `post` just returned: who refused (the relay or
   * Apple) and why. Null when there was no answer, or nothing readable in it.
   */
  answerFor(status: number | null): RelayAnswer | null {
    return status !== null && this.lastAnswer?.status === status ? this.lastAnswer : null;
  }

  /**
   * Remember the last terminal failure, and log a distinct one only when its
   * status or reason CHANGES.
   *
   * A relay that is down fails identically for every send, and one line per
   * attempt would bury the change that matters — a 401 turning into a 200, a
   * 500 turning into a 429, or a 403 for a bad device token turning into a 403
   * for an expired provider token.
   */
  noteFailure(subject: string, status: number | null): void {
    const answer = this.answerFor(status);
    const reason = answer?.reason;
    // A missing reason on a repeat status is not news: a body that could not be
    // read must not make a steady outage log once per send.
    if (status === this.lastFailureStatus && (reason === undefined || reason === this.lastFailureReason)) return;
    this.lastFailureStatus = status;
    this.lastFailureReason = reason;
    const detail = answer ? describeAnswer(answer) : '';
    this.deps.log?.(
      'warn',
      status === null
        ? `${this.tag} no response from the relay for ${subject} (after one retry)`
        : `${this.tag} relay answered ${status}${detail} for ${subject}`,
    );
  }

  /**
   * POST once, retry once on a transport failure or a 5xx.
   *
   * Not retried: 4xx. A rejected token or a refused secret does not get better
   * by being sent again, and hammering the relay with it is the behaviour the
   * rate limit exists to stop.
   *
   * A relay that said its service has ended is asked once a day; null in
   * between.
   */
  async post(routePath: string, body: Record<string, unknown>): Promise<number | null> {
    if (!isSafeRelayUrl(this.deps.relayUrl)) return null;
    if (process.env.WMUX_PUSH === '0' || !this.mayAsk) return null;
    this.state.noteAsked(this.relayUrl);
    let status = await this.postOnce(routePath, body);
    if (status === null || status >= 500) {
      await this.sleep(
        RELAY_RETRY_BASE_MS + Math.floor(jitterSeed(this.now()) * RELAY_RETRY_JITTER_MS),
      );
      status = await this.postOnce(routePath, body);
    }
    this.noteService(status);
    return status;
  }

  get relayUrl(): string {
    return this.deps.relayUrl ?? '';
  }

  /** False while the relay's service has ended and it was asked today. */
  get mayAsk(): boolean {
    return this.state.mayAsk(this.relayUrl);
  }

  /** Since when the relay says its service has ended, or null. */
  get serviceEndedSince(): number | null {
    return this.state.serviceEndedSince(this.relayUrl);
  }

  private noteService(status: number | null): void {
    const answer = this.answerFor(status);
    // Without its header it may be anything in front of the relay.
    if (!answer?.stage) return;
    if (!saysServiceEnded(answer)) {
      this.state.noteServiceAnswers(this.relayUrl);
      return;
    }
    if (this.serviceEndedSince === null) {
      this.deps.log?.('warn', `${this.tag} the relay says its service has ended; it is asked again once a day`);
    }
    this.state.noteServiceEnded(this.relayUrl);
  }

  /** One attempt. Returns the HTTP status, or null when it never got an answer. */
  private async postOnce(
    routePath: string,
    body: Record<string, unknown>,
  ): Promise<number | null> {
    const url = `${String(this.deps.relayUrl).replace(/\/+$/, '')}${routePath}`;
    this.lastAnswer = null;
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.deps.relaySecret ? { authorization: `Bearer ${this.deps.relaySecret}` } : {}),
        },
        body: JSON.stringify(body),
        // A redirect off the pinned host would carry the bearer secret with it.
        redirect: 'manual',
        signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
      });
      this.lastAnswer = await readAnswer(res);
      return res.status;
    } catch {
      // Never log the body or the URL's query — there is none, but the habit is
      // what keeps this module's blindness claim true.
      return null;
    }
  }
}

export function saysServiceEnded(answer: RelayAnswer | null): boolean {
  return answer?.stage === 'relay' && answer.status !== 200 && answer.reason === SERVICE_ENDED_REASON;
}

/** Longest error body worth reading. The relay's are a few dozen bytes. */
const RELAY_ANSWER_MAX_BYTES = 1024;

/**
 * Shape of a reason worth repeating in a log line: Apple's closed enum
 * (`BadDeviceToken`) or the relay's own (`bad-json`, a field name). Anything
 * else — spaces, newlines, length — is dropped rather than echoed. So is a run
 * of hex: no reason looks like one, and a device token does.
 */
const SAFE_REASON = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const HEX_RUN = /^[0-9A-Fa-f]{16,}$/;

export interface RelayAnswer {
  status: number;
  reason?: string;
  stage?: 'relay' | 'apns';
  /** With an accepted push: what the relay wants to see with the next one. */
  receipt?: string;
  /** How long the relay asks to wait, from `retry-after`. */
  retryAfterMs?: number;
}

/**
 * Pull what the relay says out of its answer. Bounded, and best effort: a body
 * that is too long, not JSON, or carries a value of the wrong shape yields the
 * status alone. Nothing else from the body is kept, so nothing else can reach a
 * log.
 */
async function readAnswer(res: Response): Promise<RelayAnswer> {
  const answer: RelayAnswer = { status: res.status };
  const stage = res.headers.get('x-wmux-relay-stage');
  if (stage === 'relay' || stage === 'apns') answer.stage = stage;
  const retryAfter = res.headers.get('retry-after');
  if (retryAfter !== null && /^\d{1,6}$/.test(retryAfter)) answer.retryAfterMs = Number(retryAfter) * 1_000;
  try {
    const text = await readBounded(res, RELAY_ANSWER_MAX_BYTES);
    if (text === null) return answer;
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const reason = (parsed as { reason?: unknown }).reason;
      if (typeof reason === 'string' && SAFE_REASON.test(reason) && !HEX_RUN.test(reason)) answer.reason = reason;
      const receipt = (parsed as { receipt?: unknown }).receipt;
      if (res.status === 200 && isRelayReceipt(receipt)) answer.receipt = receipt;
    }
  } catch {
    // An unreadable body costs the detail, never the status.
  }
  return answer;
}

/** The body as text, or null when it is longer than `max` bytes. */
async function readBounded(res: Response, max: number): Promise<string | null> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) return null;
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function describeAnswer(answer: RelayAnswer): string {
  if (answer.stage && answer.reason) return ` (${answer.stage}: ${answer.reason})`;
  if (answer.reason) return ` (${answer.reason})`;
  if (answer.stage) return ` (${answer.stage})`;
  return '';
}

/**
 * Jitter without `Math.random`, so a test can pin it through the injected clock
 * and a retry storm still spreads out in production.
 */
function jitterSeed(now: number): number {
  return ((now % 1000) + 1) / 1001;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
