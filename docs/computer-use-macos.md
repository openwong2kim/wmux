# Computer use: the macOS helper

`native/computer-use-macos` is the macOS half of the computer-use design
(`docs/computer-use-design.md`): a Swift executable inside its own signed
bundle, `wmux Computer Use.app`, that speaks the helper protocol of
`src/shared/computer/protocol.ts` over stdio.

Requirements: macOS 14 or later (ScreenCaptureKit's `SCScreenshotManager`),
Apple silicon (the release runner builds arm64 only). On older systems the
binary does not start; main is expected to answer `unsupported_platform`
before it tries.

## Build

```
npm run build:computer-use-macos                      # ad-hoc signature
npm run build:computer-use-macos -- --identity <id>   # Apple Development / Developer ID
npm run build:computer-use-macos -- --dev-any-parent  # dev wmux may drive it (never for release)
npm run test:computer-use-macos                       # Swift unit tests
```

`build.sh` produces `native/computer-use-macos/dist/wmux Computer Use.app`,
the path a dev build of wmux spawns, and stages a copy at
`dist/computer-use-macos/`, which forge ships as
`Contents/Resources/computer-use-macos/` (an `extraResource`, added only when
the staged copy exists). It also makes `Contents/Resources/AppIcon.icns` from
`assets/icon.png` with `sips` and `iconutil` (`CFBundleIconFile` in
`Support/Info.plist`), so the helper has an icon in the Privacy lists of
System Settings; the signature seals it.

The package targets Swift tools 5.9 / Swift 5 mode. It was set for the old
`macos-14` release runner (Xcode 15); the `macos-15` runner's newer Xcode still
builds that mode.

Sources:

- `Sources/ComputerUseCore`: pure logic with no AX, CGEvent or TCC: tree
  walking and rendering, the key table, screenshot scale, the pointer
  hit-test verdict and the screen-coordinate flips. The unit tests cover this
  target.
- `Sources/wmux-computer-use`: the executable (the AX adapter, input, capture,
  activation, `openApp`, the agent overlay, the request loop).

## Signing

The helper is signed by `build.sh` and nowhere else:

- hardened runtime, a secure timestamp for real identities, **no
  entitlements**, and the permanent identifier `com.electron.wmux.computer-use`;
- forge's `osxSign` skips `Contents/Resources/computer-use-macos/`
  (`forge.config.ts`). Its `optionsForFile` gives every Mach-O wmux's Electron
  entitlements (`allow-dyld-environment-variables`,
  `disable-library-validation`), which an input-injecting helper must never
  carry;
- the release job resolves the team's Developer ID identity by SHA-1, builds
  the helper with it before `make`, and runs `check-signature.sh --release` on
  the staged helper and again on the one inside the packaged app.

A packaged wmux spawns the helper only after `src/main/computer/verifyHelper.ts`
accepts it:

```
codesign --verify --strict -R='anchor apple generic and certificate leaf[subject.OU] = "8RGHH2F237" and identifier "com.electron.wmux.computer-use"'
```

That requirement accepts any certificate of the wmux team (Developer ID or
Apple Development). An unsigned wmux build ships an ad-hoc helper, which fails
the check, so computer use is unavailable there.

The bundle id and the signing team are permanent. TCC grants are bound to
them, and changing either one makes every user grant both permissions again.

## TCC attribution

A process that wmux execs inherits wmux as its *responsible process*, and TCC
checks and records grants against that process. Left alone, the helper's
grants would land on wmux, and through wmux on every shell and agent it hosts.

So the first thing the helper does is re-exec itself once with responsibility
disclaimed, through the private `responsibility_spawnattrs_setdisclaim` SPI
(Chromium and LLDB use it the same way) together with `POSIX_SPAWN_SETEXEC`.
SETEXEC replaces the process image in place, which keeps the same pid, the
same stdin, stdout and stderr, and the same parent, so main's `kill()` and the
stdin-EOF exit keep working and nothing has to forward signals. `open` and
LaunchServices would also disclaim, but they detach stdio. If the helper is
still not its own responsible process after the re-exec, it exits (code 70)
rather than run under wmux's identity.

To check: `log show --last 5m --predicate 'subsystem=="com.apple.TCC"'`. The
`AUTHREQ_ATTRIBUTION` lines show `identifier=com.electron.wmux.computer-use` as
the accessing process, with no responsible wmux.

## Permissions

The helper needs **Accessibility** (reading other apps and posting input) and,
for screenshots, **Screen & System Audio Recording**. Requests never prompt at
runtime:

- a missing grant is reported as `permission_missing`, with the System Settings
  deep link (`x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility`
  or `?Privacy_ScreenCapture`). A `false` is re-checked every 100 ms for up to
  2 s first, because a fresh grant can read as denied for a moment;
- a missing Screen Recording grant does not fail `getAppState`.
  `screenshotStatus` reports it and the tree still comes back;
- `wmux-computer-use --request-permissions` is for onboarding only: it shows
  the system prompts, which add "wmux Computer Use" to both lists. Settings is
  expected to run it on an explicit button press.
- `capabilities` (and the hello) read both grants again on every call; nothing
  is cached, so a grant given while the helper runs shows up without a
  restart. `CGPreflightScreenCaptureAccess` can keep answering `false` for the
  life of the process after a grant, so Screen Recording also counts as
  granted when the live window list shows the title of a normal window of
  another process (titles are withheld without the grant).

A grant stays on whatever signature the helper had when its row was created.
An ad-hoc row is pinned to a cdhash. If a rebuild, or a switch between ad-hoc
and a real identity, leaves the switch on but the helper still reports
`permission_missing`, the TCC log shows `Failed to match existing code
requirement for subject com.electron.wmux.computer-use`. To fix it, remove
the row:

```
tccutil reset Accessibility com.electron.wmux.computer-use
tccutil reset ScreenCapture com.electron.wmux.computer-use
tccutil reset PostEvent com.electron.wmux.computer-use
```

Then run `--request-permissions` and grant again. Builds signed with a real
identity get a requirement-based row, which survives rebuilds.

Electron apps build their accessibility tree only on request, so the helper
sets `AXManualAccessibility` once per process instance of an Electron app,
then waits 300 ms.

## Observation

`getAppState` walks the target window, then the app's menu bar, then any open
context menu. All of them hang off one `0 window …` root:

```
App: TextEdit (pid 4812) · Window: "notes.txt"
0 window notes.txt
	1 text area, Value: hello world
	2 button Close
	3 menu bar
		4 menu bar item File
Focused: 1
```

These are the macOS choices the design doc leaves open, written down so that
the Windows helper can match them:

- A line is `<index> <role>[ <name>][, Value: v][, Description: d][, State: s1 s2]`.
  With no name the role stands alone (`3 menu bar`). Multiple states are
  separated by spaces: `State: disabled selected`.
- The name is `AXTitle`, else `AXDescription`. Description is shown only when
  both exist and differ. Value is left out when it equals the name.
- Static text has its text as its name: `5 text Saved`, with no `Value:`.
- Window buttons with no title are named after their subrole (`Close`,
  `Minimize`, `Zoom`, `Full Screen`).
- Roles are humanised from `AXRole`, and a subrole wins when it changes what
  the element is: `search field`, `secure text field`, `switch`, `tab`, `row`.
- Kept elements:
  - landmarks (window, sheet, menu bar, menu, toolbar, tab group, table,
    outline, list, web area) and interactive roles, always;
  - text, when it has text;
  - images, when they have a name;
  - everything else, when it has a name, a value or an action other than
    `AXShowMenu`, `AXScrollToVisible` or `AXRaise`. Dropped nodes pass their
    children up a level.
- Tables and outlines contribute only `AXVisibleRows`. A closed menu is not
  descended into, because AX exposes every item of every menu even while it
  is closed. A subtree of the window whose frame lies wholly outside the window is
  skipped (the menu bar is not clipped), and so are rulers (a row of tab
  stops).
- Secure text fields, and fields whose name says password, passcode, PIN,
  one-time, OTP, verification code or security code (plus the usual words in
  Korean, Japanese, Chinese, German, French, Spanish, Portuguese and
  Russian), show `Value: [redacted]`.
- Text is whitespace-collapsed and capped at 120 characters (`…`). The caps
  are 800 indexed elements and 40 levels of AX depth, with an 8 s walk budget
  inside main's 15 s timeout; any cap sets `truncated: true`.

The screenshot is the window alone, captured with ScreenCaptureKit
(`desktopIndependentWindow`, shadows ignored, no cursor) at the shared scale
and encoded as JPEG at quality 80. `scale` is image pixels per window point,
measured from the captured image.

Snapshot ids carry a random per-process prefix, so a restarted helper never
re-issues an id main still maps to a dead helper's elements. Before an indexed
action, the element is re-read and compared on role, subrole, title,
identifier and parent role. Value is left out of the comparison, and the tree
is not re-walked.

## Input

- Every event comes from a `CGEventSource(.privateState)`, with its flags set
  explicitly. A Cmd or Shift the person is physically holding never merges
  into an agent's keystroke. Local-event suppression is set to 0, so the
  person's own mouse is never frozen.
- Background input first (`Background.swift`, rules in `ComputerUseCore`
  `foregroundReason`, unit-tested). The events go to the target process alone,
  routed to its window, so the user's pointer, frontmost app and Space stay as
  they were, and the result says `delivery: "background"`:
  - Click (left, single or double): the window is focused without being raised
    (the focus event record sent to its process alone, never the record that
    takes focus from the frontmost app), then a `mouseMoved` at the point, a
    primer click off screen at (-1, -1) for Chromium's user-activation check,
    and the click. Every event carries the pid (field 40), the window number
    (fields 51, 91, 92), a gesture id and the window location, and goes
    through `SLEventPostToPid` without the key authentication message.
  - Scroll: a stamped `mouseMoved`, then one wheel event per notch.
  - Keys: the app's focused window must be the target window. When it is not,
    key status moves inside that app alone (the key-window event records,
    then `AXFocusedWindow`), read back before anything is typed. `type` gives
    the field focus first, by AX or else a background click on it; without an
    index the app's focused element must take text, checked once before key
    status moves too, so one that does not goes as real input. Keys carry the key
    authentication message (macOS 15 and later), except a shortcut with
    Command, which then reaches the app's menus. Chromium drops a posted key
    without the message, so a Command shortcut to a Chromium-based app goes
    as real input.
  - Before every batch, chunk and notch: the screen is unlocked, the window is
    still on screen (for keys, only before the first key: posted keys reach
    the app anyway), and our own input has had no side effect on the user
    (`ComputerUseCore` `sideEffect`). That means the real pointer has not
    ended at the point the input went to, the target app has not come to the
    front, and the Space has not switched to the target window's. The user
    moving the pointer elsewhere, or switching to another app, does not stop
    it, and once the user gave real input (HID) since the action began, no
    such change is taken for ours. A posted mouse event can reset the HID idle
    time too, so a reset within 0.1 s of one of the helper's own posts is not
    taken for the user's input (`OwnPosts`). The pointer is checked against a `type`
    focus click once, right after that click. Keys also stop when the target
    app comes to the front, whoever brought it (the user's typing would go to
    the window made key), on a password field focused in the target, with or
    without an index, and on system-wide secure input only while the target
    is the frontmost app.
  - A check that fails before anything was posted sends the input as real
    input instead. Once something was posted (an event, or an event record
    that moved key status inside the app), the call ends with
    `window_not_focused` and `delivered_unverified`, and no real input
    follows, which could do it twice. That includes a background focus click
    for `type` after which the field did not report focus or the app came
    forward; the call then says to check the app and type without an index
    (after a `type` without one, to pass the field's index).
  - After the input, an app that brought itself to the front is put back
    behind the user's app (not when the user gave real input meanwhile), and key status goes back to the app's window that
    had it before (by the key-window records, or `AXFocusedWindow` when they
    cannot be sent), on every way out, an error included. The result says `foreground`, with a note, when the app
    came forward or the real pointer ended at the target point.
  - It also goes as real input, before anything is posted, with
    `delivery: "foreground"` and a note saying why, when
    this macOS lacks the SkyLight calls (the event-record calls stay off on a
    macOS major whose record layout the helper does not know, and key
    authentication stays off when a self-test at start finds no valid event
    record inside a CGEvent), the window is
    minimized, hidden or on another Space, the click is not a left single or
    double click, the app reads the real pointer (Tk, LibreOffice), the target
    is Electron and the input is a scroll, the target is Chromium-based and
    this macOS has no key authentication (macOS 14), the input is a Command
    shortcut to a Chromium-based app, the target app is frontmost with another
    of its windows focused and the input is a click or keys (the user's typing
    would move to the target window), the target is a terminal that can turn
    on Secure Keyboard Entry and the input is keys, the field does not take
    focus in the background (a page Chrome does not expose to AX), or the app
    came to the front when its window or field was focused.
- **Capabilities.** `hello.capabilities.input` is `{ backgroundPointer,
  focusWithoutRaise, keyAuth, deferForeground: true }`. The first three say
  which SkyLight calls resolved on this macOS: posting to one process, the
  focus event record (on a macOS major whose record layout the helper knows),
  and key authentication (macOS 15 and later, when the self-test at start
  passes). `deferForeground` says the helper honours `foreground: 'refuse'`.
- **`foreground: 'refuse'`** (main's input lanes,
  `docs/computer-use-design.md`). `click`, `type`, `pressKey`, `hotkey` and
  `scroll` take an optional `foreground: 'allow' | 'refuse'` (default
  `allow`, the behaviour above; any other value is `invalid_argument`).
  With `refuse`, wherever the action would go as real input with nothing
  sent for it, it answers `needs_foreground` (`not_delivered`) instead, and
  main re-sends it with `allow` under its foreground lease. That covers a
  reason found before anything is posted (the list above) and a check that
  fails before anything was posted. The decision is Core `afterStop`: only
  a sent counter unchanged since the action began (key-window event records
  count, and key status going back is counted before the answer is chosen;
  an accessibility focus attribute set, `AXFocusedWindow` or `AXFocused`,
  does not, since the re-send only sets the same focus again) becomes
  `needs_foreground`; a stop after posting started (no focus after
  the focus click, the window left the screen mid-scroll, the app came
  forward mid-typing) keeps its own answer, `window_not_focused` with
  `delivered_unverified`. `setValue` and the `AXPress` step of `click` are
  accessibility calls, not input, and the helper raises no window for them,
  so `refuse` changes nothing for them (an app that comes forward on a press
  is reported as `delivery: "foreground"`); `setValue` accepts the param.
- Bringing the target forward, for real input: every input action (`click` by
  point or by an index that falls through to the pointer, `scroll`, `type`,
  `pressKey`, `hotkey`) first brings the target forward when it is not the frontmost app
  with the target window focused. The window is un-minimized, the app is
  activated (`NSRunningApplication.activate`, then `kAXFrontmostAttribute`,
  which is what works for a process that is never active itself), the window
  is made main and raised (`AXRaise`), and the helper waits up to 500 ms for
  the app to be frontmost with that window focused. None of this is input.
  The helper never activates itself. `setValue` and a click that `AXPress`
  handles need no activation and get none. `type` with an index brings the
  app forward before focusing the element, because focusing an element of a
  background app often does not take.
- Targets (`ControlTarget`, per protocol): keyboard batches need the target
  window to be the focused window of the frontmost app after that. Pointer
  batches need the point to land on the target window; the hit test is below.
  When a check fails, nothing is sent and the call returns
  `window_not_focused`.
- Pointer hit test (`pointerVerdict` in `ComputerUseCore`, unit-tested):
  - AX first: `AXUIElementCopyElementAtPosition` on the system-wide element.
    An element of the target app counts when its window is the target window,
    or when it sits in a menu, popover or sheet of that app, or its window is
    above the normal layer (a menu the previous click opened). Another normal
    window of the same app refuses. An element of any other app refuses,
    whatever its layer: floating panels, picture-in-picture windows and status
    items really receive clicks. The only exceptions are the WindowServer
    process and a Dock (`com.apple.dock`) element that is not a tile or the
    tile bar (`AXDockItem`, `AXList`).
  - Otherwise (no AX answer, an answer from the helper's own overlay, or one
    of those exceptions) the on-screen window list decides, front to back. It
    skips fully transparent windows, the helper's own windows, WindowServer
    windows, and a Dock window that spans the whole target window. macOS 26's
    Dock keeps such a full-screen, layer-20 window on screen at all times
    that real clicks pass through; taking it at face value refused every
    click and scroll. Any other window of another process covers the point.
    The window list needs no Screen Recording grant.
  - A point is accepted only when both the AX reading and the window list
    alone accept it. A refused point gets one more `AXRaise` and 500 ms of
    re-checks before the call fails. The error names the app whose window
    covers the point.
  - Right before a click is posted (after the cursor glide), the window list
    is read again and must still put the target under the point; otherwise
    nothing is sent.
  - Actions run off the main thread, so an AX hit test that lands on the
    helper's own overlay is answered instead of waiting out the messaging
    timeout.
- Re-checks inside a batch: before every typed chunk and every repeated key,
  the helper checks again that the screen is not locked, the target app is in
  front, its focused window is the target window, and no password field has
  focus (if focus moves away mid-typing, typing stops and the error says how
  many characters were sent). Before every scroll notch, the first included,
  the window list is read again (no AX round trip per notch) and must put the
  target under the point. The batch stops at the first failure and says how
  far it got.
- Action ladder: a plain left click on an element with `AXPress` is pressed
  through accessibility. `setValue` is `AXValue` followed by a read-back, which
  counts as `verified`. Everything else is synthetic.
- `type`: with an index, the element must actually take keyboard focus, or
  nothing is typed. Text of any length is typed as Unicode key events. Each
  event carries at most 16 UTF-16 units, and graphemes are never split, so a
  composed Hangul syllable or an emoji arrives whole. `\n` and `\t` are sent as
  Return and Tab presses. The clipboard is never used: no leak to clipboard
  managers, no restore race, and nothing of the person's clipboard can be
  pasted into the target. (`TYPE_PASTE_THRESHOLD` in protocol.ts does not
  apply to this helper.) The result is `verified` only when the focused
  element's value changed and now ends with the text.
- Keystrokes (`type`, `pressKey`, `hotkey`) and `setValue` are refused with
  `app_blocked` while secure keyboard entry is on (`IsSecureEventInputEnabled`)
  or the focused element is a password field: an `AXSecureTextField`, or a
  field whose label matches the redaction rule above.
- Keys: the closed vocabulary of `protocol.ts`. Letters and digits use the key
  that types them on the current ASCII-capable layout (AZERTY `a` is the key
  labelled A), and named keys are positional. Arrows carry the NumericPad and
  Fn flags, and Home, End, PageUp, PageDown, Delete and F1 to F12 carry Fn, as
  on a real keyboard. The layout map is rebuilt when the input source changes.
- Held input: every key-down and button-down, including the key behind a
  Unicode event, is recorded before it is posted and cleared after its up
  event. Every batch sends its ups from a `defer`. The record is also kept in a
  file per helper pid, so the next helper can release what a crashed one left
  down:
  - the directory is `<per-user temp>/com.electron.wmux.computer-use.held`,
    found through `confstr(_CS_DARWIN_USER_TEMP_DIR)` rather than `$TMPDIR`;
  - it must be a real directory owned by the user with mode 0700; a looser
    mode is tightened, anything else turns persistence off;
  - files are created 0600 with `O_NOFOLLOW`, and read back only when the user
    owns them and they are small regular files;
  - their entries become up events only for keys a helper can press (the main
    key block, the named keys, the modifiers) and the three buttons. A button
    goes up where it went down.
- `releaseInput { keys?, modifiers?, buttons? }` releases what this helper
  tracked, what a dead helper recorded, and whatever main lists from the
  request that was cut off. For a cut-off `type`, main lists Enter, Tab and
  the modifiers. With no fields at all it releases the four modifiers and the
  three mouse buttons only. It never sweeps plain keys, because a stray key-up
  reaches keyup handlers in the app in front. `released: true` means every up
  event was created and posted (CGEventPost itself reports nothing).
- Shutdown (stdin EOF, idle, SIGTERM/SIGINT/SIGHUP) goes through one gate.
  Posting stops first, under the lock every post takes, so a post already
  under way finishes and no later one starts. Held input is released after
  that, exactly once. A second trigger, such as EOF racing a signal, parks
  instead of exiting in the middle of the release.

While the screen is locked, AX reports no windows for any app and the lock
screen owns the keyboard. Every method except `capabilities`, `listApps`,
`releaseInput`, `configure`, `markerWait`, `markerClear` and `openApp`
(below) then answers `window_not_focused` and says the screen is locked.

## Without the front

What an agent can still do while Settings › Computer use › Bring windows to
the front keeps it in the background (`foreground: 'refuse'`, above; an
action that needs more answers `front_not_allowed`):

| Target | Works | Does not |
| --- | --- | --- |
| Any app | listing, reading the tree, screenshots, `setValue`, pressing an element that has a press action, single and double click, scroll, `type`, `pressKey`, `hotkey` | any other button, a triple click, a window that is minimized, hidden or on another Space, `openApp` |
| Chrome and other Chromium browsers | the same | shortcuts with Command; on macOS 14 all keys |
| Electron | the same | scroll, shortcuts with Command; on macOS 14 all keys |
| Terminals that can turn on Secure Keyboard Entry | reading, clicks, scroll | keys |
| Apps that read the real pointer (Tk, LibreOffice) | reading, `setValue`, press actions, keys | clicks, scroll |

Clicks and keys are also refused for a window of the app the person has in
front when another of its windows has the focus.

## Only while the person is away

With `awayMs` (protocol) the helper answers `front_not_allowed` while the
person used the keyboard or the mouse within that time: for `openApp`, and
for input that may be real (`foreground: 'allow'`). Background input goes on.

- **Whose input it is.** The HID idle time holds only the latest input, and a
  posted event can reset it. So it is read before every post, for keys and
  pointer apart, and input that no post explains is the person's
  (`PersonInput` in ComputerUseCore). It needs no further permission.
- **When they come back.** It is asked again before every key, chunk of text,
  click and scroll notch, and before an app is brought forward. After real
  input the agent's app stays in front, so `AwayFront` remembers the app and
  window the person left and gives them the front at their first input: within
  50 ms between two actions, or as soon as the running one has stopped.
- **Limits.** Typing of theirs while the helper itself is typing shows only
  when that ends; a moved mouse shows at once. An app that comes forward
  again later is not sent back. A step that has begun to bring an app forward
  finishes that (half a second at most) before it stops; `openApp` starts the
  app in the background then, and an app that activates itself keeps the front
  until it has started. wmux quitting while the screen is locked leaves the
  front as it is.

## openApp

`openApp { app }` is an optional method (protocol `OPTIONAL_HELPER_METHODS`),
listed in `capabilities.actions`. It needs Accessibility.

- `app` resolves as a running app first: a listApps id, a pid, a bundle id,
  or a name compared case-insensitively with the localized name, the bundle's
  file name and its `CFBundleName` (the English name on a localized system).
  Otherwise as an installed app: a bundle id
  (`NSWorkspace.urlForApplication(withBundleIdentifier:)`), an absolute
  `.app` path, or a name (file name, then the localized display name) in
  `/Applications`, `/System/Applications`, `/System/Applications/Utilities`
  and `~/Applications`. Nothing matches: `app_not_found`. The helper itself:
  `app_blocked`.
- `NSWorkspace.openApplication` launches or activates it
  (`activates = true`, no prompts, not added to recent items), and
  `kAXFrontmostAttribute` backs the activation up. A launch that has not
  reported back after 3.5 s uses an instance of the bundle that is running by
  then, or answers `timeout`.
- An app with no window is opened again. Opening an app that is already
  running makes LaunchServices send it the reopen event
  (`kAEReopenApplication`, what a Dock click sends), so the helper sends no
  Apple Event itself: it carries no entitlements, and the hardened runtime
  denies Apple Events without `com.apple.security.automation.apple-events`.
  The window then gets up to 3 s to appear.
- The result is `{app, window}`, with the window brought forward as above.
  `window` is `null` when the app still has none (a menu-bar-only app). The
  whole call stays inside main's 8 s helper timeout.
- While the screen is locked it only starts the app, without activating it,
  and looks for no window. An app that runs already is left as it is. The
  result is `{app, window: null, note}`; `note` says which of the two it was,
  and that the windows can be used once the person unlocks the screen. The
  blocklist and the front settings apply as ever. With "Ask before each app"
  on, nothing is asked yet, as there is no window to ask about: the person is
  asked at the first look at the app.

## Agent overlay

Every agent that drives an app gets its own marker, drawn in the colour main
assigned to it (`src/shared/computer/agentMarker.ts`; main sends `marker
{id, label, color}` with each input action). The helper draws:

- a 3 px ring around the agent's target window, and a name pill above the
  window's top-left corner (`● #api-1 · Claude Code · typing`, ink
  `#0B0C0E`). A second agent on the same window rings 3 px outside the first,
  and its pill sits beside the first one's while they fit over the window,
  then on a new row above;
- for `click` and `scroll` (AXPress included), the agent's own pointer: an
  arrow in its colour with a name chip, which moves to the point (150 ms,
  ease-out) and pulses on a press;
- for keyboard actions and `setValue`, a caret at the insertion point
  (`kAXBoundsForRangeParameterizedAttribute`, else the element's leading
  edge) with the chip;
- for real (foreground) input, the pill inverted (` · using your mouse` or
  ` · using your keyboard`), and for pointer actions a ring where the real
  pointer goes instead of the arrow;
- while the agent waits for the foreground lease another agent holds
  (`markerWait {marker, pid, windowId, waitingFor}`), its ring and pill
  dimmed with ` · waiting for <agent>`.

While any marker shows, a dark bar at the top of the main display counts them
(`3 wmux agents are using apps · Stop all ⌃⌥⇧Esc`). Pills, pointers and carets
draw above every ring.

Each marker fades 1.5 s after its own last action. `markerClear {id}` removes
one at once; all of them go at once on `releaseInput` (what main sends on the
stop key), on `configure { overlay: false }`, and when the helper exits. A
waiting marker fades on its own 15 s after `markerWait` (main's lease idle
time), unless that agent acts again or is cleared first. With Reduce
motion on (`accessibilityDisplayShouldReduceMotion`) pointers jump instead of
moving, there is no pulse and no fade.

The overlay is one borderless, transparent `NSPanel` per display (with
separate Spaces, a window that spans displays shows on only one), created on
first use and rebuilt when the display set changes. The panels ignore the
mouse, can never become key or main, never activate the helper, join every
Space including full-screen ones, sit just above the pop-up menu level, are
not accessibility elements and are left out of screen captures
(`sharingType = .none`; `WMUX_OVERLAY_CAPTURABLE=1` in the helper's
environment lets them in, for dev screenshots). The hit test skips them as the helper's own windows.

`configure { overlay }`, `markerWait` and `markerClear` are optional methods,
listed in `capabilities.actions`; main sends them only to a helper that lists
them. The overlay is on until `configure` says otherwise. Each answers
`{ok: true}`, and works while the screen is locked.

## Who may drive the helper

The helper owns its own grants and does what its stdin says. Without a check,
any process of the same user could exec it and drive the desktop with none of
wmux's consent prompts, blocklist or stop key. So before anything else,
before the TCC trampoline, it checks the code signature of its parent process
against:

```
anchor apple generic and certificate leaf[subject.OU] = "8RGHH2F237" and identifier "com.electron.wmux"
```

If the check fails, it exits with code 71 (70 is the trampoline failing). Dev wmux (Electron from
`node_modules`) is not signed that way, so a helper built with
`build.sh --dev-any-parent` (Swift flag `WMUX_ALLOW_ANY_PARENT`) skips the check
and logs that it did. The release job never passes the flag, and
`check-signature.sh --release` fails a binary that carries the dev marker.

## Process

A single AX messaging timeout of 1.5 s is set on the system-wide element, so
it covers every element. NSApplication is initialized with the prohibited
activation policy, because ScreenCaptureKit needs a window-server connection;
that policy keeps the helper out of the Dock and the app switcher and never
active, and its overlay panels still show. Requests are read one at a time;
the main run loop (`RunLoop.main.run()`, not `NSApp.run()`) keeps
`NSWorkspace`'s app list current and commits the overlay's Core Animation
transactions. Input actions run off the main thread, while the overlay is
driven on it. The helper exits on stdin EOF, and after
6 minutes without a request, releasing held input first. That is longer than
main's 5-minute idle timer, so main always closes an idle helper first. stdout is written
unbuffered, one JSON line per message. stderr carries short diagnostics only.
