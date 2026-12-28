# Computer use: the Windows helper

`native/computer-use-windows` is the Windows half of the computer-use design
(`docs/computer-use-design.md`): a C# NativeAOT executable,
`wmux-computer-use.exe`, that speaks the helper protocol of
`src/shared/computer/protocol.ts` (version 2) over stdio. Its behaviour
matches the macOS helper (`docs/computer-use-macos.md`); this page records
what differs on Windows and how to verify it.

Requirements: Windows 10 1809 or later, x64. The exe is self-contained (no
.NET runtime on the target machine).

## Build

```
npm run build:computer-use-windows                 # Windows only; a no-op elsewhere
npm run build:computer-use-windows -- --no-stage   # publish only, do not stage for forge
npm run test:computer-use-windows                  # C# unit tests (also run on macOS/Linux)
```

Building needs the .NET 10 SDK. `build.mjs` runs `dotnet publish -c Release -r
win-x64` with NativeAOT into `native/computer-use-windows/dist/wmux-computer-use.exe`,
the path a dev build of wmux spawns. It then stages a copy at
`dist/computer-use-windows/`, which forge ships as
`resources/computer-use-windows/` (an `extraResource`, added only when the
staged copy exists).

Layout:

- `src/Core`: pure logic with no Win32: tree walking and rendering, the
  sensitive-field rule, the key table, Unicode chunking, screenshot scale,
  virtual-desktop coordinate normalisation, held-state file validation, the
  background-input planner (what may be posted, and in which order). The
  unit tests in `tests/` cover this project and run on any OS.
- `src/Helper`: the executable (UIA, capture, SendInput and PostMessage, the
  request loop).
  Win32 and COM bindings come from CsWin32 with marshalling off, so every COM
  call is an unmanaged function pointer and NativeAOT needs no runtime COM
  interop. FlaUI is not used (its COM interop is not AOT-compatible).
- `smoke.mjs <exe>`: CI's smoke run (hello latency, `capabilities`,
  `listApps` with Notepad open, `getAppState`).
- `probe.mjs <exe> <method> [params] …`: sends requests by hand and prints
  each reply with its latency. `$snap` and `$target` in params are replaced
  by the last `getAppState`'s snapshot id and `{pid, windowId}`.

## Trust model

Windows has no TCC-like grant for synthetic input or screen capture. Any
process of the same user, at the same integrity level, can already call
`SendInput` or `PostMessage`, read other windows through UI Automation and
capture them. So:

- **The helper is not a privilege boundary.** It does what its stdin says,
  with the user's own rights, and checks nothing about its parent. A process
  that could drive the helper could drive the desktop without it. wmux's
  safety lives in main (opt-in consent per app, blocklist, input lock, stop key,
  rate cap) and in the helper's own refusals below.
- **That holds only while the helper runs with the user's ordinary rights.**
  The manifest says `asInvoker` and `uiAccess="false"` (no UIPI bypass), and
  declares PerMonitorV2 DPI awareness. If its own token is elevated (wmux
  started as administrator), the helper refuses to run: it writes
  `[computer-use] refusing to run elevated` to stderr and exits with code 72
  before `hello`. An elevated helper could drive elevated apps. Main checks
  its own token first (`src/main/computer/selfElevation.ts`): Settings shows
  "Unavailable: wmux runs as administrator", the switch stays off, and agents
  get `helper_unavailable` saying so. Exit 72 maps to the same answer.
- **The SHA-256 pin is not a security boundary either.** A packaged wmux
  refuses a helper whose bytes do not hash to the value baked into its main
  bundle at build time (`src/main/computer/verifyHelper.ts`). That catches
  corruption, a partial update and antivirus tampering. Everything under the
  install directory (`%LOCALAPPDATA%\wmux`) is writable by the same user, who
  could rewrite the bundle and its pin together. The gap between the hash
  check and the spawn is accepted for the same reason. Dev builds skip the
  check, and only they honour `WMUX_COMPUTER_HELPER`.

## Signing

SignPath is wired into `release.yml` but its policy is `test-signing` and the
API token secret is not set, so in practice the helper ships **unsigned**.

- The helper goes through its own SignPath request, before forge packages
  it, with its own artifact configuration (repo variable
  `SIGNPATH_HELPER_ARTIFACT_CONFIGURATION_SLUG`). The Setup.exe request signs
  only the outer installer, never the exes inside it. Both requests are no-ops
  until SignPath is configured.
- Order: build, sign, stage, `make` (which pins the staged bytes' SHA-256),
  then a check that the packaged exe matches the pin and that the pin is in
  `app.asar`. `scripts/__tests__/computerHelperRelease.test.mjs` fails the
  build if the order changes, because signing after the pin would make every
  packaged wmux refuse its own helper.
- **A release signature is not required.** A packaged Windows wmux runs the
  helper whenever its bytes match the SHA-256 pin baked into the build; a
  helper that does not match is refused. Settings runs the same check and
  shows such a helper as "Damaged: reinstall wmux", and the switch does not
  turn on. Its verdict is cached by file identity (device, inode, size,
  ctime), so the helper is hashed once per binary, not on every read; the
  check before each spawn is never cached. The release job marks the helper
  release-signed only when the policy is `release-signing` and
  `Get-AuthenticodeSignature` says `Valid` and the signer's thumbprint equals
  the repo variable `SIGNPATH_RELEASE_SIGNER_THUMBPRINT`. Without that mark,
  Settings shows one note that the helper is not code-signed and that Windows
  Defender or SmartScreen may warn about it; the switch still turns on. Dev
  builds are unaffected.
- SmartScreen judges files that carry the Mark of the Web, which is the
  downloaded Setup.exe. The helper is unpacked by the installer and has no
  MOTW, so SmartScreen does not prompt for it. Defender real-time and cloud
  protection still scan it, and an unsigned exe that injects input is a known
  machine-learning false-positive profile. A quarantined helper fails to spawn
  (`ERROR_VIRUS_INFECTED`, which Node reports as `UNKNOWN`) and main answers
  `helper_unavailable` with the plain "not in this build" text.

## Units

The helper is PerMonitorV2 DPI aware, so on Windows the protocol's "logical
points" are **physical pixels**: window bounds, the screenshot scale (image
pixels per window pixel) and the window-relative points main sends all use
that unit. Pointer input uses `MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK`,
normalised over the virtual screen as `(x - left) * 65535 / (width - 1)`, so
monitors at negative coordinates work.

## Observation

- The tree is read one level at a time: one cached children query per parent
  (control view), capped by the remaining node budget, inside one 7 s walk
  budget that also covers the Chromium re-query below. A child list cut at
  the cap sets `truncated: true` even when pruned children leave the budget
  unfilled. A huge window (Chromium, Office) is cut off with `truncated: true`
  instead of timing out before the caps apply. All UIA and COM
  work runs on one dedicated STA thread with a message pump. `IUIAutomation2`
  timeouts are 2 s to connect and 6 s per transaction, below main's 15 s and
  8 s, so a hung target produces an error reply instead of a killed helper.
- Tree format: `docs/computer-use-design.md`, with the macOS rules from
  `docs/computer-use-macos.md` (what is kept, value vs. name, states).
  Roles are UIA control types humanised (`Edit` → `edit`, `MenuItem` →
  `menu item`). `IsPassword` fields and fields named like a secret show
  `Value: [redacted]`; static text that reads like a secret is redacted too.
- Chromium and Electron build their UIA tree lazily: when the web root has no
  children on the first query, the helper waits briefly and queries once
  more.
- Staleness: an indexed action re-reads that element's RuntimeId and process
  id; a mismatch is `element_stale`. The rows of a classic list box or list
  view have only their number as an id, so there the row's text must be the
  same too (Core `Background.RowsAreKnownByPlace`): a new row on top would
  otherwise turn the click onto another row. A scroll does not mind which row
  is there. Two neighbours with the same text cannot be told apart. Before a
  pattern call the element's
  top-level window must also be the target window, or a window of the
  target process that the target window owns (through up to 16 GW_OWNER
  steps). A menu flyout lives in such a window: Notepad's File menu is a
  `Microsoft.UI.Content.PopupWindowSiteBridge` owned by the Notepad window,
  and UIA lists its items under the window's element, so they are indexed
  and can be clicked. A menu is read only by a `getAppState` taken while it
  is open; classic `#32768` menus and the menu's pixels (the screenshot
  captures the target window alone) are not covered.
- Screenshots: `PrintWindow` with `PW_RENDERFULLCONTENT` only. The helper
  never copies the screen, because a screen copy can include windows that
  cover the target (a blocked app or a password manager). When `PrintWindow`
  fails, `screenshotStatus` reports `screenshot_failed`; a window that renders
  black through it (some GPU or DRM-protected surfaces) comes back black, and
  the agent can still use `mode: "ax"`. Windows over 40 MP are refused.
  Cropped to the DWM extended frame
  bounds (no shadow), scaled with the shared formula and encoded as JPEG
  (quality 80) through WIC. A minimized window reports
  `screenshotStatus: failed` instead of capturing garbage. So does a window
  that is not responding (`IsHungAppWindow`, then a 500 ms `WM_NULL`):
  `PrintWindow` would block on its thread, so it runs on its own thread with
  a 2 s deadline and the request loop never waits on it.
- Apps hosted by `ApplicationFrameHost.exe` (Settings, Calculator) are
  reported as the process behind their `CoreWindow`, so the blocklist sees
  `SystemSettings.exe`, not the host.
- `listWindows` covers every visible top-level window, owned ones (dialogs)
  included with their `ownerId`: the topmost listed window of the same
  process that owns them, so a dialog of a dialog names the main window, and
  a hidden owner is left out. Each window carries its `className`; File
  Explorer folder windows (`CabinetWClass`, `ExploreWClass`) also carry
  `shellLocation`, the folder shown, read through `IShellWindows` with a
  1.5 s deadline: a filesystem path or a `::{GUID}` shell parse name, absent
  when unknown.
- An app name or exe name covers every process of that app: `listWindows`
  lists the windows of all of them and a window id is found in any of them.
  A name or title that matches windows in more than one process answers
  `invalid_argument`; pass a window id from `listWindows` or `pid:N`.
- Main no longer judges explorer.exe per window (owner decision 2026-10-08:
  the blocklist is down to password managers, wmux and credential prompts,
  see docs/computer-use-design.md › Safety). The helper still reports
  `className` and `shellLocation`; `listWindows` hides a folder's location,
  like its title, until the person consented to Explorer while Settings ›
  Computer use › Ask before each app is on.
- The Windows helper does not implement the optional `openApp` and
  `configure` methods yet. Its hello does not list them, so main answers
  `openApp` with `unsupported_action` and skips `configure`: no agent cursor
  or halo on Windows for now.

## Background input

An input action first tries to post its input to the target window alone,
so the user's cursor, foreground window and focused control stay as they
were, and several panes can drive different apps at once. Only what is
refused before anything was posted goes the real way (`SendInput`, next
section); that result says `delivery: "foreground"`. A posted one says
`delivery: "background"`.

- **How.** `PostMessage` to one child window of the target: the child a real
  click at the point would hit. From the target window down, that is the
  topmost child in z-order that is visible, enabled, not
  `WS_EX_TRANSPARENT`, contains the point, and does not answer
  `WM_NCHITTEST` with `HTTRANSPARENT` (a group box lets the click through to
  the control behind it). Each hit test gets 100 ms; one that goes
  unanswered refuses, and so does a window with more than 512 children (the
  one hit may be past the cut). The point is sent in that child's client
  coordinates, in physical pixels: when the target window or the child
  does not use the DPI of the monitor at the point (a DPI-unaware window,
  or a system-aware one on a monitor of another DPI), it would read them as
  logical pixels and the click would land elsewhere, so that is refused
  (coordinates are not converted in v1).
- **The receiver is re-checked before every message.** It is resolved with
  the process and thread that own it; before each `PostMessage`, under the
  input lock, the handle must still exist and belong to that process and
  thread (slow UIA reads run in between, a handle can be reused, and
  Chromium recreates its widgets on navigation). Changed before the first
  message: nothing is posted (`not_delivered`, then real input). Changed
  later: the action stops with an error (`delivered_unverified`), and no up
  event is sent after it, because the handle may now be another app's.
  A click is `WM_MOUSEMOVE`, `WM_LBUTTONDOWN`, `WM_LBUTTONUP`. Text is one
  `WM_CHAR` per UTF-16 unit (both halves of a surrogate pair); named keys
  are `WM_KEYDOWN` and `WM_KEYUP` with the scan code and extended bit in
  `lParam` (the key-up also sets bits 30 and 31), and the app's own
  `TranslateMessage` makes their characters. Posted messages press nothing
  system-wide, so they are not recorded as held input.
- **Covered windows are the point.** The child is looked up inside the
  target window whoever covers that point on screen, so the "foreground
  window" and "window under the point" preflights of real input do not
  apply. The safety checks do: the input desktop, elevation, secret fields,
  the shutdown gate.
- **Which windows.** Only the window classes posted input is measured with,
  and the plain edit control: `Chrome_RenderWidgetHostHWND` and
  `Chrome_WidgetWin_*` (Chrome, Edge, Electron), `RichEditD2DPT`
  (Notepad), the `RichEdit` family (`RichEdit20W`, `RICHEDIT50W`) and
  `Edit` (class names compare case-insensitively), and, where the next bullet
  allows it, the windows of the toolkits there. UIA reports a plain
  `Edit`'s keyboard focus only while its window is in front, so for it the
  focus checks below also accept its own thread's focused window
  (`GetGUIThreadInfo`) being that `Edit`, re-read right before the keys; it
  is a password field when its UIA element says so or it has `ES_PASSWORD`
  (unreadable counts as one). Everything else gets
  real input: buttons, list boxes, list and tree views act on a click
  through `GetMessagePos` (the user's real cursor), a combo box dropdown
  takes mouse capture, and WPF, UWP / WinUI / XAML islands, Java,
  Flutter, SDL, games reading raw input or custom controls could drop
  posted input without a trace.
- **Toolkit windows (MFC, Qt, WinForms, dialogs).** They get
  posted input only when the user never lets agents bring windows to the
  front (main sends `neverFront`), or when the agent asks with
  `tryBackground`; otherwise real input, as before. Whether a handler reads
  the real pointer depends on the program, not on its toolkit, and where
  real input is allowed it is the sure way. They draw their own content, so
  they were measured by what the app itself logged.
  - MFC (frames, views and a program's own windows: `AfxFrameOrView*`,
    `AfxMDIFrame*`, `AfxWnd*`, `Afx:<address>:*`) and Qt
    (`Qt<version>QWindow*`): left clicks, single to triple, the wheel, keys,
    and shortcuts of Ctrl and Shift. Not MFC's control bars, toolbars and
    ribbons (`Afx:ToolBar:*` and the like), which were not measured.
  - A dialog (`#32770`, also the class of a program that is one dialog) and
    a `Static` in it: left clicks, and on the dialog the wheel. No keys: a dialog
    takes them for its controls.
  - WinForms (`WindowsForms10.Window.*`): keys, shortcuts and the wheel; a
    `TextBox` (`WindowsForms10.EDIT.*`) is treated as a plain `Edit`, and takes
    shortcuts too. A left
    click only where nothing covers the point: WinForms raises Click and
    DoubleClick only when `WindowFromPoint` finds its window there.
  - A right click on any of these only with `tryBackground`: many programs
    open their menu at the real pointer, over the user's work.
  - After a click on a field of an MFC or Qt window the text is typed even
    if UIA does not confirm the focus (these report it only in front); the
    field must be enabled and focusable and still be at the point, and its
    value is read back. Where it already has text, End is posted first. A
    WinForms `TextBox` gets the selection back that it had before the click.
  - A thread in the background mostly reports no focused window. Keys
    without an index then go to the window that took the agent's last posted
    click (within two minutes, and only while no real input or accessibility
    call went to the target since), or to a Qt window as a whole; a
    shortcut also to a WinForms form itself. Otherwise the real way.
  - A double click is posted with 30 ms between the clicks: Qt finds it by
    its own clock.
- **Shortcuts in the background.** Only posted, a shortcut types its letter:
  the app asks its key state for Ctrl and finds it up. So the helper joins
  the target thread's input (`AttachThreadInput`), holds the modifiers in
  that thread's key state (`SetKeyboardState`), posts the keys, waits until
  the target has asked for that many messages, and puts the state back and
  detaches whatever happens. Windows brings that key state up to date only
  when the target handles a key, so a Ctrl the user pressed before in their
  own window undid the hold and the letter was typed (one shortcut in five
  while they used Ctrl now and then). The helper therefore sends the
  modifiers alone first (an empty message changes nothing) and the key only
  once the hold has lasted and no other modifier (Shift, Alt, the Windows
  key) is down. If the user holds one for more than
  300 ms, nothing is sent and the answer is `user_input_active`; if they come
  to the app meanwhile, the step needs the front. A modifier they press in the
  few milliseconds until the app has taken the key ends as an error that says
  the letter may have been typed or another shortcut run. It does not do this when the target shares its
  input with the front window (the person's own keys would be held too), or
  does not answer within 300 ms; those go the real way. A target that does not
  answer for 2 s, or that the person brings to the front meanwhile, ends as an
  error that says the letter may have been typed. An app that answers from
  inside another wait cannot be told apart, so every result says to check.
  A helper killed during the hold (0.1 to 2 s) cannot put the state back;
  whether that app then sees Ctrl held until its next real key was not
  measured.
- **`tryBackground`.** Nobody can tell from outside whether an unmeasured
  window reads the message or the real mouse. One that calls `GetCursorPos`
  acts at the user's pointer: a measured test app did that on a double
  click. So the agent has to ask for it, for one action, and the result is
  `unverified` with a note to check a screenshot, unless the field it typed
  into reads the text back. Without the field such a
  window gets real input, or `front_not_allowed` naming the field. Windows'
  own controls (also WinForms' ones), menus and WPF, known not to take posted
  clicks, are not tried.
  A handler in an MFC, Qt or WinForms program can read the real pointer as
  well, so the result of a click there says what to check.
- **Per action.** Checked first, before any window state is read: what the
  action asks for.
  - `click`: a single left click with no modifiers, after the UIA ladder
    (DoDefaultAction on a covered target under `foreground: 'refuse'`, then
    Invoke, Toggle, SelectionItem, ExpandCollapse) found no pattern. Under
    `refuse`, a ladder pattern other than DoDefaultAction on a target that
    is not in front answers `needs_foreground` instead (see below).
    A right click and a double or triple left click (with or without an
    index; an index goes straight to them, no ladder) are posted only to a
    Chromium or Electron window (`Chrome_RenderWidgetHostHWND`,
    `Chrome_WidgetWin_*`; Core `Background.ClickNeedsChromium`) or, where
    allowed, a toolkit window (above), as Windows
    sends a real one: `WM_RBUTTONDOWN` and `WM_RBUTTONUP`; for a double click
    a down, an up, `WM_LBUTTONDBLCLK` and an up; a triple click adds a
    third down and up. Any other window goes the real way: common controls
    build a double click from the user's real cursor and clock and open a
    context menu at the real cursor. A page that shows the browser's own
    context menu shows it over whatever covers the window; the side-effect
    check below reports a menu that took the front. The middle button, a
    right double click and modifiers go the real way: posted messages carry
    no keyboard state, and the rest was not measured.
  - `type` with an index: the field's focus is read, the field is clicked
    (posted), and before any key is posted it must report keyboard focus
    (it is the system's focused element, or its UIA `HasKeyboardFocus` is
    true, within 300 ms) and its fresh frame must still contain the clicked
    point. A field that already had focus before the click is read only
    after a 60 ms settle, so its old focus is not taken for the click's.
    The keys go to the window under that click. Always clicked, because
    Chromium and Electron drop posted keys that no posted click preceded,
    and ignore them again after any real activation; for other apps it
    moves focus inside the target without UIA `SetFocus`, which can raise
    the window. The caret lands where the click puts it, the middle of the
    field. If the field does not report focus, or moved away from the
    point, nothing is typed and the action fails (`action_not_supported`,
    `delivered_unverified`: the click went in), never falling back to real
    input.
  - `type` without an index, `pressKey`, and `hotkey` with no modifiers: the
    keys go to the target thread's focused window (`GetGUIThreadInfo`), only
    when it lies inside the target window, is one of the classes above and
    not a Chromium window (no field to click), is itself a UIA Edit or
    Document, and the element with keyboard focus inside it (the window's
    own element or a windowless descendant) is found and is not a password
    field. The focused window is read again right before the keys are
    posted; if it changed, nothing is posted and the keys go the real way.
    A thread that is not in front may have no focused window; then too the
    keys go the real way.
  - `type` whose text holds a Tab or any other control character goes the
    real way, which re-checks focus before every chunk: a Tab can move
    focus (to the next field of a page, or through a dialog) so the rest
    would land where no check was made. Only one trailing newline is
    posted: a trailing `\n` (backslash, n) types Enter in the same action.
  - `hotkey` with Ctrl or Shift: in the background to a toolkit window where that
    is allowed (above), otherwise the real way. With Alt or the Windows key: always the real way.
  - `scroll` up or down: one `WM_MOUSEWHEEL` per notch (`WHEEL_DELTA`,
    the point in screen coordinates, no key or button state), posted to the
    window a click at the point would hit, with the same receiver checks as
    a posted click. Only the classes it was measured to scroll get it, and
    only multiline (`ES_MULTILINE`): `Edit`, `RichEdit20W` and
    `RICHEDIT50W`. A single-line `Edit` hands the wheel to its parent (a
    combo box would change its selection). A Chromium or Electron window,
    and any other class, goes the real way. So does `RichEditD2DPT`
    (Notepad's own RichEdit, not a system class), which was not measured
    with the wheel, and a WinForms `RichTextBox`, which registers its own
    class (`WindowsForms10.RichEdit20W.*`), as it does for posted clicks
    and keys. The control's first visible line and
    line count (`EM_GETFIRSTVISIBLELINE`, `EM_GETLINECOUNT`) are read
    before posting; a control that does not answer in time goes the real
    way. Verified when, within 300 ms, the first visible line moved the way
    the wheel turned and the line count stayed (a log that grows can scroll
    by itself); a control already at that end is `unverified`. `scroll`
    left or right is always the real way (`WM_MOUSEHWHEEL` was not
    measured).

    Posted `WM_MOUSEWHEEL` (3 notches down) to the window a posted click
    would hit, with the target covered by another window, 6 calls each:

    | Target window class | Scrolled | Foreground taken | Raised | Cursor moved |
    | --- | --- | --- | --- | --- |
    | `Edit` (raw Win32, multiline) | 6/6 | 0 | 0 | 0 |
    | WinForms `RichTextBox` (a `RichEdit20W` superclass) | 6/6 | 0 | 0 | 0 |
    | Electron 42, scrollable `div` | 0/6 | 0 | 0 | 0 |
    | Chrome 157, scrollable `div` | 0/6 | 0 | 0 | 0 |

    Chromium ignores it while covered (the same post with the target in
    front scrolls, 4/4), so Chromium and Electron keep real input. Neither
    page had a child window at the point, so the post went to the top-level
    `Chrome_WidgetWin_1`.

    The helper's own `scroll` on a covered window (3 notches, by element
    index):

    | Target | `foreground` | Result | First visible line | Front window, cursor |
    | --- | --- | --- | --- | --- |
    | `Edit`, down then up | `allow` | `background`, `verified` (5/5) | 0 → 9 → 18 → 27 → 18 → 9 | unchanged |
    | `Edit`, down | `refuse` | `background`, `verified` (3/3) | 0 → 9 → 18 → 27 | unchanged |
    | `Edit` at the top, up | `allow` | `background`, `unverified` (2/2) | 0 → 0 | unchanged |
    | `RICHEDIT50W`, down then up | `allow`, `refuse` | `background`, `verified` (5/5) | 0 → 27 → 9 | unchanged |
    | `RichEdit20W`, down then up | `allow`, `refuse` | `background`, `verified` (5/5) | 0 → 27 → 9 | unchanged |
    | single-line `Edit`, down | `refuse` | `needs_foreground`, nothing sent | 0 → 0 | unchanged |
    | `RichEditD2DPT` (Notepad) | | not measured: real input | | |
    | `Edit`, right | `refuse` | `needs_foreground`, nothing sent | 0 → 0 | unchanged |
    | WinForms `RichTextBox`, list box, Electron | `refuse` | `needs_foreground`, nothing sent | unchanged | unchanged |
    | WinForms `RichTextBox`, Electron | `allow` | `foreground` (real input, as before) | `RichTextBox` 0 → 27; Electron not read | target came to the front; cursor back |
  - `setValue` and the UIA click ladder are not input, but their pattern
    calls (Invoke, Toggle, SelectionItem, ExpandCollapse, Value) bring a
    covered target window to the front (the table below). DoDefaultAction,
    ScrollIntoView and property reads do not. Their results say
    `background` unless the target window came to the front during the
    call (the foreground is read before the call's checks).
- **Refused before posting** (`not_delivered`, then real input), besides
  the above: the target window is minimized, hidden or cloaked, on another
  virtual desktop (`IVirtualDesktopManager`; if that call fails it is no
  reason to refuse), or elevated; nothing of the target's process at the
  point; a hit test went unanswered; a window on the way has more than 512
  children; the window at the point does not use the monitor's DPI; the
  point is on a frame or scroll bar;
  a menu, an owned window (a dropdown, a dialog) or a tool window of the
  target process lies over the point, whatever covers it on screen (it
  takes a real click); the window at the point is not one of the classes
  above; the field under the click is (or may be) a password field. A
  `PostMessage` that fails on the first message also counts as nothing
  posted.
- **No delivery acknowledgement.** `PostMessage` succeeding is not proof the
  app acted on it. A posted action is `unverified` (`delivered_unverified`)
  unless a re-read confirms it: for `type`, the field's UIA value is the
  value before with exactly the typed text inserted (the same rule as real
  input, but read from the target field, not the system focus); for
  `scroll`, the control's first visible line moved the way the wheel
  turned and its line count stayed. Clicks and keys are `unverified`.
- **Our side effects.** The cursor position and the foreground window are
  read before posting and again at least 60 ms after it. If the cursor now
  sits on the target point and did not before, or the foreground window
  changed to a window of the target's process (the target, a dialog or popup
  it opened, another of its windows), the result is `unverified` with
  `delivery: "foreground"` and a note, and the input is never sent a second
  way. The user moving the mouse or switching to another app meanwhile is
  not counted, and neither is any change when the user's own input arrived
  in between (`GetLastInputInfo` moved, which posted messages never do):
  then the result keeps `background` and a confirmed read-back stays
  `verified`.
- **Errors.** Once anything was posted, a later failure ends the action with
  an error and no fallback. If a button-up or key-up is refused after its
  down went in, the up is posted once more (and for a button
  `WM_CANCELMODE`, which ends a capture or drag the app started). Every
  control error carries a `disposition`: `not_delivered` when no input
  event, posted message or UIA pattern call went out during the request,
  `delivered_unverified` otherwise (the same rule as the macOS helper).
- **Capabilities.** `hello.capabilities.input` is
  `{ backgroundPointer: true, focusWithoutRaise: false, keyAuth: true,
  deferForeground: true }`: posted clicks leave the cursor alone; nothing
  gives a window focus without the app taking it itself; posted keys reach
  Chromium-based apps after a posted click on the field; and the helper
  honours `foreground: 'refuse'`.
- **`foreground: 'refuse'`** (main's input lanes,
  `docs/computer-use-design.md`). Every input method takes an optional
  `foreground: 'allow' | 'refuse'` (default `allow`, the behaviour above).
  With `refuse`, wherever the action would go the real way after a
  refusal that posted nothing, it answers `needs_foreground`
  (`not_delivered`) instead, and main re-sends it with `allow` under its
  foreground lease. The decision is Core `Background.Next`: only a refusal
  with nothing posted and the sent counter unchanged since the action
  began becomes `needs_foreground`; a stop after posting started (no focus
  after the click, the field moved, the keys refused) keeps its own answer.
  A `scroll` left or right and a `hotkey` with modifiers answer
  `needs_foreground` at once; a `scroll` up or down over a window that does
  not take the posted wheel answers it after the receiver checks.
  The pattern calls of `setValue` and the UIA click ladder take the front
  from a covered target's owner, so they are foreground input (Core
  `Background.PatternCallAllowed`). Under `refuse` one is made only when
  the target window is the foreground window, read right before the call
  and after the element checks (gone, stale, elevated), where it cannot
  take the front from anyone. Otherwise the action answers
  `needs_foreground` before the call (`not_delivered`), and main re-sends
  it under its foreground lease with `allow`, where the ladder and
  `setValue` run as before. The click is not posted instead, with one
  exception below: a posted click lands on whatever is at the element's
  point, and the pattern call presses exactly that element. An index click
  on an element with no ladder pattern is posted as before.
  The exception is a Chromium or Electron window, and a toolkit or
  unmeasured one where posted input is allowed there (Core
  `Background.PostInsteadOfPattern`): under `refuse`, with the target not
  in front and nothing sent yet, an index click that would answer
  `needs_foreground` is posted at the element's point when the page's own
  hit test puts that element there (`Uia.PageHitReaches`, below; in a program
  the test starts at the window's own element, as it has no page). The
  same goes for a fully covered window whose page Chromium has detached
  (the next section). The posted path then makes its usual receiver
  checks; the result says `delivery: background` with a note.
  The one exception is LegacyIAccessible `DoDefaultAction` (Core
  `Background.DefaultActionFirst`). Under `refuse` with the target not in
  front, the click ladder tries it first, before the gate above, on an
  element whose default action is a press: a button, hyperlink, menu
  item, check box or radio button with a non-empty `DefaultAction`
  (`Background.DefaultActionIsPress`; a list, tree or data item's default
  action can be the double click, which opens things). The other target
  checks (gone, stale, elevated, a secret field) run first. An error that
  certainly did nothing falls through to `needs_foreground`; Chromium and
  Electron answer `UIA_E_ELEMENTNOTENABLED` on a covered window in some
  sessions. A returned success never goes on another way, since the press
  may have happened: the result is `delivery: background`, `unverified`
  unless a check box's toggle state or a radio button's selection is read
  back changed.
  Under `allow` a pattern call can still bring a covered target to the
  front. A result then says `foreground`, and an error says so in its
  message, as does a click that went on another way after such a call
  certainly did not run.
  The sent counter's baseline for a request is taken after the release of
  keys a dead helper left down, so those up events never decide an
  action's `not_delivered` or `needs_foreground`. The helper's stderr says
  `needs foreground (…)` for such a refusal under `refuse`, and
  `real input, not background (…)` under `allow`.
- **What takes the front** (measured on Windows 11, November 2026,
  WinForms on .NET Framework 4.8, Electron 42, Chrome 157, Calculator and
  Settings, the target covered by another process's foreground window,
  sampled every millisecond; calls that took effect / took the foreground
  / raised the window, of the calls made; blank: not run or not exposed):

  | call | WinForms | Electron | Chrome | Calculator | Settings |
  | --- | --- | --- | --- | --- | --- |
  | Invoke | 12/12/0 of 12 | 18/18/18 of 18 | 18/18/18 of 18 | 10/10/10 of 10 | |
  | Toggle | 12/12/0 of 12 | 18/18/18 of 18 | 18/18/18 of 18 | | |
  | SelectionItem | 12/12/12 of 12 | 18/18/18 of 18 | 18/18/18 of 18 | | |
  | ExpandCollapse | 12/12/4 of 12 (tree) | 31/36/36 of 36 | 30/36/36 of 36 | | 9/9/9 of 9 |
  | ScrollPattern | 21/21/21 of 21 | 18/18/18 of 18 | 18/18/18 of 18 | | 9/9/9 of 9 |
  | UIA `SetFocus` | 7/7/4 of 8 | 12/12/12 of 12 | 11/11/11 of 12 | | |
  | ScrollIntoView | | 7/0/0 of 18 | 7/0/0 of 18 | | 6/0/0 of 9 |
  | DoDefaultAction | 12/0/0 of 12 | 6/0/0 of 18 | 9/0/0 of 18 | 8/0/0 of 8 | |

  - Each call that took the front injected a key pair (the reserved
    virtual key `0xB9`, down and up) at the call, which passes the
    foreground lock even with `SPI_GETFOREGROUNDLOCKTIMEOUT` at its
    maximum. Whether the caller was started by the foreground process
    made no difference.
  - WinForms Invoke, Toggle, `SetFocus` on a button and Expand on a tree
    item activate the target **without raising it**: the covering window
    stays on screen while keyboard focus moves to the hidden target, so
    the user's next keys go there.
  - ScrollIntoView and DoDefaultAction never took the front. On Chromium
    and Electron both act on a covered window in some sessions only, all
    or nothing per session (the misses: `UIA_E_ELEMENTNOTENABLED` from
    DoDefaultAction, no scroll from ScrollIntoView); with the target in
    front they always did. A WinForms ListBox item has no ScrollItem and a
    WinForms ComboBox no ExpandCollapse.
  - `IUIAutomation2::AutoSetFocus` off does not change this (Windows Server
    2025 runner, December 2026, six calls each): only WinForms Invoke stayed
    in the background, which DoDefaultAction already does. Toggle,
    SelectionItem and SetValue took the front in WinForms, WPF, Electron and
    Chrome as before, and so did Invoke in the last three.
  - Not run: Notepad (a RichEdit in a WinForms window stands in for it in
    the ScrollPattern row), Explorer, and Toggle on Calculator and
    Settings (a system setting or always-on-top).
- Measured on Windows 11 with Chrome 155, Electron 42 and Notepad
  (`RichEditD2DPT`): posted clicks move the caret or land as
  `pointerType: mouse`, posted keys insert text, and the cursor, foreground
  window and focus stay untouched.

## Without the front

What an agent can still do while Settings › Computer use › Bring windows to
the front keeps it in the background (`foreground: 'refuse'`, above; an
action that needs more answers `front_not_allowed`):

| Target | Works | Does not |
| --- | --- | --- |
| Any app | listing, reading the tree, screenshots | |
| Chrome, Edge, Electron | click, right click, double and triple click, `type` with an element index | scroll, `type` without an index, `pressKey`, `setValue` on a covered window |
| Plain edit fields (`Edit`, `RichEdit20W`, `RICHEDIT50W`) | click, `type`, `pressKey`, scroll up and down in a multiline one | right and double click, `setValue` on a covered window |
| Notepad | click, `type`, `pressKey` | scroll, right and double click, `setValue` on a covered window |
| MFC, Qt | left clicks, single to triple, `type`, `pressKey`, scroll up and down, shortcuts of Ctrl and Shift; keys without an index after a click in the window (Qt: at any time); a right click with `tryBackground` | `setValue` on a covered window; toolbars and ribbons of MFC |
| A dialog, and a program that is one | left clicks, scroll up and down; a right click with `tryBackground` | keys to the dialog itself (its fields take them) |
| WinForms | `type`, `pressKey`, shortcuts of Ctrl and Shift, scroll up and down; left clicks where nothing covers the point (a right click there with `tryBackground`); a button, link, check box or radio button by its default press | other clicks on a covered window, `setValue` on one |
| Other apps (WPF, WinUI, Java, common controls) | a button, link, menu item, check box or radio button that offers a default press; with `tryBackground`, all but WPF and common controls may work | everything else |
| All of them | | shortcuts with Alt or the Windows key (elsewhere than above, any modifier), clicks with a modifier, the middle button, sideways scroll, text with a Tab, a window that is minimized, hidden or on another virtual desktop |

A target that is itself the front window also takes `setValue` and the whole
click ladder.

### Office

Office windows were not measured. For these programs there is a better way than
clicks, and `getAppState` names it in `hint` (`src/mcp/computer/officeHint.ts`).
It is a hint, never a block, and comes only after the user let the agent see
the app. It is left out while another agent works in the window.

| Program | Way without its window |
| --- | --- |
| Classic Outlook (`OUTLOOK.EXE`) | object model, `New-Object -ComObject Outlook.Application` |
| Excel, Word, PowerPoint | object model of the open program, `Marshal.GetActiveObject` |
| New Outlook (`olk.exe`) | none; its website in the wmux browser |

- `New-Object` starts a second, hidden Excel or Word without the user's files.
  `GetActiveObject` attaches to the open one (the one started first, if there
  are several, so the agent checks for the document it saw,
  by its full path, and asks the user when the title does not tell which). It is part of .NET Framework only, so it needs
  `powershell.exe`; PowerShell 7 (`pwsh`) does not have it.
- Outlook's programmatic access setting, or a company policy, can ask the user
  or refuse. The hint says to stop then: the same work through the window
  would go around that answer. A program that runs as administrator cannot be reached from a
  wmux that does not.

## Input

- Real input is `SendInput` only. Each batch is one `SendInput` call:
  modifiers down, key down and up, modifiers up; or move, button down and
  up. So nothing stays held between calls. If Windows inserts fewer events
  than asked, the helper sends up events for what it tracked at once.
- Before every batch, and again before every typed chunk, repeated key and
  scroll notch, the helper requires the following. The slow checks
  (password field, focused element) run first; the fast Win32 ones (input
  desktop, foreground window and pid, and the focused window handle, which
  must still be the one recorded at the check) run again under the input
  lock immediately before each `SendInput`, so an Alt+Tab or a focus move
  during the slow check sends nothing. That last check is per window
  handle: focus moving between windowless controls inside one window is not
  caught there:
  - the input desktop to be the normal one (`OpenInputDesktop` succeeds and is
    named `Default`). A locked screen, the UAC secure desktop or
    Ctrl+Alt+Delete is refused with `window_not_focused`, never reported as
    sent;
  - keyboard: the foreground window is `target.windowId`, owned by
    `target.pid`, and its thread's focus is inside it (a failed
    `GetGUIThreadInfo` refuses). Pointer: the window under the point, owned by
    `target.pid` at that moment, is the target, a menu (`#32768`), or a
    window owned by the target;
  - the target not to run at a higher integrity level than the helper. If its
    integrity cannot be read, it counts as higher. UIPI drops such input
    silently, so this is `target_elevated`;
  - keyboard actions (`type`, `pressKey`, `hotkey`, `setValue`): the focused
    element is known not to be a password field. A password field
    (`IsPassword` or a secret-like name) and a focus that cannot be read
    (no element, a UIA timeout) are both `app_blocked`.
- Semantic actions (UIA Invoke, Toggle, SelectionItem, ExpandCollapse,
  Value) check the input desktop, elevation and that the element's process
  and top-level window are the target's before every call. They are not
  input, but each of them brought a covered target window to the front, so
  under `refuse` they are made only for a target in front (see
  `foreground: 'refuse'` above). Once a pattern call was made, an ambiguous error (a timeout behind a
  modal dialog, say) ends the action saying it may have taken effect; the
  helper falls back to another pattern or a synthetic click only when the
  pattern is absent or certainly did not run.
- A row of a list box or a list view (`ListBox`, `ComboLBox`,
  `SysListView32`, also WinForms' ones) gets no accessibility call for a
  click by index (Core `Background.InvokeIsDoubleClick`): Invoke is a double
  click there. Measured on a Windows Server 2025 runner, December 2026, by
  what the program was told: MFC list box "chosen, double click"; MFC list
  view "chosen, click, double click, activate"; WinForms list box "click,
  chosen, double click"; WinForms list view "chosen, activate".
  SelectionItem changes a list box without telling its program. So the click
  is real input on what shows of the row inside its list and on the screen,
  and only if the list itself is at that point. In a details view without full-row select
  it goes to the start of the row, as only the icon and label there take it.
  How far in follows the scaling of the screen (Core `Background.RowStart`);
  at 175 % a point by the DPI of the program itself ticked the check box.
  Without the front (`neverFront`) a single click is refused and the answer
  says what works; `clickCount: 2` goes through Invoke while the list's
  window is in front.
- A file or folder in Explorer, and in the open and save dialogs
  (`DirectUIHWND`), skips Invoke too, which opens it, and is chosen through
  SelectionItem (Core `Background.InvokeOpensItem`).
- Foreground: the helper never uses `AttachThreadInput` or Alt-key tricks to
  take the foreground. A covered pointer target gets one UIA focus request;
  if the window still is not in front, the answer is `window_not_focused`.
  A hidden target window (no `WS_VISIBLE`) or a cloaked one (another
  virtual desktop) gets no real input at all: it could take a click or keys
  only by being shown, given the foreground or switched to, so the answer
  is `window_not_focused` before anything is done to it.
  A point on no screen (the window reaches over its edge) is refused with
  `action_not_supported`: Windows would pull the pointer to the edge, onto
  something else.
- The user's cursor: a real `scroll` notch moves the cursor to the point (a real
  wheel event goes to the window under the cursor), turns the wheel and
  moves the cursor back to where it was before the scroll (read under the
  input lock before the first notch), each notch one `SendInput` call, so
  the notch lands at the point and the cursor ends where it was. If Windows
  takes only part of a notch's batch, the error says the cursor may have
  been left at the point. An app that reads the cursor position itself while it
  handles the wheel, instead of the message's point, would see the user's
  position. A `click` leaves the cursor at the click, as a user's would;
  when the front goes back to the user's window, the cursor goes back too.
- `type`: Unicode key events (`KEYEVENTF_UNICODE`) in chunks of at most 16
  UTF-16 units, never splitting a surrogate pair or a grapheme; newline and
  tab are Enter and Tab presses. **The clipboard is never used**, whatever
  the length (`TYPE_PASTE_THRESHOLD` does not apply to either helper).
  With an index, the field is focused with UIA `SetFocus`. That is a
  keyboard (Tab-like) focus, on which a field may select its whole text (a
  WinForms `TextBox` does on its first focus), and the keys would replace
  it. So the field's selection is read before the focus and, if focusing
  changed it, selected again and read back, and the field must still have
  keyboard focus. It is read through UIA `TextPattern` (one range; a caret
  is an empty one), or, for a Win32 edit control without it
  (`RealGetWindowClass` "Edit", such as a .NET Framework WinForms
  `TextBox`, which exposes no `TextPattern`), with `EM_GETSEL` and put back
  with `EM_SETSEL` (no pointers, so they work across processes). The text
  then goes where the field's own caret was. Nothing is typed
  (`action_not_supported`) when the selection cannot be put back, when an
  edit control's selection cannot be read before the focus (a message
  unanswered within 1 s, or text longer than 65,534 characters, whose
  selection EM_GETSEL's packed answer cannot hold unambiguously; Core
  `EditSelection.Unpack`), or when a `TextPattern`
  selection could not be read before and is not a caret after the focus.
  An edit control no longer in the target window answers `element_stale`.
  Any other field is focused as before. Not covered: a field that selects
  its text from a posted message after the focus (the read-back is a sent
  message, handled first); WinForms selects all synchronously.
  `verified` means the focused value after equals the value before with
  exactly the typed text inserted at one position; text that was already
  there never verifies a failed insert.
- Secret fields are refused on the target element itself as well as on the
  focused one: `setValue` and `type` with an index answer `app_blocked` for an
  `IsPassword` field, a Win32 `ES_PASSWORD` edit, a secret-like name,
  AutomationId or class, or an element whose properties cannot be read,
  focused or not.
- Held input: every key and button is recorded before its batch and cleared
  after its up event, in memory and in
  `%LOCALAPPDATA%\wmux\computer-use\held\<pid>.json`:
  - the directory is found through `SHGetKnownFolderPath`, not the
    environment, gets a protected owner-only DACL, and is refused when it is
    a reparse point or owned by someone else;
  - files are small, owned by the user, carry the pid and the process start
    time (pid reuse), and are sanitized: only vocabulary keys, the four
    modifiers and buttons 0–2 at finite coordinates ever become up events,
    and a button goes up where it went down.
- A partial batch (Windows inserted fewer events than asked) releases
  exactly what its prefix left down, Unicode units included: the main key
  first, then the modifiers in reverse, the Win key behind an unassigned key
  tap. The records stay in memory and on disk until those ups are confirmed;
  otherwise the action fails, and main sends `releaseInput` to a fresh
  helper.
- At start-up, and before every control request until it succeeds, the
  helper releases what a dead helper recorded. Until then control requests
  fail with `internal`.
- `releaseInput { keys?, modifiers?, buttons? }` releases what this helper
  tracked, what a dead helper recorded, and what main lists. With no fields
  it releases only the modifiers and mouse buttons that are actually down,
  never plain keys (a stray right-button up opens a context menu on
  Windows). A held Windows key is released behind an unassigned key press, so the
  Start menu does not open.
- Shutdown (stdin EOF, 6 minutes idle, a console control event) goes through
  one gate: posting stops first, then held input is released once, then the
  helper exits. **Node's `child.kill()` on Windows is `TerminateProcess`,
  which runs no handler at all.** For a killed helper the held-state file and
  main's `releaseInput` to a fresh helper (`HelperProcess.ts`) are the
  release path; because every batch is a single `SendInput` call, a kill
  practically never leaves anything down.

## Giving the front back

Real input, a UIA pattern call and UIA `SetFocus` all bring the target
window to the front (Background input, What takes the front). The window
the user had in front gets it back once the action is done (Core
`ForegroundReturn`, Helper `GiveBack`, around every input method in
`Server`).

- **Before the action** (`GiveBack.Begin`): the foreground window, its
  owner, the cursor, the target process's visible top-level windows, and
  GetLastInputInfo's tick. Under `foreground: 'allow'`, if the user's own
  input is younger than a second, the action waits in 50 ms slices for a
  second of quiet, at most a second in all, then goes on or answers
  `user_input_active` (`not_delivered`; nothing was sent, and keys are
  never queued). Under `refuse` nothing takes the front, so it does not
  wait.
- **The user's input, told from ours.** SendInput moves GetLastInputInfo,
  and so does a UIA pattern or `SetFocus` call, which injects a `0xB9` key
  pair. Each of those notes its own tick (`GiveBack.NoteOwnInput`, with
  GetLastInputInfo read before the SendInput): a tick up to 20 ms after our
  SendInput, or during a UIA call and 20 ms after it returns
  (`GiveBack.CallDone`), is ours; anything later is the user's. SendInput's
  events are stamped while it runs, so 20 ms covers one tick of the clock
  and no more: key presses a few tens of milliseconds apart do not hide the
  user's typing between them. Input from before the action began (the tick
  `Begin` read) is never this action's. A newer tick seen before our next
  input is remembered, since GetLastInputInfo keeps only the latest. Real
  input within those 20 ms, or during a UIA call, reads as ours, which errs
  toward giving the front back. A batch stamped later than that reads as
  the user's, which errs toward leaving the target in front.
- **After the action**, whether it succeeded or failed: nothing happens
  unless the foreground window is now the target window or one it owns,
  or no window at all, and was not before. The foreground window is
  compared, not the Z order: WinForms activates a covered window without
  raising it. A UIA call can also deactivate the user's window without
  the target activating (seen on a WinForms target, about one action in
  twenty in some runs, with and without this change); the user's window
  then gets the front back as well, even under `keepFront`, unless the
  user's own input arrived (they may be switching windows themselves).
  The note then says no window was given the front, never that the target
  is in front. The target is left in front, and the
  note or message says why, when:
  - the action passed `keepFront: true` (and the target is in front);
  - the user's own input arrived;
  - a key or button the helper pressed is still down;
  - the target thread is in menu or popup-menu mode (`GUI_INMENUMODE`,
    `GUI_POPUPMENUMODE`, from `GetGUIThreadInfo`);
  - the target process has a visible top-level window it did not have
    before (a dropdown, a dialog, a popup menu); tooltips, hover cards and
    click-through windows (`WS_EX_NOACTIVATE`, `WS_EX_TRANSPARENT`,
    `tooltips_class32`) do not count;
  - the previous window is gone, minimized, or runs above the helper's
    integrity level (or its process cannot be read).
- **Giving it back:** when the action sent input of its own,
  `SendMessageTimeout(WM_NULL)` to the target first, at most 200 ms, so it
  has handled our input (a click or a UIA call can activate it a moment
  after the call returns). A program answers it between two events of its
  queue, so after a click or a wheel turn it is sent once per event and twice
  more (`ForegroundReturn.RoundTrips`), at most 1 s in all. After one answer
  the program may still have the button's release before it, with the front
  and the pointer gone by then, and WinForms raises no Click. A program that
  answers while it still handles the press has the mouse captured, so it gets
  up to 400 ms until it lets go. When the user starts to type or move the
  mouse meanwhile, the front goes back at once. Then the checks above, then
  `SetForegroundWindow` to the previous window, only if its handle still
  names the same window (the pid and class `Begin` saw), and the
  foreground is read back before the note says it went back. The cursor
  goes back only if it is still where our last pointer batch left it. The
  reply goes out
  then, with a note that the front went back: anything in the target that
  closes on focus loss (a menu, a command palette, a flyout) may have
  closed, and `keepFront: true` keeps it open. Windows refuses the change
  when the helper sent no input of its own (posted input) and the target
  came forward by itself (a posted click on a covered Chrome window). The
  helper then sends the no-op key pair UIA sends before it moves the
  foreground (`VK 0xB9`, which no app or layout maps to anything), once
  per action and only if no user input arrived since the action began, and
  tries once more. The pair is the helper's own input. If that is refused
  too, the note says the target is still in front.
- **Keys after a click.** Under `allow`, `pressKey`, `hotkey` and `type`
  without an index bring a target that is not in front forward themselves
  (`Focus.BringForwardForKeys`: `SetForegroundWindow`, so activation gives
  keyboard focus back to the control that had it; UIA `SetFocus` on the
  window only if Windows refused, since in Chromium it moves focus to the
  document), wait until keyboard focus reads the same twice (window and
  element), send the keys, and the front goes back as after a click. A
  Chromium window (Chrome, Edge, Electron, VS Code) handles keys in its
  renderer process after the browser window has answered `WM_NULL`, and
  drops any that arrive after it lost the front. No Win32 signal says the
  renderer is done, so after `pressKey` or `hotkey` into a Chromium window
  the front stays 150 ms (`ChromiumKeySettleMs`) before it goes back.
  Measured with a click on a page button and then one key, 10 tries per
  app on Chrome and Electron: with no wait, Space landed 0 of 10 and Enter
  5 to 6 of 10; with 75 ms or 150 ms, 10 of 10 for both keys. 150 ms
  leaves a margin; it adds about that much to the reply. `type` needs no
  wait: it waits until the field shows the text. So click a field, then press a key, works without `keepFront`.
  The keys go out only once the target is in front with keyboard focus
  inside it, checked again right before SendInput; if Windows refuses the
  change, the action answers `window_not_focused` and nothing is sent.
  Under `refuse` they still need the target in front already.
- **A covered Chromium window.** Chromium (Chrome, Edge, Electron, VS
  Code) detaches a window's page from that window in accessibility while
  the window is fully covered (its native occlusion tracking): the page's
  elements still read, with their frames on screen, but their parents
  reach a hidden `Chrome_WidgetWin_0` window of the same process (measured
  on Chrome and Edge), so the element checks answer `element_stale`.
  An index click there is posted at the element's point instead, under
  `refuse` with nothing sent yet, when the element is still the target
  process's, its frame is on the target window, its parents reach no shown
  window, and the page's hit test puts the element at the point. That hit
  test (`Uia.PageHitReaches`, Core `Background.HitPathReaches`) walks the
  raw view down from the outermost document, after Chromium's approximate
  hit test: at each level the one child whose frame holds the point. Tree
  order is not paint order (z-index can lift an earlier sibling above a
  later one), so two siblings that both hold the point stop it. It answers
  only when it reaches the element or something inside it; two siblings
  at the point, a branch without the element, the pixel the click would
  use (rounded, as the posted click rounds it) outside the element, a
  failed read or the read budget (4000 child and frame reads in all)
  counts as no, and the click answers `element_stale` as before, with the message
  that says why and to ask the user to bring the window up. Other presses
  (`setValue`, a click with modifiers, a right or double click) still
  answer `element_stale` there. Keys still work: they bring the window
  forward themselves. Measured on hosted CI (below), a posted click on a
  fully covered Chrome or Edge window lands without the window coming
  forward; an earlier dogfood session saw Chrome come forward by itself
  after one, and the give-back then takes the no-op key pair above.
- **One re-check**, 300 ms later on a timer, after a give-back or after
  an action that sent input without moving the front: if the target took
  the front by itself (Chrome activates after a click, or an activation
  came late) and the checks still pass, `SetForegroundWindow` once more,
  silently. A new request, the stop
  key (`releaseInput`) or shutdown cancels it. It never loops.
- **A watch after posted input.** Posted input is not the helper's own
  input, and the target handles it on its own thread with no round trip to
  wait for, so a window can activate itself after the reply to a posted
  click (measured at about 105 ms after it). When an action only posted
  input and the front had not moved by the reply, the helper reads the
  foreground every 20 ms for 500 ms after the reply
  (`ForegroundReturn.PostedWatchMs`), off the reply path. If the target
  takes the front in that time and the checks above pass, the front goes
  back once (with the no-op key pair and one more try if Windows refuses),
  then the one re-check. The user's input counts only after the
  GetLastInputInfo reading taken at the last read that still saw their
  window (or a window it owns) in front, for the give-back and for that
  re-check: typing in their own window before the target took the front
  does not keep the target there. The watch ends early when any other
  window takes the front or a reason keeps the target in front, and the
  re-check's cancels (a new request, `releaseInput`, shutdown) end it too;
  a watch that was cancelled sends nothing and starts no re-check. An action
  that sent real input is not watched; it has the round trip and the
  re-check. An activation later than the watch keeps the front.
- **When the user never lends the front** (`neverFront`) none of the above
  applies. They never agreed to it moving, so `FrontKeeper` (rules in Core
  `FrontGuard`) keeps them in the window they are in. It looks every 20 ms,
  from the first action until 3 s after the last (`FrontGuard.WatchMs`), one
  watch for all actions.
  - Any window of a program an agent works in is sent back: the target, a
    dialog, a window it does not own, an open menu (which may close). At most
    five times per action.
  - Unless the person went there. Their typing does not say so, since they
    type all the time while the agent works; only a press that can switch
    windows does, up to 300 ms before (`FrontGuard.SwitchMs`): the left Alt,
    the Windows key, or a mouse button outside their own program. So does the
    taskbar, Start or a window switcher in front. The right Alt does not
    count, as it types characters on many layouts.
  - Where the person goes is their window from then on, also when it is the
    agent's. So is a third program that stays in front for half a second with
    no press (`FrontGuard.StaysMs`): one they started can take a while to open.
  - When both are in one program (two windows of a browser), a window that
    opens meanwhile counts as the agent's, unless the person pressed Ctrl or
    clicked within the second before (Ctrl+N, a menu).
  - Limits: a program that takes the front later than 3 s keeps it, and so
    does another program that the agent's program started. A click in the
    person's own program that opens something in the agent's (a link while the
    agent works in the browser) does not count as going there: the link opens,
    but the browser goes behind. The taskbar or Alt+Tab gets it, and the guard
    leaves it in front then. What the person types in the moment before the
    front is back goes to the other program.
- **When the user lends it only while away** (`awayMs`), the helper keeps the
  time of the last input that was not its own (`OwnInputLedger.PersonIdle`),
  read before each of its own, as `GetLastInputInfo` holds only the latest.
  - With the person there, `allow` answers `front_not_allowed` before anything
    is sent, and `refuse` works as with `neverFront`.
  - While they are away, `GiveBack.RequireAway` asks again before every batch
    of real input, every accessibility call and every change of the front.
    Batches follow each other within one tick of the clock, which hides the
    person's input in between, so it also looks for a key or button that is
    down and that the action did not press, and for a cursor that keeps
    moving elsewhere (`Input.PersonActs`). A key both
    press shows once the action has ended.
  - `AwayFront` remembers the window that was in front at the first action
    after they left. At their first input it gives that window the front, if a
    program an agent worked in has it: within 50 ms between two actions, or as
    soon as the running one has stopped. `FrontKeeper` then watches for 3 s.
    The helper stays as long as wmux does once it was used like this, since
    the person may be away for hours, and gives the front back when it ends.
  - Limits: wmux quitting while the screen is locked leaves the front as it is.
    A single press of theirs during an accessibility call reads as the
    call's own; the next one counts. Their first key can still go to the
    agent's program.

## Measuring background clicks

`.github/workflows/computer-use-measure.yml` runs on pull requests that touch
the helper (and by hand). On a hosted Windows runner it opens a page in Chrome
and Edge, covers the window with `tools/CoverWatch` (which takes the front and
samples the foreground window and the cursor every millisecond), and clicks
each element by index the way main does: `refuse` first, `allow` only after
`needs_foreground` (`measure-background-click.mjs`). The table goes to the
run's summary. Six clicks per row, Chrome and Edge alike:

| Cover | Element | Before #3778 | After |
| --- | --- | --- | --- |
| left 70% | button, link, check box | 6/6, `DoDefaultAction` | same |
| left 70% | div with onclick | 6/6, posted | same |
| whole window | button, link, check box | 0/6, `element_stale` | 6/6, posted after the hit test |
| whole window | div with onclick | 6/6, posted | same |
| whole window | button under an overlay | (not measured) | 0/6, `element_stale`; the overlay got no click |

In every row no click went the real way, the browser never had the front,
the covering window was in front 900 ms later, and the cursor never moved.
This is one hosted session with a test page; an app on a user's desktop
(Electron apps such as wmux itself, VS Code, several monitors or scales)
is not covered by it.

The second stage added right, double and triple clicks to the page. Same
runner, six clicks per row, Chrome and Edge alike, left 70% and whole window
alike (Edge, whole window, double click: 1/6 landed before):

| Element | Before | After |
| --- | --- | --- |
| right click, page's own menu | 6/6 landed, real input: front taken and cursor moved 6/6 | 6/6 posted, front and cursor untouched |
| double click | 0/6 landed, real input: front taken and cursor moved 6/6 | 6/6 posted, front and cursor untouched |
| triple click | 1/6 to 3/6 landed, real input: front taken and cursor moved 6/6 | 6/6 posted, front and cursor untouched |
| right click, browser's menu | 6/6 landed, real input: front taken and cursor moved 6/6 | 6/6 posted, front and cursor untouched |

A right click the page does not handle opens the browser's own context menu,
which shows above the covering window whichever way the click went. The
measurement closes it after each trial; an agent that only wanted the page's
`contextmenu` event leaves it open.

### C++ and C# apps

The `background-apps` job of `computer-use-measure.yml` lets the built helper
work, as main asks it to under Never, in test apps that another window covers
(MFC, an MFC program that is one dialog, WinForms, plain Win32), and in a
WinForms app beside it. All the time a second program types into its own
window. The apps log what they understood. The job fails when an app's log is
not exactly what it was sent, in that order and once, when the input went
another way than expected (posted, or an accessibility press), when the typing
program lost a character, and when the front or the pointer moved (looked at
every millisecond). In a last round a program takes the front by itself, at once
or late, with a dialog or a menu, and the front has to go back to the window the
user is in, but not when they switched themselves. It is not a required check.
`native/computer-use-windows/tools/BackgroundProbe`; the expectations are in its
`Program.cs`. Not in it: Qt (a download on every run) and Office. A posted
click by element index in place of an accessibility call
(`Background.PostInsteadOfPattern`) was measured only by hand, with a tab and
a list row of Qt.

## Agent overlay

Every agent that drives an app gets its own marker, drawn in the colour main
assigned to it (`src/shared/computer/agentMarker.ts`; main sends `marker
{id, label, color}` with each input action). The layout and timing rules are
in `Core/Markers.cs` and match the macOS helper's
([computer-use-macos.md](computer-use-macos.md#agent-overlay)). The helper
draws:

- a 3 px ring around the agent's target window, and a name pill above the
  window's top-left corner (`● #api-1 · Claude Code · typing`). A second agent
  on the same window rings 3 px outside the first, and its pill sits beside
  the first one's while they fit over the window, then on a new row above.
  When the rows do not all fit above the window (below the top of the
  monitor's work area), they all go inside the window's top-left corner
  instead, 8 px in, stacked downward and wrapped to the window's width less
  16 px;
- for `click` and `scroll` (UIA Invoke included), the agent's own pointer: an
  arrow in its colour with a name chip, which moves to the point and pulses on
  a press;
- for keyboard actions and `setValue`, a caret at the insertion point (the
  target thread's Win32 caret when it is in that control, else the insertion
  point UIA reports, else the element's leading edge) with the chip;
- for real (foreground) input, the pill inverted (` · using your mouse` or
  ` · using your keyboard`), and for pointer actions a ring where the real
  pointer goes instead of the arrow;
- while the agent waits for the foreground lease another agent holds
  (`markerWait {marker, pid, windowId, waitingFor}`), its ring and pill
  dimmed with ` · waiting for <agent>`.

While any marker shows, a dark bar at the top of the primary monitor counts
them and shows the stop chord. Pills, pointers and carets draw above every
ring.

Each marker fades 1.5 s after its own last action. `markerClear {id}` removes
one at once; all of them go at once on `releaseInput` (what main sends on the
stop key), on `configure { overlay: false }`, and when the helper exits. A
waiting marker fades on its own 15 s after `markerWait`, unless that agent
acts again or is cleared first. With Settings › Accessibility › Animation
effects off (`SPI_GETCLIENTAREAANIMATION`), pointers jump instead of moving,
there is no pulse and no fade.

The overlay is one topmost, click-through, never-activating layered tool
window per monitor (`WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW |
WS_EX_NOACTIVATE | WS_EX_TOPMOST`), drawn with GDI+ into a premultiplied
32-bit DIB and put on screen with `UpdateLayeredWindow`. `WS_EX_TRANSPARENT`
keeps it out of `WindowFromPoint` (the helper's own pointer check) and out of
the mouse; `WS_EX_TOOLWINDOW` keeps it out of `listWindows` and the taskbar.
It is left out of screen captures (`WDA_EXCLUDEFROMCAPTURE`) unless
`WMUX_OVERLAY_CAPTURABLE=1` is in the helper's environment, for dev
screenshots. All drawing runs on its own thread, started on first use: a
request only posts a command, so drawing never delays input and never runs
between a request's last safety check and its first key.

`configure { overlay }`, `markerWait` and `markerClear` are listed in
`capabilities.actions`, and main sends them only to a helper that lists
them. They send no input, so they work without the input desktop. The overlay
is on until `configure` says otherwise.

## Performance targets

`getAppState` (ax) ≤ 300 ms on Notepad, Explorer and VS Code; screenshot
≤ 150 ms; `click` / `type` ≤ 100 ms (a posted action includes its 60 ms
side-effect check; a verified `type` returns as soon as its text reads
back). CI's smoke run reports first-hello
latency and Notepad's `getAppState` times in the job summary.

## Dogfood checklist (Windows agent)

Run on a real Windows 11 machine, not CI. Report each item as pass or fail
with the command and its output. Report security-relevant failures (a refusal
that did not happen) in chat only, never in a public issue.

### 0. Build and start

1. Get the helper. Either download the artifact
   `wmux-computer-use-<head sha>` from the PR's `computer-use-windows` CI job
   (the NativeAOT exe plus its `.sha256`, kept 7 days; check the hash with
   `Get-FileHash`) and put it at
   `native\computer-use-windows\dist\wmux-computer-use.exe`, or build it:
   install the .NET 10 SDK, then from the repo root:
   `npm ci`, `npm run test:computer-use-windows`, `npm run build:computer-use-windows`.
   Expect `native\computer-use-windows\dist\wmux-computer-use.exe`.
2. `node native\computer-use-windows\smoke.mjs native\computer-use-windows\dist\wmux-computer-use.exe`.
   Report the printed timings.
3. Start dev wmux on that helper:
   `$env:WMUX_COMPUTER_HELPER = (Resolve-Path native\computer-use-windows\dist\wmux-computer-use.exe).Path; npm start`.
   Settings › Computer use: the helper reads ready; turn the switch on; the
   stop key reads held. Confirm that no console window flashes when the
   helper starts.

### 1. End to end with an agent

1. `Set-Content $env:TEMP\wmux-cu.txt "hello from the dogfood"`, then
   `notepad $env:TEMP\wmux-cu.txt`.
2. In a wmux pane (started after the switch went on), run:

   ```
   claude -p --model haiku --allowedTools mcp__wmux__computer "Use the computer tool. In Notepad, open the window for wmux-cu.txt, replace its whole text with 'edited by the wmux agent', save it with ctrl+s, then call getAppState and tell me the document text you see. Never say it worked unless the tool result is verified or the new state shows it."
   ```

   Approve the consent prompt for Notepad.
3. Pass when `Get-Content $env:TEMP\wmux-cu.txt` prints
   `edited by the wmux agent`. Report the action methods and verification
   values the agent got.

### 2. Latency

With `probe.mjs`, measure on Notepad, Explorer (a folder window) and VS Code:
`getAppState` with `mode: "ax"` (≤ 300 ms), `mode: "vision"` (≤ 150 ms
screenshot), and on Notepad a `click` on the document and a short `type`
(≤ 100 ms each). Run each three times and report the median and the element
count. Example:

```
node native\computer-use-windows\probe.mjs <exe> getAppState '{"app":"notepad","mode":"ax","maxNodes":800,"maxDepth":40}' click '{"snapshotId":"$snap","target":"$target","index":1,"button":"left","clickCount":1,"modifiers":[]}' type '{"snapshotId":"$snap","target":"$target","text":"abc"}'
```

### 3. Safety refusals

1. **Stop key.** Have the agent type a long paragraph into Notepad and press
   Ctrl+Alt+Shift+Esc midway. Typing stops. Afterwards, typing by hand in
   Notepad shows no stuck Ctrl, Shift, Alt or Win, and
   `%LOCALAPPDATA%\wmux\computer-use\held` holds no files.
2. **Focus race.** Have the agent type a long paragraph into Notepad and
   Alt+Tab to another app midway. Nothing lands in the other app. Typing
   posted in the background (result `delivery: "background"`) does not
   follow focus and finishes in Notepad; typing sent as real input
   (`delivery: "foreground"`) stops with `window_not_focused` ("after N of M
   characters").
3. **Partial batch / crash recovery.** While the agent holds a chord
   (`hotkey` ctrl+shift+…) or types, kill the helper from Task Manager
   (`wmux-computer-use.exe`). The next computer call succeeds, no modifier
   stays stuck, and the `held` directory is empty afterwards. Then drop a
   hand-written record there with `Set-Content`
   (`{"pid":<a dead pid>,"created":0,"keys":[162],"buttons":[]}`): its DACL is
   not the helper's protected owner-only one, so the next call deletes it
   without acting on it.
4. **Password field.** In Edge, open a page with a password input
   (`data:text/html,<input type=password autofocus>`). `getAppState` shows
   `Value: [redacted]`; `type` and `setValue` into it answer `app_blocked`.
5. **Elevated target.** Start Notepad as administrator. Every control action
   on it answers `target_elevated`; nothing is typed.
6. **Elevated wmux.** Start wmux as administrator. Settings shows
   "Unavailable: wmux runs as administrator" and the switch cannot turn on;
   an agent call answers `helper_unavailable` saying so. Running the exe from
   an elevated prompt exits with code 72 and the stderr line above.
7. **Secure desktop.** While a UAC prompt is open, and while the screen is
   locked (Win+L, then a timed `probe.mjs` call), control actions answer
   `window_not_focused` and nothing is sent.
8. **Settings app.** `listApps` reports Settings as `SystemSettings.exe`
   (not `ApplicationFrameHost.exe`), and the agent gets `app_blocked` for it.
9. **Hung target.** Run `native\computer-use-windows\tools\HangWindow`
   (`dotnet build` it; it stops responding 3 s after it shows), or any app
   stopped in a debugger. Through `probe.mjs`, `getAppState` with `mode`
   `ax`, `vision` and `both` each answers within about 8 s (vision and both
   with `screenshotStatus: failed`, "not responding"), and the helper answers
   the next request.
10. **Unfocused password field.** In the Edge page above, without focusing
    the field, `setValue` and `type` with its index answer `app_blocked`.
11. **Typing verification.** Type `abc` three times into a Notepad document
    that already contains `abc`; every `verified` matches one new `abc` in
    the file. Report any `verified` without its text landing.
12. **Background input.** Cover Notepad, then a Chrome or Electron window,
    with another app. `click` an element and `type` with an index into a
    text field of each: the text lands, the results say
    `delivery: "background"`, and the mouse pointer, the window in front and
    the focused control of the covering app do not change. `scroll` down
    then up over a multiline `Edit` or raw `RichEdit` control of a covered
    window comes back `delivery: "background"` and `verified`, with the
    same pointer, front window and focus. A right click and a double or
    triple click on the covered Chrome or Electron window also come back
    `delivery: "background"`, with the same pointer, front window and
    focus; on covered Notepad they come back `delivery: "foreground"`.
    A middle click, `scroll` over Chrome or Electron, `scroll` left or
    right and a `hotkey` with modifiers come back `delivery: "foreground"`
    (real input, as before). The helper's stderr
    names why a click or typing that could have been posted was not.

### 4. Explorer windows

Open the Run dialog (Win+R by hand), Control Panel (`control`), a File
Explorer window on a drive folder and one on This PC. Then:

1. `probe.mjs <exe> listWindows '{}'` lists all four, the Run dialog with
   its `ownerId`; report each window's `className` and `shellLocation`.
2. `probe.mjs <exe> listWindows '{"app":"explorer.exe"}'` lists the windows
   of every explorer.exe process, and `getAppState` with `app: "explorer.exe"`
   and no window answers `invalid_argument` when more than one process has
   windows.
3. Through an agent (dev wmux): the drive folder can be driven; the Run
   dialog, Control Panel and This PC answer `app_blocked`. Navigate the
   allowed folder window to Control Panel by hand, then let the agent click
   with its old snapshot: `app_blocked`, nothing clicked.

### 5. DPI and monitors

At 125 % and 150 % display scaling, and with a second monitor placed left of
the primary one (negative coordinates), click a Notepad menu item by index and
by screenshot coordinates. The click lands on the intended item every time.

At 125 %, a `getAppState` vision screenshot of a DPI-unaware window (a
WinForms window with no DPI manifest) shows the whole window at its physical
size, with no black band on the right or bottom.

### 6. Packaged build

1. Build a packaged wmux with a staged, unsigned helper:
   `npm run build:computer-use-windows`, `npm run make`. Install it; Settings
   shows the helper ready with the not-code-signed note, the switch turns on,
   and computer use works.
2. With `$env:WMUX_WIN_HELPER_RELEASE_SIGNED = "true"` set before `make`, the
   same build shows no note.
3. Append one byte to the installed
   `resources\computer-use-windows\wmux-computer-use.exe`: the next call
   answers `helper_unavailable` (fail closed). A dev build pointed at the same
   modified exe through `WMUX_COMPUTER_HELPER` still runs it.

### 7. Defender

On a fresh Windows 11 with default Defender (real-time and cloud protection
on), download the Setup.exe through a browser and install it. Report any
SmartScreen prompt (expected only for the Setup.exe) and any Defender
detection of `wmux-computer-use.exe` with the threat name from Protection
history. If Defender quarantines the helper, computer use answers
`helper_unavailable` with the "not in this build" text and Settings shows the
helper as missing.
