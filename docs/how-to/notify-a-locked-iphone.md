# How to notify a locked iPhone through your own relay

> **Goal:** wmux on this computer notifies your iPhone when an agent or a bot
> needs your answer, also while the phone is locked.

## Who this is for

Apple lets only the team that signed an iPhone app send notifications to it. A
relay holds that team's key, so **a relay reaches only an iPhone app signed by
the Apple team whose key it holds.** With a relay of your own you can notify an
app that your own team signed. You cannot notify the app from the App Store
unless its signing key is yours. wmux runs no relay for everybody.

Without a relay, the phone still shows everything while the app is open.

You need an Apple Developer membership and a free Cloudflare account. No domain
and no paid plan: the free plan takes 100,000 requests a day.

## Put the relay up

1. Get the code and sign in to Cloudflare.

   ```sh
   git clone https://github.com/openwong2kim/wmux.git wmux-relay
   cd wmux-relay/relay
   npm install
   npx wrangler login
   ```

2. Deploy it. Wrangler prints its address,
   `https://wmux-push-relay.<your-name>.workers.dev`. The relay refuses every
   request until it has its secrets.

   ```sh
   npm run deploy
   ```

3. Make a key in the Apple Developer portal: **Certificates, Identifiers &
   Profiles › Keys**, with **Apple Push Notifications service**. Take a
   **production** key for an app from TestFlight or the App Store. An app that
   Xcode puts on the phone needs a sandbox key and the sandbox relay
   (`npm run deploy:sandbox`, and `--env sandbox` on each command below). The
   `.p8` file downloads once.

4. Give the relay its secrets. Each command asks for the value and does not
   show it.

   ```sh
   npx wrangler secret put APNS_KEY_P8 < AuthKey_XXXXXXXXXX.p8
   npx wrangler secret put APNS_KEY_ID            # beside the key
   npx wrangler secret put APNS_TEAM_ID           # top right in the portal
   npx wrangler secret put APNS_TOPIC             # the app's bundle id
   npx wrangler secret put RELAY_SHARED_SECRET    # make one: openssl rand -base64 32
   ```

   Keep the last one for the next step. Cloudflare does not show it again.

## Enter it in wmux

1. Open **Settings › Remote & phone › Phone notifications** and choose
   **Enter a relay…**.
2. Type the address and the `RELAY_SHARED_SECRET`, and choose **Save**.
3. Open wmux on the paired iPhone and allow notifications. Lock it.
4. Choose **Send a test**.

| The test says | What to do |
| --- | --- |
| Apple accepted it | Nothing. If it does not show, look at Focus and the notification settings on the iPhone. |
| The relay did not accept the secret | Enter it again, or set a new one with `wrangler secret put RELAY_SHARED_SECRET`. |
| The relay lacks one of its own secrets | `npx wrangler secret list` shows the names it has. Set the missing one. |
| The key and the app are of different kinds | First: if the app on the iPhone is a test build, install the App Store app (or your TestFlight build, which counts as the same kind) and open it once. Otherwise give the relay the other kind of key, step 3 above. |
| The relay is set up for another app | Set `APNS_TOPIC` to the bundle id of the app on the iPhone. |
| Apple did not accept the relay's key | `APNS_KEY_P8`, `APNS_KEY_ID` and `APNS_TEAM_ID` do not belong together. |
| The relay could not reach Apple | Set `APNS_KEY_P8` again from the whole `.p8` file. If it was right, Apple did not answer: try later. |
| The iPhone has to register again | Open wmux on it once. |

## Good to know

- **The secret** is kept by wmux's background service in `push-relay.json` in
  the wmux data folder, readable by your user account only. Programs that run
  as you, agents in ordinary panes included, can read it
  ([what wmux does not protect against](../SECURITY.md#3-what-wmux-does-not-try-to-protect-against)).
  It is sent to the address you entered it for and nowhere else, so another
  address asks for it again.
- **What others see:** the text of a notification is encrypted for your iPhone.
  The relay and Apple see the phone's push address, the time, the size, and a
  short id that says what kind it is and which pane or request it belongs to. What
  the lock screen shows while agents run, counts and this computer's name, is
  readable to both.
- **Off for a while:** the switch **Notify a locked iPhone**. **For good:**
  **Remove**, and `npx wrangler delete` for the relay.
- **Environment variables:** `WMUX_PUSH_RELAY_URL` and `WMUX_PUSH_RELAY_SECRET`
  still name a relay for the background service, and one entered in Settings
  goes before them. `WMUX_PUSH=0` turns notifications off whatever else is set.
