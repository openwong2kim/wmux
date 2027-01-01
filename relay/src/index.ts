/**
 * wmux push relay — a stateless, blind forwarder from user daemons to APNs.
 *
 * WHY IT EXISTS
 * APNs requires the app's .p8 provider key. That key cannot ship inside user
 * daemons (anyone holding it could push to every wmux user), so a relay the
 * project operates sits between them. This is a release-track component: every
 * user's daemon is a client of this one deployment.
 *
 * THE BLINDNESS CLAIM — verifiable by reading this file
 * The operator of this relay cannot read anyone's notification contents:
 *   1. `ciphertext` arrives already sealed by the daemon (AES-256-GCM, under a
 *      key agreed with the phone's own key pair, whose private half never
 *      leaves it — see src/shared/push/pushEnvelope.ts). The relay has no key
 *      material for it.
 *   2. It is treated as an opaque string: validated for length and base64
 *      charset in validate.ts, then copied verbatim into the APNs payload.
 *      There is no `atob`, no `JSON.parse`, no substring of it anywhere in this
 *      file.
 *   3. `logEvent` accepts a closed set of fields — none of which can hold the
 *      ciphertext or the device token — and it is the only logging path.
 * The visible alert the relay sends is a fixed placeholder; the iOS Notification
 * Service Extension decrypts and rewrites it on-device.
 *
 * What is NOT sealed, so that nobody reads more into the claim: the envelope
 * states the phone's device id and the time beside the ciphertext, and the
 * request names the APNs token, the collapse id and the sender's address. This
 * file does not look at the first two; it could.
 *
 * THE ONE EXCEPTION, AND IT IS NOT A NOTIFICATION BODY
 * `POST /live` carries Live Activity content-state, which CANNOT be sealed: a
 * Live Activity push never runs the Notification Service Extension, so there is
 * nowhere on-device to decrypt an envelope. What it carries is six named
 * integers — counts of pending approvals, blocked panes, agents — validated
 * against a closed allowlist in validate.ts so an unknown field can never ride
 * along — plus, on a `start` only, the daemon's display name (at most 64
 * characters), because an activity's attributes are fixed when it starts. No
 * pane name, no workspace, no question text, no preview. The claim above stands
 * for every notification BODY; on this route the relay can read a set of
 * counters and that one name.
 *
 * WHO MAY SEND (`RELAY_ACCESS`)
 *   unset     private: callers present RELAY_SHARED_SECRET. The default.
 *   `public`  anyone, within the limits of limits.ts; `/push` only, for the
 *             production stage only. Senders that have reached a phone before
 *             show it with a receipt (receipt.ts).
 *   `ended`   nobody: every request is told that the service has ended.
 *
 * STATE
 * One cached APNs provider JWT per isolate (apnsJwt.ts) and, on a public relay,
 * which senders are paused (limits.ts). No KV, no D1, no database, no accounts,
 * no queue. Cloudflare counts requests for the limits.
 */

import { createApnsTokenProvider, type ApnsTokenProvider } from './apnsJwt';
import {
  allowed,
  BadTokenPause,
  LIMITER_NAMES,
  LIMIT_RETRY_SECONDS,
  senderOf,
  type RelayLimiters,
  type Sender,
} from './limits';
import { RECEIPT_RENEW_SECONDS, RECEIPT_SECRET_MIN_CHARS, receiptSecondsLeft, signReceipt } from './receipt';
import {
  exceedsDeclaredBodyLimit,
  MAX_BODY_BYTES,
  validateLiveRequest,
  validatePushRequest,
  type LiveActivityRequest,
  type PushRequest,
} from './validate';

export interface RelayEnv extends RelayLimiters {
  /** Contents of the AuthKey_XXXXXXXXXX.p8 file (secret). */
  APNS_KEY_P8: string;
  /** 10-character Key ID matching the .p8 (secret). */
  APNS_KEY_ID: string;
  /** 10-character Apple Developer Team ID (secret). */
  APNS_TEAM_ID: string;
  /** The iOS app's bundle identifier — APNs calls this the topic (secret). */
  APNS_TOPIC: string;
  /**
   * The secret the callers of a private relay present as
   * `Authorization: Bearer …`: one value for the whole deployment, set with
   * `wrangler secret put` and given to each daemon by its operator. It is not
   * an account and needs no storage. Without it nobody but those daemons can
   * use the provider key.
   *
   * Required on a private relay, deliberately: an unconfigured one refuses
   * rather than serving openly. Refused on a public one, where it would protect
   * nothing: whoever set it meant the relay to be private.
   */
  RELAY_SHARED_SECRET?: string;
  /** Who may send; see the file header. Not a secret. */
  RELAY_ACCESS?: string;
  /** Signs the receipts of a public relay (secret). Any random value. */
  RELAY_RECEIPT_SECRET?: string;
  /** 'sandbox' routes to Apple's sandbox host. Anything else means production. */
  APNS_ENV?: string;
}

const APNS_HOST_PRODUCTION = 'https://api.push.apple.com';
const APNS_HOST_SANDBOX = 'https://api.sandbox.push.apple.com';

/**
 * Which Apple host to send to. Two compiled-in constants and nothing else — the
 * request selects between them, it never supplies one.
 *
 * `development` is Apple's word in `aps-environment`, `sandbox` is Apple's word
 * for the host, and they name the same stage. Both are accepted so neither the
 * app's vocabulary nor the deployment's has to be translated at the call site.
 */
export function apnsHost(perRequest: string | undefined, configured: string | undefined): string {
  const stage = perRequest ?? configured;
  return stage === 'development' || stage === 'sandbox' ? APNS_HOST_SANDBOX : APNS_HOST_PRODUCTION;
}

/** Give up on Apple rather than hold a daemon's socket open indefinitely. */
const APNS_TIMEOUT_MS = 10_000;

/**
 * Matches PUSH_MAX_AGE_MS in pushEnvelope.ts: a notification delivered after the
 * envelope goes stale cannot be decrypted, so asking Apple to keep retrying past
 * that point only produces an alert the extension will refuse.
 */
const APNS_EXPIRATION_SECONDS = 300;

/**
 * What the lock screen shows if the Notification Service Extension does not run
 * (low memory, extension crash, older build). The relay cannot do better — it
 * cannot read the real title.
 */
const PLACEHOLDER_ALERT = { title: 'wmux', body: 'New activity' } as const;

/** APNs reasons that mean "your provider token is no good, sign a fresh one". */
const TOKEN_RETRY_REASONS = new Set(['ExpiredProviderToken', 'InvalidProviderToken']);

/**
 * The only logging path in the relay. The parameter type is deliberately closed:
 * there is no field here that could carry a ciphertext, a device token, or any
 * part of a notification, so "the relay never logs payloads" is enforced by the
 * type rather than by reviewer vigilance.
 */
function logEvent(fields: {
  event: 'push' | 'reject' | 'error';
  status: number;
  apnsStatus?: number;
  reason?: string;
  ms?: number;
}): void {
  console.log(JSON.stringify(fields));
}

let provider: ApnsTokenProvider | null = null;
let providerKeyId: string | null = null;
let badTokens = new BadTokenPause();

function getProvider(env: RelayEnv): ApnsTokenProvider {
  if (provider === null || providerKeyId !== env.APNS_KEY_ID) {
    provider = createApnsTokenProvider({
      keyP8: env.APNS_KEY_P8,
      keyId: env.APNS_KEY_ID,
      teamId: env.APNS_TEAM_ID,
    });
    providerKeyId = env.APNS_KEY_ID;
  }
  return provider;
}

/** Exported for tests only. The deployed Worker never calls this. */
export function resetRelayStateForTests(): void {
  provider = null;
  providerKeyId = null;
  badTokens = new BadTokenPause();
}

function json(
  status: number,
  body: Record<string, unknown>,
  stage: 'relay' | 'apns',
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      // Lets the daemon tell "Apple said no" from "the relay said no" without
      // guessing from the status code.
      'x-wmux-relay-stage': stage,
      'cache-control': 'no-store',
      ...headers,
    },
  });
}

/**
 * Length-independent comparison of two short ASCII secrets.
 *
 * Workers has no `crypto.timingSafeEqual`, and `===` on a secret leaks its
 * prefix through response timing. Comparing the SHA-256 of each side keeps the
 * loop fixed-length whatever the caller sends, so a wrong length costs the same
 * as a wrong byte.
 */
async function secretsMatch(presented: string, expected: string): Promise<boolean> {
  if (expected.length === 0) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(presented)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function bearer(req: Request): string {
  const header = req.headers.get('authorization') ?? '';
  return header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
}

/**
 * Read the body with the cap enforced AS IT ARRIVES.
 *
 * `arrayBuffer()` buffers everything first and only then lets the caller check
 * the size, so a request with no `Content-Length` (or a chunked one) walked
 * straight past the declared-length guard and made the isolate hold a
 * platform-sized body before the 8 KiB rule ever ran. Returns null once the cap
 * is passed, without waiting for the rest.
 */
async function readBoundedBody(req: Request, limit: number): Promise<Uint8Array | null> {
  if (req.body === null) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

const isSet = (value: unknown): boolean => typeof value === 'string' && value.length > 0;

/** What keeps this relay from serving, for the operator's log, or null. */
function configProblem(env: RelayEnv): string | null {
  for (const key of ['APNS_KEY_P8', 'APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_TOPIC'] as const) {
    if (!isSet(env[key])) return `missing-${key}`;
  }
  if (!isSet(env.RELAY_ACCESS)) return isSet(env.RELAY_SHARED_SECRET) ? null : 'missing-RELAY_SHARED_SECRET';
  if (env.RELAY_ACCESS !== 'public') return 'unknown-RELAY_ACCESS';
  if (isSet(env.RELAY_SHARED_SECRET)) return 'public-with-RELAY_SHARED_SECRET';
  if (apnsHost(undefined, env.APNS_ENV) !== APNS_HOST_PRODUCTION) return 'public-with-sandbox';
  if ((env.RELAY_RECEIPT_SECRET ?? '').length < RECEIPT_SECRET_MIN_CHARS) return 'missing-RELAY_RECEIPT_SECRET';
  const limiter = LIMITER_NAMES.find((name) => typeof env[name]?.limit !== 'function');
  return limiter ? `missing-${limiter}` : null;
}

/** APNs error bodies are `{"reason":"BadDeviceToken"}` — a closed Apple enum, safe to surface. */
function extractApnsReason(bodyText: string): string | undefined {
  if (bodyText.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (parsed !== null && typeof parsed === 'object') {
      const reason = (parsed as Record<string, unknown>).reason;
      if (typeof reason === 'string' && /^[A-Za-z]{1,64}$/.test(reason)) return reason;
    }
  } catch {
    // Non-JSON body from an intermediary; nothing worth reporting.
  }
  return undefined;
}

async function forwardToApns(
  env: RelayEnv,
  token: string,
  request: {
    apnsDeviceToken: string;
    ciphertext: string;
    priority: number;
    collapseId?: string;
    apnsEnvironment?: 'development' | 'production';
  },
  nowMs: number,
): Promise<{ status: number; reason?: string; apnsId?: string }> {
  // PER REQUEST FIRST, `APNS_ENV` as the fallback.
  //
  // An APNs token does not say which stage minted it, and the two hosts reject
  // each other's. `APNS_ENV` is one answer for the whole deployment, so a
  // TestFlight build and a cable-installed build pushing through the same relay
  // took turns silently breaking each other — the symptom is a `BadDeviceToken`
  // that traces back to nothing. The daemon knows which stage each device
  // registered from (the app reads `aps-environment` out of its own
  // provisioning profile), so it says, per device.
  //
  // Absent still means "whatever this relay was configured with": a daemon that
  // predates the field, or a build that cannot name its own stage (the
  // simulator has no profile), must not have a stage guessed for it.
  const host = apnsHost(request.apnsEnvironment, env.APNS_ENV);
  const headers: Record<string, string> = {
    authorization: `bearer ${token}`,
    'apns-topic': env.APNS_TOPIC,
    'apns-push-type': 'alert',
    'apns-priority': String(request.priority),
    'apns-expiration': String(Math.floor(nowMs / 1000) + APNS_EXPIRATION_SECONDS),
    'content-type': 'application/json',
  };
  if (request.collapseId !== undefined) headers['apns-collapse-id'] = request.collapseId;

  const body = JSON.stringify({
    aps: {
      alert: PLACEHOLDER_ALERT,
      // Required for the Notification Service Extension to run and rewrite the
      // alert with the decrypted content.
      'mutable-content': 1,
      sound: 'default',
    },
    // The sealed envelope, verbatim. The extension reads userInfo["wmux"].
    wmux: request.ciphertext,
  });

  const res = await fetch(`${host}/3/device/${request.apnsDeviceToken}`, {
    method: 'POST',
    headers,
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(APNS_TIMEOUT_MS),
  });

  const text = await res.text();
  return {
    status: res.status,
    reason: extractApnsReason(text),
    apnsId: res.headers.get('apns-id') ?? undefined,
  };
}

/**
 * Live Activity updates expire in two minutes, not five.
 *
 * These are counters, and a counter delivered late is WRONG rather than merely
 * old: APNs retrying a queued update after the numbers moved would overwrite the
 * current lock screen with a stale one. Two minutes is long enough to survive a
 * phone in a tunnel and short enough that nothing Apple redelivers can lose to
 * a fresher push.
 */
const LIVE_EXPIRATION_SECONDS = 120;

/**
 * The APNs topic suffix Apple requires for Live Activity pushes.
 *
 * Appended HERE rather than stored in `APNS_TOPIC`, so the secret stays the
 * plain bundle id that `/push` needs and adding this route changed no
 * deployment configuration.
 */
const LIVE_TOPIC_SUFFIX = '.push-type.liveactivity';

/**
 * Apple orders competing activities by this. One constant: wmux shows one
 * activity per daemon, so there is nothing here to rank against.
 */
const LIVE_RELEVANCE_SCORE = 100;

async function forwardLiveToApns(
  env: RelayEnv,
  token: string,
  request: LiveActivityRequest,
  nowMs: number,
): Promise<{ status: number; reason?: string; apnsId?: string }> {
  const host = apnsHost(request.apnsEnvironment, env.APNS_ENV);
  const headers: Record<string, string> = {
    authorization: `bearer ${token}`,
    'apns-topic': `${env.APNS_TOPIC}${LIVE_TOPIC_SUFFIX}`,
    'apns-push-type': 'liveactivity',
    // Always 10. A Live Activity update at priority 5 can be held by the system
    // until it feels like delivering it, which for "someone is blocked on you"
    // is the same as not sending it.
    'apns-priority': '10',
    'apns-expiration': String(Math.floor(nowMs / 1000) + LIVE_EXPIRATION_SECONDS),
    'content-type': 'application/json',
  };

  const aps: Record<string, unknown> = {
    timestamp: request.timestamp,
    event: request.event,
    'content-state': request.contentState,
    'relevance-score': LIVE_RELEVANCE_SCORE,
  };
  if (request.staleDate !== undefined) aps['stale-date'] = request.staleDate;
  if (request.dismissalDate !== undefined) aps['dismissal-date'] = request.dismissalDate;
  if (request.event === 'start') {
    aps['attributes-type'] = 'FleetActivityAttributes';
    aps['attributes'] = request.attributes ?? {};
  }
  // NO `alert`. Apple makes it optional on a start, and the same approval
  // already sends a sealed notification through `/push` — adding one here would
  // put two banners on the lock screen for one event.

  const res = await fetch(`${host}/3/device/${request.apnsToken}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ aps }),
    redirect: 'manual',
    signal: AbortSignal.timeout(APNS_TIMEOUT_MS),
  });

  const text = await res.text();
  return {
    status: res.status,
    reason: extractApnsReason(text),
    apnsId: res.headers.get('apns-id') ?? undefined,
  };
}

/**
 * Everything both routes do before they know what they are forwarding: the size
 * cap, the configuration check, the bearer comparison, the bounded read and the
 * JSON parse — in that order, because a stranger must not be able to make the
 * isolate buffer anything or reach the code that spends our provider key.
 */
async function authorizeAndParse(
  req: Request,
  env: RelayEnv,
): Promise<{ ok: true; body: unknown } | { ok: false; res: Response }> {
  if (exceedsDeclaredBodyLimit(req.headers.get('content-length'))) {
    logEvent({ event: 'reject', status: 413, reason: 'body-too-large' });
    return { ok: false, res: json(413, { ok: false, reason: 'body-too-large' }, 'relay') };
  }

  // Configuration is checked BEFORE the caller is judged: an unconfigured relay
  // has no secret to compare against, and answering 401 there would tell a
  // prober that the deployment exists but is unfinished.
  const problem = configProblem(env);
  if (problem !== null) {
    // Name the variable in the log for the operator, never in the response.
    logEvent({ event: 'error', status: 500, reason: problem });
    return { ok: false, res: json(500, { ok: false, reason: 'relay-misconfigured' }, 'relay') };
  }

  if (env.RELAY_ACCESS !== 'public' && !(await secretsMatch(bearer(req), env.RELAY_SHARED_SECRET ?? ''))) {
    logEvent({ event: 'reject', status: 401, reason: 'unauthorized' });
    return { ok: false, res: json(401, { ok: false, reason: 'unauthorized' }, 'relay') };
  }

  const raw = await readBoundedBody(req, MAX_BODY_BYTES);
  if (raw === null) {
    logEvent({ event: 'reject', status: 413, reason: 'body-too-large' });
    return { ok: false, res: json(413, { ok: false, reason: 'body-too-large' }, 'relay') };
  }

  try {
    return { ok: true, body: JSON.parse(new TextDecoder().decode(raw)) };
  } catch {
    logEvent({ event: 'reject', status: 400, reason: 'bad-json' });
    return { ok: false, res: json(400, { ok: false, reason: 'bad-json' }, 'relay') };
  }
}

async function handleLive(req: Request, env: RelayEnv, startedAt: number): Promise<Response> {
  if (env.RELAY_ACCESS === 'public') {
    // What it carries is not sealed, which is for a relay of one's own.
    logEvent({ event: 'reject', status: 403, reason: 'live-not-offered' });
    return json(403, { ok: false, reason: 'live-not-offered' }, 'relay');
  }
  const gate = await authorizeAndParse(req, env);
  if (!gate.ok) return gate.res;

  const validated = validateLiveRequest(gate.body);
  if (!validated.ok) {
    // `reason` names a field, never a value — see validate.ts.
    logEvent({ event: 'reject', status: validated.error.status, reason: validated.error.reason });
    return json(validated.error.status, { ok: false, reason: validated.error.reason }, 'relay');
  }

  const tokenProvider = getProvider(env);
  const now = Date.now();

  let result: { status: number; reason?: string; apnsId?: string };
  try {
    const token = await tokenProvider.getToken();
    result = await forwardLiveToApns(env, token, validated.value, now);
    if (result.status === 403 && result.reason !== undefined && TOKEN_RETRY_REASONS.has(result.reason)) {
      tokenProvider.invalidate(token);
      result = await forwardLiveToApns(env, await tokenProvider.getToken(), validated.value, now);
    }
  } catch (err) {
    const reason = err instanceof Error && err.name === 'TimeoutError' ? 'apns-timeout' : 'apns-unreachable';
    logEvent({ event: 'error', status: 502, reason, ms: Date.now() - startedAt });
    return json(502, { ok: false, reason }, 'relay');
  }

  logEvent({
    event: 'push',
    status: result.status,
    apnsStatus: result.status,
    reason: result.reason,
    ms: Date.now() - startedAt,
  });

  // Apple's status, untouched. 410 is load-bearing here too, but it means
  // something NARROWER than on /push: the daemon forgets the one token this
  // request used, never the device's push registration.
  return json(
    result.status,
    {
      ok: result.status === 200,
      apnsStatus: result.status,
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
      ...(result.apnsId !== undefined ? { apnsId: result.apnsId } : {}),
    },
    'apns',
  );
}

function tooMany(reason: 'rate-limited' | 'paused', seconds: number): Response {
  logEvent({ event: 'reject', status: 429, reason });
  return json(429, { ok: false, reason }, 'relay', { 'retry-after': String(seconds) });
}

/** A limiter key for a token that is not the token. */
async function tokenKey(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token.toLowerCase()));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** What a public relay knows of this request's sender, or why it is refused. */
async function admit(
  req: Request,
  env: RelayEnv,
  push: PushRequest,
  now: number,
): Promise<{ ok: true; sender: Sender; receiptLeft: number } | { ok: false; res: Response }> {
  if (push.apnsEnvironment === 'development') {
    logEvent({ event: 'reject', status: 400, reason: 'stage-not-offered' });
    return { ok: false, res: json(400, { ok: false, reason: 'stage-not-offered' }, 'relay') };
  }
  const sender = senderOf(req.headers.get('cf-connecting-ip'));
  const receiptLeft = await receiptSecondsLeft(env.RELAY_RECEIPT_SECRET ?? '', push.apnsDeviceToken, push.receipt, now);
  const known = receiptLeft > 0;
  if (!known) {
    const paused = badTokens.secondsLeft(sender, now);
    if (paused > 0) return { ok: false, res: tooMany('paused', paused) };
    if (!(await allowed(env.ADDRESS_LIMIT, sender.address, false))
      || (sender.network !== undefined && !(await allowed(env.NETWORK_LIMIT, sender.network, false)))) {
      return { ok: false, res: tooMany('rate-limited', LIMIT_RETRY_SECONDS) };
    }
  }
  // Counted apart, so that requests without a receipt never use up the
  // allowance of the daemon that has one.
  const key = `${known ? 'known' : 'new'}:${await tokenKey(push.apnsDeviceToken)}`;
  // The shared allowance is asked last, by requests every other limit let
  // through. A refused request counts toward no later limit, so neither one
  // sender nor many requests for one phone can use up what all new senders share.
  if (!(await allowed(env.TOKEN_LIMIT, key, known)) || !(known || await allowed(env.TOTAL_LIMIT, 'all', false))) {
    return { ok: false, res: tooMany('rate-limited', LIMIT_RETRY_SECONDS) };
  }
  return { ok: true, sender, receiptLeft };
}

/** Apple's 400s about the token itself. A 410 is not one: Apple does not count
 *  it as an error, and the token was good once. */
const BAD_TOKEN_REASONS = new Set(['BadDeviceToken', 'DeviceTokenNotForTopic']);

async function handlePush(req: Request, env: RelayEnv, startedAt: number): Promise<Response> {
  // Size cap, configuration, bearer, bounded read, parse — shared with /live,
  // and the ordering is the point: a stranger must not be able to make the
  // isolate buffer anything, and must not reach the code that spends our APNs
  // provider key.
  const gate = await authorizeAndParse(req, env);
  if (!gate.ok) return gate.res;

  const validated = validatePushRequest(gate.body);
  if (!validated.ok) {
    // `reason` names a field, never a value — see validate.ts.
    logEvent({ event: 'reject', status: validated.error.status, reason: validated.error.reason });
    return json(validated.error.status, { ok: false, reason: validated.error.reason }, 'relay');
  }

  const now = Date.now();
  const admitted = env.RELAY_ACCESS === 'public' ? await admit(req, env, validated.value, now) : null;
  if (admitted && !admitted.ok) return admitted.res;

  const tokenProvider = getProvider(env);

  let result: { status: number; reason?: string; apnsId?: string };
  try {
    const token = await tokenProvider.getToken();
    result = await forwardToApns(env, token, validated.value, now);

    // A cached token can outlive its welcome if Apple rotates or the isolate's
    // clock drifted. Re-sign once rather than failing every push until the
    // isolate recycles.
    if (result.status === 403 && result.reason !== undefined && TOKEN_RETRY_REASONS.has(result.reason)) {
      tokenProvider.invalidate(token);
      result = await forwardToApns(env, await tokenProvider.getToken(), validated.value, now);
    }
  } catch (err) {
    const reason = err instanceof Error && err.name === 'TimeoutError' ? 'apns-timeout' : 'apns-unreachable';
    logEvent({ event: 'error', status: 502, reason, ms: Date.now() - startedAt });
    return json(502, { ok: false, reason }, 'relay');
  }

  logEvent({
    event: 'push',
    status: result.status,
    apnsStatus: result.status,
    reason: result.reason,
    ms: Date.now() - startedAt,
  });

  let receipt: string | undefined;
  if (admitted) {
    if (result.status === 200 && admitted.receiptLeft < RECEIPT_RENEW_SECONDS) {
      receipt = await signReceipt(env.RELAY_RECEIPT_SECRET ?? '', validated.value.apnsDeviceToken, now);
    } else if (admitted.receiptLeft === 0 && result.status === 400 && BAD_TOKEN_REASONS.has(result.reason ?? '')) {
      badTokens.note(admitted.sender, now);
    }
  }

  // Pass Apple's status through untouched. 410 in particular is load-bearing:
  // it is how the daemon learns to prune a dead device token.
  return json(
    result.status,
    {
      ok: result.status === 200,
      apnsStatus: result.status,
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
      ...(result.apnsId !== undefined ? { apnsId: result.apnsId } : {}),
      ...(receipt !== undefined ? { receipt } : {}),
    },
    'apns',
  );
}

export default {
  async fetch(req: Request, env: RelayEnv): Promise<Response> {
    const startedAt = Date.now();
    const { pathname } = new URL(req.url);

    if (pathname === '/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return json(405, { ok: false, reason: 'method-not-allowed' }, 'relay');
      }
      // Deliberately says nothing about configuration or traffic.
      return json(200, { ok: true }, 'relay');
    }

    if (pathname !== '/push' && pathname !== '/live') {
      return json(404, { ok: false, reason: 'not-found' }, 'relay');
    }
    if (req.method !== 'POST') {
      return json(405, { ok: false, reason: 'method-not-allowed' }, 'relay');
    }

    // Before anything about the request is looked at: whoever asks is told.
    if (env.RELAY_ACCESS === 'ended') {
      // Not a 410: older daemons read any 410 as Apple's word on the token.
      logEvent({ event: 'reject', status: 403, reason: 'service-ended' });
      return json(403, { ok: false, reason: 'service-ended' }, 'relay');
    }

    try {
      return pathname === '/live'
        ? await handleLive(req, env, startedAt)
        : await handlePush(req, env, startedAt);
    } catch {
      // Never let an exception message reach the client: it could quote a
      // header or a body fragment.
      logEvent({ event: 'error', status: 500, reason: 'unhandled', ms: Date.now() - startedAt });
      return json(500, { ok: false, reason: 'internal-error' }, 'relay');
    }
  },
};
