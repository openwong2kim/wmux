# wmux push relay

A stateless Cloudflare Worker that forwards already-encrypted push notifications
from wmux daemons to Apple Push Notification service.

## Why this exists

APNs will only accept pushes signed with the iOS app's `.p8` provider key. That
key cannot ship inside user daemons — whoever holds it can push to every wmux
user — so a relay sits in between. It runs in one of two ways:

- **Private** (the default configuration): it serves the daemons that hold its
  `RELAY_SHARED_SECRET`. For your own build of the app, or your own relay.
- **Public** (`[env.public]`): it serves any wmux install, without a secret and
  within limits. This is the one the project runs.

## The operator cannot read notification contents

This is the product claim, and it is meant to be checkable by reading
`src/index.ts` rather than trusted:

1. **The relay has no key material for the payload.** The daemon seals the
   notification with AES-256-GCM under a key agreed via X25519: the phone
   generates a key pair at registration, keeps the private half in its
   Keychain, and registers only the public half; each notification uses a
   fresh ephemeral sender key (`src/shared/push/pushEnvelope.ts` in the main
   repo — its header records why the earlier derive-from-pairing-secret design
   was abandoned: the daemon deliberately never persists that secret). The
   private half exists only on the paired iPhone. It is never sent here, and
   the relay has no registration endpoint that could obtain one.
2. **The ciphertext is never opened.** It arrives as one base64 string and is
   copied verbatim into the APNs payload. `validate.ts` checks its length and
   charset; nothing in the relay calls `atob`, `JSON.parse`, or takes a
   substring of it.
3. **The relay does not log it.** `logEvent` in `src/index.ts` is the relay's
   only logging path, and its parameter type admits exactly five fields —
   `event`, `status`, `apnsStatus`, `reason`, `ms` — none of which can hold a
   payload, a device token or an address. Rejection reasons name the *field*
   that was wrong, never its value. Tests assert that nothing reaches the
   console on the success, rejection, APNs-error, and transport-error paths.
   Cloudflare's own request log is turned off in `wrangler.toml`
   (`invocation_logs = false`).
4. **There is nowhere to keep anything.** No KV, no D1, no queue, no database,
   no accounts. In isolate memory there is the cached APNs provider JWT and, on
   a public relay, which senders are paused. Cloudflare counts requests for the
   limits for about a minute.

What the operator *can* see, and what Apple can see, is everything around the
text:

- the APNs device token, the time, the size and Apple's response code;
- the collapse id, such as `ap-<session id>`;
- the phone's device id and the time of sending, which stand readable in the
  envelope beside the ciphertext. The relay does not look at them; it could;
- for the operator only, the sender's IP address. The relay does not log it, but
  a Cloudflare firewall rule keeps the address of a request it stopped.

`/live` carries more, and is not sealed: see `src/index.ts`. The public relay
does not offer it.

The visible alert the relay sends is a fixed placeholder ("wmux — New activity"); the
iOS Notification Service Extension decrypts on-device and rewrites it.

## Deploy

Prerequisites: a Cloudflare account, `wrangler` authenticated (`wrangler login`),
and an APNs auth key from the Apple Developer portal (Certificates, Identifiers
& Profiles → Keys → new key with the "Apple Push Notifications service" box
ticked; the `.p8` downloads exactly once).

```sh
cd relay
npm install
npm run typecheck

wrangler secret put APNS_KEY_P8    # paste the whole .p8 file, BEGIN/END lines included
wrangler secret put APNS_KEY_ID    # 10 chars, shown next to the key in the portal
wrangler secret put APNS_TEAM_ID   # 10 chars, top-right of the developer portal
wrangler secret put APNS_TOPIC     # the app's bundle id, e.g. com.example.wmux
wrangler secret put RELAY_SHARED_SECRET   # see below — generate with: openssl rand -base64 32

npm run deploy
```

`RELAY_SHARED_SECRET` is **required** on a private relay. It is one value for the
whole deployment, presented by each daemon as `Authorization: Bearer <secret>`,
and the relay refuses to serve without it. It is not an account and needs no
storage. Add a Cloudflare rate-limiting rule on `/push` if the relay has a domain
of its own (such rules belong to a domain and do not cover `workers.dev`).

For builds installed from Xcode, deploy the sandbox variant as well — it targets
`api.sandbox.push.apple.com` and carries its own copies of the five secrets.
TestFlight and App Store builds belong on the production one.

```sh
wrangler secret put APNS_KEY_P8 --env sandbox   # …and the other four
npm run deploy:sandbox
```

An APNs key works for one stage only, unless it is an old team key, so each
variant needs a key of its stage.

### The public relay

```sh
npm run deploy:public
wrangler secret put APNS_KEY_P8 --env public < AuthKey_XXXXXXXXXX.p8
wrangler secret put APNS_KEY_ID --env public
wrangler secret put APNS_TEAM_ID --env public
wrangler secret put APNS_TOPIC --env public
openssl rand -base64 32 | wrangler secret put RELAY_RECEIPT_SECRET --env public
```

It is a Worker of its own, `wmux-push-relay-public`, and is not on `workers.dev`:
give it a domain in the dashboard (Settings → Domains & Routes), and put a
rate-limiting rule on that domain's `/push`. Requests a rule stops never reach
the relay's own limits, and a request the relay refuses still counts toward the
Workers quota.

It answers `500 relay-misconfigured` while a secret or a limit is missing, and
also when `RELAY_SHARED_SECRET` is set: whoever set that meant the relay to be
private.

To end the service, `wrangler deploy --env public --var RELAY_ACCESS:ended`.
Every `/push` and `/live` then gets `403 service-ended`, whatever it contains, and
daemons stop sending and ask again once a day. `/health` still answers 200.

Verify:

```sh
curl -s https://<your-worker>.workers.dev/health          # {"ok":true}
wrangler tail                                             # structured JSON log lines
```

### The secrets

| Name | What it is | Where it comes from |
| --- | --- | --- |
| `APNS_KEY_P8` | Contents of `AuthKey_XXXXXXXXXX.p8` | Apple Developer portal, Keys |
| `APNS_KEY_ID` | 10-character key identifier | shown beside the key |
| `APNS_TEAM_ID` | 10-character team identifier | portal membership page |
| `APNS_TOPIC` | The iOS app's bundle identifier | Xcode target settings |
| `RELAY_SHARED_SECRET` | Private relay only: what its daemons present | `openssl rand -base64 32` |
| `RELAY_RECEIPT_SECRET` | Public relay only: signs receipts | `openssl rand -base64 32` |

`APNS_ENV` is a plain var in `wrangler.toml`, not a secret: it only selects the
Apple host. Anything other than `sandbox` means production.

## API

### `POST /push`

```json
{
  "apnsDeviceToken": "<64-200 hex chars>",
  "ciphertext": "<base64 push envelope, ≤ 4000 chars>",
  "priority": 10,
  "collapseId": "ap_1234"
}
```

`priority` (5 or 10, default 10), `collapseId` (≤ 64 chars,
`[A-Za-z0-9_.:-]`), `apnsEnvironment` (`development` or `production`) and
`receipt` (below) are optional.

The response carries Apple's status code verbatim, plus a
`x-wmux-relay-stage: relay|apns` header so a caller can tell "the relay refused"
from "Apple refused" without guessing:

```json
{ "ok": true, "apnsStatus": 200, "apnsId": "…" }
```

**Receipts.** A public relay may add `"receipt": "v1.…"` to a 200. Keep it with
that relay, token and stage, and send it as `receipt` with the next push to the
same token: limits meant for senders the relay does not know then do not apply.
It is good for 30 days and replaced in time. One that is not valid counts as
none; it is never an error.

Statuses worth handling in the daemon's `PushSender`:

| Status | Stage | Meaning |
| --- | --- | --- |
| 200 | apns | delivered to Apple |
| 400 | relay | malformed request; `reason` names the bad field |
| 400 | apns | Apple rejected it, e.g. `BadDeviceToken` |
| 400 | relay | `stage-not-offered`: a public relay serves `production` only |
| 401 | relay | a private relay did not get its secret |
| 403 | relay | `service-ended`: stop sending, ask again once a day |
| 403 | relay | `live-not-offered`: a public relay has no `/live` |
| 403 | apns | provider-token problem; the relay already retried once |
| **410** | apns | **token is dead — prune the device record** |
| 413 | relay | body or ciphertext over the cap |
| 429 | apns | Apple is rate-limiting; back off |
| 429 | relay | `rate-limited` or `paused`; `retry-after` says for how long |
| 500 | relay | `relay-misconfigured` (see `wrangler tail`) or an internal error |
| 502 | relay | `apns-unreachable` / `apns-timeout` |

### `GET /health`

Returns `{"ok":true}`. Says nothing about configuration or traffic.

## Design notes

**Provider-token caching.** Apple accepts a token for one hour and rate-limits
issuing new ones, so the signed JWT is cached in isolate memory and dated to the
start of its half hour (`TOKEN_SLOT_MS`): all isolates then state the same time
and change over together. The one signed after a refusal is dated to the moment. Isolate recycling costs one re-sign. A 403 with
`ExpiredProviderToken` or `InvalidProviderToken` drops the cache and retries the
push exactly once, so a clock jump degrades one request rather than every
request until the isolate recycles.

**Payload expiry.** `apns-expiration` is set to 300 seconds, matching
`PUSH_MAX_AGE_MS` in the envelope: a notification delivered after the envelope
goes stale would be rejected by the extension anyway, so asking Apple to keep
retrying past that point only produces an alert the phone will refuse.

**Limits of the public relay.** Per minute and Cloudflare location, counted by
Cloudflare's rate limiting binding (`wrangler.toml`, `src/limits.ts`), and
approximate:

| Counted | Limit | Without a receipt only |
| --- | --- | --- |
| one device token | 30 with a receipt, and 30 more without | |
| one sender address (an IPv6 /64 counts as one) | 20 | yes |
| one IPv6 /48 | 60 | yes |
| everyone together | 600 | yes |

The shared allowance is asked last, so what another limit refuses does not use it
up. A sender whose device tokens Apple keeps refusing is paused for ten minutes.
A 410 does not count toward that: the token was good once.

The sender's address is the `cf-connecting-ip` header, which Cloudflare sets and a
caller cannot. Run the public mode on Cloudflare only. The limits are applied
after the body is read, because the receipt is in it; the body is at most 8 KiB.

**What a notification's reader can rely on.** The envelope is sealed to the
phone's public key, and is not signed by the sender. Whoever knows a phone's
APNs token, device id and public key can write a notification it will show, so
the daemon's device roster is a private file. Nothing is approved by a
notification: the app asks the daemon.

**Interruption level.** The relay cannot know whether a notification is an
approval request or routine noise — it cannot read it. The extension sets
`interruptionLevel` when it rewrites the content on-device.

## Tests

The suites live in `relay/__tests__/` and run with the main repo's vitest, from
the repo root:

```sh
node ./node_modules/vitest/vitest.mjs run relay/__tests__
```

They generate a throwaway P-256 key at runtime; no key material, real or fake,
is committed.

Type checking is separate from the repo root's `tsc --noEmit`, because this code
targets the WebWorker global scope and must not see `@types/node`:

```sh
node ./node_modules/typescript/bin/tsc --noEmit -p relay/tsconfig.json
```
