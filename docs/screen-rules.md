# Screen rules

wmux reads some of an agent's state off its screen: which agent it is, whether a
turn runs, whether a dialog waits. The patterns it reads with are data, in
`src/shared/screenRules/rules.json`. This page is for changing one, in a release or
without one.

## In a release

Edit the rule in `rules.json`, raise `revision`, and run
`npx vitest run src/shared/screenRules src/main/pty`. The tests hold every pattern
to a bounded cost: only a single character or class may repeat, and the slowest
16 KB row it can be given must read about as fast as a plain search.

## Without a release

An app can take a signed update that replaces some of the rules. **This is off**:
`src/shared/screenRules/remote.ts` names no signing key and no address, so wmux
reads no update file and makes no request.

### What an update is

```json
{
  "schema": 1,
  "revision": 2,
  "rules": {
    "spinner/agy.line.running": {
      "pattern": "^\\s*(?:esc|ctrl\\+c)\\s*to\\s*cancel",
      "match": ["  ctrl+c to cancel"],
      "skip": ["press ctrl+c to cancel the build"]
    }
  }
}
```

A key is `<table>/<rule id>`. `match` holds at least one row as the agent draws it,
and `skip` rows the rule must leave alone. Rules it does not name stay as bundled.

### What an app takes

All of it holds, or the update changes nothing and the rules in force stay:

- the signature is Ed25519 by a key in `remote.ts`, checked before anything in the
  file is read, by every process that uses it;
- its `revision` is above the app's bundled one, and never below one it already took.
  A release that includes the fix therefore drops the update by itself, and an update
  with a higher revision and no rules takes an earlier one back;
- every rule exists and may be updated. A rule that decides when wmux types into a
  pane or presses a key, and a gate that looks for fixed words first (Claude, Kiro,
  Grok), is changed only by a release;
- every pattern has the bounded shape above, matches its `match` rows, and matches
  neither its `skip` rows nor ordinary shell output;
- all of its patterns together get through their slowest rows within 300 ms. One
  that does not return is stopped at that limit.

Running panes follow an update within 30 seconds, with no restart. While one is in
force the detector reads every row itself instead of using the native row scan, whose
word list is made for the bundled rules.

### Making one

```sh
node scripts/screen-rules.mjs check update.json
node scripts/screen-rules.mjs sign update.json --key private.pem --id 2027a --out screen-rules.json
```

### Turning updates on

This takes a release, and these decisions first: who holds the private key and
where, which https address serves the file, and whether people can switch it off.
`node scripts/screen-rules.mjs keygen` prints how to make a key. Put the public half
in `SCREEN_RULES_KEYS`, the address in `SCREEN_RULES_URL`, and say in `PRIVACY.md`
that a running app asks that address, five minutes after it starts and then every
six hours.
