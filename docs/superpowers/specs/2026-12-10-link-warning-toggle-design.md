# Design: turn off the link warning, locally and remotely

## Intent

Clicking an OSC 8 terminal link (one whose label can hide its destination)
raises a confirmation every time. Users who understand the risk need a way to
stop seeing it, from the popup itself or from Settings.

## Goals

- The popup offers a "Don't show again" checkbox.
- Settings has two toggles, both on by default:
  - **Warn before opening links** (local terminals)
  - **Warn before opening links from remote machines** (remote mirror terminals)
- "Remote" means wmux's remote machine panes only. Output from ssh, WSL or
  docker inside a local terminal is indistinguishable from local output, so it
  counts as local, and the setting descriptions say so.
- "Don't show again" turns off only the toggle for the kind of link clicked.
  Dismissing a local popup never silences remote warnings.

## Non-goals

- No popup for plain-text URLs or `file:` links; they open without one today.
- No per-domain or per-host allow list.

## Constraints

- The existing protections in `osc8LinkHandler.ts` stay regardless of the
  toggles: left click only, `normalizeOsc8Uri` (http/https only, no
  credentials, invisible characters stripped), and the loopback refusal for
  remote links. The toggles skip the question, nothing else.
- The loopback refusal matches names and IP literals, including trailing-dot
  names and IPv4-mapped or IPv4-compatible IPv6 forms. A DNS name that resolves
  to 127.0.0.1 is not caught.
- The dialog shows the same normalized string that gets opened.
- Follows `DESIGN.md`.

## Approaches

1. **One toggle for local only; remote always warns.** Safest, but there is no
   way to turn the remote warning off.
2. **One toggle for everything.** Simplest, but dismissing a local popup also
   silences links controlled by another machine.
3. **Two toggles (chosen).** Both can be turned off, each on purpose.

## Design

- `window.confirm()` cannot hold a checkbox, so replace it with an in-app
  dialog built on `components/ui/Dialog.tsx`:

  ```
  Open this link?
  This link could be dangerous.

  example.com
  https://example.com/path

  [ ] Don't show again for local terminals
                       [Cancel]  [Open]
  ```

- The host sits on its own emphasized line and wraps in full, so a long
  address cannot hide the real domain.
- **Open** ignores clicks for 400 ms after the dialog appears, without looking
  disabled, so the second click of a double-click cannot confirm. Cancel,
  Escape and the backdrop work at once.
- The checkbox label names its scope: "local terminals" or "remote machine
  panes", matching the link that was clicked.
- "Don't show again" takes effect only when the user chooses **Open**.
  Cancel, Escape, or closing the dialog changes no setting.
- Two boolean settings in `uiSlice`, persisted the same way as
  `inlineImagesEnabled`. A missing value in saved data means on.
- `createOsc8LinkHandler` is told which kind of link it serves (local in
  `useTerminal.ts`, remote in `RemoteMirrorTerminal.tsx`). When that kind's
  setting is off it opens directly; otherwise it raises the dialog.
- New user-facing strings go through i18n.
- Tests cover: each toggle only affects its own kind; Cancel with the box
  ticked saves nothing; blocked URIs stay blocked with warnings off.
- Add a `changelog.d/<pr-number>.md` fragment when the PR is opened.

## Left to the builder

Setting names, where the toggles sit in the Settings panel, and how the dialog
is mounted.
