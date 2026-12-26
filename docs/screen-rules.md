# Screen rules

wmux reads some of an agent's state off its screen: which agent it is, whether a
turn runs, whether a dialog waits. Most of the patterns it reads with are data, in
`src/shared/screenRules/rules.json`. This page is for changing one of those, in a
release or without one. The rest are code, in `AgentDetector.ts` and
`chatScreenGate.ts`: an update cannot change them, and the cost test does not see them.

## In a release

Edit the rule in `rules.json`, raise `revision`, and run
`npx vitest run src/shared/screenRules src/main/pty`. The tests hold every pattern
in the file to a bounded cost: only a single character or class may repeat, no three repeats may
take the same run of text, and the slowest 16 KB row it can be given must read about
as fast as a plain search. A rule an update may change (see below) also has rows in
`samples.json`, as its reader gets them, taken from a capture where there is one.

## Without a release

An app can take a signed update that adds wordings to some of the rules. **This is off**:
`src/shared/screenRules/remote.ts` names no signing key and no address, so wmux
reads no update file and makes no request.

### What an update is

```json
{
  "schema": 1,
  "revision": 2,
  "rules": {
    "spinner/agy.line.running": {
      "add": "^\\s*ctrl\\+c\\s*to\\s*cancel",
      "match": ["  ctrl+c to cancel"],
      "skip": ["press ctrl+c to cancel the build"]
    }
  }
}
```

A key is `<table>/<rule id>`. `add` is read beside the bundled pattern, as
`<bundled>|<add>` with the rule's own flags, so an update can only add to what a rule
reads. `match` holds at least one row as the agent draws it,
and `skip` rows the rule must leave alone. Rules it does not name stay as bundled.

### What an app takes

All of it holds, or the update changes nothing and the rules in force stay:

- the signature is Ed25519 by a key in `remote.ts`, checked before anything in the
  file is read, by every process that uses it;
- its `revision` is above the app's bundled one, and never below one it already took.
  A release that includes the fix therefore drops the update by itself, and an update
  with a higher revision and no rules takes an earlier one back;
- every rule exists and may be updated: 33 of the 106 (`updatable` in `update.ts`).
  The rest change only in a release, for one of two reasons. A rule takes part in when
  wmux types into a pane or presses a key: every `promptReady` rule, the running rows
  that Stop and Rewind read, the dialog readers. Or a new pattern alone would do
  nothing, because code beside it looks for fixed words: Claude's, Kiro's and Grok's
  gates, the "Do you want to" questions, the `ready` rules of the folder-trust prompt;
- every added pattern has the bounded shape above, matches its `match` rows, and
  matches neither its `skip` rows nor ordinary shell output, nor a row in
  `samples.json` that only another rule reads;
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

### What an update cannot do

- **Make a rule read less than its release does.** A bundled wording that matches too
  much is corrected by a release only. An added one is taken back by the next update,
  which replaces all of the last one.
- **Reach every version alike.** An app that does not know one of the rules named
  refuses the whole file and keeps the update it already had. A rule added in a later
  release can therefore not go in a file that older apps should take.
- **Be taken back by leaving it out.** An app keeps the last update it took. To call
  one back, publish a higher revision with no rules, which every version takes.
- **Outlive a release with its number.** A release drops an update whose revision is
  not above its own, whether or not the fix is in it. Put the fix in `rules.json`
  before raising `revision` to the update's number, or publish the update again under
  a higher one.
- **Be declined on one computer.** There is no setting for it: `remote.ts` turns it on
  or off for everyone.

### Turning updates on

This takes a release, and these decisions first: who holds the private key and
where, which https address serves the file, and whether people get a setting to switch
it off, which is still to be built.
`node scripts/screen-rules.mjs keygen` prints how to make a key. Put the public half
in `SCREEN_RULES_KEYS`, the address in `SCREEN_RULES_URL`, and say in `PRIVACY.md`
that a running app asks that address, five minutes after it starts and then every
six hours.
